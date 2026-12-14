import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  nextWaitingCheckAt,
  decideIdleAction,
  decideOrchestratorExitCode,
  detectProgress,
  formatExitOnQuotaMessage,
  formatExitOnWaitingMessage,
  getPaperWaitingStage,
  isMainModule,
  orchestrate,
  resolveWorkerSpawn,
  EXIT_WAITING_TIMEOUT,
} from "./orchestrate.ts";
import type { SchedJob } from "./schedule.ts";
import { emptyState, loadState, saveState, STUDIO_STAGES, type PaperState } from "./state.ts";
import { EXIT_QUOTA, STUDIO_HARVEST_ONLY_ARG, type NotebookQuotaPause } from "./notebook-quota.ts";
import { EXIT_REPEATED_FAILURE, type RunReport } from "./run-report.ts";
import { writeDoneMarker } from "./inbox.ts";
import { EXIT_LOGIN_REQUIRED } from "./human.ts";

function makeJob(partial: Partial<SchedJob> & Pick<SchedJob, "id">): SchedJob {
  return {
    mtime: 0,
    status: "ready",
    nextCheckAt: 0,
    attempts: 0,
    source: "inbox",
    kickoffBegun: false,
    kickoffSettled: true,
    harvestable: false,
    ...partial,
  };
}

test("Studio 上限の通知後は収集だけ続け、次の回では生成を再開する", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pp-studio-quota-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inboxDir = join(dir, "inbox");
  const workDir = join(dir, "work");
  mkdirSync(inboxDir);
  for (const stem of ["a", "b", "c"]) {
    const filename = `${stem}.pdf`;
    const inboxPdfPath = join(inboxDir, filename);
    const paperDir = join(workDir, stem);
    mkdirSync(paperDir, { recursive: true });
    writeFileSync(inboxPdfPath, "%PDF-1.4 dummy");
    const state = emptyState({ filename, inboxPdfPath, paperDir });
    state.completed = stem === "b" ? ["sci-upload"] : ["sci-upload", "sci-meta"];
    state.filesPaste = `${filename}\nPaper ${stem}\n2024 · Ada Lovelace\narXiv`;
    saveState(state);
  }
  const cfg = {
    inboxDir, workDir, holdDir: join(dir, "hold"), duplicatesDir: join(dir, "duplicates"),
    onlyFilename: "", headed: false, studioGenerate: [...STUDIO_STAGES], studioSkip: [],
    studioGenerateExplicit: false, newestFirst: false, exitOnQuota: true, maxWaitingMinutes: 0,
    noRevealLogin: false, fromStage: null, stopOnError: false, ignoreNotebookQuota: true,
    notebookQuotaUrls: [], notebookQuotaFiles: [], notebookShortStopPercent: 85,
    notebookWeeklyStopPercent: 100,
  };
  for (const exitOnQuota of [true, false]) {
    const calls: [string, boolean][] = [];
    const code = await orchestrate({ ...cfg, exitOnQuota }, {}, {
      sleep: async () => {},
      runWorker: async (args, onStudioQuota) => {
        const filename = args[args.indexOf("--only") + 1];
        calls.push([filename, args.includes(STUDIO_HARVEST_ONLY_ARG)]);
        assert.ok(calls.length <= 2);
        if (filename === "a.pdf") onStudioQuota();
        return EXIT_QUOTA;
      },
    });
    assert.deepEqual(calls, [["a.pdf", false], ["b.pdf", true]]);
    assert.equal(code, exitOnQuota ? 11 : 0);
  }
  const resumed: string[] = [];
  assert.equal(await orchestrate(cfg, {}, {
    sleep: async () => {},
    runWorker: async (args) => {
      assert.ok(!args.includes(STUDIO_HARVEST_ONLY_ARG));
      resumed.push(args[args.indexOf("--only") + 1]);
      return 0;
    },
  }), 0);
  assert.deepEqual(resumed, ["a.pdf", "b.pdf", "c.pdf"]);
});

