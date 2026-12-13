// 試作 C（マージしない）: 新しい出力を作らず、既存の定期実行ログから「status.json（版1）だけでは切り分けられなかった回」を手元で数える。
// 読むのは scheduled-run.sh 自身が書く固定の行（下の許可リスト）と、パイプラインの ERROR/WARN 行の書き出しの固定語だけ。
// 行の中身（論文名・パス・URL・アカウント名）は保持も出力もしない。出力は集計の数だけ。AI に生のログは読ませない。
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

export type Phase = "lock" | "decision" | "fill" | "pipeline" | "dry_run";

export interface RunSummary {
  phase: Phase;
  exitCode: number | null; // ログから分かった終了コード。分からなければ null
  decisionSkip: string | null; // 判断の見送り理由（固定語）
  signal: boolean; // シグナルを受けて終わった
  categories: Record<string, number>;
  finished: boolean;
}

/**
 * scheduled-run.sh の固定の行（前方一致）→ 意味。
 * 判断の見送り・inbox が空・ログイン待ちは、完了の行を書かずに exit する（状態ファイルは trap で書かれる）ので、そこで回を終える。
 */
const end = (r: RunSummary) => { r.finished = true; };
const SCRIPT_LINES: [RegExp, (run: RunSummary, m: RegExpMatchArray) => void][] = [
  [/^スキップ: (他の定期実行プロセスがロック|別の定期実行スクリプトが動作中|ロック競合)/, (r) => { r.phase = "lock"; end(r); }],
  [/^定期実行の判断を実行します/, (r) => { r.phase = "decision"; }],
  [/^スキップ: すでにパイプライン/, (r) => { r.decisionSkip = "already_running"; r.exitCode = 10; end(r); }],
  [/^スキップ: Notebook 利用枠/, (r) => { r.decisionSkip = "quota"; r.exitCode = 11; end(r); }],
  [/^スキップ: Notebook 利用量を読めません/, (r) => { r.decisionSkip = "quota_unavailable"; r.exitCode = 12; end(r); }],
  [/^スキップ: inbox ディレクトリ/, (r) => { r.decisionSkip = "inbox_error"; r.exitCode = 13; end(r); }],
  [/^スキップ: プロセス一覧/, (r) => { r.decisionSkip = "process_check_error"; r.exitCode = 14; end(r); }],
  [/^スキップ: 判断処理で予期せぬ終了コード \((\d+)\)/, (r, m) => { r.decisionSkip = "unexpected"; r.exitCode = Number(m[1]); end(r); }],
  [/^inbox の未処理論文が不足しているため/, (r) => { r.phase = "fill"; }],
  [/^\[dry-run\] npm start/, (r) => { r.phase = "dry_run"; r.exitCode = 0; }],
  [/^fill-inbox の実行が完了しました \(終了コード: (\d+)\)/, (r, m) => { r.exitCode = Number(m[1]); }],
  [/^inbox が空で補充もできなかったため.*\(終了コード: (\d+)\)/, (r, m) => { r.exitCode = Number(m[1]); end(r); }],
  [/^パイプラインを開始します/, (r) => { r.phase = "pipeline"; r.exitCode = null; }],
  // 古い版は「…が必要です (終了コード: 15)」と書いていた。
  [/^注意: ログインまたは追加確認が(完了しませんでした|必要です) \(終了コード: (\d+)\)/, (r, m) => { r.exitCode = Number(m[2]); end(r); }],
  [/^生成待ちタイムアウトのため一時終了しました \(終了コード: 16\)/, (r) => { r.exitCode = 16; }],
  [/^パイプラインが終了しました \(終了コード: (\d+)\)/, (r, m) => { r.exitCode = Number(m[1]); }],
  [/^\S+ を受信しました。安全に終了します/, (r) => { r.signal = true; end(r); }],
  [/^=== 定期実行チェックを完了しました ===/, (r) => { r.finished = true; }],
];

/** パイプラインの ERROR/WARN 行の書き出しの固定語（ログに多く出るもの）。合わない行は unclassified として数だけ数える。 */
const CATEGORIES: [string, RegExp][] = [
  ["pdf_missing", /^WARN PDFファイルが見つかりません/],
  ["industry_unknown", /^WARN 業界を自動判定できません/],
  ["studio_kickoff_failed", /^(WARN|ERROR) nlm-[a-z]+ の開始に/],
  ["video_mp4_pending", /^WARN 解説動画(はあるが|の) MP4/],
  ["studio_card_pending", /^WARN Studio/],
  ["scispace", /^(WARN|ERROR) SciSpace/],
  ["edushare", /^(WARN|ERROR) Edu Share/],
  ["fill_source_unreadable", /^ERROR 補充元ディレクトリ/],
  ["orchestrator_service", /^(WARN|ERROR) オーケストレータ: サービス/],
  ["orchestrator_other", /^(WARN|ERROR) オーケストレータ/],
  ["command_failed", /^ERROR Command failed/],
  ["paper_failed", /^ERROR 失敗:/],
];

