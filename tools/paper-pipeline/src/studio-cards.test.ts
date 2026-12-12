import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyState } from "./state.ts";
import {
  FLASHCARD_CARD,
  STUDIO_RELATIVE_TIME,
  detectStudioCardKind,
  extractStudioIcon,
  studioKindFromIcon,
  hasSlideDeckInStudioText,
  studioText,
  formatVideoScan,
  isChatCustomizeLabel,
  isExplainerVideoCardText,
  isAdoptableExplainerVideoText,
  isSlideReadyNotificationText,
  isStudioArtifactViewerText,
  isStudioGenerateLabel,
  isVideoGenerationInProgress,
  listVideoDurationsSec,
  looksLikeOverflowMenuLabel,
  looksLikeVideoDownloadLabel,
  scanStudioVideoOutputs,
  shouldKickoffSlides,
  shouldKickoffVideo,
  shouldAdoptStudioVideo,
  shouldAdoptStudioVideoForState,
  studioOutputScanIncomplete,
  studioVideoGenerationDone,
  isSlideDeckCardText,
  isPresenterSlideFormatText,
  isSlideGenerationInProgress,
  textLooksLikeGenerating,
} from "./studio-cards.ts";

test("STUDIO_RELATIVE_TIME: 昨日・日前も出力カードとみなす", () => {
  assert.match("2日前", STUDIO_RELATIVE_TIME);
  assert.match("昨日", STUDIO_RELATIVE_TIME);
  assert.match("41 分前", STUDIO_RELATIVE_TIME);
  assert.match("1時間前", STUDIO_RELATIVE_TIME);
  assert.match("3 days ago", STUDIO_RELATIVE_TIME);
  assert.doesNotMatch("動画解説 chevron_forward", STUDIO_RELATIVE_TIME);
});

test("読み込み直後のツールバーだけでは出力カード未確定", () => {
  const toolbar =
    "add ノートブックを作成 content_copy コピー trending_up アナリティクス share 共有 settings 設定 PRO ソース subscriptions 動画解説 chevron_forward tablet スライド資料";
  assert.equal(studioOutputScanIncomplete(toolbar), true);
  assert.equal(studioOutputScanIncomplete("Loading Notebook..."), true);
  assert.equal(
    studioOutputScanIncomplete(
      "マルチターンAIの目に見えないドリフト 6:05 · 解説 · 1 件のソース · 5 時間前",
    ),
    false,
  );
});

test("タイルだけの Studio 文は既存動画ではない", () => {
  const tile =
    "subscriptions 動画解説 chevron_forward tablet スライド資料 chevron_forward";
  assert.equal(isExplainerVideoCardText(tile), false);
  assert.deepEqual(listVideoDurationsSec(tile), []);
  assert.equal(shouldKickoffVideo(scanStudioVideoOutputs([tile])), true);
});

test("解説動画カード（7:47 · 解説）は再生成しない", () => {
  const card =
    "subscriptions 未読 The Proper Form of Schwarzschild’s Point Mass Field 7:47 · 解説 · 1 件のソース · 昨日 play_arrow more_vert";
  assert.equal(isExplainerVideoCardText(card), true);
  assert.deepEqual(listVideoDurationsSec(card), [7 * 60 + 47]);
  const scan = scanStudioVideoOutputs([card]);
  assert.equal(scan.explainerCount, 1);
  assert.equal(shouldKickoffVideo(scan), false);
  assert.equal(studioVideoGenerationDone(scan), true);
});

test("同じノートに動画が2本あるときは再生成しない", () => {
  const body = [
    "subscriptions 未読 シュヴァルツシルトの点質量 7:12 · 解説 · 1 件のソース · 2日前 play_arrow",
    "subscriptions 未読 Point-mass field 8:05 · 解説 · 1 件のソース · 昨日 play_arrow",
  ].join("\n");
  const scan = scanStudioVideoOutputs([body]);
  assert.equal(scan.explainerCount, 2);
  assert.equal(shouldKickoffVideo(scan), false);
  assert.match(formatVideoScan(scan), /2 件/);
});

