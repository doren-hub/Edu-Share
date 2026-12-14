import { spawnSync } from "node:child_process";
import { sanitizeFailureText } from "./run-report.ts";
import type { NotifyResult, StatusNotification } from "./scheduled-status.ts";

export interface NotificationChannel {
  readonly name: string;
  send(notification: StatusNotification): Promise<NotifyResult>;
}

export interface NtfyConfig {
  url: string;
  token?: string;
  timeoutMs: number;
}

export interface OsascriptRunResult {
  status: number | null;
  signal?: NodeJS.Signals | null;
  error?: Error;
}

export interface NotifyOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  notificationsEnv?: string;
  runOsascript?: (title: string, body: string) => OsascriptRunResult;
  readKeychainSecret?: (service: string) => string | undefined;
  fetchFn?: typeof fetch;
  pushChannels?: readonly NotificationChannel[];
  localChannels?: readonly NotificationChannel[];
}

export const KEYCHAIN_NTFY_URL_SERVICE = "paper-pipeline-ntfy-url";
export const KEYCHAIN_NTFY_TOKEN_SERVICE = "paper-pipeline-ntfy-token";
const DEFAULT_NTFY_TIMEOUT_MS = 5_000;

const notificationScript = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run`;

function positiveInteger(raw: string | undefined, fallback: number): number {
  const number = Number(raw);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

export function encodeNtfyTitle(title: string): string {
  const singleLine = title.replace(/[\r\n]+/g, " ").trim();
  if (/^[\x20-\x7e]*$/.test(singleLine)) return singleLine;
  return `=?UTF-8?B?${Buffer.from(singleLine, "utf8").toString("base64")}?=`;
}

export function sanitizeNotifyError(raw: string, secrets: readonly string[]): string {
  let cleaned = raw;
  for (const secret of secrets) {
    if (secret) cleaned = cleaned.split(secret).join("");
  }
  const sanitized = sanitizeFailureText(cleaned);
  return sanitized || "notification failed";
}

export function readMacOsKeychainSecret(
  service: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "darwin") return undefined;
  const result = spawnSync("/usr/bin/security", ["find-generic-password", "-s", service, "-w"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 3_000,
  });
  if (result.error || result.status !== 0) return undefined;
  const value = result.stdout.trim();
  return value || undefined;
}

export function resolveNtfyConfig(options: NotifyOptions = {}): NtfyConfig | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const readKeychain = options.readKeychainSecret ?? ((service: string) => readMacOsKeychainSecret(service, platform));

  const url = env.PAPER_PIPELINE_NTFY_URL?.trim() || readKeychain(KEYCHAIN_NTFY_URL_SERVICE);
  if (!url) return undefined;

  const token = env.PAPER_PIPELINE_NTFY_TOKEN?.trim() || readKeychain(KEYCHAIN_NTFY_TOKEN_SERVICE);
  const timeoutMs = positiveInteger(env.PAPER_PIPELINE_NTFY_TIMEOUT_MS, DEFAULT_NTFY_TIMEOUT_MS);
  return { url, token, timeoutMs };
}

export function createMacOsChannel(
  runOsascript?: (title: string, body: string) => OsascriptRunResult,
): NotificationChannel {
  return {
    name: "macos",
    async send({ title, body }: StatusNotification): Promise<NotifyResult> {
      const result = runOsascript
        ? runOsascript(title, body)
        : spawnSync("/usr/bin/osascript", ["-e", notificationScript, title, body], {
            stdio: "ignore",
            timeout: 5_000,
          });
      if (result.error) {
        const error = result.error.message;
        console.warn(`macOS 通知を送信できませんでした: ${title} / ${body} (${error})`);
        return { status: "failed", error };
      }
      if (result.status !== 0) {
        const error = result.signal
          ? `osascript killed by ${result.signal}`
          : `osascript exited with status ${result.status ?? "unknown"}`;
        console.warn(`macOS 通知を送信できませんでした: ${title} / ${body} (${error})`);
        return { status: "failed", error };
      }
      return { status: "sent" };
    },
  };
}

export function createNtfyChannel(
  config: NtfyConfig,
  options: { fetchFn?: typeof fetch } = {},
): NotificationChannel {
  const fetchFn = options.fetchFn ?? fetch;
  return {
    name: "ntfy",
    async send(notification: StatusNotification): Promise<NotifyResult> {
      let parsed: URL;
      try {
        parsed = new URL(config.url);
      } catch {
        const error = "ntfy URL が不正です";
        console.warn(`ntfy 通知を送信できませんでした: ${notification.title} (${error})`);
        return { status: "failed", error };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        const error = "ntfy URL は http または https である必要があります";
        console.warn(`ntfy 通知を送信できませんでした: ${notification.title} (${error})`);
        return { status: "failed", error };
      }

      const headers: Record<string, string> = {
        Title: encodeNtfyTitle(notification.title),
        Priority: notification.kind === "recovery" ? "default" : "high",
        "Content-Type": "text/plain; charset=utf-8",
      };
      if (config.token) {
        headers.Authorization = `Bearer ${config.token}`;
      }

      try {
        const response = await fetchFn(config.url, {
          method: "POST",
          headers,
          body: notification.body,
          signal: AbortSignal.timeout(config.timeoutMs),
        });
        if (!response.ok) {
          const error = `ntfy HTTP ${response.status}`;
          console.warn(`ntfy 通知を送信できませんでした: ${notification.title} (${error})`);
          return { status: "failed", error };
        }
        return { status: "sent" };
      } catch (error) {
        const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
        const raw = isTimeout
          ? "ntfy timed out"
          : error instanceof Error
            ? error.message
            : String(error ?? "unknown error");
        const sanitized = sanitizeNotifyError(raw, [config.url, config.token ?? ""]);
        console.warn(`ntfy 通知を送信できませんでした: ${notification.title} (${sanitized})`);
        return { status: "failed", error: sanitized };
      }
    },
  };
}

export async function notify(
  notification: StatusNotification,
  options: NotifyOptions = {},
): Promise<NotifyResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const notificationsEnv = options.notificationsEnv ?? env.PAPER_PIPELINE_NOTIFICATIONS;
  if (notificationsEnv === "off") {
    return { status: "disabled" };
  }

  const pushChannels = options.pushChannels ?? (() => {
    const ntfyConfig = resolveNtfyConfig(options);
    return ntfyConfig ? [createNtfyChannel(ntfyConfig, { fetchFn: options.fetchFn })] : [];
  })();

  const localChannels = options.localChannels ?? (
    platform === "darwin" ? [createMacOsChannel(options.runOsascript)] : []
  );

  if (pushChannels.length === 0 && localChannels.length === 0) {
    return { status: "disabled" };
  }

  const localResults = await Promise.all(localChannels.map((channel) => channel.send(notification)));
  if (pushChannels.length > 0) {
    const pushResults = await Promise.all(pushChannels.map((channel) => channel.send(notification)));
    const firstFailure = pushResults.find((result) => result.status === "failed");
    if (firstFailure) return firstFailure;
    if (pushResults.some((result) => result.status === "sent")) return { status: "sent" };
  }

  const firstLocalFailure = localResults.find((result) => result.status === "failed");
  return firstLocalFailure ?? localResults[0] ?? { status: "disabled" };
}