test("ログインまたは追加確認が必要な場合は論文を打ち切らず、残りの処理を開始しない", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pp-login-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inboxDir = join(dir, "inbox");
  const workDir = join(dir, "work");
  mkdirSync(inboxDir);
  for (const stem of ["a", "b"]) {
    writeFileSync(join(inboxDir, `${stem}.pdf`), "%PDF-1.4 dummy");
  }
  const attempted: string[] = [];
  const report: RunReport = { completed: 0, failed: 0, gave_up: 0, inbox_count: 0 };
  const code = await orchestrate({
    inboxDir, workDir, holdDir: join(dir, "hold"), duplicatesDir: join(dir, "duplicates"),
    onlyFilename: "", headed: false, studioGenerate: [...STUDIO_STAGES], studioSkip: [],
    studioGenerateExplicit: false, newestFirst: false, exitOnQuota: true, maxWaitingMinutes: 0,
    noRevealLogin: true, fromStage: null, stopOnError: false, ignoreNotebookQuota: true,
    notebookQuotaUrls: [], notebookQuotaFiles: [], notebookShortStopPercent: 85,
    notebookWeeklyStopPercent: 100,
  }, { report }, {
    sleep: async () => {},
    runWorker: async (args, _quota, onStop) => {
      onStop({ reason: "login_required", service: "EduShare" });
      attempted.push(args[args.indexOf("--only") + 1]);
      assert.equal(attempted.length, 1);
      return EXIT_LOGIN_REQUIRED;
    },
  });
  assert.equal(code, EXIT_LOGIN_REQUIRED);
  assert.deepEqual(report, {
    completed: 0, failed: 0, gave_up: 0, inbox_count: 2,
    stop: { reason: "login_required", service: "EduShare" },
  });
  const [filename] = attempted;
  const paperDir = join(workDir, filename.replace(/\.pdf$/, ""));
  const state = loadState(paperDir, emptyState({ filename, inboxPdfPath: join(inboxDir, filename), paperDir }));
  assert.equal(state.giveUp, undefined);
});

test("resolveWorkerSpawn: 事前変換済み JS (dist) で動くときは tsx を使わず node dist/cli.js を起動する", () => {
  const result = resolveWorkerSpawn(["--only", "paper.pdf", "--headless"], {
    metaUrl: "file:///path/to/tools/paper-pipeline/dist/orchestrate.js",
    distCliExists: true,
  });

  assert.equal(result.command, process.execPath);
  assert.equal(result.spawnArgs[0].endsWith("dist/cli.js"), true);
  assert.equal(result.spawnArgs.some((arg) => arg.includes("tsx")), false);
  assert.deepEqual(result.spawnArgs.slice(1), ["--only", "paper.pdf", "--headless"]);
});

test("resolveWorkerSpawn: TypeScript 実行時または dist が無いときは tsx src/cli.ts にフォールバックする", () => {
  const fromTs = resolveWorkerSpawn(["--only", "paper.pdf"], {
    metaUrl: "file:///path/to/tools/paper-pipeline/src/orchestrate.ts",
    distCliExists: true,
  });
  assert.equal(fromTs.command, process.execPath);
  assert.equal(fromTs.spawnArgs[0].endsWith("node_modules/tsx/dist/cli.mjs"), true);
  assert.equal(fromTs.spawnArgs[1].endsWith("src/cli.ts"), true);
  assert.deepEqual(fromTs.spawnArgs.slice(2), ["--only", "paper.pdf"]);

  const noDist = resolveWorkerSpawn(["--only", "paper.pdf"], {
    metaUrl: "file:///path/to/tools/paper-pipeline/dist/orchestrate.js",
    distCliExists: false,
  });
  assert.equal(noDist.command, process.execPath);
  assert.equal(noDist.spawnArgs[0].endsWith("node_modules/tsx/dist/cli.mjs"), true);
  assert.equal(noDist.spawnArgs[1].endsWith("src/cli.ts"), true);
});

test("resolveWorkerSpawn: 引数 opts を省略した場合も実行環境に応じて起動引数を返す", () => {
  const defaultSpawn = resolveWorkerSpawn(["--only", "test.pdf"]);
  assert.equal(defaultSpawn.command, process.execPath);
  assert.equal(defaultSpawn.spawnArgs.length >= 2, true);
  assert.equal(defaultSpawn.spawnArgs.includes("--only"), true);
  assert.equal(defaultSpawn.spawnArgs.includes("test.pdf"), true);
});