test("ショートが1本だけのときは解説を生成する", () => {
  const card = "subscriptions 0:45 · 短め · 1 件のソース · 3 分前 play_arrow";
  const scan = scanStudioVideoOutputs([card]);
  assert.equal(scan.shortCount, 1);
  assert.equal(scan.explainerCount, 0);
  assert.equal(shouldKickoffVideo(scan), true);
  assert.equal(studioVideoGenerationDone(scan), false);
});

test("ショートが2本でも解説を生成する", () => {
  const body = "0:40 · 短め play_arrow\n0:55 · 短め play_arrow";
  const scan = scanStudioVideoOutputs([body]);
  assert.equal(scan.shortCount, 2);
  assert.equal(shouldKickoffVideo(scan), true);
  assert.equal(studioVideoGenerationDone(scan), false);
});

test("短めは時間や状態・本数によらず採用しない", () => {
  for (const label of ["短め", "ショート", "Short", "Brief"]) {
    const cards = [`videocam 1:11 · ${label} · 1 件のソース`, `videocam 5:00 · ${label} play_arrow`];
    assert.equal(isExplainerVideoCardText(cards[0]), true);
    assert.equal(isAdoptableExplainerVideoText(cards[1]), false);
    const scan = scanStudioVideoOutputs(cards);
    assert.equal(scan.shortCount, 2);
    assert.equal(scan.explainerCount, 0);
    assert.equal(shouldKickoffVideo(scan), true);
    assert.equal(studioVideoGenerationDone(scan), false);
    for (const opts of [{}, { videoStarted: true }, { kickoffFailed: true }, { completed: true }]) {
      assert.equal(shouldAdoptStudioVideo(scan, opts), false);
    }
    const state = emptyState({ filename: "x.pdf", inboxPdfPath: "", paperDir: "" });
    state.studioStarted = ["nlm-video"];
    state.completed = ["nlm-video"];
    state.kickoffRetryStage = "nlm-video";
    state.kickoffRetryAt = new Date().toISOString();
    assert.equal(shouldAdoptStudioVideoForState(scan, state), false);
  }
});

test("形式表示が時間より優先され、未知形式を採用しない", () => {
  for (const label of ["解説", "説明動画", "Explainer"]) {
    const card = `videocam 1:11 · ${label} · 1 件のソース`;
    assert.equal(isAdoptableExplainerVideoText(card), true);
    assert.equal(shouldAdoptStudioVideo(scanStudioVideoOutputs([card])), true);
  }
  assert.equal(shouldAdoptStudioVideo(scanStudioVideoOutputs(["videocam 8:00 play_arrow"])), false);
  const mixed = ["videocam 5:00 · 短め", "videocam 5:00 · 解説"];
  assert.equal(shouldAdoptStudioVideo(scanStudioVideoOutputs(mixed)), true);
  assert.equal(isAdoptableExplainerVideoText(mixed.join(" ")), false);
});

test("studioVideoGenerationDone: タイルだけでは生成完了にしない", () => {
  assert.equal(studioVideoGenerationDone(scanStudioVideoOutputs(["動画解説 chevron_forward"])), false);
});

test("チャットの photo_spark カスタマイズは Studio 生成ではない", () => {
  assert.equal(isChatCustomizeLabel("photo_spark カスタマイズ"), true);
  assert.equal(isStudioGenerateLabel("photo_spark カスタマイズ"), false);
  assert.equal(isStudioGenerateLabel("生成"), true);
  assert.equal(isStudioGenerateLabel("作成"), true);
  assert.equal(isStudioGenerateLabel("今すぐ生成"), true);
  assert.equal(isStudioGenerateLabel("ノートブックを作成"), false);
});

test("Studio タイルの sync は生成中とみなす", () => {
  const nearby =
    "tablet スライド資料 chevron_forward subscriptions 動画解説 chevron_forward sync 動画解";
  assert.equal(textLooksLikeGenerating(nearby), true);
  assert.equal(textLooksLikeGenerating("生成しています"), true);
  assert.equal(textLooksLikeGenerating("スライド資料 の生成を開始しています。"), true);
  assert.equal(textLooksLikeGenerating("スライド資料を生成して... 1件のソースに基づく"), true);
  assert.equal(
    textLooksLikeGenerating("tablet スライド資料 chevron_forward subscriptions 動画解説 chevron_forward"),
    false,
  );
});

