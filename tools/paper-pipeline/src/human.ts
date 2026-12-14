import { createInterface } from "node:readline";
import type { Page } from "playwright";
import { ServiceUnavailableError, type LoginService } from "./run-report.ts";
import { log } from "./log.ts";

/** 画面付き Chrome のときだけ人の操作（Enter）を待つ。launchBrowser が更新する。 */
let interactiveUi = true;

export function setInteractiveUi(enabled: boolean): void {
  interactiveUi = enabled;
}

export function isInteractiveUi(): boolean {
  return interactiveUi;
}

export const EXIT_LOGIN_REQUIRED = 15;
export const LOGIN_WAIT_MINUTES = 15;

export function loginService(context: string, url = ""): LoginService | null {
  if (context === "Edu Share") return "EduShare";
  if (/^https?:\/\/(?:accounts|signin)\.google\.com(?:[/:?#]|$)/i.test(url)) return "Google";
  if (context === "SciSpace" || context === "NotebookLM" || context === "Google") return context;
  return null;
}

export class LoginWaitTimeoutError extends Error {
  constructor(context: string, detail = "ログイン待ちがタイムアウトしました", readonly service = loginService(context)) {
    super(`${context}: ${detail}`);
    this.name = "LoginWaitTimeoutError";
  }
}

/** ヘッドレス中にログイン画面へ来た。呼び出し側が画面付きへ切り替える */
export class NeedVisibleChromeError extends Error {
  readonly context: string;
  readonly url: string;
  readonly reason?: string;
  constructor(context: string, url: string, reason?: string) {
    super(`${context}: ログインまたは追加確認が必要です${reason ? `（${reason}）` : ""}`);
    this.name = "NeedVisibleChromeError";
    this.context = context;
    this.url = url;
    this.reason = reason;
  }
}

export function isServiceStopError(error: unknown): boolean {
  return error instanceof NeedVisibleChromeError || error instanceof LoginWaitTimeoutError || error instanceof ServiceUnavailableError;
}

export type HumanPauseMode = "enter" | "poll" | "promote";

export function humanPauseMode(opts?: {
  headed?: boolean;
  stdinIsTty?: boolean;
}): HumanPauseMode {
  const headed = opts?.headed ?? interactiveUi;
  if (!headed) return "promote";
  const tty = opts?.stdinIsTty ?? Boolean(process.stdin.isTTY);
  return tty ? "enter" : "poll";
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function waitForEnter(message: string): Promise<void> {
  log(message);
  if (humanPauseMode() !== "enter") {
    log("非対話のため Enter 待ちはせず、画面の完了を待ちます");
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  await new Promise<void>((resolve) => {
    rl.question("準備ができたら Enter: ", () => {
      rl.close();
      resolve();
    });
  });
}

export function pageLooksLikeGoogleLogin(url: string, body: string): boolean {
  if (/accounts\.google\.com|signin\.google/i.test(url)) return true;
  return /Google でログイン|Sign in with Google|アカウントを選択してください|ログアウト済み|別のアカウントを使用/i.test(
    body,
  );
}

export function pageLooksLikeLoginWall(url: string, body: string): boolean {
  if (pageLooksLikeGoogleLogin(url, body)) return true;
  if (/\/auth\/(?:login|signup)(?:[/?#]|$)/i.test(url)) return true;
  if (/ログインが必要/.test(body)) return true;
  if (/scispace\.com/i.test(url) && /log in to|sign in to|ログインして|ログインが必要/i.test(body)) return true;
  return false;
}

export function eduShareHeaderNav(page: Page) {
  try {
    const header = page.locator("header");
    if (typeof header?.getByRole !== "function") return null;
    const nav = header.getByRole("navigation");
    return typeof nav?.getByRole === "function" ? nav : null;
  } catch {
    return null;
  }
}

export type EduShareHeaderAuthState = "signed_in" | "signed_out" | "unknown";

/**
 * Edu Share のヘッダー (<header><nav>) の AuthBar 表示から現在の認証状態を読む。
 * 「ログアウト」ボタンが見えれば即 signed_in、「ログイン」または「新規登録」リンクが見えれば signed_out。
 */
export async function eduShareHeaderAuthState(page: Page): Promise<EduShareHeaderAuthState> {
  const nav = eduShareHeaderNav(page);
  if (!nav) return "unknown";
  const hasLogout = await nav
    .getByRole("button", { name: "ログアウト", exact: true })
    .first()
    .isVisible({ timeout: 0 })
    .catch(() => false);
  if (hasLogout) return "signed_in";
  const hasLoginLink = await nav
    .getByRole("link", { name: /^(ログイン|新規登録)$/ })
    .first()
    .isVisible({ timeout: 0 })
    .catch(() => false);
  return hasLoginLink ? "signed_out" : "unknown";
}

export async function eduShareHeaderSignedOutNow(page: Page): Promise<boolean> {
  return (await eduShareHeaderAuthState(page)) === "signed_out";
}

/**
 * Edu Share のページが未ログイン状態か判定する。
 * AuthBar はクライアント側で getUser() 完了まで一瞬「ログイン」「新規登録」を出すため、
 * ヘッダーで未ログイン表示が見えた場合は confirmMs のあいだ継続することを確かめる。
 */
export async function isEduShareSignedOut(
  page: Page,
  opts?: { confirmMs?: number; pollMs?: number },
): Promise<boolean> {
  let url = "";
  try {
    url = page.url();
  } catch {
    return false;
  }
  const body = await page.locator("body").innerText({ timeout: 5_000 }).catch(() => "");
  if (pageLooksLikeLoginWall(url, body)) return true;

  const initialState = await eduShareHeaderAuthState(page);
  if (initialState !== "signed_out") return false;

  const confirmMs = opts?.confirmMs ?? 3_000;
  const pollMs = Math.max(10, opts?.pollMs ?? 200);
  if (confirmMs <= 0) return true;

  const deadline = Date.now() + confirmMs;
  while (Date.now() < deadline) {
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    try {
      if (typeof page.isClosed === "function" && page.isClosed()) return false;
      url = page.url();
    } catch {
      return false;
    }
    const nextBody = await page.locator("body").innerText({ timeout: 5_000 }).catch(() => "");
    if (pageLooksLikeLoginWall(url, nextBody)) return true;
    const state = await eduShareHeaderAuthState(page);
    if (state === "signed_in") return false;
    if (state !== "signed_out") return false;
  }
  return true;
}

export async function looksLikeGoogleLogin(page: Page): Promise<boolean> {
  let url = "";
  try {
    url = page.url();
  } catch {
    return false;
  }
  const body = await page.locator("body").innerText({ timeout: 5_000 }).catch(() => "");
  return pageLooksLikeLoginWall(url, body);
}

export function pageLooksLikeBotChallenge(url: string, title: string, body: string): boolean {
  if (
    /Just a moment\.\.\.|Attention Required! \| Cloudflare|Security Check \| Cloudflare|Verify you are human/i.test(
      title,
    )
  ) {
    return true;
  }
  if (/challenges\.cloudflare\.com|cf-turnstile|cf-challenge/i.test(url)) return true;
  return /Checking your browser before accessing|Verify you are human|Enable JavaScript and cookies to continue|Ray ID: [0-9a-f]+|Performance & security by Cloudflare/i.test(
    body,
  );
}

export async function looksLikeBotChallenge(page: Page): Promise<boolean> {
  let url = "";
  let title = "";
  try {
    url = page.url();
    title = await page.title().catch(() => "");
  } catch {
    return false;
  }
  const body = await page.locator("body").innerText({ timeout: 5_000 }).catch(() => "");
  if (pageLooksLikeBotChallenge(url, title, body)) return true;
  const cfIframe = await page
    .locator('iframe[src*="challenges.cloudflare.com"], iframe[src*="cloudflare"], .cf-turnstile, #cf-turnstile')
    .first()
    .isVisible({ timeout: 0 })
    .catch(() => false);
  return cfIframe;
}

export async function looksLikeCaptcha(page: Page): Promise<boolean> {
  const body = await page.locator("body").innerText({ timeout: 5_000 }).catch(() => "");
  return /captcha|recaptcha|unusual traffic|ロボットではありません/i.test(body);
}

export async function waitUntilUnblocked(page: Page, context: string): Promise<void> {
  const start = Date.now();
  const limit = LOGIN_WAIT_MINUTES * 60_000;
  let lastBeat = 0;
  while (Date.now() - start < limit) {
    if (page.isClosed()) {
      throw new LoginWaitTimeoutError(context, "待ち中にブラウザが閉じられました", loginService(context, page.url()));
    }
    const blocked =
      !/^https?:\/\//i.test(page.url()) ||
      (await looksLikeGoogleLogin(page)) ||
      (await looksLikeCaptcha(page)) ||
      (await looksLikeBotChallenge(page)) ||
      (loginService(context, page.url()) === "EduShare" && (await eduShareHeaderSignedOutNow(page)));
    const remaining = limit - (Date.now() - start);
    if (remaining <= 0) break;
    if (!blocked) return;
    if (Date.now() - lastBeat >= 30_000) {
      lastBeat = Date.now();
      const left = Math.ceil(remaining / 1000);
      log(`${context}: ログイン待ち（残り約 ${left}s）`);
    }
    await sleep(Math.min(2000, remaining));
  }
  throw new LoginWaitTimeoutError(context, undefined, loginService(context, page.url()));
}

export async function pauseIfBlocked(page: Page, context: string): Promise<void> {
  if (
    !(await looksLikeCaptcha(page)) &&
    !(await looksLikeGoogleLogin(page)) &&
    !(await looksLikeBotChallenge(page))
  ) {
    return;
  }
  const mode = humanPauseMode();
  if (mode === "promote") {
    let url = "";
    try {
      url = page.url();
    } catch {
      /* 閉じたタブ */
    }
    throw new NeedVisibleChromeError(context, url, "ボット判定またはログイン待ち");
  }
  if (mode === "enter") {
    await waitForEnter(
      `${context}: ログインまたは追加確認が必要です。ブラウザで済ませてから Enter を押してください。`,
    );
  } else {
    log(`${context}: ログイン中は画面を触りません。このウィンドウでアカウントを選んでログインしてください`);
  }
  await waitUntilUnblocked(page, context);
}