export function newRun(): RunSummary {
  return { phase: "decision", exitCode: null, decisionSkip: null, signal: false, categories: {}, finished: false };
}

const SCRIPT_TS = /^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\] /;
const NODE_TS = /^\[\d{4}-\d\d-\d\dT[\d:.]+Z\] /;

/** 1 行を読み、走っている回を更新する。回の始まりなら新しい回を返す。 */
export function consumeLine(line: string, current: RunSummary | null): { run: RunSummary | null; startedNew: boolean } {
  const script = SCRIPT_TS.exec(line);
  if (script) {
    const body = line.slice(script[0].length);
    if (body.startsWith("=== 定期実行チェックを開始します")) return { run: newRun(), startedNew: true };
    if (current) for (const [pattern, apply] of SCRIPT_LINES) {
      const m = body.match(pattern);
      if (m) { apply(current, m); break; }
    }
    return { run: current, startedNew: false };
  }
  const node = NODE_TS.exec(line);
  if (node && current) {
    const body = line.slice(node[0].length);
    const level = /^(ERROR|WARN) /.exec(body);
    if (level) {
      const hit = CATEGORIES.find(([, pattern]) => pattern.test(body));
      const name = hit ? hit[0] : `unclassified_${level[1].toLowerCase()}`;
      current.categories[name] = (current.categories[name] ?? 0) + 1;
    }
  }
  return { run: current, startedNew: false };
}

/**
 * その回について、版1の status.json が出した reason を、ログから分かる範囲で見積もる（scheduled-status.ts の classifyRun に合わせる）。
 * run-result.json は回ごとに上書きされ過去の分が残らないため、終了コード 0・1・16 の回は「report_needed」になる。
 */
export function estimateV1Reason(run: RunSummary): string {
  if (run.phase === "lock") return "no_status_write";
  if (!run.finished) return "not_running";
  if (run.signal) return "interrupted";
  const code = run.exitCode;
  if (code !== null && [130, 137, 143].includes(code)) return "interrupted";
  if (run.phase === "decision") {
    const skip: Record<string, string> = {
      already_running: "already_running", quota: "quota", quota_unavailable: "quota_unavailable",
      inbox_error: "inbox_error", process_check_error: "process_check_error",
    };
    return (run.decisionSkip && skip[run.decisionSkip]) || "crashed";
  }
  if (run.phase === "fill") return code === 17 ? "fill_permission" : "crashed";
  if (run.phase === "dry_run") return "dry_run";
  if (code === 15) return "login_required";
  if (code === 18) return "scispace_folder_unavailable";
  if (code === 19) return "edushare_unreachable";
  if (code === 11) return "quota";
  if (code === null || ![0, 1, 16].includes(code)) return "crashed";
  return "report_needed";
}

export interface Summary {
  runs: number;
  unfinished: number;
  v1ReasonEstimate: Record<string, number>;
  crashedByPhaseAndExit: Record<string, number>;
  crashedWithCategories: Record<string, number>;
  crashedWithoutAnyCategory: number;
  pipelineRuns: number;
  pipelineExitCodes: Record<string, number>;
  categoryRunsInPipeline: Record<string, number>;
}

export function summarizeRuns(runs: RunSummary[]): Summary {
  const inc = (o: Record<string, number>, k: string) => { o[k] = (o[k] ?? 0) + 1; };
  const s: Summary = {
    runs: runs.length, unfinished: 0, v1ReasonEstimate: {}, crashedByPhaseAndExit: {}, crashedWithCategories: {},
    crashedWithoutAnyCategory: 0, pipelineRuns: 0, pipelineExitCodes: {}, categoryRunsInPipeline: {},
  };
  for (const r of runs) {
    const reason = estimateV1Reason(r);
    inc(s.v1ReasonEstimate, reason);
    if (!r.finished) s.unfinished++;
    if (reason === "crashed") {
      inc(s.crashedByPhaseAndExit, `${r.phase}:${r.exitCode ?? "unknown"}`);
      const names = Object.keys(r.categories);
      if (names.length === 0) s.crashedWithoutAnyCategory++;
      for (const name of names) inc(s.crashedWithCategories, name);
    }
    if (r.phase === "pipeline" && r.finished) {
      s.pipelineRuns++;
      inc(s.pipelineExitCodes, String(r.exitCode ?? "unknown"));
      for (const name of Object.keys(r.categories)) inc(s.categoryRunsInPipeline, name);
    }
  }
  return s;
}

export async function summarizeLog(path: string): Promise<Summary> {
  const runs: RunSummary[] = [];
  let current: RunSummary | null = null;
  const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    const { run, startedNew } = consumeLine(line, current);
    if (startedNew && current) runs.push(current);
    current = run;
  }
  if (current) runs.push(current);
  return summarizeRuns(runs);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const path = process.argv[2];
  if (!path) {
    console.error("使い方: node --import tsx src/run-record-trial/c-collect-cases.ts <scheduled-run.log>");
    process.exit(1);
  }
  summarizeLog(path).then((s) => console.log(JSON.stringify(s, null, 2)));
}
