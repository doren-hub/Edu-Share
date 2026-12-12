import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { isFailedStudioCardText, isVideoSourceRefusalText } from "./studio-cards.ts";
import {
  effectiveStudioSelected,
  emptyState,
  firstPendingStudioStage,
  loadState,
  noteVideoKickoffPress,
  noteVideoRefusal,
  STUDIO_STAGES,
  studioKickoffSettled,
  VIDEO_REFUSAL_LIMIT,
  type PaperState,
} from "./state.ts";
import { missingEduUploads } from "./harvest.ts";
import { missingStudioStages } from "./studio-select.ts";
import { needsLocalVideoFile } from "./video-file.ts";
import { emptyGiveUpTrack, noteWaiting } from "./give-up.ts";
import { giveUpVideoIfRefused } from "./steps/notebooklm.ts";

const REFUSAL = "動画解説を生成できませんでした。新しいソースを試してください。";

function tempState(partial: Partial<PaperState> = {}): { dir: string; state: PaperState } {
  const dir = mkdtempSync(join(tmpdir(), "pp-video-unavail-"));
  const state: PaperState = {
    ...emptyState({ filename: "a.pdf", inboxPdfPath: join(dir, "a.pdf"), paperDir: dir }),
    notebooklmUrl: "https://notebooklm.google.com/notebook/x",
    completed: ["sci-upload", "nlm-create", "nlm-upload"],
    ...partial,
  };
  return { dir, state };
}

test("拒否の文言がある動画の失敗カードを拒否と判定する", () => {
  assert.equal(isVideoSourceRefusalText(`subscriptions ${REFUSAL} 再試行 削除`), true);
  assert.equal(isVideoSourceRefusalText("Couldn't generate Video Overview. Try a new source."), true);
  assert.equal(isFailedStudioCardText(`subscriptions ${REFUSAL}`), true);
});

test("拒否の文言が無い失敗カード（再試行だけ）は拒否と判定しない", () => {
  assert.equal(isVideoSourceRefusalText("subscriptions 動画解説 再試行 削除"), false);
  assert.equal(isVideoSourceRefusalText("Video Overview Retry Delete"), false);
  assert.equal(isVideoSourceRefusalText("スライド資料を生成できませんでした。再試行"), false);
  assert.equal(isVideoSourceRefusalText(""), false);
});

