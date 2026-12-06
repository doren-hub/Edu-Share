import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseServiceStop, type RunReport } from "./run-report.ts";
import { checkStaleness, finishRun, publicLogPath, writeStatusAtomically, type ScheduledStatus, type StatusNotification } from "./scheduled-status.ts";

function readObject(path: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readReport(path: string): RunReport | undefined {
  const value = readObject(path);
  if (!value) return;
  const { completed, failed, gave_up, inbox_count } = value;
  if (![completed, failed, gave_up, inbox_count].every(isCount)) return;
  return {
    completed: completed as number,
    failed: failed as number,
    gave_up: gave_up as number,
    inbox_count: inbox_count as number,
    given_up_count: isCount(value.given_up_count) ? value.given_up_count : undefined,
    stop: parseServiceStop(value.stop),
    crashed: value.crashed === true ? true : undefined,
  };
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function readStatus(path: string): ScheduledStatus | undefined {
  const value = readObject(path);
  if (
    value?.schema_version !== 1 || !isTimestamp(value.generated_at) ||
    !(value.last_run_started_at === null || isTimestamp(value.last_run_started_at)) ||
    !(value.last_run_finished_at === null || isTimestamp(value.last_run_finished_at)) ||
    ![value.completed, value.failed, value.gave_up, value.inbox_count, value.consecutive_no_progress].every(isCount) ||
    !(value.incident_id === null && value.since === null ||
      typeof value.incident_id === "string" && /^[0-9a-f-]{36}$/.test(value.incident_id) && isTimestamp(value.since))
  ) return;
  return value as unknown as ScheduledStatus;
}

const notificationScript = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run`;

function notify({ title, body }: StatusNotification): void {
  const delivered = process.platform === "darwin" && process.env.PAPER_PIPELINE_NOTIFICATIONS !== "off" &&
    spawnSync("/usr/bin/osascript", ["-e", notificationScript, title, body], {
      stdio: "ignore",
      timeout: 5_000,
    }).status === 0;
  if (!delivered) console.warn(`macOS 通知を送信できませんでした: ${title} / ${body}`);
}

function positiveInteger(raw: string | undefined, fallback: number): number {
  const number = Number(raw);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function main(): void {
  const [mode, logFile, phase, code, startedAt, count, reportPath] = process.argv.slice(2);
  const home = homedir();
  const configured = process.env.PAPER_PIPELINE_STATUS_PATH?.trim();
  const statusPath = configured
    ? resolve(configured.startsWith("~/") ? join(home, configured.slice(2)) : configured)
    : join(home, ".local/share/paper-pipeline/status.json");
  const previous = readStatus(statusPath);
  const now = new Date().toISOString();
  const logPath = publicLogPath(logFile, home);
  const outcome = mode === "watchdog"
    ? checkStaleness(now, positiveInteger(process.env.PAPER_PIPELINE_STATUS_MAX_AGE_SECONDS, 7200) * 1000, logPath, previous)
    : finishRun({
        phase: phase as Parameters<typeof finishRun>[0]["phase"],
        code: Number(code),
        startedAt,
        finishedAt: now,
        inboxCount: positiveInteger(count, 0),
        report: phase === "pipeline" ? readReport(reportPath) : undefined,
      }, logPath, positiveInteger(process.env.PAPER_PIPELINE_NO_PROGRESS_RUNS, 3), previous);
  if (!outcome) return;
  writeStatusAtomically(statusPath, outcome.status);
  if (outcome.notification) notify(outcome.notification);
}

try {
  main();
} catch {
  console.error("定期実行の状態ファイルを更新できませんでした");
  process.exitCode = 1;
}
