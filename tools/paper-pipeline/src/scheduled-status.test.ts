import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  createNtfyChannel,
  type NotificationChannel,
} from "./notify.ts";
import {
  checkStaleness,
  finishRun,
  publicLogPath,
  writeStatusAtomically,
  type RunFinish,
} from "./scheduled-status.ts";
import { notify, readStatus, runStatusCli } from "./scheduled-status-cli.ts";
import {
  classifyFailureKind,
  EXIT_EDUSHARE_UNREACHABLE,
  EXIT_REPEATED_FAILURE,
  EXIT_SCISPACE_FOLDER_UNAVAILABLE,
  writeRunReport,
  type LoginService,
} from "./run-report.ts";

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
    assert.deepEqual(notification, { title: status.message, body: status.next_action, kind: "stop" });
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
    kind: "stop",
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

test("osascript 失敗時は次の回で同じ停止を送り直し、成功後は二重に送らない", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-status-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statusPath = join(dir, "status.json");
  const reportPath = join(dir, "report.json");
  writeFileSync(reportPath, JSON.stringify({ ...pending, stop: { reason: "login_required", service: "Google" } }));

  let calls = 0;
  let shouldFail = true;
  const notifyFn = () => {
    calls += 1;
    return shouldFail ? ({ status: "failed", error: "osascript exited with status 1" } as const) : ({ status: "sent" } as const);
  };
  const env = { PAPER_PIPELINE_STATUS_PATH: statusPath };

  await runStatusCli(["finish", logPath, "pipeline", "15", startedAt, "5", reportPath], {
    now: "2026-12-01T01:01:00.000Z",
    env,
    notifyFn,
  });
  const afterFail = readStatus(statusPath)!;
  assert.equal(calls, 1);
  assert.equal(afterFail.result, "stopped");
  assert.equal(afterFail.reason, "login_required");
  assert.equal(afterFail.notified_incident_id, null);
  assert.equal(afterFail.notified_at, null);
  assert.match(afterFail.notify_error ?? "", /status 1/);
  assert.ok(afterFail.pending_notification);

  // 次の回も同じ停止だが、今度は送信成功 -> 再送される
  shouldFail = false;
  await runStatusCli(["finish", logPath, "pipeline", "15", "2026-12-01T02:00:00Z", "5", reportPath], {
    now: "2026-12-01T02:01:00.000Z",
    env,
    notifyFn,
  });
  const afterSent = readStatus(statusPath)!;
  assert.equal(calls, 2);
  assert.equal(afterSent.incident_id, afterFail.incident_id);
  assert.equal(afterSent.notified_incident_id, afterFail.incident_id);
  assert.equal(afterSent.notified_at, "2026-12-01T02:01:00.000Z");
  assert.equal(afterSent.notify_error, null);
  assert.equal(afterSent.pending_notification, null);

  // さらに同じ停止が続いても二重に送らない
  await runStatusCli(["finish", logPath, "pipeline", "15", "2026-12-01T03:00:00Z", "5", reportPath], {
    now: "2026-12-01T03:01:00.000Z",
    env,
    notifyFn,
  });
  assert.equal(calls, 2);
});

