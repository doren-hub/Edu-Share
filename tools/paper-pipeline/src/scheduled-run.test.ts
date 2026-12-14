import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  countInboxPdfs,
  decideScheduledRun,
  EXIT_ALREADY_RUNNING,
  EXIT_INBOX_ERROR,
  EXIT_LOGIN_REQUIRED,
  EXIT_PERMISSION_ERROR,
  EXIT_PROCESS_CHECK_ERROR,
  getRunningProcesses,
  isPipelineOrChromeRunning,
  parseMinInbox,
  shouldFillInbox,
} from "./scheduled-run.ts";
import { EXIT_QUOTA, EXIT_QUOTA_UNAVAILABLE, type NotebookQuotaConfig } from "./notebook-quota.ts";
import { humanPauseMode, loginService, LoginWaitTimeoutError, NeedVisibleChromeError } from "./human.ts";
import { revealForLogin, runCatchingLogin } from "./cli.ts";
import { SciSpaceFolderLoginError } from "./steps/scispace.ts";
import type { AppConfig } from "./config.ts";
import type { BrowserSession } from "./browser.ts";

const mockQuotaConfig = (over: Partial<NotebookQuotaConfig> = {}): NotebookQuotaConfig => ({
  ignoreNotebookQuota: false,
  notebookQuotaUrls: ["http://mock/usage"],
  notebookQuotaFiles: [],
  notebookShortStopPercent: 85,
  notebookWeeklyStopPercent: 100,
  ...over,
});

test("isPipelineOrChromeRunning: 関係ないプロセスのみのときは false", () => {
  const procs = [
    "/bin/bash ./scripts/some-script.sh",
    "node /app/node_modules/next/dist/bin/next dev",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --profile-directory=Default",
  ];
  const res = isPipelineOrChromeRunning(procs);
  assert.equal(res.running, false);
});

test("isPipelineOrChromeRunning: grep / pgrep 自身のコマンド行は無視する", () => {
  const procs = [
    "pgrep -f (dist|src)/(orchestrate|cli|fill-inbox-cli)\\.(js|ts)",
    "grep --color=auto .chrome-profile",
  ];
  const res = isPipelineOrChromeRunning(procs);
  assert.equal(res.running, false);
});

test("isPipelineOrChromeRunning: orchestrator / worker / fill-inbox の実行を検出する", () => {
  assert.equal(
    isPipelineOrChromeRunning(["node dist/orchestrate.js --headless"]).running,
    true,
  );
  assert.equal(
    isPipelineOrChromeRunning(["node /path/dist/cli.js --only test.pdf"]).running,
    true,
  );
  assert.equal(
    isPipelineOrChromeRunning(["node dist/fill-inbox-cli.js"]).running,
    true,
  );
  assert.equal(
    isPipelineOrChromeRunning(["node --import tsx src/orchestrate.ts"]).running,
    true,
  );
});

test("isPipelineOrChromeRunning: 専用プロファイルの Chrome を検出する", () => {
  const chromeCmd =
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/test/Developer/edu-share-app/tools/paper-pipeline/.chrome-profile --headless";
  const res = isPipelineOrChromeRunning([chromeCmd]);
  assert.equal(res.running, true);
  assert.equal(res.reason, "chrome");
});

test("isPipelineOrChromeRunning: カスタム chromeUserDataDir を検出する", () => {
  const custom = "/custom/chrome/dir";
  const chromeCmd = `/Applications/Google Chrome.app/... --user-data-dir=${custom}`;
  const res = isPipelineOrChromeRunning([chromeCmd], { chromeUserDataDir: custom });
  assert.equal(res.running, true);
  assert.equal(res.reason, "chrome");
});

test("getRunningProcesses: 正常時は ok: true と配列を返し、失敗時は ok: false とエラーを返す", () => {
  const success = getRunningProcesses(() => "node dist/orchestrate.js\nbash\n");
  assert.equal(success.ok, true);
  if (success.ok) {
    assert.equal(success.processes.length, 3);
  }

  const failure = getRunningProcesses(() => {
    throw new Error("ps command failed");
  });
  assert.equal(failure.ok, false);
  if (!failure.ok) {
    assert.match(failure.error, /ps command failed/);
  }
});

test("parseMinInbox: 0 以上の整数のみ許可し、小数はエラー、空はフォールバック", () => {
  assert.equal(parseMinInbox("5"), 5);
  assert.equal(parseMinInbox("0"), 0);
  assert.equal(parseMinInbox(""), 5);
  assert.equal(parseMinInbox(undefined), 5);

  assert.throws(() => parseMinInbox("-1"), /0 以上の整数/);
  assert.throws(() => parseMinInbox("3.5"), /0 以上の整数/);
  assert.throws(() => parseMinInbox("abc"), /0 以上の整数/);
});

