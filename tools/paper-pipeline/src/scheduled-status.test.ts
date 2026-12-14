import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkStaleness, finishRun, publicLogPath, writeStatusAtomically, type RunFinish } from "./scheduled-status.ts";
import { EXIT_EDUSHARE_UNREACHABLE, EXIT_SCISPACE_FOLDER_UNAVAILABLE, type LoginService } from "./run-report.ts";

const startedAt = "2026-12-01T01:00:00Z";
const finishedAt = "2026-12-01T01:01:00.000Z";
const logPath = "~/paper-pipeline/scheduled-run.log";
const pending = { completed: 0, failed: 0, gave_up: 0, inbox_count: 5 };

function run(overrides: Partial<RunFinish> = {}): RunFinish {
  return { phase: "pipeline", code: 0, startedAt, finishedAt, inboxCount: 5, report: pending, ...overrides };
}

test("定期実行の終了コードと構造化されたサービス名を分類する", () => {
  for (const service of ["SciSpace", "NotebookLM", "EduShare", "Google"] satisfies LoginService[]) {
    const { status, notification } = finishRun(run({
      code: 15, report: { ...pending, stop: { reason: "login_required", service } },
    }), logPath, 3);
    assert.equal(status.result, "stopped");
    assert.equal(status.reason, "login_required");
    assert.equal(status.service, service);
    assert.deepEqual(notification, { title: status.message, body: status.next_action });
  }

  for (const [phase, code, reason, result] of [
    ["pipeline", EXIT_SCISPACE_FOLDER_UNAVAILABLE, "scispace_folder_unavailable", "stopped"],
    ["pipeline", EXIT_EDUSHARE_UNREACHABLE, "edushare_unreachable", "stopped"],
    ["pipeline", 11, "quota", "stopped"],
    ["pipeline", 1, "crashed", "stopped"],
    ["pipeline", 143, "interrupted", "stopped"],
    ["decision", 11, "quota", "stopped"],
    ["decision", 13, "inbox_error", "stopped"],
    ["decision", 10, "already_running", "skipped"],
    ["dry_run", 0, "dry_run", "skipped"],
    ["fill", 17, "fill_permission", "stopped"],
  ] as const) {
    const { status } = finishRun(run({ phase, code }), logPath, 3);
    assert.equal(status.reason, reason);
    assert.equal(status.result, result);
    assert.equal(status.service, null);
  }
  assert.equal(finishRun(run({ report: undefined }), logPath, 3).status.reason, "crashed");
});

test("完了 0 件が 3 回続くと通知し、同じ停止と回復を繰り返し通知しない", () => {
  const first = finishRun(run({ code: 16 }), logPath, 3);
  assert.equal(first.status.consecutive_no_progress, 1);
  assert.equal(first.status.reason, "pending");
  const second = finishRun(run({ code: 1, report: { ...pending, gave_up: 1 } }), logPath, 3, first.status);
  assert.equal(second.status.consecutive_no_progress, 2);
  assert.equal(second.status.gave_up, 1);
  const third = finishRun(run(), logPath, 3, second.status);
  assert.equal(third.status.result, "stopped");
  assert.equal(third.status.reason, "no_progress");
  assert.equal(third.status.since, finishedAt);
  assert.ok(third.status.incident_id);
  assert.ok(third.notification);
  const fourth = finishRun(run(), logPath, 3, third.status);
  assert.equal(fourth.status.incident_id, third.status.incident_id);
  assert.equal(fourth.notification, undefined);
  const empty = finishRun(run({ report: { ...pending, inbox_count: 0 } }), logPath, 3, fourth.status);
  assert.equal(empty.status.result, "idle");
  assert.equal(empty.status.incident_id, third.status.incident_id);
  assert.equal(empty.status.consecutive_no_progress, 0);
  assert.equal(empty.notification, undefined);
  const report = { ...pending, completed: 1 };
  const recovered = finishRun(run({ report }), logPath, 3, empty.status);
  assert.equal(recovered.status.result, "ok");
  assert.equal(recovered.status.incident_id, null);
  assert.equal(recovered.status.since, null);
  assert.match(recovered.notification?.title ?? "", /回復/);
  assert.equal(finishRun(run({ report }), logPath, 3, recovered.status).notification, undefined);
});

test("待機後の再停止や停止原因の変化は新しい ID で通知する", () => {
  const quota = finishRun(run({ code: 11 }), logPath, 3);
  const idle = finishRun(run({ report: { ...pending, inbox_count: 0 } }), logPath, 3, quota.status);
  const login = finishRun(run({
    code: 15, report: { ...pending, stop: { reason: "login_required", service: "EduShare" } },
  }), logPath, 3, idle.status);
  assert.notEqual(login.status.incident_id, quota.status.incident_id);
  assert.match(login.notification?.title ?? "", /Edu Share/);
  const otherLogin = finishRun(run({
    code: 15, report: { ...pending, stop: { reason: "login_required", service: "SciSpace" } },
  }), logPath, 3, login.status);
  assert.notEqual(otherLogin.status.incident_id, login.status.incident_id);
  assert.match(otherLogin.notification?.title ?? "", /SciSpace/);
  const stale = checkStaleness("2026-12-01T04:02:00.000Z", 7_200_000, logPath, otherLogin.status)!;
  assert.equal(stale.status.reason, "not_running");
  assert.notEqual(stale.status.incident_id, otherLogin.status.incident_id);
  assert.ok(stale.notification);
});