test("isMainModule: 直接実行時のみ真になり、別モジュールからのインポートや未定義では偽になる", () => {
  assert.equal(isMainModule(import.meta.url, null), false);
  assert.equal(isMainModule(import.meta.url, "/non/existent/path/file.js"), false);
  assert.equal(isMainModule(), false);
  assert.equal(isMainModule(import.meta.url, fileURLToPath(import.meta.url)), true);
});

test("decideIdleAction: generationBlocked かつ収穫可能ジョブなし、exitOnQuota=true で終了 (exit)", () => {
  const pause: NotebookQuotaPause = {
    reason: "short",
    until: Date.parse("2026-11-01T15:00:00+09:00"),
    untilLabel: "2026-11-01 15:00",
    used: 92.5,
    stopPercent: 85,
  };
  const jobs = [
    makeJob({ id: "a.pdf", status: "ready", harvestable: false }),
    makeJob({ id: "b.pdf", status: "waiting", harvestable: false }),
    makeJob({ id: "c.pdf", status: "done", harvestable: false }),
    makeJob({ id: "d.pdf", status: "failed", harvestable: false }),
  ];

  const result = decideIdleAction(
    { kind: "idle", sleepMs: 60_000 },
    {
      generationBlocked: true,
      jobs,
      exitOnQuota: true,
      pause,
    },
  );

  assert.deepEqual(result, {
    action: "exit",
    pause,
    pendingPapers: 2,
  });
});

test("decideIdleAction: generationBlocked かつ収穫可能ジョブなし、exitOnQuota=false (既定) で待機 (wait_quota)", () => {
  const pause: NotebookQuotaPause = {
    reason: "short",
    until: Date.parse("2026-11-01T15:00:00+09:00"),
    untilLabel: "2026-11-01 15:00",
    used: 90,
    stopPercent: 85,
  };
  const jobs = [
    makeJob({ id: "a.pdf", status: "waiting", harvestable: false }),
  ];

  const result = decideIdleAction(
    { kind: "idle", sleepMs: 60_000 },
    {
      generationBlocked: true,
      jobs,
      exitOnQuota: false,
      pause,
    },
  );

  assert.deepEqual(result, {
    action: "wait_quota",
  });
});

test("decideIdleAction: generationBlocked かつ exitOnQuota=true でも、収穫可能作業が残っている間は exit せず sleep", () => {
  const pause: NotebookQuotaPause = {
    reason: "weekly",
    until: Date.parse("2026-11-05T12:00:00+09:00"),
    untilLabel: "2026-11-05 12:00",
    used: 100,
    stopPercent: 100,
  };

  // 1) harvestable かつ ready の論文がある場合
  const jobsWithReadyHarvest = [
    makeJob({ id: "gen.pdf", status: "waiting", harvestable: false }),
    makeJob({ id: "harvest-ready.pdf", status: "ready", harvestable: true }),
  ];
  const res1 = decideIdleAction(
    { kind: "idle", sleepMs: 5_000 },
    {
      generationBlocked: true,
      jobs: jobsWithReadyHarvest,
      exitOnQuota: true,
      pause,
    },
  );
  assert.deepEqual(res1, {
    action: "sleep",
    sleepMs: 5_000,
    generationBlocked: true,
  });

  // 2) harvestable かつ waiting（クールダウン待ち等）の論文がある場合
  const jobsWithWaitingHarvest = [
    makeJob({ id: "gen.pdf", status: "waiting", harvestable: false }),
    makeJob({ id: "harvest-wait.pdf", status: "waiting", harvestable: true }),
  ];
  const res2 = decideIdleAction(
    { kind: "idle", sleepMs: 15_000 },
    {
      generationBlocked: true,
      jobs: jobsWithWaitingHarvest,
      exitOnQuota: true,
      pause,
    },
  );
  assert.deepEqual(res2, {
    action: "sleep",
    sleepMs: 15_000,
    generationBlocked: true,
  });
});

