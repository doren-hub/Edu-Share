import { test } from "node:test";
import assert from "node:assert/strict";
import {
  humanPauseMode,
  isEduShareSignedOut,
  pageLooksLikeGoogleLogin,
  pageLooksLikeLoginWall,
  pageLooksLikeBotChallenge,
  LOGIN_WAIT_MINUTES,
  LoginWaitTimeoutError,
  NeedVisibleChromeError,
  waitUntilUnblocked,
} from "./human.ts";
import { chromium, type Page } from "playwright";

test("humanPauseMode: ヘッドレスは画面付きへ上げる。画面付きは Enter か poll", () => {
  assert.equal(humanPauseMode({ headed: false, stdinIsTty: true }), "promote");
  assert.equal(humanPauseMode({ headed: true, stdinIsTty: true }), "enter");
  assert.equal(humanPauseMode({ headed: true, stdinIsTty: false }), "poll");
});


test("pageLooksLikeGoogleLogin: アカウント選択とログアウト済み", () => {
  assert.equal(
    pageLooksLikeGoogleLogin(
      "https://accounts.google.com/v3/signin/accountchooser?continue=https://notebook.google.com/",
      "アカウントを選択してください\nDoren\nログアウト済み",
    ),
    true,
  );
  assert.equal(pageLooksLikeGoogleLogin("https://notebook.google.com/notebook/x", "ソース"), false);
  assert.equal(
    pageLooksLikeGoogleLogin("https://scispace.com/folder/x", "アカウントを選択してください"),
    true,
  );
});

test("pageLooksLikeLoginWall: Edu Share と SciSpace のログインも画面が要る", () => {
  assert.equal(
    pageLooksLikeLoginWall("http://localhost:3000/auth/login", "ログイン"),
    true,
  );
  assert.equal(
    pageLooksLikeLoginWall("https://scispace.com/folder/x", "Log in to continue"),
    true,
  );
  assert.equal(pageLooksLikeLoginWall("http://localhost:3000/tests/x", "資料情報"), false);
});

test("NeedVisibleChromeError: ヘッドレス側が画面付きへ渡す", () => {
  const e = new NeedVisibleChromeError("NotebookLM", "https://accounts.google.com/signin", "テスト理由");
  assert.equal(e.name, "NeedVisibleChromeError");
  assert.equal(e.context, "NotebookLM");
  assert.match(e.url, /accounts\.google/);
  assert.equal(e.reason, "テスト理由");
  assert.match(e.message, /テスト理由/);
});

test("waitUntilUnblocked: ログインが期限内に終わらなければタイムアウトを返す", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const page = {
    isClosed: () => false,
    url: () => "https://accounts.google.com/signin",
    locator: () => ({
      innerText: async () => {
        t.mock.timers.tick(LOGIN_WAIT_MINUTES * 60_000);
        return "アカウントを選択してください";
      },
    }),
  } as unknown as Page;
  await assert.rejects(waitUntilUnblocked(page, "NotebookLM"), {
    name: LoginWaitTimeoutError.name,
    message: "NotebookLM: ログイン待ちがタイムアウトしました",
  });
});

test("waitUntilUnblocked: 遷移に失敗した空のタブをログイン完了と扱わない", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const page = {
    isClosed: () => false,
    url: () => {
      t.mock.timers.tick(LOGIN_WAIT_MINUTES * 60_000);
      return "about:blank";
    },
  } as unknown as Page;
  await assert.rejects(waitUntilUnblocked(page, "NotebookLM"), LoginWaitTimeoutError);
});