test("回復の通知も失敗したら次の回（idle や watchdog を含む）で送り直し、成功後は二重に送らない", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-status-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statusPath = join(dir, "status.json");
  const stopReport = join(dir, "stop.json");
  const okReport = join(dir, "ok.json");
  const emptyReport = join(dir, "empty.json");
  writeFileSync(stopReport, JSON.stringify({ ...pending, stop: { reason: "login_required", service: "SciSpace" } }));
  writeFileSync(okReport, JSON.stringify({ completed: 1, failed: 0, gave_up: 0, inbox_count: 0 }));
  writeFileSync(emptyReport, JSON.stringify({ completed: 0, failed: 0, gave_up: 0, inbox_count: 0 }));

  const sentTitles: string[] = [];
  let shouldFail = false;
  const notifyFn = (n: { title: string; body: string }) => {
    if (shouldFail) return { status: "failed", error: "osascript timed out" } as const;
    sentTitles.push(n.title);
    return { status: "sent" } as const;
  };
  const env = { PAPER_PIPELINE_STATUS_PATH: statusPath };

  // 1. 停止通知は成功
  await runStatusCli(["finish", logPath, "pipeline", "15", startedAt, "5", stopReport], {
    now: "2026-12-01T01:01:00.000Z",
    env,
    notifyFn,
  });
  assert.equal(sentTitles.length, 1);

  // 2. 回復したが通知が失敗
  shouldFail = true;
  await runStatusCli(["finish", logPath, "pipeline", "0", "2026-12-01T02:00:00Z", "1", okReport], {
    now: "2026-12-01T02:01:00.000Z",
    env,
    notifyFn,
  });
  const afterFail = readStatus(statusPath)!;
  assert.equal(afterFail.result, "ok");
  assert.equal(afterFail.incident_id, null);
  assert.match(afterFail.notify_error ?? "", /timed out/);
  assert.match(afterFail.pending_notification?.title ?? "", /回復/);

  // 3. 次回が idle (inbox_empty) でも回復通知を送り直す
  shouldFail = false;
  await runStatusCli(["finish", logPath, "pipeline", "0", "2026-12-01T03:00:00Z", "0", emptyReport], {
    now: "2026-12-01T03:01:00.000Z",
    env,
    notifyFn,
  });
  const afterRetry = readStatus(statusPath)!;
  assert.equal(sentTitles.length, 2);
  assert.match(sentTitles[1], /回復/);
  assert.equal(afterRetry.notify_error, null);
  assert.equal(afterRetry.pending_notification, null);
  assert.equal(afterRetry.notified_at, "2026-12-01T03:01:00.000Z");

  // 4. それ以降は二重に送らない
  await runStatusCli(["finish", logPath, "pipeline", "0", "2026-12-01T04:00:00Z", "0", emptyReport], {
    now: "2026-12-01T04:01:00.000Z",
    env,
    notifyFn,
  });
  assert.equal(sentTitles.length, 2);
});

test("PAPER_PIPELINE_NOTIFICATIONS=off や非 macOS のときは失敗として扱わず送り直さない", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-status-disabled-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statusPath = join(dir, "status.json");
  const reportPath = join(dir, "report.json");
  writeFileSync(reportPath, JSON.stringify({ ...pending, stop: { reason: "login_required", service: "EduShare" } }));

  assert.deepEqual(await notify({ title: "t", body: "b" }, { platform: "darwin", notificationsEnv: "off" }), { status: "disabled" });
  assert.deepEqual(await notify({ title: "t", body: "b" }, { platform: "linux", notificationsEnv: "on", readKeychainSecret: () => undefined }), { status: "disabled" });

  let osascriptCalls = 0;
  await runStatusCli(["finish", logPath, "pipeline", "15", startedAt, "5", reportPath], {
    now: "2026-12-01T01:01:00.000Z",
    env: { PAPER_PIPELINE_STATUS_PATH: statusPath, PAPER_PIPELINE_NOTIFICATIONS: "off" },
    notifyFn: (n) => notify(n, {
      platform: "darwin",
      notificationsEnv: "off",
      runOsascript: () => {
        osascriptCalls += 1;
        return { status: 0 };
      },
    }),
  });
  const saved = readStatus(statusPath)!;
  assert.equal(osascriptCalls, 0);
  assert.equal(saved.notify_error, null);
  assert.equal(saved.pending_notification, null);
  assert.equal(saved.notified_at, null);

  // 通知を有効にして次の回を実行しても、同じ停止を再送しない
  await runStatusCli(["finish", logPath, "pipeline", "15", "2026-12-01T02:00:00Z", "5", reportPath], {
    now: "2026-12-01T02:01:00.000Z",
    env: { PAPER_PIPELINE_STATUS_PATH: statusPath },
    notifyFn: (n) => notify(n, {
      platform: "darwin",
      notificationsEnv: "on",
      readKeychainSecret: () => undefined,
      runOsascript: () => {
        osascriptCalls += 1;
        return { status: 0 };
      },
    }),
  });
  assert.equal(osascriptCalls, 0);
});

