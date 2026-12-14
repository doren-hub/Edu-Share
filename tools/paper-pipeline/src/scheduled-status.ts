import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { EXIT_LOGIN_REQUIRED } from "./human.ts";
import { EXIT_QUOTA, EXIT_QUOTA_UNAVAILABLE } from "./notebook-quota.ts";
import {
  EXIT_EDUSHARE_UNREACHABLE, EXIT_REPEATED_FAILURE, EXIT_SCISPACE_FOLDER_UNAVAILABLE, type LoginService, type RunReport,
} from "./run-report.ts";
import { EXIT_ALREADY_RUNNING, EXIT_INBOX_ERROR, EXIT_PERMISSION_ERROR, EXIT_PROCESS_CHECK_ERROR } from "./scheduled-run.ts";
import { EXIT_WAITING_TIMEOUT } from "./waiting.ts";

const details = {
  completed: ["論文の処理が完了しました", null],
  inbox_empty: ["処理できる論文がありません", null],
  pending: ["今回は完了した論文がありません", null],
  dry_run: ["実行可否だけを確認しました", null],
  already_running: ["パイプラインまたは専用 Chrome が実行中です", null],
  awaiting_first_run: ["最初の定期実行を待っています", null],
  login_required: ["ログインまたは追加確認が必要です", "Chrome でログインまたは追加確認を完了してください"],
  scispace_folder_unavailable: ["SciSpace のフォルダを開けません", "指定フォルダが存在し、アクセスできることを確認してください"],
  edushare_unreachable: ["Edu Share に接続できません", "Edu Share の稼働状況とネットワークを確認してください"],
  quota: ["NotebookLM の利用枠に達しました", "利用枠のリセット後に実行を確認してください"],
  quota_unavailable: ["NotebookLM の利用量を確認できません", "利用量ボードの稼働状況を確認してください"],
  inbox_error: ["inbox を読み込めません", "inbox の設定とアクセス権を確認してください"],
  process_check_error: ["実行中のプロセスを確認できません", "定期実行のログを確認してください"],
  fill_permission: ["inbox の補充元を読み込めません", "macOS で補充元へのアクセスを許可してください"],
  all_given_up: ["inbox の論文がすべて打ち切り済みです", "打ち切り済みの論文を確認し、再開する場合は --retry-given-up を付けて実行してください"],
  repeated_failure: ["同じ原因の失敗が連続したため停止しました", "最後の失敗記録（/failures/）と定期実行のログを確認してください"],
  no_progress: ["論文の完了がない回が続いています", "定期実行のログを確認してください"],
  crashed: ["定期実行中にエラーが発生しました", "定期実行のログを確認してください"],
  interrupted: ["定期実行が中断されました", "中断の原因を確認し、次回の実行を確認してください"],
  not_running: ["定期実行の状態が更新されていません", "定期実行のジョブとログを確認してください"],
  run_too_long: ["定期実行が上限時間を超えて続いています", "実行中のプロセスと定期実行のログを確認してください"],
} as const;

type Reason = keyof typeof details;
type Result = "ok" | "idle" | "skipped" | "stopped";
type Counts = Pick<RunReport, "completed" | "failed" | "gave_up" | "inbox_count">;
type Outcome = {
  result: Result;
  reason: Reason;
  service?: LoginService | null;
  givenUpCount?: number;
  repeatedFailure?: { stage: string; kind: string; count: number; failureDir?: string };
};

export interface ScheduledStatus extends Counts {
  schema_version: 1;
  generated_at: string;
  last_run_started_at: string | null;
  last_run_finished_at: string | null;
  result: Result;
  reason: Reason;
  service: LoginService | null;
  message: string;
  next_action: string | null;
  consecutive_no_progress: number;
  since: string | null;
  incident_id: string | null;
  notified_incident_id: string | null;
  notified_at: string | null;
  notify_error: string | null;
  pending_notification: StatusNotification | null;
  log_path: string;
}

export interface RunFinish {
  phase: "decision" | "fill" | "pipeline" | "dry_run";
  code: number;
  startedAt: string;
  finishedAt: string;
  inboxCount: number;
  report?: RunReport;
}

export type NotificationKind = "stop" | "recovery";