test("pageLooksLikeBotChallenge: Cloudflare や Turnstile、キャプチャを判定する", () => {
  assert.equal(
    pageLooksLikeBotChallenge("https://scispace.com/folder/x", "Just a moment...", "Checking your browser before accessing scispace.com"),
    true,
  );
  assert.equal(
    pageLooksLikeBotChallenge("https://challenges.cloudflare.com/turnstile/v0/api.js", "SciSpace", "Verify you are human"),
    true,
  );
  assert.equal(
    pageLooksLikeBotChallenge("https://scispace.com/folder/x", "Attention Required! | Cloudflare", "Ray ID: 8123abc"),
    true,
  );
  assert.equal(
    pageLooksLikeBotChallenge("https://scispace.com/folder/x", "SciSpace - Folder", "Upload PDFs Files (10)"),
    false,
  );
  // 論文名や要旨に captcha や access denied が含まれても誤検出しない
  assert.equal(
    pageLooksLikeBotChallenge(
      "https://scispace.com/folder/x",
      "Analysis of CAPTCHA robust systems in modern web security",
      "Upload PDFs Files (10) We evaluate reCAPTCHA bypass techniques and access denied response patterns.",
    ),
    false,
  );
});

test("isEduShareSignedOut: header nav のログイン表示を判定し、本文の文字や遅延切替で誤判定しない", async () => {
  const browser = await chromium.launch().catch(async (e) => {
    if (!String(e).includes("Executable doesn't exist")) throw e;
    return chromium.launch({ channel: "chrome" });
  });
  try {
    const page = await browser.newPage();

    // 1. header nav に「ログイン」「新規登録」があり「ログアウト」が無ければ未ログイン
    await page.setContent(`
      <header><nav>
        <a href="/tests/paper">論文</a>
        <a href="/auth/login">ログイン</a>
        <a href="/auth/signup">新規登録</a>
      </nav></header>
      <main><h1>論文タイトル</h1></main>
    `);
    assert.equal(await isEduShareSignedOut(page, { confirmMs: 120, pollMs: 30 }), true);

    // 2. 本文に「ログイン」の文字やリンクがあっても、header nav に「ログアウト」があればログイン済み
    await page.setContent(`
      <header><nav>
        <a href="/tests/paper">論文</a>
        <span>user@example.com</span>
        <button type="button">ログアウト</button>
      </nav></header>
      <main>
        <p>ログインすると機能が使えます</p>
        <a href="/auth/login">ログイン</a>
      </main>
    `);
    assert.equal(await isEduShareSignedOut(page, { confirmMs: 120, pollMs: 30 }), false);

    // 3. 読み込み直後に一瞬だけ「ログイン」「新規登録」が出て、その後「ログアウト」に切り替わる場合は未ログインにしない
    await page.setContent(`
      <header><nav id="auth-nav">
        <a href="/auth/login">ログイン</a>
        <a href="/auth/signup">新規登録</a>
      </nav></header>
      <main><h1>論文タイトル</h1></main>
      <script>
        setTimeout(() => {
          document.getElementById("auth-nav").innerHTML =
            '<span>user@example.com</span><button type="button">ログアウト</button>';
        }, 120);
      </script>
    `);
    assert.equal(await isEduShareSignedOut(page, { confirmMs: 600, pollMs: 40 }), false);
  } finally {
    await browser.close();
  }
});

test("waitUntilUnblocked: 公開の論文ページのままでは Edu Share のログイン完了と判定しない", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  let checks = 0;
  const page = {
    isClosed: () => false,
    url: () => "http://localhost:3000/tests/paper-1",
    locator: (selector: string) => {
      if (selector === "header") {
        return {
          getByRole: () => ({
            getByRole: (role: string, opts?: { name?: string | RegExp }) => ({
              first: () => ({
                isVisible: async () => {
                  if (role === "button" && opts?.name === "ログアウト") return false;
                  if (role === "link") {
                    checks += 1;
                    if (checks >= 2) t.mock.timers.tick(LOGIN_WAIT_MINUTES * 60_000);
                    return true;
                  }
                  return false;
                },
              }),
            }),
          }),
        };
      }
      return {
        innerText: async () => "公開の論文ページ",
        first: () => ({ isVisible: async () => false }),
      };
    },
    title: async () => "EduShare",
  } as unknown as Page;

  await assert.rejects(waitUntilUnblocked(page, "Edu Share"), (err) =>
    err instanceof LoginWaitTimeoutError && err.service === "EduShare");
});