test("ロック保持中も --watchdog が動き、上限時間を超えた実行を run_too_long として記録・通知・再送する", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-status-longrun-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statusPath = join(dir, "status.json");
  const lockDir = join(dir, "lock");
  const logFile = join(dir, "scheduled-run.log");
  mkdirSync(lockDir);
  const pidPath = join(lockDir, "pid");
  writeFileSync(pidPath, String(process.pid));
  const lockStart = new Date("2026-12-01T01:00:00.000Z");
  utimesSync(pidPath, lockStart, lockStart);

  // 直前の実行は正常終了していたとする
  const prev = finishRun(run({ finishedAt: "2026-12-01T00:05:00.000Z", report: { ...pending, completed: 1 } }), logPath, 3).status;
  writeStatusAtomically(statusPath, prev);

  // 1. 2.5 時間経過（maxAge=2h 超えだが maxRun=3h 以内）では not_running にしない
  let calls = 0;
  let shouldFail = false;
  const env = { PAPER_PIPELINE_STATUS_PATH: statusPath };
  const notifyFn = () => {
    calls += 1;
    return shouldFail ? ({ status: "failed", error: "osascript error" } as const) : ({ status: "sent" } as const);
  };
  await runStatusCli(["watchdog", logFile, lockDir], {
    now: "2026-12-01T03:30:00.000Z",
    env,
    notifyFn,
  });
  assert.equal(readStatus(statusPath)!.reason, "completed");
  assert.equal(calls, 0);

  // 2. 3 時間 1 分経過 -> run_too_long として記録・通知（初回失敗 -> 2 回目で再送 -> 3 回目は重複しない）
  shouldFail = true;
  await runStatusCli(["watchdog", logFile, lockDir], {
    now: "2026-12-01T04:01:00.000Z",
    env,
    notifyFn,
  });
  const afterFail = readStatus(statusPath)!;
  assert.equal(afterFail.result, "stopped");
  assert.equal(afterFail.reason, "run_too_long");
  assert.equal(calls, 1);
  assert.ok(afterFail.pending_notification);
  assert.match(afterFail.notify_error ?? "", /osascript error/);

  shouldFail = false;
  await runStatusCli(["watchdog", logFile, lockDir], {
    now: "2026-12-01T04:16:00.000Z",
    env,
    notifyFn,
  });
  const longStatus = readStatus(statusPath)!;
  assert.equal(calls, 2);
  assert.equal(longStatus.notified_incident_id, longStatus.incident_id);
  assert.equal(longStatus.pending_notification, null);
  assert.equal(longStatus.notify_error, null);

  // 3 回目の監視では二重に送らない
  await runStatusCli(["watchdog", logFile, lockDir], {
    now: "2026-12-01T04:31:00.000Z",
    env,
    notifyFn,
  });
  assert.equal(calls, 2);

  // 3. 実スクリプト経由でもロックを奪わずに run_too_long を記録できる
  writeStatusAtomically(statusPath, prev);
  const tenSecondsAgo = new Date(Date.now() - 10_000);
  utimesSync(pidPath, tenSecondsAgo, tenSecondsAgo);
  const result = spawnSync(
    "bash",
    ["scripts/scheduled-run.sh", "--watchdog"],
    {
      cwd: resolve(import.meta.dirname, ".."),
      env: {
        ...process.env,
        PAPER_PIPELINE_STATUS_PATH: statusPath,
        PAPER_PIPELINE_MAX_RUN_SECONDS: "1",
        PAPER_PIPELINE_NOTIFICATIONS: "off",
        SCHEDULED_LOCK_DIR: lockDir,
        SCHEDULED_LOG_FILE: logFile,
      },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readStatus(statusPath)!.reason, "run_too_long");
  assert.equal(readFileSync(pidPath, "utf8").trim(), String(process.pid));

  // 4. 本体が idle または skipped で終了したら run_too_long のインシデントを解消し、回復通知を出す
  const afterIdle = finishRun(
    run({ startedAt: "2026-12-01T01:00:00Z", finishedAt: "2026-12-01T04:10:00.000Z", report: { ...pending, inbox_count: 0 } }),
    logPath,
    3,
    longStatus,
  );
  assert.equal(afterIdle.status.result, "idle");
  assert.equal(afterIdle.status.incident_id, null);
  assert.equal(afterIdle.status.since, null);
  assert.match(afterIdle.notification?.title ?? "", /回復/);
  assert.match(afterIdle.notification?.body ?? "", /長時間の実行が終了/);

  const afterSkipped = finishRun(
    run({ phase: "dry_run", code: 0, startedAt: "2026-12-01T01:00:00Z", finishedAt: "2026-12-01T04:10:00.000Z" }),
    logPath,
    3,
    longStatus,
  );
  assert.equal(afterSkipped.status.result, "skipped");
  assert.equal(afterSkipped.status.incident_id, null);
  assert.equal(afterSkipped.status.since, null);
  assert.match(afterSkipped.notification?.body ?? "", /長時間の実行が終了/);
});

