// 試作 A（マージしない）: 直近 N 回分の機械向けの要約を、status.json とは別のファイル（runs.jsonl）に出す。
// 1 行 1 回。項目は列挙値・整数・時刻だけで、論文名・パス・URL・アカウント名を入れる余地を型で持たない。
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LoginService } from "../run-report.ts";

export const RUN_RECORD_SCHEMA_VERSION = 1;
export const RUN_RECORD_MAX_RUNS = 48; // 1 時間ごとなら約 2 日分
export const RUN_RECORD_MAX_BYTES = 64 * 1024;

export type RunPhase = "decision" | "fill" | "pipeline" | "dry_run";
export type RunResult = "ok" | "idle" | "skipped" | "stopped";
/** run-result.json の状態。reason が crashed にまとめている場合を分ける。 */
export type ReportState = "ok" | "missing" | "broken" | "crashed" | "not_applicable";

export interface RunRecord {
  schema_version: 1;
  started_at: string;
  finished_at: string;
  phase: RunPhase;
  exit_code: number;
  result: RunResult;
  reason: string; // scheduled-status.ts の Reason。読み手は列挙で検査する
  report_state: ReportState;
  service: LoginService | null;
  completed: number;
  failed: number;
  gave_up: number;
  inbox_count: number;
  given_up_count: number | null;
  incident_id: string | null;
}

const PHASES: readonly RunPhase[] = ["decision", "fill", "pipeline", "dry_run"];
const RESULTS: readonly RunResult[] = ["ok", "idle", "skipped", "stopped"];
const REPORT_STATES: readonly ReportState[] = ["ok", "missing", "broken", "crashed", "not_applicable"];
const SERVICES: readonly (LoginService | null)[] = ["SciSpace", "NotebookLM", "EduShare", "Google", null];
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REASON = /^[a-z_]{1,40}$/;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** 1 行を検査し、許可した項目だけで組み直す。合わない行は捨てる。 */
export function parseRunRecord(line: string): RunRecord | undefined {
  let v: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    v = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  if (
    v.schema_version !== 1 || typeof v.started_at !== "string" || !TIMESTAMP.test(v.started_at) ||
    typeof v.finished_at !== "string" || !TIMESTAMP.test(v.finished_at) ||
    !PHASES.includes(v.phase as RunPhase) || !Number.isSafeInteger(v.exit_code) ||
    (v.exit_code as number) < 0 || (v.exit_code as number) > 255 ||
    !RESULTS.includes(v.result as RunResult) || typeof v.reason !== "string" || !REASON.test(v.reason) ||
    !REPORT_STATES.includes(v.report_state as ReportState) ||
    !SERVICES.includes(v.service as LoginService | null) ||
    ![v.completed, v.failed, v.gave_up, v.inbox_count].every(isCount) ||
    !(v.given_up_count === null || isCount(v.given_up_count)) ||
    !(v.incident_id === null || (typeof v.incident_id === "string" && UUID.test(v.incident_id)))
  ) return;
  return {
    schema_version: 1,
    started_at: v.started_at, finished_at: v.finished_at,
    phase: v.phase as RunPhase, exit_code: v.exit_code as number,
    result: v.result as RunResult, reason: v.reason, report_state: v.report_state as ReportState, service: v.service as LoginService | null,
    completed: v.completed as number, failed: v.failed as number, gave_up: v.gave_up as number,
    inbox_count: v.inbox_count as number, given_up_count: v.given_up_count as number | null,
    incident_id: v.incident_id as string | null,
  };
}

export function readRunRecords(path: string): RunRecord[] {
  let text: string;
  try {
    const buffer = readFileSync(path);
    if (buffer.length > RUN_RECORD_MAX_BYTES * 2) return []; // 壊れた大きいファイルは読まずに作り直す
    text = buffer.toString("utf8");
  } catch {
    return [];
  }
  return text.split("\n").map(parseRunRecord).filter((r): r is RunRecord => r !== undefined);
}

/** 直近 maxRuns 回だけを残して、一時ファイルから置き換える。 */
export function appendRunRecord(path: string, record: RunRecord, maxRuns = RUN_RECORD_MAX_RUNS): RunRecord[] {
  const checked = parseRunRecord(JSON.stringify(record));
  if (!checked) throw new Error("実行記録の形が正しくありません");
  let records = [...readRunRecords(path), checked].slice(-maxRuns);
  let body = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  while (Buffer.byteLength(body) > RUN_RECORD_MAX_BYTES && records.length > 1) {
    records = records.slice(1);
    body = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  }
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporaryDir = mkdtempSync(join(dir, ".paper-pipeline-runs-"));
  try {
    const temporaryPath = join(temporaryDir, "runs.jsonl");
    writeFileSync(temporaryPath, body, { mode: 0o600 });
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryDir, { recursive: true, force: true });
  }
  return records;
}