test("スライド形式はプレゼンターを選び、詳細や両方含む親は除外", () => {
  assert.equal(isPresenterSlideFormatText("プレゼンターのスライド"), true);
  assert.equal(
    isPresenterSlideFormatText(
      "プレゼンターのスライド 重要なポイントをわかりやすく示したビジュアルスライドで、話す内容をサポートします。",
    ),
    true,
  );
  assert.equal(isPresenterSlideFormatText("Presenter Slides"), true);
  assert.equal(isPresenterSlideFormatText("Presenter's slides"), true);
  assert.equal(isPresenterSlideFormatText("詳細なスライド"), false);
  assert.equal(isPresenterSlideFormatText("Detailed Deck"), false);
  assert.equal(isPresenterSlideFormatText("Detailed slides"), false);
  assert.equal(
    isPresenterSlideFormatText(
      "詳細なスライド 全文と詳細を含む包括的なスライド プレゼンターのスライド 重要なポイント",
    ),
    false,
  );
  assert.equal(isPresenterSlideFormatText("生成"), false);
});

test("compact なスライドカードは再生成しない", () => {
  assert.equal(isSlideDeckCardText("Context Equilibria 1件のソース · 1分前"), true);
  assert.equal(
    isSlideDeckCardText("tablet The LLM Performance Cliff 1 件のソース · 5 時間前 more_vert"),
    true,
  );
  assert.equal(isSlideDeckCardText("コンテキストドリフト クイズ 1件のソース · 7時間前"), false);
  assert.equal(isSlideDeckCardText("6:05 · 解説 · 1 件のソース · 5 時間前"), false);
  assert.equal(isSlideDeckCardText("tablet スライド資料 chevron_forward"), false);
  assert.equal(
    shouldKickoffSlides([
      "Context... 1件のソース · 1分前",
      "コンテキストドリフト クイズ 1件のソース · 7時間前",
    ]),
    false,
  );
  assert.equal(shouldKickoffSlides(["tablet スライド資料 chevron_forward"]), true);
  assert.equal(shouldKickoffSlides(["スライド資料を生成して... 1件のソースに基づく"]), false);
});

test("動画・クイズ・単語帳と生成タイルだけではスライドをキックオフする", () => {
  const cards = [
    "subscriptions 未読 永遠のフラクタル：宇宙はなぜ無限に再生するのか 7:21 · 解説 · 1 件のソース · 15 時間前 play_arrow",
    "cards_star カオス的インフレ フラッシュカード 1 件のソース · 15 時間前 more_vert",
    "quiz インフレーション クイズ 1 件のソース · 15 時間前 more_vert",
    "7:21 · 解説 · 1 件のソース · 15 時間前",
    "add ノートブックを作成 tablet スライド資料 chevron_forward subscriptions 動画解説 chevron_forward sync 動画解説 quiz インフレーション クイズ 1 件のソース · 15 時間前 フラッシュカード",
  ];
  for (const c of cards) {
    assert.equal(isSlideDeckCardText(c), false, c.slice(0, 48));
    assert.equal(isSlideGenerationInProgress(c), false, c.slice(0, 48));
  }
  assert.equal(shouldKickoffSlides(cards), true);
});

test("Issue #292: 動画の長さ表記つき部品はスライドではない", () => {
  for (const length of ["短め", "標準", "ショート", "解説", "解説動画", "説明動画", "説明", "Explainer", "Short", "Brief", "Standard", "short"]) {
    for (const metadata of [
      `1:11 · ${length} · 1 件のソース · 5 日前`,
      `12:34·${length}·1 件のソース · 5 日前`,
      `1:11\n·\n${length}\n· 1 件のソース · 5 日前`,
    ]) {
      assert.equal(isSlideDeckCardText(metadata), false, metadata);
      assert.equal(isSlideGenerationInProgress(metadata), false, metadata);
      assert.equal(shouldKickoffSlides([metadata]), true, metadata);
    }
  }
});