test("not_running のあとでも送れていない通知を送り直し、watchdog は本体の finish を上書きしない", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-status-notrunning-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statusPath = join(dir, "status.json");
  const prev = finishRun(run(), logPath, 3).status;
  writeStatusAtomically(statusPath, prev);

  let attempts = 0;
  let shouldFail = true;
  const env = { PAPER_PIPELINE_STATUS_PATH: statusPath };
  const notifyFn = () => {
    attempts += 1;
    return shouldFail ? ({ status: "failed", error: "osascript error" } as const) : ({ status: "sent" } as const);
  };

  // 1. not_running 検知時の通知が失敗
  await runStatusCli(["watchdog", logPath], { now: "2026-12-01T04:00:00.000Z", env, notifyFn });
  const firstNotRunning = readStatus(statusPath)!;
  assert.equal(firstNotRunning.reason, "not_running");
  assert.equal(attempts, 1);
  assert.ok(firstNotRunning.pending_notification);

  // 2. 次回の watchdog でも reason === "not_running" のまま通知を送り直す
  shouldFail = false;
  await runStatusCli(["watchdog", logPath], { now: "2026-12-01T04:15:00.000Z", env, notifyFn });
  const retried = readStatus(statusPath)!;
  assert.equal(retried.reason, "not_running");
  assert.equal(attempts, 2);
  assert.equal(retried.notified_incident_id, firstNotRunning.incident_id);
  assert.equal(retried.pending_notification, null);
  assert.equal(retried.notify_error, null);

  // 3. watchdog が通知中に本体が status.json を更新した場合、watchdog は上書きしない
  writeStatusAtomically(statusPath, prev);
  await runStatusCli(["watchdog", logPath], {
    now: "2026-12-01T05:00:00.000Z",
    env,
    notifyFn: () => {
      // 通知実行中に本体が新しい status.json を書き込んだ状況を模擬
      const newer = finishRun(
        run({ finishedAt: "2026-12-01T04:59:59.000Z", report: { ...pending, completed: 1 } }),
        logPath,
        3,
      ).status;
      writeStatusAtomically(statusPath, newer);
      return { status: "sent" };
    },
  });
  const current = readStatus(statusPath)!;
  assert.equal(current.reason, "completed");
  assert.equal(current.generated_at, "2026-12-01T04:59:59.000Z");
});

test("repeated_failure で停止すると status.json が stopped・repeated_failure になり、段階・種類・/failures/ が通知される", () => {
  const { status, notification } = finishRun(run({
    code: EXIT_REPEATED_FAILURE,
    report: {
      ...pending,
      failures: [
        { stage: "edushare-scispace-meta", kind: "timeout:locator.click" },
        { stage: "edushare-scispace-meta", kind: "timeout:locator.click" },
        { stage: "edushare-scispace-meta", kind: "timeout:locator.click" },
      ],
      stop: {
        reason: "repeated_failure",
        service: null,
        stage: "edushare-scispace-meta",
        kind: "timeout:locator.click",
        count: 3,
        failureDir: "~/work/paper-c/failures",
      },
    },
  }), logPath, 3);
  assert.equal(status.result, "stopped");
  assert.equal(status.reason, "repeated_failure");
  assert.equal(status.consecutive_no_progress, 0);
  assert.ok(notification);
  assert.match(notification.title, /edushare-scispace-meta/);
  assert.match(notification.title, /timeout:locator\.click/);
  assert.match(notification.body, /~\/work\/paper-c\/failures/);
});