test("countInboxPdfs: 隠しファイルを除外して PDF だけ数える (ok: true)", () => {
  const files = [".DS_Store", ".gitkeep", "paper1.pdf", "paper2.PDF", "notes.txt", "doc.docx"];
  const res = countInboxPdfs("/mock/inbox", () => files);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.count, 2);
  }
});

test("countInboxPdfs: 未指定のときは ok: false でエラーを返す（読めないときは動かさない側に倒す）", () => {
  const res = countInboxPdfs("");
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.match(res.error, /設定されていません/);
  }
});

test("countInboxPdfs: フォルダが存在しない・読めない場合は ok: false でエラーを返す", () => {
  const res = countInboxPdfs("/non/existent/path", () => {
    throw new Error("ENOENT");
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.match(res.error, /読み込めません/);
  }
});

test("shouldFillInbox: しきい値未満なら true、以上なら false", () => {
  assert.equal(shouldFillInbox(0, 5), true);
  assert.equal(shouldFillInbox(4, 5), true);
  assert.equal(shouldFillInbox(5, 5), false);
  assert.equal(shouldFillInbox(6, 5), false);
  assert.equal(shouldFillInbox(2, 3), true);
  assert.equal(shouldFillInbox(3, 3), false);
});

test("decideScheduledRun: プロセス一覧取得失敗時は skip (process_check_error, exit 14)", async () => {
  const cfg = mockQuotaConfig();
  const res = await decideScheduledRun(
    { ok: false, error: "ps failure" },
    cfg,
    "/mock/inbox",
  );
  assert.equal(res.action, "skip");
  assert.equal(res.reason, "process_check_error");
  assert.equal(res.exitCode, EXIT_PROCESS_CHECK_ERROR);
  assert.match(res.detail, /プロセス一覧の取得に失敗しました/);
});

test("decideScheduledRun: パイプライン実行中は skip (already_running, exit 10)", async () => {
  const cfg = mockQuotaConfig();
  const res = await decideScheduledRun(
    ["node dist/orchestrate.js"],
    cfg,
    "/mock/inbox",
  );
  assert.equal(res.action, "skip");
  assert.equal(res.reason, "already_running");
  assert.equal(res.exitCode, EXIT_ALREADY_RUNNING);
});

test("decideScheduledRun: 利用枠が一時停止なら skip (quota_paused, exit 11)", async () => {
  const highShortUsage = {
    providers: [
      {
        metrics: [
          {
            label: "Gemini Notebook (短期枠)",
            used_percent: 92,
            reset_at: "2026-11-01 20:00",
          },
        ],
      },
    ],
  };
  const cfg = mockQuotaConfig();
  const res = await decideScheduledRun([], cfg, "/mock/inbox", {}, {
    fetchJson: async () => highShortUsage,
    now: () => Date.parse("2026-11-01T10:00:00+09:00"),
  });
  assert.equal(res.action, "skip");
  assert.equal(res.reason, "quota_paused");
  assert.equal(res.exitCode, EXIT_QUOTA);
});

test("decideScheduledRun: 利用量が読めないなら skip (quota_unavailable, exit 12)", async () => {
  const cfg = mockQuotaConfig();
  const res = await decideScheduledRun([], cfg, "/mock/inbox", {}, {
    fetchJson: async () => null,
    readFile: () => null,
  });
  assert.equal(res.action, "skip");
  assert.equal(res.reason, "quota_unavailable");
  assert.equal(res.exitCode, EXIT_QUOTA_UNAVAILABLE);
});

test("decideScheduledRun: inbox が未設定または読めないなら skip (inbox_error, exit 13)", async () => {
  const okUsage = {
    providers: [
      {
        metrics: [
          {
            label: "Gemini Notebook (短期枠)",
            used_percent: 30,
            reset_at: "2026-11-01 20:00",
          },
        ],
      },
    ],
  };
  const cfg = mockQuotaConfig();
  // inboxDir が未設定
  const resEmpty = await decideScheduledRun([], cfg, "", {}, {
    fetchJson: async () => okUsage,
  });
  assert.equal(resEmpty.action, "skip");
  assert.equal(resEmpty.reason, "inbox_error");
  assert.equal(resEmpty.exitCode, EXIT_INBOX_ERROR);

  // inboxDir の読み込み失敗
  const resError = await decideScheduledRun(
    [],
    cfg,
    "/invalid/path",
    {
      readDir: () => {
        throw new Error("EACCES");
      },
    },
    {
      fetchJson: async () => okUsage,
    },
  );
  assert.equal(resError.action, "skip");
  assert.equal(resError.reason, "inbox_error");
  assert.equal(resError.exitCode, EXIT_INBOX_ERROR);
});

test("decideScheduledRun: 枠が空いていて論文数が足りなければ fillInbox=true で run (exit 0)", async () => {
  const okUsage = {
    providers: [
      {
        metrics: [
          {
            label: "Gemini Notebook (短期枠)",
            used_percent: 40,
            reset_at: "2026-11-01 20:00",
          },
          {
            label: "Gemini Notebook (週枠)",
            used_percent: 50,
            reset_at: "2026-11-05 12:00",
          },
        ],
      },
    ],
  };
  const cfg = mockQuotaConfig();
  const res = await decideScheduledRun(
    [],
    cfg,
    "/mock/inbox",
    {
      minInbox: 5,
      readDir: () => ["a.pdf", "b.pdf"],
    },
    {
      fetchJson: async () => okUsage,
      now: () => Date.parse("2026-11-01T10:00:00+09:00"),
    },
  );
  assert.equal(res.action, "run");
  assert.equal(res.exitCode, 0);
  if (res.action === "run") {
    assert.equal(res.fillInbox, true);
    assert.equal(res.inboxCount, 2);
    assert.equal(res.minInbox, 5);
  }
});

test("decideScheduledRun: 枠が空いていて論文数が足りていれば fillInbox=false で run (exit 0)", async () => {
  const okUsage = {
    providers: [
      {
        metrics: [
          {
            label: "Gemini Notebook (短期枠)",
            used_percent: 40,
            reset_at: "2026-11-01 20:00",
          },
          {
            label: "Gemini Notebook (週枠)",
            used_percent: 50,
            reset_at: "2026-11-05 12:00",
          },
        ],
      },
    ],
  };
  const cfg = mockQuotaConfig();
  const res = await decideScheduledRun(
    [],
    cfg,
    "/mock/inbox",
    {
      minInbox: 5,
      readDir: () => ["1.pdf", "2.pdf", "3.pdf", "4.pdf", "5.pdf", "6.pdf"],
    },
    {
      fetchJson: async () => okUsage,
      now: () => Date.parse("2026-11-01T10:00:00+09:00"),
    },
  );
  assert.equal(res.action, "run");
  assert.equal(res.exitCode, 0);
  if (res.action === "run") {
    assert.equal(res.fillInbox, false);
    assert.equal(res.inboxCount, 6);
  }
});

test("humanPauseMode & NeedVisibleChromeError: ヘッドレス中のログイン壁と EXIT_LOGIN_REQUIRED 定数", () => {
  const mode = humanPauseMode({ headed: false });
  assert.equal(mode, "promote");

  const err = new NeedVisibleChromeError(
    "NotebookLM",
    "https://accounts.google.com/signin",
    "ログイン待ち",
  );
  assert.equal(err.name, "NeedVisibleChromeError");
  assert.match(err.message, /NotebookLM: ログインまたは追加確認が必要です/);
  assert.equal(EXIT_LOGIN_REQUIRED, 15);
});

test("runCatchingLogin: noRevealLogin が真のときは画面を開かず onLoginRequired を呼んで終了する", async () => {
  const dummySession = { page: {} } as unknown as BrowserSession;
  const cfg = { noRevealLogin: true } as AppConfig;

  let revealCalled = false;
  let onLoginCalled = false;

  await assert.rejects(
    async () => {
      await runCatchingLogin(
        dummySession,
        cfg,
        async () => {
          throw new NeedVisibleChromeError("NotebookLM", "https://accounts.google.com", "ログイン待ち");
        },
        {
          reveal: async () => {
            revealCalled = true;
            return dummySession;
          },
          onLoginRequired: (err) => {
            onLoginCalled = true;
            throw new Error(`handled login required: ${err.context}`);
          },
        },
      );
    },
    /handled login required: NotebookLM/,
  );

  assert.equal(revealCalled, false);
  assert.equal(onLoginCalled, true);
});

test("runCatchingLogin: noRevealLogin 時に closeBrowser を呼んでから process.exit(15) で終了する", async () => {
  const dummySession = { page: {} } as unknown as BrowserSession;
  const cfg = { noRevealLogin: true } as AppConfig;
  const events: string[] = [];

  await assert.rejects(
    async () => {
      await runCatchingLogin(
        dummySession,
        cfg,
        async () => {
          throw new NeedVisibleChromeError("NotebookLM", "https://accounts.google.com", "ログイン待ち");
        },
        {
          closeBrowser: async () => {
            events.push("closeBrowser");
          },
          exit: (code) => {
            events.push(`exit:${code}`);
            throw new Error(`exited with ${code}`);
          },
        },
      );
    },
    /exited with 15/,
  );

  assert.deepEqual(events, ["closeBrowser", "exit:15"]);
});

test("runCatchingLogin: 遷移エラー後も Chrome でログインを待ち、ヘッドレスに戻して同じ処理を再試行する", async () => {
  const before = { page: {} } as BrowserSession;
  const loginUrl = "https://accounts.google.com/signin";
  const resumeUrl = "https://notebooklm.google.com/";
  const events: string[] = [];
  const visible = {
    page: {
      goto: async (url: string) => {
        events.push(`goto:${url}`);
        throw new Error("navigation timeout after redirect");
      },
      url: () => resumeUrl,
    },
    context: {
      newPage: async () => ({
        setContent: async (content: string) => {
          assert.match(content, /<title>ログインが必要です/);
          assert.match(content, /最大 15 分待ちます/);
        },
        bringToFront: async () => events.push("notice"),
      }),
    },
  } as unknown as BrowserSession;
  const after = {
    page: { goto: async (url: string) => events.push(`resume:${url}`) },
  } as unknown as BrowserSession;
  const cfg = { headed: false, noRevealLogin: false } as AppConfig;

  const result = await runCatchingLogin(
    before,
    cfg,
    async (page) => {
      if (page === before.page) throw new NeedVisibleChromeError("NotebookLM", loginUrl);
      assert.equal(page, after.page);
      events.push("retry");
      return "success_after_login";
    },
    {
      reveal: (session, config, err) => revealForLogin(session, config, err, {
        relaunch: async (previous, nextConfig) => {
          assert.equal(previous, nextConfig.headed ? before : visible);
          events.push(nextConfig.headed ? "headed" : "headless");
          return nextConfig.headed ? visible : after;
        },
        waitUntilUnblocked: async (page, context) => {
          assert.equal(page, visible.page);
          assert.equal(context, "NotebookLM");
          events.push("wait");
        },
      }),
    },
  );

  assert.deepEqual(events, ["headed", "notice", `goto:${loginUrl}`, "wait", "headless", `resume:${resumeUrl}`, "retry"]);
  assert.equal(result.session, after);
  assert.equal(result.value, "success_after_login");
});

test("SciSpace では Files 表を確認するまでヘッドレスに戻らず、再び開けなければ実行を止める", async () => {
  const before = { page: {} } as BrowserSession;
  const visible = {
    page: { url: () => folderUrl },
    context: { newPage: async () => ({ setContent: async () => {}, bringToFront: async () => {} }) },
  } as unknown as BrowserSession;
  const after = { page: {} } as BrowserSession;
  const folderUrl = "https://scispace.com/folder/notebooks-enu289ww";
  const blocked = new SciSpaceFolderLoginError(folderUrl, "auth_required");
  let confirmFiles!: () => void;
  const filesReady = new Promise<void>((resolve) => { confirmFiles = resolve; });
  let startedWaiting!: () => void;
  const waiting = new Promise<void>((resolve) => { startedWaiting = resolve; });
  const events: string[] = [];
  const run = runCatchingLogin(before, { headed: false } as AppConfig, async (page) => {
    events.push(page === before.page ? "initial" : "retry");
    throw blocked;
  }, {
    reveal: (session, cfg, err) => revealForLogin(session, cfg, err, {
      relaunch: async (_, nextCfg) => {
        events.push(nextCfg.headed ? "headed" : "headless");
        return nextCfg.headed ? visible : after;
      },
      waitUntilUnblocked: async () => assert.fail("汎用のログイン待ちが使われた"),
      waitForSciSpaceFolder: async (page, url, opts) => {
        assert.equal(page, visible.page);
        assert.equal(url, folderUrl);
        assert.equal(opts?.headed, true);
        startedWaiting();
        await filesReady;
      },
    }),
  });
  const stopped = assert.rejects(run, LoginWaitTimeoutError);
  await waiting;
  assert.deepEqual(events, ["initial", "headed"]);
  confirmFiles();
  await stopped;
  assert.deepEqual(events, ["initial", "headed", "headless", "retry"]);
});

test("EXIT_PERMISSION_ERROR: 終了コード 17 の定数値が保持され既存コードと衝突しない", () => {
  assert.equal(EXIT_PERMISSION_ERROR, 17);
  const knownCodes = [
    EXIT_ALREADY_RUNNING, // 10
    EXIT_QUOTA, // 11
    EXIT_QUOTA_UNAVAILABLE, // 12
    EXIT_INBOX_ERROR, // 13
    EXIT_PROCESS_CHECK_ERROR, // 14
    EXIT_LOGIN_REQUIRED, // 15
    16, // EXIT_WAITING_TIMEOUT
  ];
  assert.ok(!knownCodes.includes(EXIT_PERMISSION_ERROR), "既存の終了コード (11, 12, 15, 16 等) と重複しないこと");
});

test("scripts/scheduled-run.sh: fill-inbox の権限エラー (17) を検知し空 inbox のときは exit 17 する", () => {
  const scriptPath = fileURLToPath(new URL("../scripts/scheduled-run.sh", import.meta.url));
  const script = readFileSync(scriptPath, "utf8");

  // INBOX_COUNT を DECISION_ENV から取得していること
  assert.match(script, /INBOX_COUNT=\$\(echo "\$DECISION_ENV" \| grep '\^INBOX_COUNT='/);

  // FILL_EXIT -eq 17 で「補充できません（macOS の許可が必要です）」を出力すること
  assert.match(script, /if \[ "\$FILL_EXIT" -eq 17 \]; then/);
  assert.match(script, /log "警告: 補充できません（macOS の許可が必要です）"/);

  // inbox が空の場合はパイプラインを実行せず exit 17 で終わること
  assert.match(script, /if \[ "\$INBOX_COUNT" -eq 0 \]; then/);
  assert.match(script, /exit 17/);
});

test("scripts/scheduled-run.sh: ログイン待ちの間は次の起動をスキップし、タイムアウトで 15 を返してロックを解放する", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "test-sched-login-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const scriptPath = fileURLToPath(new URL("../scripts/scheduled-run.sh", import.meta.url));
  const mockNpm = join(tmp, "npm");
  const lockDir = join(tmp, "lock");
  const logFile = join(tmp, "scheduled.log");

  const statusPath = join(tmp, "status.json");
  writeFileSync(mockNpm, `#!/bin/sh
set -eu
[ "$SECOND_RUN" != 1 ] || {
  echo "ERROR: second run reached npm"
  exit 92
}
case "$*" in
  "run --silent scheduled-decide -- --env")
    printf 'NEEDS_FILL=false\\nINBOX_COUNT=5\\n'
    ;;
  "start -- --headless --exit-on-quota")
    test "$PAPER_PIPELINE_MANUAL_LOGIN" = 1
    echo "ログイン待ちを開始"
    test -f "$SCHEDULED_LOCK_DIR/pid"
    SECOND_RUN=1 /bin/bash "$SCHEDULED_TEST_SCRIPT"
    /bin/bash "$SCHEDULED_TEST_SCRIPT" --watchdog
    test ! -e "$PAPER_PIPELINE_STATUS_PATH"
    printf '%s\n' '{"completed":0,"failed":0,"gave_up":0,"inbox_count":5,"stop":{"reason":"login_required","service":"EduShare","url":"https://example.test/private"}}' > "$PAPER_PIPELINE_RUN_REPORT_PATH"
    echo "ログイン待ちがタイムアウトしました"
    exit 15
    ;;
  *)
    echo "ERROR: unexpected npm arguments: $*"
    exit 93
    ;;
esac
`, { mode: 0o755 });

  assert.throws(() => execFileSync("/bin/bash", [scriptPath], {
    env: {
      ...process.env,
      PATH: [tmp, "/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".nvm/current/bin"), process.env.PATH].join(":"),
      SECOND_RUN: "0",
      PAPER_PIPELINE_STATUS_PATH: statusPath,
      PAPER_PIPELINE_NOTIFICATIONS: "off",
      SCHEDULED_TEST_SCRIPT: scriptPath,
      SCHEDULED_LOCK_DIR: lockDir,
      SCHEDULED_LOG_FILE: logFile,
    },
    timeout: 10_000,
    stdio: "pipe",
  }), { status: EXIT_LOGIN_REQUIRED });
  const log = readFileSync(logFile, "utf8");
  assert.match(log, /ログイン待ちを開始[\s\S]*スキップ: 別の定期実行スクリプトが動作中[\s\S]*ログイン待ちがタイムアウトしました/);
  assert.match(log, /注意: ログインまたは追加確認が完了しませんでした \(終了コード: 15\)/);
  assert.match(log, /pipeline 専用の Chrome（\.chrome-profile）でログインまたは追加確認をしてください（ふだんの Chrome では効きません）/);
  assert.doesNotMatch(log, /ERROR:/);
  assert.equal(existsSync(lockDir), false);
  const rawStatus = readFileSync(statusPath, "utf8");
  const status = JSON.parse(rawStatus);
  assert.equal(status.result, "stopped");
  assert.equal(status.reason, "login_required");
  assert.equal(status.service, "EduShare");
  assert.equal(status.failed, 0);
  assert.equal(status.inbox_count, 5);
  assert.match(status.last_run_started_at, /Z$/);
  assert.match(status.last_run_finished_at, /Z$/);
  assert.doesNotMatch(rawStatus, /example\.test/);
});

test("scripts/scheduled-run.sh: 実スクリプトをスタブ npm で実行し、空 inbox での権限エラー (17) 終了を検証する", () => {
  const scriptPath = fileURLToPath(new URL("../scripts/scheduled-run.sh", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "test-sched-run-"));
  const mockBin = join(tmp, "bin");
  mkdirSync(mockBin, { recursive: true });

  const runWithMockNpm = (inboxCount: number, fillExit: number) => {
    const mockNpm = join(mockBin, "npm");
    writeFileSync(
      mockNpm,
      `#!/bin/sh
if [ "$1" = "run" ] && [ "$2" = "--silent" ] && [ "$3" = "scheduled-decide" ]; then
  echo "ACTION=run"
  echo "NEEDS_FILL=true"
  echo "INBOX_COUNT=${inboxCount}"
  echo "EXIT_CODE=0"
  echo "DETAIL=ok"
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "fill-inbox" ]; then
  echo "補充元ディレクトリの読み込み権限がありません (macOS EPERM / -1743)" >&2
  exit ${fillExit}
fi
if [ "$1" = "start" ]; then
  echo "pipeline started successfully"
  exit 0
fi
exit 0
`,
    );
    chmodSync(mockNpm, 0o755);

    const lockDir = join(tmp, `lock-${inboxCount}-${fillExit}`);
    const logFile = join(tmp, `sched-${inboxCount}-${fillExit}.log`);
    try {
      execSync(`bash "${scriptPath}"`, {
        env: {
          ...process.env,
          PATH: [mockBin, "/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".nvm/current/bin"), process.env.PATH].join(":"),
          PAPER_PIPELINE_STATUS_PATH: join(tmp, `status-${inboxCount}-${fillExit}.json`),
          PAPER_PIPELINE_NOTIFICATIONS: "off",
          SCHEDULED_LOCK_DIR: lockDir,
          SCHEDULED_LOG_FILE: logFile,
        },
        stdio: "pipe",
      });
      const logContent = readFileSync(logFile, "utf8");
      return { exitCode: 0, logContent };
    } catch (e: unknown) {
      const status = (e as { status?: number }).status ?? -1;
      const logContent = readFileSync(logFile, "utf8");
      return { exitCode: status, logContent };
    }
  };

  try {
    // 1. inbox が空で fill-inbox が 17 の場合: exit 17 で安全に終了し、警告と見送りログが出る
    const res1 = runWithMockNpm(0, 17);
    assert.equal(res1.exitCode, 17);
    assert.match(res1.logContent, /警告: 補充できません（macOS の許可が必要です）/);
    assert.match(res1.logContent, /inbox が空で補充もできなかったため、パイプラインの実行を見送ります \(終了コード: 17\)/);
    assert.ok(!res1.logContent.includes("pipeline started successfully"));

    // 2. inbox に既存論文がある場合: 補充エラーでも警告を出した上でパイプラインを続行する
    const res2 = runWithMockNpm(2, 17);
    assert.equal(res2.exitCode, 0);
    assert.match(res2.logContent, /警告: 補充できません（macOS の許可が必要です）/);
    assert.match(res2.logContent, /inbox に既存の未処理論文 \(2 件\) があるため、パイプラインを続行します/);
    assert.match(res2.logContent, /pipeline started successfully/);

    // 3. inbox が空で一般エラー (exit 1) の場合: パイプラインを実行せず exit 1 で終了する
    const res3 = runWithMockNpm(0, 1);
    assert.equal(res3.exitCode, 1);
    assert.match(res3.logContent, /警告: 補充に失敗しました \(終了コード: 1\)/);
    assert.match(res3.logContent, /inbox が空で補充もできなかったため、パイプラインの実行を見送ります \(終了コード: 1\)/);
    assert.ok(!res3.logContent.includes("pipeline started successfully"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("countInboxPdfs / decideScheduledRun: 打ち切り済み論文を除いた処理可能件数で補充を判定し、壊れた state.json は安全側に数える", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "test-given-up-inbox-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const inboxDir = join(tmp, "inbox");
  const workDir = join(tmp, "work");
  mkdirSync(inboxDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const writePaper = (stem: string, stateJson?: string) => {
    writeFileSync(join(inboxDir, `${stem}.pdf`), "%PDF-1.4");
    if (stateJson !== undefined) {
      const pDir = join(workDir, stem);
      mkdirSync(pDir, { recursive: true });
      writeFileSync(join(pDir, "state.json"), stateJson, "utf8");
    }
  };

  for (let i = 1; i <= 5; i++) {
    writePaper(`given-up-${i}`, JSON.stringify({ giveUp: { at: "2026-12-01T00:00:00Z", reason: "失敗上限" } }));
  }

  const okUsage = {
    providers: [
      { metrics: [{ label: "Gemini Notebook (短期枠)", used_percent: 20, reset_at: "2026-12-01 20:00" }] },
    ],
  };
  const cfg = mockQuotaConfig();

  // 1. 全部打ち切り済みのときは処理可能 0 件となり、補充が必要になる
  const allGivenUp = await decideScheduledRun([], cfg, inboxDir, { minInbox: 5, workDir }, {
    fetchJson: async () => okUsage,
  });
  assert.equal(allGivenUp.action, "run");
  if (allGivenUp.action === "run") {
    assert.equal(allGivenUp.totalInboxCount, 5);
    assert.equal(allGivenUp.givenUpCount, 5);
    assert.equal(allGivenUp.inboxCount, 0);
    assert.equal(allGivenUp.fillInbox, true);
  }

  // 2. 一部だけ打ち切り済みのときは処理できる数でしきい値と比べる (5 + 3 = 8 本中、処理可能 3 本 < 5)
  for (let i = 1; i <= 3; i++) {
    writePaper(`active-${i}`);
  }
  const partial = await decideScheduledRun([], cfg, inboxDir, { minInbox: 5, workDir }, {
    fetchJson: async () => okUsage,
  });
  assert.equal(partial.action, "run");
  if (partial.action === "run") {
    assert.equal(partial.totalInboxCount, 8);
    assert.equal(partial.givenUpCount, 5);
    assert.equal(partial.inboxCount, 3);
    assert.equal(partial.fillInbox, true);
  }

  // 3. state.json が壊れているときは安全側（処理可能として数える）に倒れる
  writePaper("corrupt-1", "{not valid json");
  writePaper("active-4");
  const withCorrupt = await decideScheduledRun([], cfg, inboxDir, { minInbox: 5, workDir }, {
    fetchJson: async () => okUsage,
  });
  assert.equal(withCorrupt.action, "run");
  if (withCorrupt.action === "run") {
    assert.equal(withCorrupt.totalInboxCount, 10);
    assert.equal(withCorrupt.givenUpCount, 5);
    assert.equal(withCorrupt.inboxCount, 5);
    assert.equal(withCorrupt.fillInbox, false);
  }
});

test("scheduled-run-cli: 判定ログと --env に総数・打ち切り済み数・処理可能数を出力する", () => {
  const tmp = mkdtempSync(join(tmpdir(), "test-sched-cli-given-up-"));
  try {
    const inboxDir = join(tmp, "inbox");
    const workDir = join(tmp, "work");
    const mockBin = join(tmp, "bin");
    mkdirSync(inboxDir, { recursive: true });
    mkdirSync(join(workDir, "p1"), { recursive: true });
    mkdirSync(join(workDir, "p2"), { recursive: true });
    mkdirSync(mockBin, { recursive: true });
    writeFileSync(join(mockBin, "ps"), "#!/bin/sh\necho 'COMMAND'\n", { mode: 0o755 });
    writeFileSync(join(inboxDir, "p1.pdf"), "%PDF-1.4");
    writeFileSync(join(inboxDir, "p2.pdf"), "%PDF-1.4");
    writeFileSync(join(inboxDir, "p3.pdf"), "%PDF-1.4");
    writeFileSync(join(workDir, "p1", "state.json"), JSON.stringify({ giveUp: { at: "2026-12-01T00:00:00Z", reason: "test" } }));
    writeFileSync(join(workDir, "p2", "state.json"), JSON.stringify({ giveUp: { at: "2026-12-01T00:00:00Z", reason: "test" } }));

    const cliPath = fileURLToPath(new URL("./scheduled-run-cli.ts", import.meta.url));
    const cliEnv = {
      ...process.env,
      PATH: `${mockBin}:${process.env.PATH ?? ""}`,
      INBOX_MIN_PAPERS: "5",
      CHROME_USER_DATA_DIR: join(tmp, "chrome-profile"),
    };
    const envOut = execFileSync(
      process.execPath,
      ["--import", "tsx", cliPath, "--env", "--inbox", inboxDir, "--work", workDir, "--ignore-notebook-quota"],
      { encoding: "utf8", env: cliEnv },
    );
    assert.match(envOut, /^INBOX_COUNT=1$/m);
    assert.match(envOut, /^TOTAL_INBOX_COUNT=3$/m);
    assert.match(envOut, /^GIVEN_UP_COUNT=2$/m);
    assert.match(envOut, /^NEEDS_FILL=true$/m);

    const logOut = execFileSync(
      process.execPath,
      ["--import", "tsx", cliPath, "--inbox", inboxDir, "--work", workDir, "--ignore-notebook-quota"],
      { encoding: "utf8", env: cliEnv },
    );
    assert.match(logOut, /\[実行判定\] inbox 未処理: 処理可能 1 件 \/ 打ち切り済み 2 件 \/ 合計 3 件 \(しきい値: 5 件\) -> 補充: 必要/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("scripts/scheduled-run.sh: すべて打ち切り済みで補充しても増えないときは stopped (all_given_up) になる", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "test-sched-all-given-up-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const scriptPath = fileURLToPath(new URL("../scripts/scheduled-run.sh", import.meta.url));
  const mockBin = join(tmp, "bin");
  mkdirSync(mockBin, { recursive: true });
  const mockNpm = join(mockBin, "npm");
  const statusPath = join(tmp, "status.json");
  const lockDir = join(tmp, "lock");
  const logFile = join(tmp, "scheduled.log");

  writeFileSync(mockNpm, `#!/bin/sh
set -eu
case "$*" in
  "run --silent scheduled-decide -- --env")
    printf 'ACTION=run\\nNEEDS_FILL=true\\nINBOX_COUNT=0\\nTOTAL_INBOX_COUNT=6\\nGIVEN_UP_COUNT=6\\nMIN_INBOX=5\\nEXIT_CODE=0\\nDETAIL=ok\\n'
    ;;
  "run fill-inbox")
    echo "補充できる新しい論文がありません"
    ;;
  "start -- --headless --exit-on-quota")
    printf '%s\n' '{"completed":0,"failed":0,"gave_up":0,"inbox_count":0,"given_up_count":6}' > "$PAPER_PIPELINE_RUN_REPORT_PATH"
    ;;
  *)
    echo "unexpected npm: $*" >&2
    exit 99
    ;;
esac
`, { mode: 0o755 });

  execFileSync("/bin/bash", [scriptPath], {
    env: {
      ...process.env,
      PATH: [mockBin, "/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".nvm/current/bin"), process.env.PATH].join(":"),
      PAPER_PIPELINE_STATUS_PATH: statusPath,
      PAPER_PIPELINE_NOTIFICATIONS: "off",
      SCHEDULED_LOCK_DIR: lockDir,
      SCHEDULED_LOG_FILE: logFile,
    },
    timeout: 10_000,
    stdio: "pipe",
  });

  const status = JSON.parse(readFileSync(statusPath, "utf8"));
  assert.equal(status.result, "stopped");
  assert.equal(status.reason, "all_given_up");
  assert.match(status.message, /6 本/);
  assert.match(status.next_action, /--retry-given-up/);
  assert.ok(status.incident_id);
});

test("runCatchingLogin: Edu Share の未ログインは --no-reveal-login で終了コード 15 となり service=EduShare を記録する", async () => {
  const dummySession = { page: {} } as unknown as BrowserSession;
  const cfg = { noRevealLogin: true } as AppConfig;
  let capturedService: string | null = null;
  let exitCode: number | null = null;

  await assert.rejects(
    async () => {
      await runCatchingLogin(
        dummySession,
        cfg,
        async () => {
          throw new NeedVisibleChromeError("Edu Share", "https://edushare.example.test/auth/login");
        },
        {
          onLoginRequired: (err) => {
            capturedService = loginService(err.context, err.url);
            throw new Error(`stop:${capturedService}`);
          },
          exit: (code) => {
            exitCode = code;
            throw new Error(`exit:${code}`);
          },
        },
      );
    },
    /stop:EduShare/,
  );
  assert.equal(capturedService, "EduShare");

  await assert.rejects(
    async () => {
      await runCatchingLogin(
        dummySession,
        cfg,
        async () => {
          throw new NeedVisibleChromeError("Edu Share", "https://edushare.example.test/auth/login");
        },
        {
          closeBrowser: async () => {},
          exit: (code) => {
            exitCode = code;
            throw new Error(`exit:${code}`);
          },
        },
      );
    },
    /exit:15/,
  );
  assert.equal(exitCode, EXIT_LOGIN_REQUIRED);
});