test("Issue #292: 実測した動画・クイズ・フラッシュカードだけならスライドを開始する", () => {
  const cards = [
    "copy 睡眠時間 フラッシュカード 1 件のソース · 5 日前 more_vert",
    "quiz 睡眠時間 クイズ 1 件のソース · 5 日前 more_vert",
    "videocam 未読 睡眠時間と寿命：長すぎる睡眠の隠れたサイン 1:11 · 短め · 1 件のソース · 5 日前 play_arrow more_vert",
    "1:11 · 短め · 1 件のソース · 5 日前",
  ];
  for (const card of cards) {
    assert.equal(isSlideDeckCardText(card), false, card);
    assert.equal(isSlideGenerationInProgress(card), false, card);
  }
  assert.equal(shouldKickoffSlides(cards), true);

  // Existing, generating and ready slides still prevent duplicate generation.
  for (const slide of [
    "tablet 睡眠時間と寿命 1 件のソース · 5 日前 more_vert",
    "睡眠時間と寿命 1 件のソース · 5 日前",
    "tablet スライド資料を生成しています... 1 件のソース sync",
    "スライド資料「睡眠時間と寿命」の準備ができました。",
  ]) {
    assert.equal(shouldKickoffSlides([...cards, slide]), false, slide);
  }
});

test("Issue #294: Studio パネル全文の動画部品等からスライドを誤判定せず、実在スライドで二重生成を防ぐ", () => {
  // Studio 見出し、動画カード・長さ表記部品、クイズ、フラッシュカードを含む全文
  const panels: { lines: string[]; insertAt: number }[] = [
    // 日本語見出し・ボタン付きパネル、後続の「ソース」見出し直前に挿入
    {
      lines: [
        "Studio collapse_content",
        "subscriptions 動画解説 chevron_forward",
        "tablet スライド資料 chevron_forward",
        "quiz クイズ chevron_forward",
        "copy フラッシュカード chevron_forward",
        "videocam 未読 睡眠時間と寿命：長すぎる睡眠の隠れたサイン 1:11 · 短め · 1 件のソース · 5 日前 play_arrow more_vert",
        "1:11 · 短め · 1 件のソース · 5 日前",
        "quiz 睡眠時間 クイズ 1 件のソース · 5 日前 more_vert",
        "copy 睡眠時間 フラッシュカード 1 件のソース · 5 日前 more_vert",
        "ソース collapse_content",
      ],
      insertAt: 9, // 「ソース collapse_content」の直前
    },
    // 後続パネルなし（Studio のみ）、末尾に挿入
    {
      lines: [
        "Studio",
        "subscriptions 動画解説 chevron_forward",
        "tablet スライド資料 chevron_forward",
        "videocam 未読 量子力学入門 7:47 · 解説 · 1 件のソース · 昨日 play_arrow more_vert",
        "7:47 · 解説 · 1 件のソース · 昨日",
        "quiz 量子力学 クイズ 1 件のソース · 昨日 more_vert",
        "copy 量子力学 フラッシュカード 1 件のソース · 昨日 more_vert",
      ],
      insertAt: -1, // 末尾
    },
    // 英語見出し・英語動画表記、後続 Sources 見出し直前に挿入
    {
      lines: [
        "Studio dock_to_left",
        "subscriptions Video overview chevron_forward",
        "tablet Slide deck chevron_forward",
        "quiz Quiz chevron_forward",
        "copy Flashcards chevron_forward",
        "videocam Unread Sleep Duration 5:20 · Explainer · 1 件のソース · 3 days ago play_arrow more_vert",
        "5:20 · Explainer · 1 件のソース · 3 days ago",
        "quiz Sleep Duration Quiz 1 件のソース · 3 days ago more_vert",
        "copy Sleep Duration Flashcards 1 件のソース · 3 days ago more_vert",
        "Sources",
      ],
      insertAt: 9, // "Sources" の直前
    },
  ];

  for (const { lines, insertAt } of panels) {
    const panelText = lines.join("\n");
    // 動画部品や動画カード・クイズ・単語帳のみではスライドとして検出されない
    assert.equal(hasSlideDeckInStudioText(panelText), false, panelText);
    // スライド未生成と判定され、スライド生成を開始できる
    assert.equal(shouldKickoffSlides([panelText]), true, panelText);

    // 同じ全文に実在する tablet スライドカードを追加すると、スライドを検出し二重生成しない
    for (const slideCard of [
      "tablet 睡眠時間と寿命 1 件のソース · 5 日前 more_vert",
      "tablet 未読 睡眠時間と寿命 1 件のソース · 5 日前 more_vert",
      "tablet 未読 Syntactic and semantic interactions 1 件のソース · 18 時間前 more_vert",
    ]) {
      const withSlideLines = [...lines];
      withSlideLines.splice(insertAt < 0 ? withSlideLines.length : insertAt, 0, slideCard);
      const panelWithSlide = withSlideLines.join("\n");

      assert.equal(hasSlideDeckInStudioText(panelWithSlide), true, panelWithSlide);
      assert.equal(shouldKickoffSlides([panelWithSlide]), false, panelWithSlide);
    }
  }
});