test("classifyFailureKind と writeRunReport は URL や認証情報を除去する", (t) => {
  assert.equal(
    classifyFailureKind(new Error("locator.click: Timeout 30000ms exceeded. https://secret.example.com/token=abc")),
    "timeout:locator.click",
  );
  const kindWithSecrets = classifyFailureKind(
    new Error("Failed at https://edushare.example.com/papers/123?token=xyz for user@example.com Bearer secret123 password=pw paper-a.pdf"),
  );
  assert.doesNotMatch(kindWithSecrets, /https?:\/\//);
  assert.doesNotMatch(kindWithSecrets, /user@example\.com/);
  assert.doesNotMatch(kindWithSecrets, /secret123/);
  assert.doesNotMatch(kindWithSecrets, /password=/);
  assert.doesNotMatch(kindWithSecrets, /paper-a\.pdf/);

  const dir = mkdtempSync(join(tmpdir(), "pp-run-report-sanitize-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportPath = join(dir, "run-result.json");
  const prev = process.env.PAPER_PIPELINE_RUN_REPORT_PATH;
  process.env.PAPER_PIPELINE_RUN_REPORT_PATH = reportPath;
  t.after(() => {
    if (prev === undefined) delete process.env.PAPER_PIPELINE_RUN_REPORT_PATH;
    else process.env.PAPER_PIPELINE_RUN_REPORT_PATH = prev;
  });
  writeRunReport({
    completed: 0,
    failed: 0,
    gave_up: 0,
    inbox_count: 1,
    failures: [{
      stage: "edushare-upload https://example.com/secret",
      kind: "auth error token=abc123 user@example.com",
    }],
  });
  const raw = readFileSync(reportPath, "utf8");
  assert.doesNotMatch(raw, /https?:\/\//);
  assert.doesNotMatch(raw, /abc123/);
  assert.doesNotMatch(raw, /user@example\.com/);
});

test("ntfy で停止と回復を送り、Priority と差し替え可能な送信先・Keychain 読み込みに対応する", async () => {
  const requests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const fetchFn: typeof fetch = async (input, init) => {
    requests.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: String(init?.body ?? ""),
    });
    return new Response("ok", { status: 200 });
  };

  // 1. 環境変数から URL とトークンを読んで停止（high）と回復（default）を送る
  const env = {
    PAPER_PIPELINE_NTFY_URL: "https://ntfy.example.test/secret-topic-xyz",
    PAPER_PIPELINE_NTFY_TOKEN: "tk_secret_token_123",
  };
  const stopResult = await notify(
    { title: "SciSpace のログインまたは追加確認が必要です", body: "専用 Chrome でログイン", kind: "stop" },
    { platform: "linux", env, fetchFn },
  );
  assert.deepEqual(stopResult, { status: "sent" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://ntfy.example.test/secret-topic-xyz");
  assert.equal(requests[0].headers.Priority, "high");
  assert.equal(requests[0].headers.Authorization, "Bearer tk_secret_token_123");
  assert.match(requests[0].headers.Title, /^=\?UTF-8\?B\?/);
  assert.equal(requests[0].body, "専用 Chrome でログイン");

  const recoveryResult = await notify(
    { title: "論文パイプラインが回復しました", body: "論文の処理が完了しました", kind: "recovery" },
    { platform: "linux", env, fetchFn },
  );
  assert.deepEqual(recoveryResult, { status: "sent" });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].headers.Priority, "default");

  // 2. キーチェーンからのフォールバック読み込みと、カスタム pushChannels 差し替え
  const keychainResult = await notify(
    { title: "stop", body: "body", kind: "stop" },
    {
      platform: "darwin",
      env: {},
      readKeychainSecret: (service) =>
        service === "paper-pipeline-ntfy-url" ? "https://ntfy.example.test/keychain-topic" : undefined,
      runOsascript: () => ({ status: 0 }),
      fetchFn,
    },
  );
  assert.deepEqual(keychainResult, { status: "sent" });
  assert.equal(requests[2].url, "https://ntfy.example.test/keychain-topic");

  const customCalls: string[] = [];
  const customChannel: NotificationChannel = {
    name: "custom",
    async send(n) {
      customCalls.push(n.title);
      return { status: "sent" };
    },
  };
  const customResult = await notify(
    { title: "custom-title", body: "b", kind: "stop" },
    { platform: "linux", pushChannels: [customChannel] },
  );
  assert.deepEqual(customResult, { status: "sent" });
  assert.deepEqual(customCalls, ["custom-title"]);
});

test("ntfy が 2xx 以外またはタイムアウトのときは osascript が成功しても送れなかったとして記録・再送し、秘密情報を漏らさない", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-status-ntfy-fail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statusPath = join(dir, "status.json");
  const reportPath = join(dir, "report.json");
  writeFileSync(reportPath, JSON.stringify({ ...pending, stop: { reason: "login_required", service: "EduShare" } }));

  const secretUrl = "https://ntfy.example.test/super-secret-topic-999";
  const secretToken = "tk_super_secret_token_999";
  const warnLogs: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnLogs.push(args.map((a) => String(a)).join(" "));
  };
  t.after(() => {
    console.warn = origWarn;
  });

  // 1. 500 応答のときは failed になり、status.json に pending_notification が残る
  const channel500 = createNtfyChannel(
    { url: secretUrl, token: secretToken, timeoutMs: 1000 },
    { fetchFn: async () => new Response("server error", { status: 500 }) },
  );
  await runStatusCli(["finish", logPath, "pipeline", "15", startedAt, "5", reportPath], {
    now: "2026-12-01T01:01:00.000Z",
    env: { PAPER_PIPELINE_STATUS_PATH: statusPath },
    notifyFn: (n) => notify(n, {
      platform: "darwin",
      pushChannels: [channel500],
      runOsascript: () => ({ status: 0 }),
    }),
  });
  const after500 = readStatus(statusPath)!;
  assert.equal(after500.notified_incident_id, null);
  assert.match(after500.notify_error ?? "", /ntfy HTTP 500/);
  assert.ok(after500.pending_notification);

  // 2. タイムアウト（AbortSignal.timeout）が効いて ntfy timed out として記録される
  const channelRealTimeout = createNtfyChannel(
    { url: secretUrl, token: secretToken, timeoutMs: 20 },
    {
      fetchFn: (_input, init) => new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("missing signal"));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        // AbortSignal.timeout() はイベントループを保持しないため、偽 fetch 側で ref タイマーを張って
        // timeoutMs (20 ms) より前にイベントループが空にならないようにする
        const keepAlive = setTimeout(() => {
          reject(new Error("expected AbortSignal.timeout to fire before keepAlive"));
        }, 5_000);
        signal.addEventListener("abort", () => {
          clearTimeout(keepAlive);
          reject(signal.reason);
        }, { once: true });
      }),
    },
  );
  await runStatusCli(["finish", logPath, "pipeline", "15", "2026-12-01T02:00:00Z", "5", reportPath], {
    now: "2026-12-01T02:01:00.000Z",
    env: { PAPER_PIPELINE_STATUS_PATH: statusPath },
    notifyFn: (n) => notify(n, {
      platform: "darwin",
      pushChannels: [channelRealTimeout],
      runOsascript: () => ({ status: 0 }),
    }),
  });
  const afterRealTimeout = readStatus(statusPath)!;
  assert.equal(afterRealTimeout.notified_incident_id, null);
  assert.match(afterRealTimeout.notify_error ?? "", /ntfy timed out/);
  assert.ok(afterRealTimeout.pending_notification);

  // 3. 例外メッセージに秘密 URL/トークンが含まれていても、ログにも status.json にも秘密が出ない
  const channelSecretError = createNtfyChannel(
    { url: secretUrl, token: secretToken, timeoutMs: 1000 },
    {
      fetchFn: async () => {
        throw new Error(`request to ${secretUrl} with Bearer ${secretToken} failed: ECONNREFUSED`);
      },
    },
  );
  await runStatusCli(["finish", logPath, "pipeline", "15", "2026-12-01T03:00:00Z", "5", reportPath], {
    now: "2026-12-01T03:01:00.000Z",
    env: { PAPER_PIPELINE_STATUS_PATH: statusPath },
    notifyFn: (n) => notify(n, {
      platform: "darwin",
      pushChannels: [channelSecretError],
      runOsascript: () => ({ status: 0 }),
    }),
  });
  const afterTimeout = readStatus(statusPath)!;
  assert.equal(afterTimeout.notified_incident_id, null);
  assert.ok(afterTimeout.notify_error);
  assert.ok(afterTimeout.pending_notification);

  const rawStatus = readFileSync(statusPath, "utf8");
  const joinedLogs = warnLogs.join("\n");
  for (const text of [rawStatus, joinedLogs]) {
    assert.doesNotMatch(text, /super-secret-topic-999/);
    assert.doesNotMatch(text, /tk_super_secret_token_999/);
    assert.doesNotMatch(text, /https:\/\/ntfy\.example\.test/);
  }
});

