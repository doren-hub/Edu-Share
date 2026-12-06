import { execSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { prepareGivenUp } from "./give-up.ts";
import { sanitizeDirName } from "./inbox.ts";
import { fileStem } from "./match.ts";
import {
  EXIT_QUOTA,
  EXIT_QUOTA_UNAVAILABLE,
  type NotebookQuotaConfig,
} from "./notebook-quota.ts";
import {
  checkNotebookQuotaStatus,
  type QuotaCheckDeps,
} from "./quota-check.ts";
import { emptyState, loadState } from "./state.ts";

import { EXIT_LOGIN_REQUIRED } from "./human.ts";

export const DEFAULT_MIN_INBOX = 5;

export const EXIT_ALREADY_RUNNING = 10;
export const EXIT_INBOX_ERROR = 13;
export const EXIT_PROCESS_CHECK_ERROR = 14;
export { EXIT_LOGIN_REQUIRED };
export { EXIT_PERMISSION_ERROR } from "./fill-inbox.ts";

export type RunningCheckResult = {
  running: boolean;
  reason?: "pipeline" | "chrome";
  matched?: string;
};

export function isPipelineOrChromeRunning(
  processes: readonly string[],
  options?: { chromeUserDataDir?: string },
): RunningCheckResult {
  const customProfile = options?.chromeUserDataDir?.trim();
  const pipelinePattern = /(?:dist|src)\/(?:orchestrate|cli|fill-inbox-cli)\.(?:js|ts)/;

  for (const raw of processes) {
    const cmd = raw.trim();
    if (!cmd) continue;
    if (/^(?:grep|pgrep)\b/.test(cmd)) continue;

    if (pipelinePattern.test(cmd)) {
      return {
        running: true,
        reason: "pipeline",
        matched: cmd,
      };
    }

    if (cmd.includes(".chrome-profile") || (customProfile && cmd.includes(customProfile))) {
      return {
        running: true,
        reason: "chrome",
        matched: cmd,
      };
    }
  }

  return { running: false };
}

export type InboxCountResult =
  | { ok: true; count: number; totalCount: number; givenUpCount: number }
  | { ok: false; error: string };

export type GivenUpChecker = (paperDir: string, filename: string, inboxPdfPath: string) => boolean;

function defaultIsGivenUp(paperDir: string, filename: string, inboxPdfPath: string): boolean {
  const state = loadState(
    paperDir,
    emptyState({ filename, inboxPdfPath, paperDir }),
  );
  return prepareGivenUp(state, false);
}

export function countInboxPdfs(
  inboxDir: string,
  readDir: (path: string) => string[] = (p) => readdirSync(p),
  options: {
    workDir?: string;
    isGivenUp?: GivenUpChecker;
  } = {},
): InboxCountResult {
  const dir = inboxDir.trim();
  if (!dir) {
    return {
      ok: false,
      error: "inbox ディレクトリが設定されていません（PAPER_INBOX_DIR）",
    };
  }
  try {
    const files = readDir(dir);
    const pdfs = files.filter(
      (n) => n.toLowerCase().endsWith(".pdf") && !n.startsWith("."),
    );
    const totalCount = pdfs.length;
    const workDir = options.workDir?.trim() ?? "";
    const checkGivenUp = options.isGivenUp ?? (workDir ? defaultIsGivenUp : undefined);
    let givenUpCount = 0;
    if (checkGivenUp) {
      for (const filename of pdfs) {
        const stem = sanitizeDirName(fileStem(filename));
        const paperDir = workDir ? join(workDir, stem) : "";
        const inboxPdfPath = join(dir, filename);
        try {
          if (checkGivenUp(paperDir, filename, inboxPdfPath)) {
            givenUpCount += 1;
          }
        } catch {
          // 状態確認に失敗した場合は安全側（処理可能）として数える
        }
      }
    }
    return {
      ok: true,
      count: totalCount - givenUpCount,
      totalCount,
      givenUpCount,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      error: `inbox ディレクトリを読み込めません（${dir}）: ${msg}`,
    };
  }
}

export function shouldFillInbox(inboxCount: number, minThreshold = DEFAULT_MIN_INBOX): boolean {
  return inboxCount < minThreshold;
}

export function parseMinInbox(raw: string | undefined, fallback = DEFAULT_MIN_INBOX): number {
  const t = (raw ?? "").trim();
  if (!t) return fallback;
  const n = Number(t);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`INBOX_MIN_PAPERS には 0 以上の整数を指定してください（入力: ${raw}）`);
  }
  return n;
}