test("decideIdleAction: generationBlocked=false の通常アイドルでは通常 sleep", () => {
  const jobs = [
    makeJob({ id: "a.pdf", status: "waiting", harvestable: false }),
  ];
  const result = decideIdleAction(
    { kind: "idle", sleepMs: 10_000 },
    {
      generationBlocked: false,
      jobs,
      exitOnQuota: true,
    },
  );
  assert.deepEqual(result, {
    action: "sleep",
    sleepMs: 10_000,
    generationBlocked: false,
  });
});

test("formatExitOnQuotaMessage: 短期枠・週枠のラベル、使用率、リセット時刻、途中の論文数を出力する", () => {
  const shortPause: NotebookQuotaPause = {
    reason: "short",
    until: Date.parse("2026-11-01T15:30:00+09:00"),
    untilLabel: "2026-11-01 15:30",
    used: 88.5,
    stopPercent: 85,
  };
  const msgShort = formatExitOnQuotaMessage(shortPause, 3);
  assert.ok(msgShort.includes("短期枠"), "短期枠を含む");
  assert.ok(msgShort.includes("88.5%"), "使用率を含む");
  assert.ok(msgShort.includes("2026-11-01 15:30"), "リセット時刻を含む");
  assert.ok(msgShort.includes("途中の論文: 3 件"), "途中の論文数を含む");

  const weeklyPause: NotebookQuotaPause = {
    reason: "weekly",
    until: Date.parse("2026-11-08T10:00:00+09:00"),
    untilLabel: "",
    used: 100,
    stopPercent: 100,
  };
  const msgWeekly = formatExitOnQuotaMessage(weeklyPause, 0);
  assert.ok(msgWeekly.includes("週枠"), "週枠を含む");
  assert.ok(msgWeekly.includes("100%"), "使用率を含む");
  assert.ok(msgWeekly.includes("2026-11-08 10:00"), "formatJst によるリセット時刻を含む");
  assert.ok(msgWeekly.includes("途中の論文: 0 件"), "途中の論文数を含む");
});

test("decideOrchestratorExitCode: loginRequired が最優先で 15 を返し、exitedOnQuota が 11、failed が 1、正常が 0", () => {
  // ログイン切れは最優先（exitedOnQuota や過去の失敗があっても 15）
  assert.equal(
    decideOrchestratorExitCode({ loginRequired: true, exitedOnQuota: true, failedCount: 2 }),
    EXIT_LOGIN_REQUIRED,
  );
  assert.equal(
    decideOrchestratorExitCode({ loginRequired: true, exitedOnQuota: false, failedCount: 0 }),
    EXIT_LOGIN_REQUIRED,
  );

  // 利用枠終了は失敗より優先（11）
  assert.equal(
    decideOrchestratorExitCode({ loginRequired: false, exitedOnQuota: true, failedCount: 3 }),
    EXIT_QUOTA,
  );
  assert.equal(
    decideOrchestratorExitCode({ loginRequired: false, exitedOnQuota: true, failedCount: 0 }),
    EXIT_QUOTA,
  );

  // 失敗がある場合は 1
  assert.equal(
    decideOrchestratorExitCode({ loginRequired: false, exitedOnQuota: false, failedCount: 1 }),
    1,
  );

  // 全て正常終了時は 0
  assert.equal(
    decideOrchestratorExitCode({ loginRequired: false, exitedOnQuota: false, failedCount: 0 }),
    0,
  );

  // 生成待ちタイムアウト終了時は 16 (EXIT_WAITING_TIMEOUT)
  assert.equal(
    decideOrchestratorExitCode({ loginRequired: false, exitedOnQuota: false, exitedOnWaitingTimeout: true, failedCount: 0 }),
    EXIT_WAITING_TIMEOUT,
  );
  // ログイン切れは生成待ちタイムアウトより優先 (15)
  assert.equal(
    decideOrchestratorExitCode({ loginRequired: true, exitedOnQuota: false, exitedOnWaitingTimeout: true, failedCount: 0 }),
    EXIT_LOGIN_REQUIRED,
  );
});

