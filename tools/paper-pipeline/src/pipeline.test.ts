import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import type { AppConfig } from "./config.ts";
import { emptyState, loadState, saveState } from "./state.ts";
import { MAX_DESC_REPAIR_ATTEMPTS, processOnePaper, repairPaperDescriptions, repairSciSpaceCardMeta } from "./pipeline.ts";
import { harvestBackoffMs } from "./waiting.ts";

for (const outcome of ["failure", "success", "scan"] as const) {
  test(`説明補修: ${outcome}・予約を開く前に永続化し、クールダウンと上限を守る`, async () => {
    const root = mkdtempSync(join(tmpdir(), "desc-repair-"));
    try {
      const state = emptyState({ filename: "paper.pdf", paperDir: join(root, "paper"), inboxPdfPath: join(root, "paper.pdf") });
      writeFileSync(state.inboxPdfPath, "%PDF-1.4 dummy");
      state.eduShareTestId = "test";
      state.eduShareTestUrl = "https://example.test/tests/test";
      saveState(state);
      const cfg = { workDir: root, onlyFilename: "paper.pdf", scispaceFolderUrl: "https://example.test/folder" } as AppConfig;
      let now = Date.parse("2026-10-19T00:00:00Z");
      let opened = 0;
      const reload = () => loadState(state.paperDir, state);
      const deps = {
        now: () => now,
        extractPdfText: async () => outcome === "scan" ? "image" : "text ".repeat(100),
        recoverStuckPage: async () => {
          const saved = reload();
          assert.ok(Date.parse(saved.descRepairRetryAt) > now);
          assert.ok(saved.descRepairAttempts > 0);
          return true;
        },
        captureSciSpaceCardMeta: async (_page: Page, opts: { state: typeof state }) => {
          opened++;
          if (outcome === "failure") throw new Error("test capture failure");
          opts.state.tldr = "本研究では、量子コンピュータの計算精度を向上させる新しい誤り訂正手法を検証した。実験により、従来手法と比較して誤り率が大幅に低下し、計算資源を効率的に利用できることを明らかにした。";
        },
        applySciSpaceMetaToPaperPage: async () => {},
      };
      const run = () => repairPaperDescriptions({} as Page, cfg, deps);
      await run();
      assert.equal(opened, outcome === "scan" ? 0 : 1);
      await run();
      assert.equal(opened, outcome === "scan" ? 0 : 1);
      if (outcome === "failure") {
        now += harvestBackoffMs(0);
        await run();
        assert.equal(opened, 2);
        for (let i = 2; i < MAX_DESC_REPAIR_ATTEMPTS; i++) {
          now = Date.parse(reload().descRepairRetryAt);
          await run();
        }
        assert.match(reload().descRepairGaveUp, /上限/);
        now += 86_400_000;
        await run();
        assert.equal(opened, MAX_DESC_REPAIR_ATTEMPTS);
      } else if (outcome === "success") {
        assert.equal(reload().descRepairAttempts, 0);
        assert.equal(reload().descRepairRetryAt, "");
      } else {
        assert.match(reload().descRepairGaveUp, /スキャン/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("開始失敗の待機では開始済み印と生成時刻を作らず、失敗理由を保つ", async () => {
  const { recordGenerationWaiting } = await import("./pipeline.ts");
  const { emptyState, loadState, markStudioStarted } = await import("./state.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const paperDir = mkdtempSync(join(tmpdir(), "waiting-start-"));
  try {
    const state = emptyState({ filename: "a.pdf", inboxPdfPath: "", paperDir });
    state.kickoffRetryStage = "nlm-video";
    state.lastError = "edit control missing";
    recordGenerationWaiting(state, "nlm-video");
    const saved = loadState(paperDir, state);
    assert.deepEqual(saved.studioStarted, []);
    assert.equal(saved.generationStartedAt, "");
    assert.equal(saved.lastError, "edit control missing");
    assert.equal(saved.waitingFor, "nlm-video");
    markStudioStarted(state, "nlm-slides");
    const startedAt = state.generationStartedAt;
    recordGenerationWaiting(state, "nlm-video");
    assert.deepEqual(state.studioStarted, ["nlm-slides"]);
    assert.equal(state.generationStartedAt, startedAt);
  } finally { rmSync(paperDir, { recursive: true, force: true }); }
});

test("メタ補修と要約補修で inbox にある PDF の本文が使われ、保存後も inboxPdfPath が残る", async () => {
  const root = mkdtempSync(join(tmpdir(), "repair-inbox-pdf-"));
  try {
    const inboxDir = join(root, "inbox");
    const workDir = join(root, "work");
    const paperDir = join(workDir, "paper");
    mkdirSync(inboxDir, { recursive: true });
    mkdirSync(paperDir, { recursive: true });
    const inboxPdf = join(inboxDir, "paper.pdf");
    writeFileSync(inboxPdf, "%PDF-1.4 dummy");

    // 1. repairSciSpaceCardMeta
    const metaState = emptyState({
      filename: "paper.pdf",
      paperDir,
      inboxPdfPath: inboxPdf,
    });
    metaState.eduShareTestId = "test-1";
    metaState.eduShareTestUrl = "https://example.test/tests/test-1";
    saveState(metaState);

    const cfg = {
      workDir,
      onlyFilename: "paper.pdf",
      scispaceFolderUrl: "https://example.test/folder",
    } as AppConfig;

    let metaCapturedPdfPath: string | undefined;
    await repairSciSpaceCardMeta({} as Page, cfg, [], {
      recoverStuckPage: async () => true,
      captureSciSpaceCardMeta: async (_page, opts) => {
        metaCapturedPdfPath = opts.pdfPath;
        opts.state.title = "Captured Title";
        opts.state.filesPaste = "paper.pdf\nCaptured Title\n2026 · Alice\narXiv";
        opts.state.tldr = "十分な長さの TL;DR です。本研究では新しい手法を提案し、従来法を上回る精度を確認しました。";
      },
      applySciSpaceMetaToPaperPage: async () => {},
    });
    assert.equal(metaCapturedPdfPath, inboxPdf);
    assert.equal(
      loadState(paperDir, emptyState({ filename: "paper.pdf", paperDir, inboxPdfPath: join(paperDir, "paper.pdf") })).inboxPdfPath,
      inboxPdf,
    );

    // 2. repairPaperDescriptions
    const descState = emptyState({
      filename: "paper.pdf",
      paperDir,
      inboxPdfPath: inboxPdf,
    });
    descState.eduShareTestId = "test-1";
    descState.eduShareTestUrl = "https://example.test/tests/test-1";
    descState.tldr = "";
    saveState(descState);

    let extractedPdfPath: string | Buffer | undefined;
    let descCapturedPdfPath: string | undefined;
    await repairPaperDescriptions({} as Page, cfg, {
      now: () => Date.parse("2026-10-19T00:00:00Z"),
      extractPdfText: async (p) => {
        extractedPdfPath = p;
        return "full pdf text ".repeat(50);
      },
      recoverStuckPage: async () => true,
      captureSciSpaceCardMeta: async (_page, opts) => {
        descCapturedPdfPath = opts.pdfPath;
        opts.state.tldr = "本研究では、新しい解析手法を用いて従来より高精度な予測が可能であることを実験的に示し、幅広い応用可能性を明らかにした。";
      },
      applySciSpaceMetaToPaperPage: async () => {},
    });
    assert.equal(extractedPdfPath, inboxPdf);
    assert.equal(descCapturedPdfPath, inboxPdf);
    assert.equal(
      loadState(paperDir, emptyState({ filename: "paper.pdf", paperDir, inboxPdfPath: join(paperDir, "paper.pdf") })).inboxPdfPath,
      inboxPdf,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("processOnePaper: state.json の古い inboxPdfPath を item.absPath で上書きして保存する", async () => {
  const root = mkdtempSync(join(tmpdir(), "process-inbox-path-"));
  try {
    const inboxDir = join(root, "inbox");
    const workDir = join(root, "work");
    const paperDir = join(workDir, "paper");
    mkdirSync(inboxDir, { recursive: true });
    mkdirSync(paperDir, { recursive: true });

    const newInboxPdf = join(inboxDir, "paper.pdf");
    writeFileSync(newInboxPdf, "%PDF-1.4 dummy");

    const oldState = emptyState({
      filename: "paper.pdf",
      paperDir,
      inboxPdfPath: join(root, "old-inbox", "paper.pdf"),
    });
    oldState.harvestRetryAt = new Date(Date.now() + 60_000).toISOString();
    saveState(oldState);

    const cfg = {
      inboxDir,
      workDir,
      studioGenerate: [],
      studioSkip: [],
    } as unknown as AppConfig;

    const result = await processOnePaper({} as Page, cfg, {
      filename: "paper.pdf",
      absPath: newInboxPdf,
      stem: "paper",
      paperDir,
    });
    assert.equal(result, "waiting");
    const reloaded = loadState(
      paperDir,
      emptyState({ filename: "paper.pdf", paperDir, inboxPdfPath: "" }),
    );
    assert.equal(reloaded.inboxPdfPath, newInboxPdf);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