test("拒否が所定の回数続くと動画なしの状態を理由と日時つきで保存する", () => {
  const { dir, state } = tempState({
    studioStarted: ["nlm-video"],
    waitingFor: "nlm-video",
    generationStartedAt: "2026-12-12T00:00:00.000Z",
    kickoffRetryAt: "2999-01-01T00:00:00.000Z",
    kickoffRetryStage: "nlm-video",
  });
  try {
    for (let i = 1; i < VIDEO_REFUSAL_LIMIT; i++) {
      assert.equal(noteVideoRefusal(state, i), false);
      assert.equal(state.videoUnavailable, undefined);
    }
    const now = new Date("2026-12-13T01:02:03.000Z");
    assert.equal(noteVideoRefusal(state, VIDEO_REFUSAL_LIMIT, now), true);
    const saved = loadState(dir, state);
    assert.equal(saved.videoUnavailable?.at, now.toISOString());
    assert.match(saved.videoUnavailable?.reason ?? "", /動画解説/);
    assert.deepEqual(saved.studioStarted, []);
    assert.equal(saved.waitingFor, "");
    assert.equal(saved.kickoffRetryAt, "");
    // 保存後に再度記録しても日時は変わらない
    noteVideoRefusal(saved, 5, new Date("2027-01-01T00:00:00.000Z"));
    assert.equal(saved.videoUnavailable?.at, now.toISOString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("動画なしの論文は nlm-video 抜きで完了判定・載せ分け・再オープン判定をする", () => {
  const { dir, state } = tempState({
    completed: ["sci-upload", "nlm-create", "nlm-upload", "nlm-slides", "nlm-quiz", "nlm-flashcards"],
    videoUnavailable: { at: "2026-12-13T00:00:00.000Z", reason: "test" },
    waitingFor: "",
    studioStarted: ["nlm-slides", "nlm-quiz", "nlm-flashcards"],
  });
  try {
    for (const [name, text] of [["slides.pdf", "x".repeat(2000)], ["quiz.csv", "question,answer\nWhat is it?,A fact.\n"], ["vocab.csv", "term,definition\nWord,A meaning.\n"]] as const) {
      writeFileSync(join(dir, name), text);
    }
    state.slidePdfPath = join(dir, "slides.pdf");
    state.quizCsvPath = join(dir, "quiz.csv");
    state.vocabCsvPath = join(dir, "vocab.csv");
    state.eduUploaded = ["nlm-slides", "nlm-quiz", "nlm-flashcards"];

    assert.deepEqual(effectiveStudioSelected(state, STUDIO_STAGES), ["nlm-slides", "nlm-quiz", "nlm-flashcards"]);
    assert.equal(firstPendingStudioStage(state), undefined);
    assert.equal(studioKickoffSettled(state), true);
    assert.equal(needsLocalVideoFile(state), false);
    assert.deepEqual(missingStudioStages(state, STUDIO_STAGES), []);
    assert.deepEqual(missingEduUploads(state, STUDIO_STAGES), []);

    // 動画の印が無ければ、同じ状態でも動画待ちとして残る（回帰確認）
    const plain: PaperState = { ...state, videoUnavailable: undefined };
    assert.equal(firstPendingStudioStage(plain), "nlm-video");
    assert.deepEqual(missingStudioStages(plain, STUDIO_STAGES), ["nlm-video"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("動画なしの論文が waitingFor を残さず、noteWaiting の 3 時間打ち切り対象にならない", () => {
  const { dir, state } = tempState({
    studioStarted: ["nlm-video"],
    waitingFor: "nlm-video",
  });
  try {
    noteVideoRefusal(state, VIDEO_REFUSAL_LIMIT);
    // 動画なしが確定すると nlm-video 待ちは残らないので、待ちの段階として数えられない
    assert.equal(state.waitingFor, "");
    assert.equal(firstPendingStudioStage(state, ["nlm-slides", "nlm-quiz", "nlm-flashcards"]), undefined);
    const track = emptyGiveUpTrack();
    const hour = 60 * 60_000;
    assert.equal(noteWaiting(track, "nlm-slides", 1_000, 3 * hour), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("giveUpVideoIfRefused: 拒否カードだけを数え、再試行だけのカードでは動画なしにしない", async t => {
  const browser = await chromium.launch().catch(async e => {
    if (!String(e).includes("Executable doesn't exist")) throw e;
    return chromium.launch({ channel: "chrome" });
  });
  try {
    const page = await browser.newPage();
    const row = (id: string, text: string) => `
      <artifact-library-item style="display:block;width:400px;height:80px">
        <div class="artifact-button-content">
          <div class="artifact-primary-content" id="artifact-labels-${id}">
            <span class="artifact-icon">subscriptions</span><span>${text}</span>
          </div>
          <button>再試行</button><button>削除</button>
        </div>
      </artifact-library-item>`;

    await t.test("再試行だけの失敗カードは数えない（一時的な失敗は今までどおり）", async () => {
      const { dir, state } = tempState({ studioStarted: ["nlm-video"] });
      try {
        await page.setContent(row("a", "動画解説 生成に失敗しました"));
        for (let i = 0; i < 3; i++) assert.equal(await giveUpVideoIfRefused(page, state), false);
        assert.equal(state.videoUnavailable, undefined);
        assert.equal(state.videoRefusalCount ?? 0, 0);
        assert.deepEqual(state.studioStarted, ["nlm-video"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await t.test("拒否カードが 1 件では動画なしにせず、2 件で動画なしを保存する", async () => {
      const { dir, state } = tempState({ studioStarted: ["nlm-video"], waitingFor: "nlm-video" });
      try {
        await page.setContent(row("a", REFUSAL));
        assert.equal(await giveUpVideoIfRefused(page, state), false);
        assert.equal(state.videoUnavailable, undefined);
        assert.equal(state.videoRefusalCount, 1);

        await page.setContent(row("a", REFUSAL) + row("b", REFUSAL));
        assert.equal(await giveUpVideoIfRefused(page, state), true);
        const saved = loadState(dir, state);
        assert.ok(saved.videoUnavailable?.at);
        assert.deepEqual(saved.studioStarted, []);
        assert.equal(saved.waitingFor, "");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await t.test("同じ拒否カード 1 枚のまま 2 回の試行で動画なしを確定する（二重には数えない）", async () => {
      const { dir, state } = tempState({ studioStarted: ["nlm-video"] });
      try {
        await page.setContent(row("a", REFUSAL));
        noteVideoKickoffPress(state); // 1 回目の生成
        assert.equal(await giveUpVideoIfRefused(page, state), false);
        // 次の回に同じカードを見ても、押していないので数え直さない
        assert.equal(await giveUpVideoIfRefused(page, state), false);
        assert.equal(state.videoRefusalCount, 1);
        noteVideoKickoffPress(state); // 2 回目の生成（再試行で同じカードを使い回す）
        assert.equal(await giveUpVideoIfRefused(page, state), true);
        assert.ok(loadState(dir, state).videoUnavailable);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  } finally {
    await browser.close();
  }
});