test("decideIdleAction: maxWaitingMinutes 超過かつ収穫可能ジョブなしで終了 (exit_waiting)", () => {
  const jobs = [
    makeJob({ id: "paper1.pdf", status: "waiting", harvestable: false }),
    makeJob({ id: "paper2.pdf", status: "waiting", harvestable: false }),
    makeJob({ id: "done.pdf", status: "done", harvestable: false }),
  ];

  const now = Date.now();
  const waitingSince = now - 65 * 60_000; // 65分前

  const result = decideIdleAction(
    { kind: "idle", sleepMs: 60_000 },
    {
      generationBlocked: false,
      jobs,
      exitOnQuota: false,
      maxWaitingMinutes: 60,
      waitingSince,
      now,
      getWaitingStage: (id) => (id === "paper1.pdf" ? "nlm-video" : "nlm-slides"),
    },
  );

  assert.deepEqual(result, {
    action: "exit_waiting",
    waitingPapers: [
      { filename: "paper1.pdf", stage: "nlm-video" },
      { filename: "paper2.pdf", stage: "nlm-slides" },
    ],
    elapsedMinutes: 65,
  });
});

test("decideIdleAction: maxWaitingMinutes 未満なら sleep を返す", () => {
  const jobs = [
    makeJob({ id: "paper1.pdf", status: "waiting", harvestable: false }),
  ];

  const now = Date.now();
  const waitingSince = now - 30 * 60_000; // 30分前（しきい値 60 分未満）

  const result = decideIdleAction(
    { kind: "idle", sleepMs: 45_000 },
    {
      generationBlocked: false,
      jobs,
      exitOnQuota: false,
      maxWaitingMinutes: 60,
      waitingSince,
      now,
    },
  );

  assert.deepEqual(result, {
    action: "sleep",
    sleepMs: 45_000,
    generationBlocked: false,
  });
});

test("decideIdleAction: maxWaitingMinutes 超過でも収穫可能作業が残っていれば exit_waiting せず sleep", () => {
  const jobs = [
    makeJob({ id: "waiting.pdf", status: "waiting", harvestable: false }),
    makeJob({ id: "harvest-ready.pdf", status: "ready", harvestable: true }),
  ];

  const now = Date.now();
  const waitingSince = now - 70 * 60_000;

  const result = decideIdleAction(
    { kind: "idle", sleepMs: 10_000 },
    {
      generationBlocked: false,
      jobs,
      exitOnQuota: false,
      maxWaitingMinutes: 60,
      waitingSince,
      now,
    },
  );

  assert.deepEqual(result, {
    action: "sleep",
    sleepMs: 10_000,
    generationBlocked: false,
  });
});

test("decideIdleAction: maxWaitingMinutes が 0（無効）のときは時間超過でも sleep", () => {
  const jobs = [
    makeJob({ id: "waiting.pdf", status: "waiting", harvestable: false }),
  ];

  const now = Date.now();
  const waitingSince = now - 120 * 60_000;

  const result = decideIdleAction(
    { kind: "idle", sleepMs: 30_000 },
    {
      generationBlocked: false,
      jobs,
      exitOnQuota: false,
      maxWaitingMinutes: 0,
      waitingSince,
      now,
    },
  );

  assert.deepEqual(result, {
    action: "sleep",
    sleepMs: 30_000,
    generationBlocked: false,
  });
});

test("formatExitOnWaitingMessage: 待機中の論文と段階、経過時間を出力する", () => {
  const msg = formatExitOnWaitingMessage(
    [
      { filename: "2607.07405v2.pdf", stage: "nlm-video" },
      { filename: "2607.27250v1.pdf", stage: "nlm-video" },
    ],
    60,
  );
  assert.ok(msg.includes("60 分"), "経過分を含む");
  assert.ok(msg.includes("2607.07405v2.pdf (nlm-video)"), "論文名と段階を含む");
  assert.ok(msg.includes("2607.27250v1.pdf (nlm-video)"), "論文名と段階を含む");
});