test("動画ダウンロードは download / ダウンロード / メニュー表記", () => {
  assert.equal(looksLikeVideoDownloadLabel("download"), true);
  assert.equal(looksLikeVideoDownloadLabel("download download"), true);
  assert.equal(looksLikeVideoDownloadLabel("ダウンロード"), true);
  assert.equal(looksLikeVideoDownloadLabel("動画をダウンロード"), true);
  assert.equal(looksLikeVideoDownloadLabel("more_vert"), false);
  assert.equal(looksLikeOverflowMenuLabel("more_vert"), true);
  assert.equal(looksLikeOverflowMenuLabel("more_vert more_vert"), true);
  assert.equal(looksLikeOverflowMenuLabel("more_horiz"), true);
});

test("FLASHCARD_CARD: 単語帳は「暗記カード」「単語カード」という名前でも見つける", () => {
  assert.equal(FLASHCARD_CARD.test("copy 量子力学 暗記カード 1 件のソース · 11 日前"), true);
  assert.equal(FLASHCARD_CARD.test("copy メタンハイドレート 単語帳 1 件のソース"), true);
  assert.equal(FLASHCARD_CARD.test("copy 学習の転移 単語カード 1 件のソース · 18 時間前"), true);
  assert.equal(FLASHCARD_CARD.test("学習の転移 単語カード 1 件のソース · 18 時間前"), true);
  assert.equal(FLASHCARD_CARD.test("quiz メタンハイドレート クイズ 1 件のソース"), false);
});

test("studioText: 文字列・text・flashcardContentBlock のどの形でも本文を取る", () => {
  assert.equal(studioText("  表  "), "表");
  assert.equal(studioText({ text: "裏" }), "裏");
  assert.equal(
    studioText({ flashcardContentBlock: [{ type: "text", content: "減圧法とは何か？" }] }),
    "減圧法とは何か？",
  );
  assert.equal(
    studioText({ flashcardContentBlock: [{ type: "text", content: "一行目" }, { type: "text", content: "二行目" }] }),
    "一行目\n二行目",
  );
  assert.equal(studioText({ c: 1 }), "");
  assert.equal(studioText(null), "");
});


test("explicit quiz/copy icons cannot become slides through a relative timestamp", () => {
  const cards = [
    "quiz 題名 練習問題 1 件のソース · 7 日前",
    "quiz 題名 確認テスト 1 件のソース · 7 日前",
    "copy 題名 単語カード 1 件のソース · 4 日前",
    "copy 題名 記憶カード 1 件のソース · 4 日前",
    "videocam 題名 1 件のソース · 4 日前",
  ];
  for (const card of cards) assert.equal(isSlideDeckCardText(card), false, card);
  assert.equal(shouldKickoffSlides(cards), true);
  assert.equal(isSlideDeckCardText("tablet クイズの作り方 1 件のソース · 7 日前"), true);
});

