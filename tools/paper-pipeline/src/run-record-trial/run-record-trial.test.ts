// 試作 A・B・C のテスト（マージしない）。試験データの論文名・パス・URL はすべて架空。
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { finishRun, type RunFinish } from "../scheduled-status.ts";
import { appendRunRecord, parseRunRecord, readRunRecords, RUN_RECORD_MAX_BYTES, type RunRecord } from "./a-runs-log.ts";
import { reportState, toStatusV1Plus, toStatusV2 } from "./b-status-v2.ts";
import { consumeLine, estimateV1Reason, newRun, summarizeRuns, type RunSummary } from "./c-collect-cases.ts";

const FAKE_TITLE = "Fictional Paper About Imaginary Widgets";
const FAKE_PATH = "/Users/example/inbox/fictional.pdf";

const record = (over: Partial<RunRecord> = {}): RunRecord => ({
  schema_version: 1,
  started_at: "2026-12-12T10:00:00.000Z",
  finished_at: "2026-12-12T10:30:00.000Z",
  phase: "pipeline",
  exit_code: 1,
  result: "stopped",
  reason: "crashed",
  report_state: "missing",
  service: null,
  completed: 0, failed: 0, gave_up: 0, inbox_count: 8,
  given_up_count: 8,
  incident_id: null,
  ...over,
});

describe("試作 A: runs.jsonl", () => {
  it("直近 N 回だけを残す", () => {
    const path = join(mkdtempSync(join(tmpdir(), "runs-")), "runs.jsonl");
    for (let i = 0; i < 5; i++) appendRunRecord(path, record({ exit_code: i }), 3);
    assert.deepEqual(readRunRecords(path).map((r) => r.exit_code), [2, 3, 4]);
  });

  it("一時ファイルを残さない", () => {
    const dir = mkdtempSync(join(tmpdir(), "runs-"));
    appendRunRecord(join(dir, "runs.jsonl"), record());
    assert.deepEqual(readdirSync(dir), ["runs.jsonl"]);
  });

  it("許可していない項目と自由文は落とすか拒む", () => {
    const smuggled = { ...record(), title: FAKE_TITLE, log_path: FAKE_PATH };
    const parsed = parseRunRecord(JSON.stringify(smuggled));
    assert.ok(parsed);
    assert.ok(!JSON.stringify(parsed).includes(FAKE_TITLE));
    assert.ok(!JSON.stringify(parsed).includes(FAKE_PATH));
    assert.equal(parseRunRecord(JSON.stringify(record({ reason: FAKE_TITLE }))), undefined);
    assert.equal(parseRunRecord(JSON.stringify({ ...record(), service: FAKE_TITLE })), undefined);
    assert.equal(parseRunRecord(JSON.stringify({ ...record(), report_state: "whatever" })), undefined);
    assert.throws(() => appendRunRecord(join(mkdtempSync(join(tmpdir(), "runs-")), "r.jsonl"), record({ reason: FAKE_PATH })));
  });

  it("壊れた行は読み飛ばし、書き直しで消える", () => {
    const path = join(mkdtempSync(join(tmpdir(), "runs-")), "runs.jsonl");
    writeFileSync(path, `not json\n${JSON.stringify(record({ exit_code: 7 }))}\n{"schema_version":2}\n`);
    assert.deepEqual(readRunRecords(path).map((r) => r.exit_code), [7]);
    appendRunRecord(path, record({ exit_code: 8 }));
    assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 2);
  });

  it("大きさの上限を守る", () => {
    const path = join(mkdtempSync(join(tmpdir(), "runs-")), "runs.jsonl");
    for (let i = 0; i < 1000; i++) appendRunRecord(path, record(), 10_000);
    assert.ok(readFileSync(path).length <= RUN_RECORD_MAX_BYTES);
  });
});

const run = (over: Partial<RunFinish> = {}): RunFinish => ({
  phase: "pipeline", code: 1, startedAt: "2026-12-12T10:00:00.000Z", finishedAt: "2026-12-12T10:30:00.000Z",
  inboxCount: 8, ...over,
});

describe("試作 B: status.json に項目を足す", () => {
  it("crashed にまとめられていた場合を report_state で分ける", () => {
    assert.equal(reportState(run()), "missing");
    assert.equal(reportState(run(), true), "broken");
    assert.equal(reportState(run({ report: { completed: 0, failed: 0, gave_up: 0, inbox_count: 8, crashed: true } })), "crashed");
    assert.equal(reportState(run({ phase: "fill", code: 3 })), "not_applicable");
  });

  it("B1（版2）と B2（版1のまま）で同じ項目を足す", () => {
    const { status } = finishRun(run({ phase: "fill", code: 3 }), "~/logs/x.log", 3);
    const v2 = toStatusV2(status, run({ phase: "fill", code: 3 }));
    const v1p = toStatusV1Plus(status, run({ phase: "fill", code: 3 }));
    assert.equal(status.reason, "crashed");
    for (const s of [v2, v1p]) {
      assert.equal(s.last_phase, "fill");
      assert.equal(s.last_exit_code, 3);
      assert.equal(s.last_report_state, "not_applicable");
    }
    assert.equal(v2.schema_version, 2);
    assert.equal(v1p.schema_version, 1);
  });

  it("B1 は版1の読み手に前回なしと読まれ、同じ停止でも通知がもう一度出る", () => {
    const first = finishRun(run(), "~/logs/x.log", 3);
    assert.ok(first.notification);
    // 版1の読み手（readStatus）は版2を捨てるので、次の回の previous は undefined になる。
    const afterV2 = finishRun(run(), "~/logs/x.log", 3, undefined);
    assert.ok(afterV2.notification);
    assert.notEqual(afterV2.status.incident_id, first.status.incident_id);
    // B2 は版1のまま読めるので、同じ停止は通知しない。
    const afterV1Plus = finishRun(run(), "~/logs/x.log", 3, toStatusV1Plus(first.status, run()));
    assert.equal(afterV1Plus.notification, undefined);
    assert.equal(afterV1Plus.status.incident_id, first.status.incident_id);
  });

  it("足した項目に自由文が入らない（終了コードは範囲外なら null）", () => {
    const { status } = finishRun(run({ code: 999 }), "~/logs/x.log", 3);
    assert.equal(toStatusV1Plus(status, run({ code: 999 })).last_exit_code, null);
  });
});

