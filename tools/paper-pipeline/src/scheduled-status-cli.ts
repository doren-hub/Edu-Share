import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { notify, type NotifyOptions } from "./notify.ts";
import { parseServiceStop, sanitizeFailureText, type RunFailure, type RunReport } from "./run-report.ts";
import {
  applyNotificationResult,
  checkStaleness,
  DEFAULT_REPEAT_NOTIFY_MS,
  finishRun,
  publicLogPath,
  writeStatusAtomically,
  type ActiveRunLock,
  type NotifyResult,
  type ScheduledStatus,
  type StatusNotification,
} from "./scheduled-status.ts";

export { notify, type NotifyOptions };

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

function readFailures(value: unknown): RunFailure[] | undefined {
  if (!Array.isArray(value)) return;
  const failures: RunFailure[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const stage = typeof rec.stage === "string" ? sanitizeFailureText(rec.stage) : "";
    const kind = typeof rec.kind === "string" ? sanitizeFailureText(rec.kind) : "";
    if (stage && kind) failures.push({ stage, kind });
  }
  return failures.length > 0 ? failures : undefined;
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
    failures: readFailures(value.failures),
    stop: parseServiceStop(value.stop),
    crashed: value.crashed === true ? true : undefined,
  };
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f-]{36}$/.test(value);
}

function isNotification(value: unknown): value is StatusNotification {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as StatusNotification;
  return typeof rec.title === "string" &&
    typeof rec.body === "string" &&
    (rec.kind === undefined || rec.kind === "stop" || rec.kind === "recovery");
}

export function readStatus(path: string): ScheduledStatus | undefined {
  const value = readObject(path);
  if (
    value?.schema_version !== 1 || !isTimestamp(value.generated_at) ||
    !(value.last_run_started_at === null || isTimestamp(value.last_run_started_at)) ||
    !(value.last_run_finished_at === null || isTimestamp(value.last_run_finished_at)) ||
    ![value.completed, value.failed, value.gave_up, value.inbox_count, value.consecutive_no_progress].every(isCount) ||
    !(value.incident_id === null && value.since === null ||
      isUuid(value.incident_id) && isTimestamp(value.since)) ||
    !(value.notified_incident_id === undefined || value.notified_incident_id === null || isUuid(value.notified_incident_id)) ||
    !(value.notified_at === undefined || value.notified_at === null || isTimestamp(value.notified_at)) ||
    !(value.notify_error === undefined || value.notify_error === null || typeof value.notify_error === "string") ||
    !(value.pending_notification === undefined || value.pending_notification === null || isNotification(value.pending_notification))
  ) return;
  return {
    ...(value as unknown as ScheduledStatus),
    notified_incident_id: (value.notified_incident_id as string | null | undefined) ?? null,
    notified_at: (value.notified_at as string | null | undefined) ?? null,
    notify_error: (value.notify_error as string | null | undefined) ?? null,
    pending_notification: (value.pending_notification as StatusNotification | null | undefined) ?? null,
  };
}

export function inspectActiveLock(
  lockDir?: string,
  isAlive: (pid: number) => boolean = defaultIsProcessAlive,
): ActiveRunLock | undefined {
  if (!lockDir) return;
  const pidPath = join(lockDir, "pid");
  let raw: string;
  try {
    raw = readFileSync(pidPath, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!/^[1-9]\d*$/.test(raw)) return;
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || !isAlive(pid)) return;
  try {
    const stats = statSync(pidPath);
    return { startedAt: new Date(stats.mtimeMs).toISOString() };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    return false;
  }
}

function positiveInteger(raw: string | undefined, fallback: number): number {
  const number = Number(raw);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

export interface RunStatusCliOptions {
  now?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  notifyFn?: (notification: StatusNotification) => Promise<NotifyResult> | NotifyResult;
  isProcessAlive?: (pid: number) => boolean;
}

const sleepArray = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms: number): void {
  Atomics.wait(sleepArray, 0, 0, ms);
}

function withStatusLock<T>(statusPath: string, fn: () => T): T {
  mkdirSync(dirname(statusPath), { recursive: true, mode: 0o700 });
  const lockDir = `${statusPath}.lock`;
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const stats = statSync(lockDir);
        if (Date.now() - stats.mtimeMs > 30_000) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for status lock: ${lockDir}`);
      }
      sleepMs(10);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

export async function runStatusCli(argv: string[], options: RunStatusCliOptions = {}): Promise<void> {
  const [mode, logFile, phaseOrLockDir, code, startedAt, count, reportPath] = argv;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const configured = env.PAPER_PIPELINE_STATUS_PATH?.trim();
  const statusPath = configured
    ? resolve(configured.startsWith("~/") ? join(home, configured.slice(2)) : configured)
    : join(home, ".local/share/paper-pipeline/status.json");
  const now = options.now ?? new Date().toISOString();
  const logPath = publicLogPath(logFile, home);
  const lockDir = mode === "watchdog" ? phaseOrLockDir : undefined;
  const repeatNotifyMs = positiveInteger(env.PAPER_PIPELINE_REPEAT_NOTIFY_SECONDS, DEFAULT_REPEAT_NOTIFY_MS / 1000) * 1000;

  const prepared = withStatusLock(statusPath, () => {
    const previous = readStatus(statusPath);
    const activeLock = mode === "watchdog" ? inspectActiveLock(lockDir, options.isProcessAlive) : undefined;
    const outcome = mode === "watchdog"
      ? checkStaleness(
          now,
          positiveInteger(env.PAPER_PIPELINE_STATUS_MAX_AGE_SECONDS, 7200) * 1000,
          logPath,
          previous,
          activeLock,
          positiveInteger(env.PAPER_PIPELINE_MAX_RUN_SECONDS, 10800) * 1000,
          repeatNotifyMs,
        )
      : finishRun({
          phase: phaseOrLockDir as Parameters<typeof finishRun>[0]["phase"],
          code: Number(code),
          startedAt,
          finishedAt: now,
          inboxCount: positiveInteger(count, 0),
          report: phaseOrLockDir === "pipeline" ? readReport(reportPath) : undefined,
        }, logPath, positiveInteger(env.PAPER_PIPELINE_NO_PROGRESS_RUNS, 3), previous, repeatNotifyMs);
    if (!outcome) return;
    if (!outcome.notification) {
      writeStatusAtomically(statusPath, outcome.status);
      return;
    }
    return { previous, outcome };
  });

  if (!prepared) return;
  const notifyFn = options.notifyFn ?? ((n: StatusNotification) => notify(n, {
    env,
    notificationsEnv: env.PAPER_PIPELINE_NOTIFICATIONS,
  }));
  const delivery = await notifyFn(prepared.outcome.notification!);
  const finalStatus = applyNotificationResult(prepared.outcome.status, delivery, now, prepared.outcome.notification);

  withStatusLock(statusPath, () => {
    if (mode === "watchdog") {
      const current = readStatus(statusPath);
      if (current?.generated_at !== prepared.previous?.generated_at) return;
      if (finalStatus.reason === "run_too_long" && !inspectActiveLock(lockDir, options.isProcessAlive)) return;
    }
    writeStatusAtomically(statusPath, finalStatus);
  });
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  try {
    await runStatusCli(process.argv.slice(2));
  } catch {
    console.error("定期実行の状態ファイルを更新できませんでした");
    process.exitCode = 1;
  }
}