test("isStudioArtifactViewerText / isSlideReadyNotificationText: 成果物ビューアと完了通知を識別する", () => {
  const viewerWithToast =
    "Studio dock_to_left アプリ chevron_right 適切なコンテンツ 不適切なコンテンツ スライド資料「高レイノルズ数乱流の統計則と構造」の準備ができました。表示 閉じる";
  assert.equal(isStudioArtifactViewerText(viewerWithToast), true);
  assert.equal(isSlideReadyNotificationText(viewerWithToast), true);
  assert.equal(studioOutputScanIncomplete(viewerWithToast), true);
  assert.equal(shouldKickoffSlides([viewerWithToast]), false);

  assert.equal(isStudioArtifactViewerText("ソース collapse_content チャット expand_content Studio"), false);
  assert.equal(isStudioArtifactViewerText("アプリ chevron_right"), true);
  assert.equal(isSlideDeckCardText("0 件のソース Studio スライド資料 chevron_forward"), false);

  const viewerWithoutToast =
    "1 件のソース Studio dock_to_left アプリ chevron_right 適切なコンテンツ 不適切なコンテンツ 1 / 10";
  assert.equal(isStudioArtifactViewerText(viewerWithoutToast), true);
  assert.equal(studioOutputScanIncomplete(viewerWithoutToast), true);
  assert.equal(shouldKickoffSlides([viewerWithoutToast]), false);

  const studioList =
    "Studio 音声解説 動画解説 chevron_forward スライド資料 chevron_forward クイズ chevron_forward フラッシュカード chevron_forward quiz 乱流 クイズ 1 件のソース · 2 分前";
  assert.equal(isStudioArtifactViewerText(studioList), false);
  assert.equal(studioOutputScanIncomplete(studioList), false);
});

test("isSlideGenerationInProgress / isVideoGenerationInProgress: 生成中カードと進捗文言を認識する", () => {
  assert.equal(
    isSlideGenerationInProgress("tablet スライド資料を生成しています... 1 件のソース sync"),
    true,
  );
  assert.equal(isSlideGenerationInProgress("スライド資料 の生成を開始しています"), true);
  assert.equal(
    shouldKickoffSlides(["tablet スライド資料を生成しています... 1 件のソース sync"]),
    false,
  );
  assert.equal(
    isVideoGenerationInProgress("videocam 動画解説を生成しています... 1 件のソース sync"),
    true,
  );
  assert.equal(isVideoGenerationInProgress("動画解説 の生成を開始しています"), true);
  assert.equal(
    isVideoGenerationInProgress("videocam 解説動画 6:10 · 解説 · 1 件のソース · 5 分前"),
    false,
  );
});

test("Issue #365: cards_stack は単語帳、slides はスライド。既存アイコンは変わらない", () => {
  assert.equal(studioKindFromIcon("cards_stack"), "flashcards");
  assert.equal(studioKindFromIcon("slides"), "slides");
  assert.equal(studioKindFromIcon("copy"), "flashcards");
  assert.equal(studioKindFromIcon("cards_star"), "flashcards");
  assert.equal(studioKindFromIcon("tablet"), "slides");
  assert.equal(studioKindFromIcon("future_icon"), null);
  const flash = "cards_stack 未読 ○○ フラッシュカード 1 件のソース · 8 分前";
  const slides = "slides 未読 ○○ 1 件のソース · 4 分前";
  assert.equal(extractStudioIcon(flash), "cards_stack");
  assert.equal(detectStudioCardKind(flash), "flashcards");
  assert.equal(STUDIO_RELATIVE_TIME.test(flash), true);
  assert.equal(detectStudioCardKind(slides), "slides");
  assert.equal(STUDIO_RELATIVE_TIME.test(slides), true);
});