const feed = (lines: string[]): RunSummary[] => {
  const runs: RunSummary[] = [];
  let current: RunSummary | null = null;
  for (const line of lines) {
    const r = consumeLine(line, current);
    if (r.startedNew && current) runs.push(current);
    current = r.run;
  }
  if (current) runs.push(current);
  return runs;
};

const S = (t: string) => `[2026-12-12 10:00:00] ${t}`;
const N = (t: string) => `[2026-12-12T01:00:00.000Z] ${t}`;

describe("試作 C: ログから実例を数える", () => {
  it("段階・終了コード・見送り理由を読む", () => {
    const runs = feed([
      S("=== 定期実行チェックを開始します (PID: 1) ==="),
      S("定期実行の判断を実行します (npm run scheduled-decide)"),
      S("スキップ: Notebook 利用枠が止める値に達しています (終了コード 11: EXIT_QUOTA)"),
      S("=== 定期実行チェックを完了しました ==="),
      S("=== 定期実行チェックを開始します (PID: 2) ==="),
      S("定期実行の判断を実行します (npm run scheduled-decide)"),
      S("パイプラインを開始します: npm start -- --headless --exit-on-quota"),
      N(`ERROR 失敗: ${FAKE_TITLE}`),
      N(`WARN PDFファイルが見つかりません: ${FAKE_PATH}`),
      N(`ERROR ${FAKE_PATH} something odd`),
      S("パイプラインが終了しました (終了コード: 2)"),
      S("=== 定期実行チェックを完了しました ==="),
      S("=== 定期実行チェックを開始します (PID: 3) ==="),
      S("定期実行の判断を実行します (npm run scheduled-decide)"),
      S("パイプラインを開始します: npm start -- --headless --exit-on-quota"),
    ]);
    assert.deepEqual(runs.map(estimateV1Reason), ["quota", "crashed", "not_running"]);
    assert.deepEqual(runs[1].categories, { paper_failed: 1, pdf_missing: 1, unclassified_error: 1 });
  });

  it("完了の行なしで exit する経路と、古いログイン待ちの文面も回の終わりとして読む", () => {
    const runs = feed([
      S("=== 定期実行チェックを開始します (PID: 1) ==="),
      S("定期実行の判断を実行します (npm run scheduled-decide)"),
      S("スキップ: 判断処理で予期せぬ終了コード (1) が返されました。安全のため動かしません"),
      S("=== 定期実行チェックを開始します (PID: 2) ==="),
      S("inbox の未処理論文が不足しているため、npm run fill-inbox で補充します"),
      S("fill-inbox の実行が完了しました (終了コード: 17)"),
      S("inbox が空で補充もできなかったため、パイプラインの実行を見送ります (終了コード: 17)"),
      S("=== 定期実行チェックを開始します (PID: 3) ==="),
      S("パイプラインを開始します: npm start -- --headless --exit-on-quota"),
      S("注意: ログインまたは追加確認が必要です (終了コード: 15)。主人が画面付きモード等で対応してください"),
      S("=== 定期実行チェックを開始します (PID: 4) ==="),
      S("パイプラインを開始します: npm start -- --headless --exit-on-quota"),
      S("SIGTERM を受信しました。安全に終了します"),
    ]);
    assert.deepEqual(runs.map(estimateV1Reason), ["crashed", "fill_permission", "login_required", "interrupted"]);
  });

  it("出力は数だけで、行の中身を含まない", () => {
    const summary = summarizeRuns(feed([
      S("=== 定期実行チェックを開始します (PID: 2) ==="),
      S("パイプラインを開始します: npm start -- --headless --exit-on-quota"),
      N(`ERROR 失敗: ${FAKE_TITLE}`),
      N(`ERROR Edu Share が ${FAKE_PATH} を拒否`),
      S("パイプラインが終了しました (終了コード: 2)"),
      S("=== 定期実行チェックを完了しました ==="),
    ]));
    const text = JSON.stringify(summary);
    assert.ok(!text.includes(FAKE_TITLE) && !text.includes(FAKE_PATH) && !text.includes("example"));
    assert.equal(summary.crashedByPhaseAndExit["pipeline:2"], 1);
  });

  it("終了コード 0・1・16 の回は run-result.json がないと版1の reason が決まらない", () => {
    const r = { ...newRun(), phase: "pipeline" as const, exitCode: 1, finished: true };
    assert.equal(estimateV1Reason(r), "report_needed");
  });
});
