import { writeFileSync } from "node:fs";

export type LoginService = "SciSpace" | "NotebookLM" | "EduShare" | "Google";
export type ServiceStop =
  | { reason: "login_required"; service: LoginService | null }
  | { reason: "scispace_folder_unavailable" | "edushare_unreachable"; service: null }
  | { reason: "repeated_failure"; service: null; stage: string; kind: string; count: number; failureDir?: string };

export const EXIT_SCISPACE_FOLDER_UNAVAILABLE = 18;
export const EXIT_EDUSHARE_UNREACHABLE = 19;
export const EXIT_REPEATED_FAILURE = 20;

export class ServiceUnavailableError extends Error {
  constructor(readonly reason: Exclude<ServiceStop["reason"], "login_required" | "repeated_failure">, message: string) {
    super(message);
    this.name = "ServiceUnavailableError";
  }
}

export function sanitizeFailureText(value: string): string {
  const firstLine = value.split(/\r?\n/, 1)[0] ?? "";
  const cleaned = firstLine
    .replace(/\b(?:https?|wss?|file):\/\/[^\s)\]}'"<>]+/gi, "")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "")
    .replace(/\bBearer\s+\S+/gi, "")
    .replace(/\b(?:password|passwd|token|secret|api[_-]?key|authorization|cookie)\s*[:=]\s*\S+/gi, "")
    .replace(/\b[^\s/\\()]+\.pdf\b/gi, "")
    .replace(/[（(]\s*[)）]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 80);
}

export function classifyFailureKind(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const firstLine = (raw.split(/\r?\n/, 1)[0] ?? "").trim();

  const pwTimeout = firstLine.match(/^([a-z][a-zA-Z0-9_]*\.[a-zA-Z0-9_]+):\s*Timeout\b/i);
  if (pwTimeout) return `timeout:${pwTimeout[1]}`;
  if (name === "TimeoutError" || /\bTimeout\s+\d+ms\s+exceeded\b/i.test(firstLine)) {
    return "timeout";
  }
  if (name === "TargetClosedError" || /Target page, context or browser has been closed/i.test(firstLine)) {
    return "target_closed";
  }
  const netErr = firstLine.match(/\b(net::ERR_[A-Z0-9_]+)\b/);
  if (netErr) return netErr[1];

  const sanitized = sanitizeFailureText(firstLine);
  if (sanitized) return sanitized;
  if (name) return sanitizeFailureText(name) || "unknown";
  return "unknown";
}

export function parseServiceStop(value: unknown): ServiceStop | undefined {
  if (!value || typeof value !== "object" || !("reason" in value)) return;
  if (value.reason === "scispace_folder_unavailable" || value.reason === "edushare_unreachable") {
    return { reason: value.reason, service: null };
  }
  if (value.reason === "login_required" && "service" in value) {
    const service = value.service;
    if (service === "SciSpace" || service === "NotebookLM" || service === "EduShare" || service === "Google" || service === null) {
      return { reason: value.reason, service };
    }
  }
  if (value.reason === "repeated_failure") {
    const rec = value as Record<string, unknown>;
    const stage = typeof rec.stage === "string" ? sanitizeFailureText(rec.stage) : "";
    const kind = typeof rec.kind === "string" ? sanitizeFailureText(rec.kind) : "";
    const count = typeof rec.count === "number" && Number.isSafeInteger(rec.count) && rec.count > 0 ? rec.count : 0;
    const failureDir = typeof rec.failureDir === "string" && rec.failureDir.trim() ? rec.failureDir.trim() : undefined;
    if (stage && kind && count > 0) {
      return failureDir
        ? { reason: "repeated_failure", service: null, stage, kind, count, failureDir }
        : { reason: "repeated_failure", service: null, stage, kind, count };
    }
  }
}

export interface RunFailure {
  stage: string;
  kind: string;
}

export interface RunReport {
  completed: number;
  failed: number;
  gave_up: number;
  inbox_count: number;
  given_up_count?: number;
  failures?: RunFailure[];
  stop?: ServiceStop;
  crashed?: true;
}

export function addRunFailure(report: RunReport, stage: string, kind: string): void {
  const safeStage = sanitizeFailureText(stage) || "unknown";
  const safeKind = sanitizeFailureText(kind) || "unknown";
  report.failures ??= [];
  report.failures.push({ stage: safeStage, kind: safeKind });
}

export function writeRunReport(report: RunReport): void {
  const path = process.env.PAPER_PIPELINE_RUN_REPORT_PATH;
  if (!path) return;
  try {
    const sanitized: RunReport = report.failures
      ? {
          ...report,
          failures: report.failures.map((f) => ({
            stage: sanitizeFailureText(f.stage) || "unknown",
            kind: sanitizeFailureText(f.kind) || "unknown",
          })),
        }
      : report;
    writeFileSync(path, JSON.stringify(sanitized), { mode: 0o600 });
  } catch {
    console.error("定期実行用の集計を書き込めませんでした");
  }
}

/** 同じ論文が補修と本処理の両方で失敗しても、結果表示の「失敗」には 1 回だけ入れる */
export function pushUniqueFailed(failed: string[], names: readonly string[]): void {
  for (const name of names) {
    if (!failed.includes(name)) failed.push(name);
  }
}