test("Issue #129: Material アイコン名による種類判定と未読付きカードの認識", () => {
  // アイコン名の抽出
  assert.equal(extractStudioIcon("copy 未読 ブラウザ アプリケーション 1 件のソース · 18 時間前 more_vert"), "copy");
  assert.equal(extractStudioIcon("未読 copy ブラウザ アプリケーション 1 件のソース · 18 時間前 more_vert"), "copy");
  assert.equal(extractStudioIcon("quiz 未読 2_JPN-134 1 件のソース · 18 時間前 more_vert"), "quiz");
  assert.equal(extractStudioIcon("未読 quiz phase2_3_0_1 1 件のソース · 18 時間前 more_vert"), "quiz");
  assert.equal(extractStudioIcon("tablet 未読 Syntactic and semantic interactions 1 件のソース · 18 時間前 more_vert"), "tablet");
  assert.equal(extractStudioIcon("未読 tablet 論文スライド 1 件のソース · 18 時間前 more_vert"), "tablet");
  assert.equal(extractStudioIcon("copy 学習の転移 単語カード 1 件のソース · 18 時間前 more_vert"), "copy");
  assert.equal(extractStudioIcon("学習の転移 単語カード 1 件のソース · 18 時間前"), null);

  // カード種別の判定（タイトル語が無くてもアイコン名で判定できる）
  assert.equal(detectStudioCardKind("copy 未読 ブラウザ アプリケーション 1 件のソース · 18 時間前 more_vert"), "flashcards");
  assert.equal(detectStudioCardKind("未読 copy ブラウザ アプリケーション 1 件のソース · 18 時間前 more_vert"), "flashcards");
  assert.equal(detectStudioCardKind("quiz 未読 2_JPN-134 1 件のソース · 18 時間前 more_vert"), "quiz");
  assert.equal(detectStudioCardKind("未読 quiz phase2_3_0_1 1 件のソース · 18 時間前 more_vert"), "quiz");
  assert.equal(detectStudioCardKind("tablet 未読 Syntactic and semantic interactions 1 件のソース · 18 時間前 more_vert"), "slides");
  assert.equal(detectStudioCardKind("未読 tablet 論文スライド 1 件のソース · 18 時間前 more_vert"), "slides");
  assert.equal(detectStudioCardKind("copy 学習の転移 単語カード 1 件のソース · 18 時間前 more_vert"), "flashcards");
  assert.equal(detectStudioCardKind("学習の転移 単語カード 1 件のソース · 18 時間前"), "flashcards");

  // スライド誤認の防止（クイズ・フラッシュカードはスライドにならない）
  assert.equal(isSlideDeckCardText("copy 未読 ブラウザ アプリケーション 1 件のソース · 18 時間前 more_vert"), false);
  assert.equal(isSlideDeckCardText("未読 copy ブラウザ アプリケーション 1 件のソース · 18 時間前 more_vert"), false);
  assert.equal(isSlideDeckCardText("quiz 未読 2_JPN-134 1 件のソース · 18 時間前 more_vert"), false);
  assert.equal(isSlideDeckCardText("未読 quiz phase2_3_0_1 1 件のソース · 18 時間前 more_vert"), false);
  assert.equal(isSlideDeckCardText("tablet 未読 Syntactic and semantic interactions 1 件のソース · 18 時間前 more_vert"), true);
  assert.equal(isSlideDeckCardText("未読 tablet 論文スライド 1 件のソース · 18 時間前 more_vert"), true);

  // 生成中やボタン列（メニュー）を完成済みカードと誤認しない
  assert.equal(isSlideDeckCardText("copy フラッシュ カード"), false);
  assert.equal(isSlideDeckCardText("tablet スライド資料"), false);
  assert.equal(isSlideDeckCardText("tablet スライド資料 chevron_forward"), false);
  assert.equal(isSlideDeckCardText("quiz クイズ"), false);
  assert.equal(isSlideDeckCardText("subscriptions 動画解説 chevron_forward"), false);
});


test("Issue #135: iconless Japanese video keywords do not need ASCII word boundaries", () => {
  for (const text of ["動画解説", "ビデオ概要", "新しい動画解説です", "ビデオ概要：研究紹介", "Video overview", "A Video overview of the study"]) {
    assert.equal(detectStudioCardKind(text), "video", text);
  }
  assert.equal(detectStudioCardKind("Video overviewing"), null);
  assert.equal(detectStudioCardKind("tablet 動画解説を作る方法"), "slides");
});