test("detectProgress: 完了コードや成果物・完了段階の増加を進展と判定し、未変化の待機や失敗は偽を返す", () => {
  const baseState: PaperState = emptyState({
    filename: "test.pdf",
    inboxPdfPath: "/inbox/test.pdf",
    paperDir: "/work/test",
  });
  baseState.completed = ["nlm-upload"];

  // code === 0 は進展
  assert.equal(detectProgress(baseState, baseState, 0), true);

  // 待機中（EXIT_WAITING）で状態変化なしは進展なし
  assert.equal(detectProgress(baseState, baseState, 10), false);

  // 失敗（code 1）で状態変化なしは進展なし
  assert.equal(detectProgress(baseState, baseState, 1), false);

  // 完了段階が増えたときは進展
  const progressedCompleted: PaperState = {
    ...baseState,
    completed: ["nlm-upload", "nlm-slides"],
  };
  assert.equal(detectProgress(baseState, progressedCompleted, 10), true);

  // videoMp4Path が新たに保存されたときは進展
  const progressedVideo: PaperState = {
    ...baseState,
    videoMp4Path: "/work/test/video.mp4",
  };
  assert.equal(detectProgress(baseState, progressedVideo, 10), true);
});

test("getPaperWaitingStage: waitingFor, kickoffRetryStage, completed から適切な待機段階を返す", () => {
  const mk = (over: Partial<PaperState>): PaperState => ({
    ...emptyState({ filename: "a.pdf", inboxPdfPath: "", paperDir: "" }),
    ...over,
  });

  // waitingFor があれば最優先
  assert.equal(
    getPaperWaitingStage(mk({ waitingFor: "nlm-quiz" })),
    "nlm-quiz",
  );

  // kickoffRetryStage があれば次に優先
  assert.equal(
    getPaperWaitingStage(mk({ kickoffRetryStage: "nlm-slides" })),
    "nlm-slides",
  );

  // アップロード済みなら nlm-video
  assert.equal(
    getPaperWaitingStage(mk({ completed: ["nlm-upload"] })),
    "nlm-video",
  );

  // 未アップロードなら nlm-upload
  assert.equal(
    getPaperWaitingStage(mk({ completed: [] })),
    "nlm-upload",
  );
});


test("waiting worker は未開始段階が残っていても再確認時刻まで休む", () => {
  assert.equal(nextWaitingCheckAt("nlm-video", 0, 100), 60_100);
  assert.equal(nextWaitingCheckAt("nlm-video", 180_100, 100), 180_100);
  assert.equal(nextWaitingCheckAt("nlm-quiz", 0, 100), 20_100);
});

test("同じ段階・同じ種類の失敗が連続 N 件で実行を止め、論文の失敗回数・打ち切りを増やさない", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pp-repeated-fail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inboxDir = join(dir, "inbox");
  const workDir = join(dir, "work");
  mkdirSync(inboxDir);
  for (const stem of ["a", "b", "c", "d"]) {
    writeFileSync(join(inboxDir, `${stem}.pdf`), "%PDF-1.4 dummy");
  }
  const attempted: string[] = [];
  const report: RunReport = { completed: 0, failed: 0, gave_up: 0, inbox_count: 0 };
  const prevEnv = process.env.PAPER_PIPELINE_REPEATED_FAILURE_COUNT;
  process.env.PAPER_PIPELINE_REPEATED_FAILURE_COUNT = "3";
  t.after(() => {
    if (prevEnv === undefined) delete process.env.PAPER_PIPELINE_REPEATED_FAILURE_COUNT;
    else process.env.PAPER_PIPELINE_REPEATED_FAILURE_COUNT = prevEnv;
  });
  const code = await orchestrate({
    inboxDir, workDir, holdDir: join(dir, "hold"), duplicatesDir: join(dir, "duplicates"),
    onlyFilename: "", headed: false, studioGenerate: [...STUDIO_STAGES], studioSkip: [],
    studioGenerateExplicit: false, newestFirst: false, exitOnQuota: true, maxWaitingMinutes: 0,
    noRevealLogin: true, fromStage: null, stopOnError: false, ignoreNotebookQuota: true,
    notebookQuotaUrls: [], notebookQuotaFiles: [], notebookShortStopPercent: 85,
    notebookWeeklyStopPercent: 100,
  }, { report }, {
    sleep: async () => {},
    runWorker: async (args) => {
      const filename = args[args.indexOf("--only") + 1];
      attempted.push(filename);
      const stem = filename.replace(/\.pdf$/, "");
      const paperDir = join(workDir, stem);
      mkdirSync(paperDir, { recursive: true });
      const state = emptyState({ filename, inboxPdfPath: join(inboxDir, filename), paperDir });
      state.lastError = "locator.click: Timeout 30000ms exceeded.";
      state.lastFailure = { stage: "edushare-scispace-meta", kind: "timeout:locator.click" };
      saveState(state);
      return 1;
    },
  });
  assert.equal(code, EXIT_REPEATED_FAILURE);
  assert.equal(attempted.length, 3);
  assert.equal(report.failed, 0);
  assert.equal(report.gave_up, 0);
  assert.equal(report.failures?.length, 3);
  assert.deepEqual(report.failures?.[0], { stage: "edushare-scispace-meta", kind: "timeout:locator.click" });
  assert.equal(report.stop?.reason, "repeated_failure");
  if (report.stop?.reason === "repeated_failure") {
    assert.equal(report.stop.stage, "edushare-scispace-meta");
    assert.equal(report.stop.kind, "timeout:locator.click");
    assert.equal(report.stop.count, 3);
    assert.ok(report.stop.failureDir?.endsWith("/failures"));
  }
  for (const stem of ["a", "b", "c", "d"]) {
    const state = loadState(join(workDir, stem), emptyState({
      filename: `${stem}.pdf`,
      inboxPdfPath: join(inboxDir, `${stem}.pdf`),
      paperDir: join(workDir, stem),
    }));
    assert.equal(state.giveUp, undefined);
  }
});