export type ProcessListResult =
  | { ok: true; processes: string[] }
  | { ok: false; error: string };

export function getRunningProcesses(
  exec: () => string = () =>
    execSync("ps -axo command", {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }),
): ProcessListResult {
  try {
    const out = exec();
    return { ok: true, processes: out.split("\n") };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: msg };
  }
}

export type ScheduledRunDecision =
  | {
      action: "skip";
      reason: "already_running";
      detail: string;
      exitCode: typeof EXIT_ALREADY_RUNNING;
    }
  | {
      action: "skip";
      reason: "process_check_error";
      detail: string;
      exitCode: typeof EXIT_PROCESS_CHECK_ERROR;
    }
  | {
      action: "skip";
      reason: "quota_paused";
      detail: string;
      exitCode: typeof EXIT_QUOTA;
    }
  | {
      action: "skip";
      reason: "quota_unavailable";
      detail: string;
      exitCode: typeof EXIT_QUOTA_UNAVAILABLE;
    }
  | {
      action: "skip";
      reason: "inbox_error";
      detail: string;
      exitCode: typeof EXIT_INBOX_ERROR;
    }
  | {
      action: "run";
      fillInbox: boolean;
      inboxCount: number;
      totalInboxCount: number;
      givenUpCount: number;
      minInbox: number;
      quotaMessage: string;
      exitCode: 0;
    };

export async function decideScheduledRun(
  processesInput: ProcessListResult | readonly string[],
  cfg: NotebookQuotaConfig,
  inboxDir: string,
  options: {
    minInbox?: number;
    chromeUserDataDir?: string;
    workDir?: string;
    readDir?: (path: string) => string[];
    isGivenUp?: GivenUpChecker;
  } = {},
  deps: QuotaCheckDeps = {},
): Promise<ScheduledRunDecision> {
  // プロセス一覧の取得結果判定
  if (typeof processesInput === "object" && "ok" in processesInput) {
    if (!processesInput.ok) {
      return {
        action: "skip",
        reason: "process_check_error",
        detail: `プロセス一覧の取得に失敗しました（${processesInput.error}）。安全のため動かしません`,
        exitCode: EXIT_PROCESS_CHECK_ERROR,
      };
    }
  }

  const processes =
    typeof processesInput === "object" && "ok" in processesInput
      ? processesInput.processes
      : processesInput;

  const minInbox = options.minInbox ?? DEFAULT_MIN_INBOX;

  // 1. すでに動いているか確認
  const running = isPipelineOrChromeRunning(processes, {
    chromeUserDataDir: options.chromeUserDataDir,
  });
  if (running.running) {
    const target = running.reason === "chrome" ? "専用プロファイルの Chrome" : "paper-pipeline";
    return {
      action: "skip",
      reason: "already_running",
      detail: `すでに ${target} が実行中のため終了します（${running.matched ?? ""}）`,
      exitCode: EXIT_ALREADY_RUNNING,
    };
  }

  // 2. Notebook 利用枠の確認
  const quota = await checkNotebookQuotaStatus(cfg, deps);
  if (quota.kind === "paused") {
    return {
      action: "skip",
      reason: "quota_paused",
      detail: quota.message,
      exitCode: EXIT_QUOTA,
    };
  }
  if (quota.kind === "unavailable") {
    return {
      action: "skip",
      reason: "quota_unavailable",
      detail: quota.message,
      exitCode: EXIT_QUOTA_UNAVAILABLE,
    };
  }

  // 3. inbox 論文数の確認と補充判定
  const inboxResult = countInboxPdfs(inboxDir, options.readDir, {
    workDir: options.workDir,
    isGivenUp: options.isGivenUp,
  });
  if (!inboxResult.ok) {
    return {
      action: "skip",
      reason: "inbox_error",
      detail: `${inboxResult.error}。安全のため実行を見送ります`,
      exitCode: EXIT_INBOX_ERROR,
    };
  }

  const needsFill = shouldFillInbox(inboxResult.count, minInbox);

  return {
    action: "run",
    fillInbox: needsFill,
    inboxCount: inboxResult.count,
    totalInboxCount: inboxResult.totalCount,
    givenUpCount: inboxResult.givenUpCount,
    minInbox,
    quotaMessage: quota.message,
    exitCode: 0,
  };
}
