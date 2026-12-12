import { writeFileSync } from "node:fs";

export type LoginService = "SciSpace" | "NotebookLM" | "EduShare" | "Google";
export type ServiceStop =
  | { reason: "login_required"; service: LoginService | null }
  | { reason: "scispace_folder_unavailable" | "edushare_unreachable"; service: null };

export const EXIT_SCISPACE_FOLDER_UNAVAILABLE = 18;
export const EXIT_EDUSHARE_UNREACHABLE = 19;

export class ServiceUnavailableError extends Error {
  constructor(readonly reason: Exclude<ServiceStop["reason"], "login_required">, message: string) {
    super(message);
    this.name = "ServiceUnavailableError";
  }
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
}

export interface RunReport {
  completed: number;
  failed: number;
  gave_up: number;
  inbox_count: number;
  given_up_count?: number;
  stop?: ServiceStop;
  crashed?: true;
}

export function writeRunReport(report: RunReport): void {
  const path = process.env.PAPER_PIPELINE_RUN_REPORT_PATH;
  if (!path) return;
  try {
    writeFileSync(path, JSON.stringify(report), { mode: 0o600 });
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