test("種類の違う失敗が混ざる場合や間に完了がある場合は repeated_failure で止めない", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pp-repeated-reset-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inboxDir = join(dir, "inbox");
  const workDir = join(dir, "work");
  mkdirSync(inboxDir);
  for (const stem of ["a", "b", "c", "d"]) {
    writeFileSync(join(inboxDir, `${stem}.pdf`), "%PDF-1.4 dummy");
  }
  const report: RunReport = { completed: 0, failed: 0, gave_up: 0, inbox_count: 0 };
  let call = 0;
  const code = await orchestrate({
    inboxDir, workDir, holdDir: join(dir, "hold"), duplicatesDir: join(dir, "duplicates"),
    onlyFilename: "", headed: false, studioGenerate: [...STUDIO_STAGES], studioSkip: [],
    studioGenerateExplicit: false, newestFirst: false, exitOnQuota: true, maxWaitingMinutes: 0,
    noRevealLogin: true, fromStage: null, stopOnError: false, ignoreNotebookQuota: true,
    notebookQuotaUrls: [], notebookQuotaFiles: [], notebookShortStopPercent: 85,
    notebookWeeklyStopPercent: 100,
  }, { report, repeatedFailureCount: 2 }, {
    sleep: async () => {},
    runWorker: async (args) => {
      call += 1;
      const filename = args[args.indexOf("--only") + 1];
      const stem = filename.replace(/\.pdf$/, "");
      const paperDir = join(workDir, stem);
      mkdirSync(paperDir, { recursive: true });
      const state = emptyState({ filename, inboxPdfPath: join(inboxDir, filename), paperDir });
      if (call === 2) {
        state.lastFailure = { stage: "scispace-meta", kind: "other_error" };
        saveState(state);
        return 1;
      }
      if (call === 4) {
        writeDoneMarker(paperDir);
        saveState(state);
        return 0;
      }
      if (call <= 5) {
        state.lastFailure = { stage: "edushare-scispace-meta", kind: "timeout:locator.click" };
        saveState(state);
        return 1;
      }
      writeDoneMarker(paperDir);
      saveState(state);
      return 0;
    },
  });
  assert.equal(code, 0);
  assert.equal(report.stop, undefined);
  assert.equal(report.completed, 4);
  assert.equal(report.failed, 0);
  assert.equal(report.failures?.length, 4);
});