test("古さは最終実行時刻から計り、初回実行にも猶予を設ける", () => {
  const first = checkStaleness(finishedAt, 7_200_000, logPath)!;
  assert.equal(first.status.reason, "awaiting_first_run");
  assert.equal(first.status.last_run_started_at, null);
  assert.equal(checkStaleness("2026-12-01T03:01:00.000Z", 7_200_000, logPath, first.status), undefined);

  for (const previous of [first.status, finishRun(run(), logPath, 3).status]) {
    const stale = checkStaleness("2026-12-01T03:02:00.000Z", 7_200_000, logPath, previous)!;
    assert.equal(stale.status.reason, "not_running");
    assert.equal(stale.status.since, "2026-12-01T03:01:00.000Z");
    assert.equal(stale.status.last_run_finished_at, previous.last_run_finished_at);
    assert.ok(stale.notification);
    assert.equal(checkStaleness("2026-12-01T04:02:00.000Z", 7_200_000, logPath, stale.status), undefined);
  }
});

test("状態を置き換えた後は完全な JSON のみが残り、ログパスのホームを短縮する", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-status-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "data", "status.json");
  const log = publicLogPath("/Users/sample/private/scheduled.log", "/Users/sample");
  assert.equal(log, "~/private/scheduled.log");
  const first = finishRun(run(), log, 3);
  writeStatusAtomically(path, first.status);
  const second = finishRun(run({ code: 143 }), log, 3, first.status);
  writeStatusAtomically(path, second.status);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), second.status);
  assert.deepEqual(readdirSync(join(dir, "data")), ["status.json"]);
});

test("inbox がすべて打ち切り済みのときは stopped (all_given_up) で 1 回だけ通知し、本数と --retry-given-up を案内する", () => {
  const report = { completed: 0, failed: 0, gave_up: 0, inbox_count: 0, given_up_count: 8 };
  const first = finishRun(run({ inboxCount: 0, report }), logPath, 3);
  assert.equal(first.status.result, "stopped");
  assert.equal(first.status.reason, "all_given_up");
  assert.equal(first.status.consecutive_no_progress, 0);
  assert.match(first.status.message, /8 本/);
  assert.match(first.status.next_action ?? "", /8 本/);
  assert.match(first.status.next_action ?? "", /--retry-given-up/);
  assert.deepEqual(first.notification, {
    title: first.status.message,
    body: first.status.next_action ?? "",
  });

  const second = finishRun(run({ inboxCount: 0, report }), logPath, 3, first.status);
  assert.equal(second.status.result, "stopped");
  assert.equal(second.status.reason, "all_given_up");
  assert.equal(second.status.incident_id, first.status.incident_id);
  assert.equal(second.notification, undefined);

  const recovered = finishRun(
    run({ inboxCount: 1, report: { completed: 1, failed: 0, gave_up: 0, inbox_count: 1, given_up_count: 8 } }),
    logPath,
    3,
    second.status,
  );
  assert.equal(recovered.status.result, "ok");
  assert.equal(recovered.status.incident_id, null);
  assert.match(recovered.notification?.title ?? "", /回復/);
});

test("login_required の通知はサービス名ありで専用 Chrome を案内し、サービス名なしでは従来の文言を保つ", () => {
  const withService = finishRun(run({
    code: 15,
    report: { ...pending, stop: { reason: "login_required", service: "SciSpace" } },
  }), logPath, 3);
  assert.match(withService.notification?.title ?? "", /SciSpace のログインまたは追加確認が必要です/);
  assert.match(withService.notification?.body ?? "", /pipeline 専用の Chrome/);
  assert.match(withService.notification?.body ?? "", /ふだんの Chrome では効きません/);
  assert.doesNotMatch(withService.notification?.body ?? "", /毎時|15 分/);

  const eduShare = finishRun(run({
    code: 15,
    report: { ...pending, stop: { reason: "login_required", service: "EduShare" } },
  }), logPath, 3);
  assert.equal(eduShare.status.service, "EduShare");
  assert.match(eduShare.notification?.title ?? "", /Edu Share のログインまたは追加確認が必要です/);
  assert.match(eduShare.notification?.body ?? "", /pipeline 専用の Chrome/);
  assert.match(eduShare.notification?.body ?? "", /ふだんの Chrome では効きません/);

  const withoutService = finishRun(run({ code: 15 }), logPath, 3);
  assert.equal(withoutService.status.service, null);
  assert.match(withoutService.notification?.title ?? "", /ログインまたは追加確認が必要です/);
  assert.match(withoutService.notification?.body ?? "", /ログインまたは追加確認/);
});