export type StatusNotification = {
  title: string;
  body: string;
  kind?: NotificationKind;
};

export const DEFAULT_REPEAT_NOTIFY_MS = 21_600_000;

export type NotifyResult =
  | { status: "sent" }
  | { status: "disabled" }
  | { status: "failed"; error: string };

export interface ActiveRunLock {
  startedAt: string;
}

type StatusBase = Omit<
  ScheduledStatus,
  | "result"
  | "reason"
  | "service"
  | "message"
  | "next_action"
  | "incident_id"
  | "since"
  | "notified_incident_id"
  | "notified_at"
  | "notify_error"
  | "pending_notification"
>;

const stopped = (reason: Reason, service?: LoginService | null): Outcome => ({ result: "stopped", reason, service });

function classifyRun(run: RunFinish, streak: number, threshold: number): Outcome {
  const { phase, code, report } = run;
  if ([130, 137, 143].includes(code)) return stopped("interrupted");
  if (phase === "decision") {
    if (code === EXIT_ALREADY_RUNNING) return { result: "skipped", reason: "already_running" };
    if (code === EXIT_QUOTA) return stopped("quota");
    if (code === EXIT_QUOTA_UNAVAILABLE) return stopped("quota_unavailable");
    if (code === EXIT_INBOX_ERROR) return stopped("inbox_error");
    if (code === EXIT_PROCESS_CHECK_ERROR) return stopped("process_check_error");
  }
  if (phase === "fill" && code === EXIT_PERMISSION_ERROR) return stopped("fill_permission");
  if (phase === "dry_run" && code === 0) return { result: "skipped", reason: "dry_run" };
  if (phase !== "pipeline") return stopped("crashed");
  if (code === EXIT_LOGIN_REQUIRED) {
    return stopped("login_required", report?.stop?.reason === "login_required" ? report.stop.service : null);
  }
  if (code === EXIT_SCISPACE_FOLDER_UNAVAILABLE) return stopped("scispace_folder_unavailable");
  if (code === EXIT_EDUSHARE_UNREACHABLE) return stopped("edushare_unreachable");
  if (code === EXIT_REPEATED_FAILURE || report?.stop?.reason === "repeated_failure") {
    const stop = report?.stop?.reason === "repeated_failure" ? report.stop : undefined;
    return {
      result: "stopped",
      reason: "repeated_failure",
      repeatedFailure: stop
        ? { stage: stop.stage, kind: stop.kind, count: stop.count, failureDir: stop.failureDir }
        : undefined,
    };
  }
  if (code === EXIT_QUOTA) return stopped("quota");
  if (!report || report.crashed || ![0, 1, EXIT_WAITING_TIMEOUT].includes(code)) return stopped("crashed");
  if (report.completed > 0) return { result: "ok", reason: "completed" };
  if (code === 1 && report.failed + report.gave_up === 0) return stopped("crashed");
  if (streak >= threshold && report.inbox_count > 0) return stopped("no_progress");
  if (report.inbox_count > 0) return { result: "idle", reason: "pending" };
  if ((report.given_up_count ?? 0) > 0) {
    return { result: "stopped", reason: "all_given_up", givenUpCount: report.given_up_count };
  }
  return { result: "idle", reason: "inbox_empty" };
}

function shouldRepeatNotify(
  now: string,
  previous: ScheduledStatus | undefined,
  repeatNotifyMs: number,
): boolean {
  if (!previous || previous.result !== "stopped" || !previous.incident_id || previous.pending_notification) {
    return false;
  }
  const lastNotifiedAt = previous.notified_at ?? previous.since;
  if (!lastNotifiedAt) return false;
  const elapsed = Date.parse(now) - Date.parse(lastNotifiedAt);
  return Number.isFinite(elapsed) && elapsed >= repeatNotifyMs;
}

function buildRepeatNotification(
  message: string,
  nextAction: string | null,
  since: string | null,
): StatusNotification {
  const lines: string[] = [];
  if (nextAction) lines.push(nextAction);
  if (since) lines.push(`停止開始: ${since}`);
  return {
    title: `【再通知】${message}`,
    body: lines.join("\n"),
    kind: "stop",
  };
}