test("1 本の論文だけが同じ失敗を繰り返す場合は repeated_failure にせず通常の打ち切りにする", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pp-single-paper-fail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inboxDir = join(dir, "inbox");
  const workDir = join(dir, "work");
  mkdirSync(inboxDir);
  writeFileSync(join(inboxDir, "a.pdf"), "%PDF-1.4 dummy");
  const report: RunReport = { completed: 0, failed: 0, gave_up: 0, inbox_count: 0 };
  let fakeNow = Date.now();
  const origNow = Date.now;
  Date.now = () => fakeNow;
  t.after(() => { Date.now = origNow; });
  const code = await orchestrate({
    inboxDir, workDir, holdDir: join(dir, "hold"), duplicatesDir: join(dir, "duplicates"),
    onlyFilename: "", headed: false, studioGenerate: [...STUDIO_STAGES], studioSkip: [],
    studioGenerateExplicit: false, newestFirst: false, exitOnQuota: true, maxWaitingMinutes: 0,
    noRevealLogin: true, fromStage: null, stopOnError: false, ignoreNotebookQuota: true,
    notebookQuotaUrls: [], notebookQuotaFiles: [], notebookShortStopPercent: 85,
    notebookWeeklyStopPercent: 100,
  }, { report, repeatedFailureCount: 3 }, {
    sleep: async (ms) => { fakeNow += ms + 1; },
    runWorker: async (args) => {
      const filename = args[args.indexOf("--only") + 1];
      const paperDir = join(workDir, filename.replace(/\.pdf$/, ""));
      mkdirSync(paperDir, { recursive: true });
      const state = emptyState({ filename, inboxPdfPath: join(inboxDir, filename), paperDir });
      state.lastFailure = { stage: "edushare-scispace-meta", kind: "timeout:locator.click" };
      saveState(state);
      return 1;
    },
  });
  assert.equal(code, 1);
  assert.equal(report.stop, undefined);
  assert.equal(report.gave_up, 1);
  const state = loadState(join(workDir, "a"), emptyState({
    filename: "a.pdf",
    inboxPdfPath: join(inboxDir, "a.pdf"),
    paperDir: join(workDir, "a"),
  }));
  assert.ok(state.giveUp);
});

test("前回実行の古い lastFailure はワーカー起動前に消され、今回の失敗として数えない", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pp-stale-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inboxDir = join(dir, "inbox");
  const workDir = join(dir, "work");
  mkdirSync(inboxDir);
  for (const stem of ["a", "b"]) {
    const filename = `${stem}.pdf`;
    const inboxPdfPath = join(inboxDir, filename);
    const paperDir = join(workDir, stem);
    mkdirSync(paperDir, { recursive: true });
    writeFileSync(inboxPdfPath, "%PDF-1.4 dummy");
    const state = emptyState({ filename, inboxPdfPath, paperDir });
    state.lastFailure = { stage: "edushare-scispace-meta", kind: "timeout:locator.click" };
    saveState(state);
  }
  const report: RunReport = { completed: 0, failed: 0, gave_up: 0, inbox_count: 0 };
  const code = await orchestrate({
    inboxDir, workDir, holdDir: join(dir, "hold"), duplicatesDir: join(dir, "duplicates"),
    onlyFilename: "", headed: false, studioGenerate: [...STUDIO_STAGES], studioSkip: [],
    studioGenerateExplicit: false, newestFirst: false, exitOnQuota: true, maxWaitingMinutes: 0,
    noRevealLogin: true, fromStage: null, stopOnError: true, ignoreNotebookQuota: true,
    notebookQuotaUrls: [], notebookQuotaFiles: [], notebookShortStopPercent: 85,
    notebookWeeklyStopPercent: 100,
  }, { report, repeatedFailureCount: 2 }, {
    sleep: async () => {},
    runWorker: async (args) => {
      const filename = args[args.indexOf("--only") + 1];
      const paperDir = join(workDir, filename.replace(/\.pdf$/, ""));
      const state = loadState(paperDir, emptyState({ filename, inboxPdfPath: join(inboxDir, filename), paperDir }));
      assert.equal(state.lastFailure, undefined);
      return 1;
    },
  });
  assert.equal(code, 1);
  assert.equal(report.stop, undefined);
  assert.equal(report.failures, undefined);
});