test("停止が続くとき決めた間隔で再通知し、間隔の前には送らず、再通知文面に since と専用 Chrome 案内を含める", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-status-repeat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statusPath = join(dir, "status.json");
  const reportPath = join(dir, "report.json");
  writeFileSync(reportPath, JSON.stringify({ ...pending, stop: { reason: "login_required", service: "SciSpace" } }));

  const sent: Array<{ title: string; body: string; kind?: string }> = [];
  const notifyFn = (n: { title: string; body: string; kind?: string }) => {
    sent.push(n);
    return { status: "sent" } as const;
  };
  const env = {
    PAPER_PIPELINE_STATUS_PATH: statusPath,
    PAPER_PIPELINE_REPEAT_NOTIFY_SECONDS: "21600",
  };

  // 1. 初回停止 (01:01)
  await runStatusCli(["finish", logPath, "pipeline", "15", startedAt, "5", reportPath], {
    now: "2026-12-01T01:01:00.000Z",
    env,
    notifyFn,
  });
  assert.equal(sent.length, 1);

  // 2. 5 時間 59 分後 (07:00) -> 間隔前なので再通知しない
  await runStatusCli(["finish", logPath, "pipeline", "15", "2026-12-01T06:59:00Z", "5", reportPath], {
    now: "2026-12-01T07:00:00.000Z",
    env,
    notifyFn,
  });
  assert.equal(sent.length, 1);

  // 3. 6 時間後 (07:01) -> 再通知を送る
  await runStatusCli(["finish", logPath, "pipeline", "15", "2026-12-01T07:00:00Z", "5", reportPath], {
    now: "2026-12-01T07:01:00.000Z",
    env,
    notifyFn,
  });
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /再通知/);
  assert.match(sent[1].title, /SciSpace/);
  assert.match(sent[1].body, /2026-12-01T01:01:00\.000Z/);
  assert.match(sent[1].body, /pipeline 専用の Chrome/);
  assert.equal(sent[1].kind, "stop");

  // 4. 直後 (08:01) は再び間隔前なので送らない
  await runStatusCli(["finish", logPath, "pipeline", "15", "2026-12-01T08:00:00Z", "5", reportPath], {
    now: "2026-12-01T08:01:00.000Z",
    env,
    notifyFn,
  });
  assert.equal(sent.length, 2);

  // 5. watchdog (checkStaleness) の retryOrRepeat でも、6 時間未満は送らず、6 時間以上で再通知する
  const notRunningPrev = checkStaleness(
    "2026-12-01T10:02:00.000Z",
    7_200_000,
    logPath,
    readStatus(statusPath)!,
  )!;
  const notRunningNotified = {
    ...notRunningPrev.status,
    notified_incident_id: notRunningPrev.status.incident_id,
    notified_at: "2026-12-01T10:02:00.000Z",
    pending_notification: null,
  };
  assert.equal(
    checkStaleness("2026-12-01T16:01:59.000Z", 7_200_000, logPath, notRunningNotified, undefined, 10_800_000, 21_600_000),
    undefined,
  );
  const watchdogRepeat = checkStaleness(
    "2026-12-01T16:02:00.000Z",
    7_200_000,
    logPath,
    notRunningNotified,
    undefined,
    10_800_000,
    21_600_000,
  );
  assert.ok(watchdogRepeat?.notification);
  assert.match(watchdogRepeat.notification.title, /^【再通知】/);
  assert.match(watchdogRepeat.notification.body, new RegExp(`停止開始: ${notRunningNotified.since}`));
  assert.equal(watchdogRepeat.notification.kind, "stop");

  // activeLock がある場合（run_too_long）でも 6 時間未満は undefined、6 時間以上で再通知する
  const longRunPrev = checkStaleness(
    "2026-12-01T04:01:00.000Z",
    7_200_000,
    logPath,
    readStatus(statusPath)!,
    { startedAt: "2026-12-01T01:00:00.000Z" },
    10_800_000,
    21_600_000,
  )!;
  const longRunNotified = {
    ...longRunPrev.status,
    notified_incident_id: longRunPrev.status.incident_id,
    notified_at: "2026-12-01T04:01:00.000Z",
    pending_notification: null,
  };
  assert.equal(
    checkStaleness(
      "2026-12-01T10:00:59.000Z",
      7_200_000,
      logPath,
      longRunNotified,
      { startedAt: "2026-12-01T01:00:00.000Z" },
      10_800_000,
      21_600_000,
    ),
    undefined,
  );
  const longRunRepeat = checkStaleness(
    "2026-12-01T10:01:00.000Z",
    7_200_000,
    logPath,
    longRunNotified,
    { startedAt: "2026-12-01T01:00:00.000Z" },
    10_800_000,
    21_600_000,
  );
  assert.ok(longRunRepeat?.notification);
  assert.match(longRunRepeat.notification.title, /^【再通知】/);
  assert.match(longRunRepeat.notification.body, new RegExp(`停止開始: ${longRunNotified.since}`));
  assert.equal(longRunRepeat.notification.kind, "stop");
});