function applyOutcome(
  base: StatusBase,
  outcome: Outcome,
  previous?: ScheduledStatus,
  incidentStart = base.generated_at,
  repeatNotifyMs = DEFAULT_REPEAT_NOTIFY_MS,
): { status: ScheduledStatus; notification?: StatusNotification } {
  const { result, reason, service = null } = outcome;
  let [message, nextAction]: [string, string | null] = [...details[reason]];
  if (reason === "login_required" && service) {
    const displayName = service === "EduShare" ? "Edu Share" : service;
    message = `${displayName} のログインまたは追加確認が必要です`;
    nextAction = `次回の定期実行で開く pipeline 専用の Chrome で ${displayName} にログインまたは追加確認を完了してください（ふだんの Chrome では効きません）`;
  } else if (reason === "all_given_up" && outcome.givenUpCount && outcome.givenUpCount > 0) {
    message = `inbox の論文 ${outcome.givenUpCount} 本がすべて打ち切り済みです`;
    nextAction = `打ち切り済みの ${outcome.givenUpCount} 本を確認し、再開する場合は --retry-given-up を付けて実行してください`;
  } else if (reason === "repeated_failure" && outcome.repeatedFailure) {
    const { stage, kind, count, failureDir } = outcome.repeatedFailure;
    message = `同じ失敗が ${count} 件連続したため停止しました（${stage} / ${kind}）`;
    nextAction = failureDir
      ? `最後の失敗記録（${failureDir}）と定期実行のログを確認してください`
      : "最後の失敗記録（/failures/）と定期実行のログを確認してください";
  }
  // A pause, an empty inbox, or a skipped run does not establish recovery,
  // except run_too_long which ends once the long-running execution finishes non-stopped.
  const clearLongRun = previous?.reason === "run_too_long" && result !== "stopped";
  let incidentId = result === "ok" || clearLongRun ? null : previous?.incident_id ?? null;
  let since = result === "ok" || clearLongRun ? null : previous?.since ?? null;
  let notification: StatusNotification | undefined;
  const sameStop = previous?.result === "stopped" && previous.reason === reason && previous.service === service;
  if (result === "stopped" && (!incidentId || !sameStop)) {
    incidentId = randomUUID();
    since = incidentStart;
    notification = { title: message, body: nextAction ?? "", kind: "stop" };
  } else if (result === "ok" && previous?.incident_id) {
    notification = { title: "論文パイプラインが回復しました", body: "論文の処理が完了しました", kind: "recovery" };
  } else if (clearLongRun && previous?.incident_id) {
    notification = { title: "論文パイプラインが回復しました", body: "長時間の実行が終了しました", kind: "recovery" };
  } else if (previous?.pending_notification) {
    notification = previous.pending_notification;
  } else if (result === "stopped" && incidentId && sameStop && shouldRepeatNotify(base.generated_at, previous, repeatNotifyMs)) {
    notification = buildRepeatNotification(message, nextAction, since);
  }
  return {
    status: {
      ...base,
      result,
      reason,
      service,
      message,
      next_action: nextAction,
      incident_id: incidentId,
      since,
      notified_incident_id: result === "ok" || clearLongRun ? null : previous?.notified_incident_id ?? null,
      notified_at: previous?.notified_at ?? null,
      notify_error: clearLongRun ? null : previous?.notify_error ?? null,
      pending_notification: null,
    },
    notification,
  };
}

export function applyNotificationResult(
  status: ScheduledStatus,
  delivery: NotifyResult,
  at: string,
  notification?: StatusNotification,
): ScheduledStatus {
  if (delivery.status === "sent") {
    return {
      ...status,
      notified_incident_id: status.incident_id,
      notified_at: at,
      notify_error: null,
      pending_notification: null,
    };
  }
  if (delivery.status === "disabled") {
    return {
      ...status,
      notify_error: null,
      pending_notification: null,
    };
  }
  return {
    ...status,
    notify_error: delivery.error,
    pending_notification: notification ?? status.pending_notification,
  };
}

export function finishRun(
  run: RunFinish,
  logPath: string,
  threshold: number,
  previous?: ScheduledStatus,
  repeatNotifyMs = DEFAULT_REPEAT_NOTIFY_MS,
) {
  const { phase, code, report } = run;
  const observed = phase === "pipeline" && report && !report.crashed &&
    (code === 0 || code === EXIT_WAITING_TIMEOUT || (code === 1 && report.failed + report.gave_up > 0));
  let streak = previous?.consecutive_no_progress ?? 0;
  if (report && report.completed > 0) streak = 0;
  else if (observed) streak = report.inbox_count > 0 ? streak + 1 : 0;
  return applyOutcome({
    schema_version: 1,
    generated_at: run.finishedAt,
    last_run_started_at: run.startedAt,
    last_run_finished_at: run.finishedAt,
    completed: report?.completed ?? 0,
    failed: report?.failed ?? 0,
    gave_up: report?.gave_up ?? 0,
    inbox_count: report?.inbox_count ?? run.inboxCount,
    consecutive_no_progress: streak,
    log_path: logPath,
  }, classifyRun(run, streak, threshold), previous, run.finishedAt, repeatNotifyMs);
}

function emptyBase(now: string, logPath: string): StatusBase {
  return {
    schema_version: 1,
    generated_at: now,
    last_run_started_at: null,
    last_run_finished_at: null,
    completed: 0,
    failed: 0,
    gave_up: 0,
    inbox_count: 0,
    consecutive_no_progress: 0,
    log_path: logPath,
  };
}

function baseFromPrevious(now: string, logPath: string, previous: ScheduledStatus): StatusBase {
  return {
    schema_version: 1,
    generated_at: now,
    log_path: logPath,
    last_run_started_at: previous.last_run_started_at,
    last_run_finished_at: previous.last_run_finished_at,
    completed: previous.completed,
    failed: previous.failed,
    gave_up: previous.gave_up,
    inbox_count: previous.inbox_count,
    consecutive_no_progress: previous.consecutive_no_progress,
  };
}

function retryOrRepeat(
  now: string,
  logPath: string,
  previous: ScheduledStatus | undefined,
  repeatNotifyMs: number,
) {
  if (previous?.pending_notification) {
    return {
      status: { ...previous, generated_at: now, log_path: logPath },
      notification: previous.pending_notification,
    };
  }
  if (previous && shouldRepeatNotify(now, previous, repeatNotifyMs)) {
    return {
      status: { ...previous, generated_at: now, log_path: logPath },
      notification: buildRepeatNotification(previous.message, previous.next_action, previous.since),
    };
  }
}

export function checkStaleness(
  now: string,
  maxAgeMs: number,
  logPath: string,
  previous?: ScheduledStatus,
  activeLock?: ActiveRunLock,
  maxRunMs = 10_800_000,
  repeatNotifyMs = DEFAULT_REPEAT_NOTIFY_MS,
) {
  if (activeLock) {
    const runDue = Date.parse(activeLock.startedAt) + maxRunMs;
    if (Date.parse(now) > runDue && previous?.reason !== "run_too_long") {
      const base = previous ? baseFromPrevious(now, logPath, previous) : emptyBase(now, logPath);
      return applyOutcome(base, stopped("run_too_long"), previous, new Date(runDue).toISOString(), repeatNotifyMs);
    }
    return retryOrRepeat(now, logPath, previous, repeatNotifyMs);
  }
  if (!previous) {
    return applyOutcome(emptyBase(now, logPath), { result: "skipped", reason: "awaiting_first_run" });
  }
  const due = Date.parse(previous.last_run_finished_at ?? previous.generated_at) + maxAgeMs;
  if (Date.parse(now) > due && previous.reason !== "not_running") {
    return applyOutcome(
      baseFromPrevious(now, logPath, previous),
      stopped("not_running"),
      previous,
      new Date(due).toISOString(),
      repeatNotifyMs,
    );
  }
  return retryOrRepeat(now, logPath, previous, repeatNotifyMs);
}

export function publicLogPath(file: string, home: string): string {
  const path = resolve(file);
  return path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

export function writeStatusAtomically(path: string, status: ScheduledStatus): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporaryDir = mkdtempSync(join(dir, ".paper-pipeline-status-"));
  try {
    const temporaryPath = join(temporaryDir, "status.json");
    writeFileSync(temporaryPath, JSON.stringify(status, null, 2) + "\n", { mode: 0o600 });
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryDir, { recursive: true, force: true });
  }
}
