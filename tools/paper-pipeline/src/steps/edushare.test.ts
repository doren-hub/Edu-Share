import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isServiceStopError, LOGIN_WAIT_MINUTES, LoginWaitTimeoutError, NeedVisibleChromeError, setInteractiveUi } from "../human.ts";
import { ServiceUnavailableError } from "../run-report.ts";
import { chromium, type Page } from "playwright";
import { notebookLmCsvStatusLine } from "../edushare-form.ts";
import { emptyState, markEduUploaded } from "../state.ts";
import { applySciSpaceMetaToPaperPage, ensureIndustry, ensurePaperAuthor, importNotebookLmCsv, notebookLmCsvCardText, runEduShareUpload, usableEduShareTitle, verifyEduSharePaper, waitUntilUploadForm } from "./edushare.ts";

// 見出し → 説明 p → 状態 p → input。両欄の親には rounded クラスがある想定。
function titleNode(status: string): Element {
  return { nextElementSibling: { tagName: "P", textContent: "説明", nextElementSibling: {
    tagName: "P", textContent: status, nextElementSibling: { tagName: "INPUT" },
  } } } as unknown as Element;
}

function fakePage(quiz: string, vocab: string, blankReads = 0, takeOpens = false) {
  let tabOpened = false;
  let reads = 0;
  const sent: number[] = [];
  const navigations: string[] = [];
  function loc(key = "", index = 0): any {
    const chain: any = {
      first: () => chain, last: () => chain, filter: () => chain, locator: () => chain,
      nth: (i: number) => loc(key, i), getByRole: (role: string, opts: { name?: string } = {}) => loc(`${role}:${opts.name}`),
      isVisible: async () => !key.includes("csvPool="),
      count: async () => key.includes("csvPool=") ? 0 : 1,
      scrollIntoViewIfNeeded: async () => {}, waitFor: async () => {},
      innerText: async () => key === "span.rounded-full" ? "ready" : "登録済み",
      click: async () => { if (key === "tab:NotebookLM CSV") tabOpened = true; },
      setInputFiles: async () => { sent.push(index); },
      evaluate: async (fn: typeof notebookLmCsvStatusLine) => {
        if (tabOpened) throw new Error("form hidden by CSV tab");
        reads += 1;
        if (reads <= blankReads) return "";
        return fn(titleNode(key === "クイズ（選択肢）" ? quiz : vocab));
      },
    };
    return chain;
  }
  const page = {
    locator: (key: string) => loc(key),
    getByText: (key: string) => loc(key),
    getByRole: (role: string, opts: { name?: string } = {}) => loc(`${role}:${opts.name}`),
    goto: async (url: string) => { navigations.push(url); tabOpened = false; },
    waitForTimeout: async () => {},
    waitForURL: async () => {
      if (!takeOpens) throw new Error("開始リンクなしでは take へ遷移しない");
    },
    isClosed: () => false,
    screenshot: async () => Buffer.from([]),
  } as unknown as Page;
  return { page, sent, navigations };
}

test("単語帳だけ取り込み済みならクイズを送り、単語帳は送らない", async () => {
  const { page, sent } = fakePage("未取り込み", "取り込み済み（40問）");
  assert.equal(await notebookLmCsvCardText(page, "クイズ（選択肢）"), "未取り込み");
  assert.equal(await notebookLmCsvCardText(page, "単語帳（Flashcard）"), "取り込み済み（40問）");
  await importNotebookLmCsv(page, "/fake/quiz.csv", 0, "クイズ CSV を取り込む", "success", "クイズ（選択肢）");
  await importNotebookLmCsv(page, "/fake/vocab.csv", 1, "単語帳 CSV を取り込む", "success", "単語帳（Flashcard）");
  assert.deepEqual(sent, [0]);
});

test("両欄取り込み済みならCSVタブで欄が隠れ開始リンクが無くても確認を通す", async () => {
  const root = mkdtempSync(join(tmpdir(), "csv-verify-"));
  try {
    const state = emptyState({ filename: "paper.pdf", inboxPdfPath: join(root, "paper.pdf"), paperDir: root });
    state.eduShareTestUrl = "https://example.test/tests/test";
    state.quizCsvPath = join(root, "quiz.csv");
    state.vocabCsvPath = join(root, "vocab.csv");
    writeFileSync(state.quizCsvPath, "csv");
    writeFileSync(state.vocabCsvPath, "csv");
    const { page, navigations } = fakePage("取り込み済み（12問）", "取り込み済み（40問）");
    await verifyEduSharePaper(page, { paperDir: root, state, skipSlidesVideo: true });
    assert.ok(state.completed.includes("verify"));
    assert.deepEqual(navigations, [state.eduShareTestUrl]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("issue #131: usableEduShareTitle: PDF名・ページ範囲・掲載誌/会議名・編集者欄・途中切れ・応答文の実例で filesPaste の完全題名を優先する", () => {
  // 1. PDF名（Second-law-of-information-dynamics → 075310_1_5.0100358.pdf）
  const statePdf = emptyState({ filename: "Second-law-of-information-dynamics.pdf", inboxPdfPath: "", paperDir: "" });
  statePdf.title = "075310_1_5.0100358.pdf";
  statePdf.filesPaste = [
    "Second-law-of-information-dynamics.pdf",
    "The Second Law of Information Dynamics and Its Implications for Computing",
    "2023 · Melvin M. Vopson",
    "AIP Advances",
  ].join("\n");
  assert.equal(
    usableEduShareTitle(statePdf),
    "The Second Law of Information Dynamics and Its Implications for Computing",
  );

  // 2. ページ範囲（2024.findings-acl.660 → , pages 11095–11111）
  const statePageRange = emptyState({ filename: "2024.findings-acl.660.pdf", inboxPdfPath: "", paperDir: "" });
  statePageRange.title = ", pages 11095–11111";
  statePageRange.filesPaste = [
    "2024.findings-acl.660.pdf",
    "Context-Aware Multi-Turn Dialogue Generation with Large Language Models",
    "2024 · Author Name",
    "Findings of ACL",
  ].join("\n");
  assert.equal(
    usableEduShareTitle(statePageRange),
    "Context-Aware Multi-Turn Dialogue Generation with Large Language Models",
  );

  // 3a. 掲載誌・会議名（56_244）
  const stateConf1 = emptyState({ filename: "56_244.pdf", inboxPdfPath: "", paperDir: "" });
  stateConf1.title = "56_244";
  stateConf1.filesPaste = [
    "56_244.pdf",
    "Performance Evaluation of Distributed Consensus Protocols",
    "2020 · Author Name",
    "Journal of Systems Architecture",
  ].join("\n");
  assert.equal(
    usableEduShareTitle(stateConf1),
    "Performance Evaluation of Distributed Consensus Protocols",
  );

  // 3b. 掲載誌・会議名（sec18-zhang_0）
  const stateConf2 = emptyState({ filename: "sec18-zhang_0.pdf", inboxPdfPath: "", paperDir: "" });
  stateConf2.title = "sec18-zhang_0";
  stateConf2.filesPaste = [
    "sec18-zhang_0.pdf",
    "Towards Automated Security Analysis of Smart Contracts",
    "2018 · Alice Zhang, Bob Lee",
    "USENIX Security Symposium",
  ].join("\n");
  assert.equal(
    usableEduShareTitle(stateConf2),
    "Towards Automated Security Analysis of Smart Contracts",
  );

  // 4. 編集者欄（Academic Editors: …）
  const stateEditor = emptyState({ filename: "paper.pdf", inboxPdfPath: "", paperDir: "" });
  stateEditor.title = "Academic Editors: …";
  stateEditor.filesPaste = [
    "paper.pdf",
    "Single-Cell RNA Sequencing Analysis of Tumor Microenvironments",
    "2022 · Author Name",
    "Cancers",
  ].join("\n");
  assert.equal(
    usableEduShareTitle(stateEditor),
    "Single-Cell RNA Sequencing Analysis of Tumor Microenvironments",
  );

  // 5. 途中切れ（s41586-024-07566-y → AI models collapse when trained on）
  const stateTruncated = emptyState({ filename: "s41586-024-07566-y.pdf", inboxPdfPath: "", paperDir: "" });
  stateTruncated.title = "AI models collapse when trained on";
  stateTruncated.filesPaste = [
    "s41586-024-07566-y.pdf",
    "AI models collapse when trained on recursively generated data",
    "2024 · Ilia Shumailov, Zakhar Shumaylov, Yiren Zhao",
    "Nature",
  ].join("\n");
  assert.equal(
    usableEduShareTitle(stateTruncated),
    "AI models collapse when trained on recursively generated data",
  );

  // 6. 応答文（nttjnl5103_20231101 → Not addressed in the paper.）
  const stateResponse = emptyState({ filename: "nttjnl5103_20231101.pdf", inboxPdfPath: "", paperDir: "" });
  stateResponse.title = "Not addressed in the paper.";
  stateResponse.filesPaste = [
    "nttjnl5103_20231101.pdf",
    "Recent Advances in Quantum Key Distribution Technologies",
    "2023 · Author Name",
    "NTT Technical Review",
  ].join("\n");
  assert.equal(
    usableEduShareTitle(stateResponse),
    "Recent Advances in Quantum Key Distribution Technologies",
  );

  // 7. 不正な候補タイトルで filesPaste にも有効な題名が無い場合は空文字を返す
  const stateInvalidNoPaste = emptyState({ filename: "bad.pdf", inboxPdfPath: "", paperDir: "" });
  stateInvalidNoPaste.title = ", pages 11095–11111";
  stateInvalidNoPaste.filesPaste = "";
  assert.equal(usableEduShareTitle(stateInvalidNoPaste), "");

  // 8. 正常な完全タイトルは維持される（p53 や Editor 等を含むタイトルも誤除外されない）
  const stateValid = emptyState({ filename: "resnet.pdf", inboxPdfPath: "", paperDir: "" });
  stateValid.title = "Deep Residual Learning for Image Recognition";
  stateValid.filesPaste = "";
  assert.equal(usableEduShareTitle(stateValid), "Deep Residual Learning for Image Recognition");

  stateValid.title = "p53 mutations in human cancers";
  assert.equal(usableEduShareTitle(stateValid), "p53 mutations in human cancers");

  stateValid.title = "Editor bias in peer review";
  assert.equal(usableEduShareTitle(stateValid), "Editor bias in peer review");
});

test("ensureIndustry: 自動判定成功時は選択して state.industry に保存する", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-industry-"));
  try {
    const state = emptyState({ filename: "nanosheet.pdf", inboxPdfPath: "", paperDir: root });
    let selected = "";
    const fakeSelect = {
      isVisible: async () => true,
      waitFor: async () => {},
      inputValue: async () => selected,
      locator: () => ({
        allTextContents: async () => ["選択してください", "半導体・電子デバイス", "AI・データ", "その他"],
      }),
      selectOption: async (opt: any) => {
        selected = typeof opt === "string" ? opt : (opt.label || opt.value || "");
      },
    };
    const page = {
      locator: (sel: string) => {
        if (sel === "#paper-industry") return fakeSelect;
        throw new Error(`Unexpected selector: ${sel}`);
      },
    } as unknown as Page;

    await ensureIndustry(page, "Review of Nanosheet Transistors Technology", state);
    assert.equal(selected, "半導体・電子デバイス");
    assert.equal(state.industry, "半導体・電子デバイス");

    const saved = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
    assert.equal(saved.industry, "半導体・電子デバイス");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("状態行の初回読みが空でも取り込み済みなら確認を通す", async () => {
  const root = mkdtempSync(join(tmpdir(), "csv-verify-late-"));
  try {
    const state = emptyState({ filename: "paper.pdf", inboxPdfPath: join(root, "paper.pdf"), paperDir: root });
    state.eduShareTestUrl = "https://example.test/tests/test";
    state.quizCsvPath = join(root, "quiz.csv");
    state.vocabCsvPath = join(root, "vocab.csv");
    writeFileSync(state.quizCsvPath, "csv");
    writeFileSync(state.vocabCsvPath, "csv");
    const { page } = fakePage("取り込み済み（12問）", "取り込み済み（40問）", 2);
    await verifyEduSharePaper(page, { paperDir: root, state, skipSlidesVideo: true });
    assert.ok(state.completed.includes("verify"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensureIndustry: 業界が空になったときは state.industry に「業界未判定」と残す", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-industry-unset-"));
  try {
    const state = emptyState({ filename: "unknown.pdf", inboxPdfPath: "", paperDir: root });
    let selected = "";
    const fakeSelect = {
      isVisible: async () => true,
      waitFor: async () => {},
      inputValue: async () => selected,
      locator: () => ({
        allTextContents: async () => ["選択してください", "半導体・電子デバイス", "AI・データ", "その他"],
      }),
      selectOption: async (opt: any) => {
        selected = typeof opt === "string" ? opt : (opt.label || opt.value || "");
      },
    };
    const page = {
      locator: (sel: string) => {
        if (sel === "#paper-industry") return fakeSelect;
        throw new Error(`Unexpected selector: ${sel}`);
      },
    } as unknown as Page;

    await ensureIndustry(page, "Unrelated and uncategorized generic document", state);
    assert.equal(selected, "");
    assert.equal(state.industry, "業界未判定");

    const saved = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
    assert.equal(saved.industry, "業界未判定");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function otherIndustryPage(
  initial: string,
  otherText: string,
  authorOtherText = "",
  industryOtherLabel = "業界 1（その他の内容）",
) {
  let selected = initial;
  const calls: unknown[] = [];
  const fakeSelect = {
    isVisible: async () => true,
    waitFor: async () => {},
    inputValue: async () => selected,
    locator: () => ({
      allTextContents: async () => ["選択してください", "半導体・電子デバイス", "AI・データ", "その他"],
    }),
    selectOption: async (opt: any) => {
      calls.push(opt);
      selected = typeof opt === "string" ? opt : (opt.label ?? opt.value ?? "");
    },
  };
  const page = {
    locator: (sel: string) => {
      if (sel === "#paper-industry") return fakeSelect;
      if (sel === "label") {
        return {
          filter: ({ hasText }: { hasText: string | RegExp }) => {
            const matches = (label: string) =>
              typeof hasText === "string" ? label.includes(hasText) : hasText.test(label);
            const value = matches(industryOtherLabel)
              ? otherText
              : matches("著者 1（その他の内容）")
                ? authorOtherText
                : "";
            return {
              first: () => ({
                locator: () => ({
                  inputValue: async () => value,
                }),
              }),
            };
          },
        };
      }
      throw new Error(`Unexpected selector: ${sel}`);
    },
  } as unknown as Page;
  return { page, getSelected: () => selected, calls };
}

test("ensureIndustry: 判定できず「その他」で内容欄が空なら業界欄を未選択へ戻す", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-industry-other-empty-"));
  try {
    const state = emptyState({ filename: "x.pdf", inboxPdfPath: "", paperDir: root });
    const { page, getSelected } = otherIndustryPage("その他", "");
    await ensureIndustry(page, "Unrelated and uncategorized generic document", state);
    assert.equal(getSelected(), "");
    assert.equal(state.industry, "業界未判定");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensureIndustry: 著者欄の「その他の内容」だけに文字があっても業界欄は未選択へ戻す", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-industry-other-author-"));
  try {
    const state = emptyState({ filename: "x.pdf", inboxPdfPath: "", paperDir: root });
    const { page, getSelected } = otherIndustryPage("その他", "", "山田 太郎");
    await ensureIndustry(page, "Unrelated and uncategorized generic document", state);
    assert.equal(getSelected(), "");
    assert.equal(state.industry, "業界未判定");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensureIndustry: 「その他」で内容欄に文字があるときはそのまま残す", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-industry-other-text-"));
  try {
    const state = emptyState({ filename: "x.pdf", inboxPdfPath: "", paperDir: root });
    const { page, getSelected, calls } = otherIndustryPage("その他", "海洋工学");
    await ensureIndustry(page, "Unrelated and uncategorized generic document", state);
    assert.equal(getSelected(), "その他");
    assert.equal(calls.length, 0);
    assert.equal(state.industry, "その他（海洋工学）");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensureIndustry: 「分野 1（その他の内容）」ラベルでも文字があるときはそのまま残し、空なら未選択へ戻す", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-industry-other-field-"));
  try {
    const stateKeep = emptyState({ filename: "x.pdf", inboxPdfPath: "", paperDir: root });
    const keep = otherIndustryPage("その他", "海洋工学", "", "分野 1（その他の内容）");
    await ensureIndustry(keep.page, "Unrelated and uncategorized generic document", stateKeep);
    assert.equal(keep.getSelected(), "その他");
    assert.equal(keep.calls.length, 0);
    assert.equal(stateKeep.industry, "その他（海洋工学）");

    const stateClear = emptyState({ filename: "y.pdf", inboxPdfPath: "", paperDir: root });
    const clear = otherIndustryPage("その他", "", "", "分野 1（その他の内容）");
    await ensureIndustry(clear.page, "Unrelated and uncategorized generic document", stateClear);
    assert.equal(clear.getSelected(), "");
    assert.equal(stateClear.industry, "業界未判定");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensureIndustry: 判定できたときは「その他」から判定した業界へ切り替える", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-industry-other-pick-"));
  try {
    const state = emptyState({ filename: "x.pdf", inboxPdfPath: "", paperDir: root });
    const { page, getSelected } = otherIndustryPage("その他", "");
    await ensureIndustry(page, "Review of Nanosheet Transistors Technology", state);
    assert.equal(getSelected(), "半導体・電子デバイス");
    assert.equal(state.industry, "半導体・電子デバイス");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("開始ボタンが無くてもクイズと単語帳のCSVプールURLが開けば確認を通す", async () => {
  const root = mkdtempSync(join(tmpdir(), "csv-verify-take-"));
  try {
    const state = emptyState({ filename: "paper.pdf", inboxPdfPath: join(root, "paper.pdf"), paperDir: root });
    state.eduShareTestUrl = "https://example.test/tests/test";
    state.quizCsvPath = join(root, "quiz.csv");
    state.vocabCsvPath = join(root, "vocab.csv");
    writeFileSync(state.quizCsvPath, "csv");
    writeFileSync(state.vocabCsvPath, "csv");
    const { page, navigations } = fakePage("", "", 0, true);
    await verifyEduSharePaper(page, { paperDir: root, state, skipSlidesVideo: true });
    assert.ok(state.completed.includes("verify"));
    assert.ok(navigations.some((url) => url.includes("csvPool=quiz")));
    assert.ok(navigations.some((url) => url.includes("csvPool=vocab")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CSVプールURLを開けず手元にクイズCSVがあるときはエラーとなり取り込み済みマークを解除する", async () => {
  const root = mkdtempSync(join(tmpdir(), "csv-verify-quiz-fail-"));
  try {
    const state = emptyState({ filename: "paper.pdf", inboxPdfPath: join(root, "paper.pdf"), paperDir: root });
    state.eduShareTestUrl = "https://example.test/tests/test";
    state.quizCsvPath = join(root, "quiz.csv");
    state.vocabCsvPath = join(root, "vocab.csv");
    writeFileSync(state.quizCsvPath, "csv");
    writeFileSync(state.vocabCsvPath, "csv");
    markEduUploaded(state, "nlm-quiz");
    markEduUploaded(state, "nlm-flashcards");
    assert.ok(state.eduUploaded?.includes("nlm-quiz"));

    const { page } = fakePage("", "", 0, false);
    await assert.rejects(
      async () => {
        await verifyEduSharePaper(page, { paperDir: root, state, skipSlidesVideo: true });
      },
      { message: "Edu Share にクイズ CSV がありません" },
    );
    assert.ok(!state.eduUploaded?.includes("nlm-quiz"));
    const saved = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
    assert.ok(!saved.eduUploaded?.includes("nlm-quiz"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CSVプールURLを開けず手元に単語帳CSVがあるときはエラーとなり取り込み済みマークを解除する", async () => {
  const root = mkdtempSync(join(tmpdir(), "csv-verify-vocab-fail-"));
  try {
    const state = emptyState({ filename: "paper.pdf", inboxPdfPath: join(root, "paper.pdf"), paperDir: root });
    state.eduShareTestUrl = "https://example.test/tests/test";
    state.quizCsvPath = join(root, "quiz.csv");
    state.vocabCsvPath = join(root, "vocab.csv");
    writeFileSync(state.quizCsvPath, "csv");
    writeFileSync(state.vocabCsvPath, "csv");
    markEduUploaded(state, "nlm-quiz");
    markEduUploaded(state, "nlm-flashcards");
    assert.ok(state.eduUploaded?.includes("nlm-flashcards"));

    const { page } = fakePage("取り込み済み（12問）", "", 0, false);
    await assert.rejects(
      async () => {
        await verifyEduSharePaper(page, { paperDir: root, state, skipSlidesVideo: true });
      },
      { message: "Edu Share に単語帳 CSV がありません" },
    );
    assert.ok(!state.eduUploaded?.includes("nlm-flashcards"));
    assert.ok(state.eduUploaded?.includes("nlm-quiz"));
    const saved = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
    assert.ok(!saved.eduUploaded?.includes("nlm-flashcards"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function createFakeAuthorPage(initialOptions: string[]) {
  let selectedOption = "";
  let otherFilled = "";
  const currentOptions = [...initialOptions];

  const fakeSelect = {
    isVisible: async () => true,
    waitFor: async () => {},
    inputValue: async () => selectedOption,
    locator: () => ({
      evaluateAll: async (fn: any) =>
        fn(currentOptions.map((v) => ({ value: v }))),
    }),
    selectOption: async (opt: any) => {
      const val = typeof opt === "string" ? opt : opt.value || "";
      selectedOption = val;
      return [val];
    },
  };

  const fakeOther = {
    waitFor: async () => {},
    fill: async (text: string) => {
      otherFilled = text;
    },
    blur: async () => {},
  };

  const page = {
    locator: (sel: string) => {
      if (sel === "#paper-author-0") return fakeSelect;
      throw new Error(`Unexpected selector: ${sel}`);
    },
    getByLabel: (regex: RegExp) => {
      if (regex.test("著者 1（その他の内容）")) return fakeOther;
      throw new Error(`Unexpected label query: ${regex}`);
    },
    waitForTimeout: async () => {},
    evaluate: async (fn: any, arg: any) => {
      if (typeof fn === "function" && arg?.selId === "paper-author-0") {
        if (!currentOptions.includes(arg.name)) {
          currentOptions.push(arg.name);
        }
      }
    },
  } as unknown as Page;

  return {
    page,
    getSelected: () => selectedOption,
    getOtherFilled: () => otherFilled,
    getOptions: () => currentOptions,
  };
}

test("Issue #333: ensurePaperAuthor: 選択肢にない妥当な著者名のとき、選択肢に追加してから素の名前を選ぶ", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-author-add-"));
  try {
    const state = emptyState({ filename: "resnet.pdf", inboxPdfPath: "", paperDir: root });
    state.filesPaste = "resnet.pdf\nTitle: Deep Residual Learning\nAuthors: Kaiming He, Xiangyu Zhang\n";
    state.title = "Deep Residual Learning";

    const { page, getSelected } = createFakeAuthorPage(["", "Alice Smith", "その他"]);
    let picklistAddedName = "";
    const fakeDeps = {
      extractPdfText: async () => undefined,
      fetchCrossrefWork: async () => null,
      ensureExpertNamePicklist: async (_page: Page, name: string) => {
        picklistAddedName = name;
        return true;
      },
    };

    await ensurePaperAuthor(page, state, fakeDeps);

    assert.equal(picklistAddedName, "Kaiming He");
    assert.equal(getSelected(), "Kaiming He");
    assert.equal(state.author, "Kaiming He");

    const saved = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
    assert.equal(saved.author, "Kaiming He");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Issue #333: ensurePaperAuthor: 選択肢への追加が失敗したとき、「その他」の自由入力に倒れる", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-author-fail-"));
  try {
    const state = emptyState({ filename: "resnet.pdf", inboxPdfPath: "", paperDir: root });
    state.filesPaste = "resnet.pdf\nTitle: Deep Residual Learning\nAuthors: Kaiming He, Xiangyu Zhang\n";
    state.title = "Deep Residual Learning";

    const { page, getSelected, getOtherFilled } = createFakeAuthorPage(["", "Alice Smith", "その他"]);
    const fakeDeps = {
      extractPdfText: async () => undefined,
      fetchCrossrefWork: async () => null,
      ensureExpertNamePicklist: async () => false, // 失敗
    };

    await ensurePaperAuthor(page, state, fakeDeps);

    assert.equal(getSelected(), "その他");
    assert.equal(getOtherFilled(), "Kaiming He");
    assert.equal(state.author, "Kaiming He");

    const saved = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
    assert.equal(saved.author, "Kaiming He");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Issue #333: ensurePaperAuthor: 著者未設定とおかしい値は、選択肢に追加されない", async () => {
  for (const badAuthor of ["著者未設定", "DOI", "III", "不明", "Graphs"]) {
    const root = mkdtempSync(join(tmpdir(), "ensure-author-bad-"));
    try {
      const state = emptyState({ filename: "paper.pdf", inboxPdfPath: "", paperDir: root });
      state.filesPaste = badAuthor === "著者未設定" ? "" : `paper.pdf\nAuthors: ${badAuthor}\n`;
      state.title = "Title";

      const { page, getSelected, getOtherFilled } = createFakeAuthorPage(["", "Alice Smith", "その他"]);
      let picklistAttempted = false;
      const fakeDeps = {
        extractPdfText: async () => undefined,
        fetchCrossrefWork: async () => null,
        ensureExpertNamePicklist: async () => {
          picklistAttempted = true;
          return true;
        },
      };

      await ensurePaperAuthor(page, state, fakeDeps);

      assert.equal(picklistAttempted, false, `${badAuthor} は picklist に追加されてはならない`);
      assert.equal(getSelected(), "その他");
      assert.equal(getOtherFilled(), "著者未設定");
      assert.equal(state.author, "著者未設定");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("Issue #333: ensurePaperAuthor: Files に著者がなく PDF 1 ページ目から補完して選択肢に追加・選択する", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-author-pdf-"));
  try {
    const pdfPath = join(root, "paper.pdf");
    writeFileSync(pdfPath, "dummy-pdf");
    const state = emptyState({ filename: "paper.pdf", inboxPdfPath: pdfPath, paperDir: root });
    state.filesPaste = "paper.pdf\nタイトルのみで著者行なし";
    state.title = "自然言語処理の研究";

    const pdfText = `
自然言語処理の研究
山田 太郎†
†東京大学
要旨
概要本文...
`;
    const { page, getSelected } = createFakeAuthorPage(["", "その他"]);
    let addedName = "";
    const fakeDeps = {
      extractPdfText: async () => pdfText,
      fetchCrossrefWork: async () => null,
      ensureExpertNamePicklist: async (_page: Page, name: string) => {
        addedName = name;
        return true;
      },
    };

    await ensurePaperAuthor(page, state, fakeDeps);

    assert.equal(addedName, "山田 太郎");
    assert.equal(getSelected(), "山田 太郎");
    assert.equal(state.author, "山田 太郎");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Issue #333: ensurePaperAuthor: Files にも PDF にも著者がなく DOI 照会から補完する", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-author-doi-"));
  try {
    const state = emptyState({ filename: "paper.pdf", inboxPdfPath: join(root, "paper.pdf"), paperDir: root });
    state.filesPaste = "paper.pdf\n著者なし";
    state.title = "Attention Is All You Need";
    state.doi = "10.1234/test.doi";

    const { page, getSelected } = createFakeAuthorPage(["", "その他"]);
    let addedName = "";
    const fakeDeps = {
      extractPdfText: async () => "Image only document",
      fetchCrossrefWork: async (doi: string) => ({
        title: "Attention Is All You Need",
        authors: ["Ashish Vaswani", "Noam Shazeer"],
        year: "2017",
        venue: "NeurIPS",
        doi,
      }),
      ensureExpertNamePicklist: async (_page: Page, name: string) => {
        addedName = name;
        return true;
      },
    };

    await ensurePaperAuthor(page, state, fakeDeps);

    assert.equal(addedName, "Ashish Vaswani");
    assert.equal(getSelected(), "Ashish Vaswani");
    assert.equal(state.author, "Ashish Vaswani");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Issue #333: ensurePaperAuthor: 参考文献の引用 DOI や題名不一致の Crossref は採用せず著者未設定に倒す", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-author-ref-"));
  try {
    const pdfPath = join(root, "paper.pdf");
    writeFileSync(pdfPath, "dummy-pdf");
    // inboxPdfPath は存在しない古いパスだが paperDir/filename に実体があるケース
    const state = emptyState({
      filename: "paper.pdf",
      inboxPdfPath: join(root, "nonexistent-inbox.pdf"),
      paperDir: root,
    });
    state.filesPaste = "paper.pdf\n著者なし";
    state.title = "Target Paper Title";

    // 3500 文字以降の参考文献にだけ他論文の DOI がある
    const pdfText = "B".repeat(3500) + "\nReferences\n[1] https://doi.org/10.9999/other.cited.ref\n";

    const { page, getSelected, getOtherFilled } = createFakeAuthorPage(["", "その他"]);
    let picklistAdded = false;
    const fakeDeps = {
      extractPdfText: async () => pdfText,
      fetchCrossrefWork: async () => ({
        title: "Completely Different Title",
        authors: ["Cited Person"],
        year: "2015",
        venue: "Cited Venue",
        doi: "10.9999/other.cited.ref",
      }),
      ensureExpertNamePicklist: async () => {
        picklistAdded = true;
        return true;
      },
    };

    await ensurePaperAuthor(page, state, fakeDeps);

    assert.equal(picklistAdded, false);
    assert.equal(getSelected(), "その他");
    assert.equal(getOtherFilled(), "著者未設定");
    assert.equal(state.author, "著者未設定");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Issue #341: ensurePaperAuthor: フォーム初期値が無関係な組織名で PDF 先頭にない場合、PDF 著者で上書きする", async () => {
  const root = mkdtempSync(join(tmpdir(), "ensure-author-ground-"));
  try {
    const pdfPath = join(root, "paper.pdf");
    writeFileSync(pdfPath, "dummy-pdf");
    const state = emptyState({
      filename: "paper.pdf",
      inboxPdfPath: pdfPath,
      paperDir: root,
    });
    state.filesPaste = "paper.pdf\n著者なし";
    state.title = "Target Paper Title";

    const pdfText = `Target Paper Title\nValid Author\nAbstract\nContent text.\n${"Detailed content meeting minimum length. ".repeat(4)}`;

    const { page, getSelected } = createFakeAuthorPage([
      "",
      "Unrelated Organization",
      "その他",
    ]);
    await page.locator("#paper-author-0").selectOption("Unrelated Organization");

    let picklistAddedName = "";
    const fakeDeps = {
      extractPdfText: async () => pdfText,
      fetchCrossrefWork: async () => null,
      ensureExpertNamePicklist: async (_page: any, name: string) => {
        picklistAddedName = name;
        return true;
      },
    };

    await ensurePaperAuthor(page, state, fakeDeps);

    assert.equal(picklistAddedName, "Valid Author");
    assert.equal(getSelected(), "Valid Author");
    assert.equal(state.author, "Valid Author");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});



const uploadAuth = { baseUrl: "https://edushare.example.test", email: "", password: "" };

test("アップロード画面の遅いログイン表示でもヘッドレスでは待たずに画面表示を要求する", async (t) => {
  setInteractiveUi(false);
  t.after(() => setInteractiveUi(true));
  let waits = 0;
  const page = {
    url: () => `${uploadAuth.baseUrl}/upload`,
    locator: () => ({ count: async () => 0, innerText: async () => waits ? "ログインが必要です" : "" }),
    waitForTimeout: async () => { waits += 1; },
  } as unknown as Page;
  await assert.rejects(waitUntilUploadForm(page, uploadAuth), (error) =>
    error instanceof NeedVisibleChromeError && error.context === "Edu Share");
  assert.equal(waits, 1);
});

test("画面付きでのログイン期限切れは EduShare の停止理由になる", async (t) => {
  setInteractiveUi(true);
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  let foreground = false;
  const page = {
    url: () => `${uploadAuth.baseUrl}/auth/login`,
    bringToFront: async () => { foreground = true; },
    isClosed: () => {
      assert.ok(foreground);
      t.mock.timers.tick(LOGIN_WAIT_MINUTES * 60_000);
      return false;
    },
    locator: () => ({ innerText: async () => "ログインが必要です" }),
  } as unknown as Page;
  await assert.rejects(waitUntilUploadForm(page, uploadAuth), (error) =>
    error instanceof LoginWaitTimeoutError && error.service === "EduShare");
});

test("Edu Share の HTTP 503 では論文失敗として扱わず実行を止める", async () => {
  const page = { goto: async () => ({ status: () => 503 }) } as unknown as Page;
  const state = emptyState({ filename: "paper.pdf", inboxPdfPath: "/inbox/paper.pdf", paperDir: "/work/paper" });
  await assert.rejects(runEduShareUpload(page, {
    ...uploadAuth, pdfPath: state.inboxPdfPath, paperDir: state.paperDir, state,
  }), (error) => error instanceof ServiceUnavailableError && error.reason === "edushare_unreachable");
});

test("applySciSpaceMetaToPaperPage: header nav にログインがある公開論文ページでは 10 分待たずに NeedVisibleChromeError を投げ論文失敗を増やさない", async (t) => {
  setInteractiveUi(false);
  t.after(() => setInteractiveUi(true));
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`
      <!doctype html><html lang="ja"><body>
        <header><nav>
          <a href="/tests/paper">論文</a>
          <a href="/auth/login">ログイン</a>
          <a href="/auth/signup">新規登録</a>
        </nav></header>
        <main><h1>公開論文タイトル</h1><p>要約テキスト</p></main>
      </body></html>
    `);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const paperUrl = `http://127.0.0.1:${port}/tests/paper-123`;

  const browser = await chromium.launch().catch(async (e) => {
    if (!String(e).includes("Executable doesn't exist")) throw e;
    return chromium.launch({ channel: "chrome" });
  });
  try {
    const page = await browser.newPage();

    const paperDir = mkdtempSync(join(tmpdir(), "edushare-meta-"));
    t.after(() => rmSync(paperDir, { recursive: true, force: true }));
    const state = emptyState({
      filename: "paper.pdf",
      inboxPdfPath: "/inbox/paper.pdf",
      paperDir,
    });
    state.eduShareTestUrl = paperUrl;
    state.filesPaste = "Title: Sample Paper\nAuthors: Alice\nDOI: 10.1000/test";
    state.tldr = "This is a useful summary.";
    const started = Date.now();
    let caught: unknown;
    try {
      await applySciSpaceMetaToPaperPage(page, {
        paperDir: state.paperDir,
        state,
        waitMs: 5_000,
        pollMs: 20,
        loginConfirmMs: 60,
        loginPollMs: 20,
      });
    } catch (err) {
      caught = err;
    }
    const elapsed = Date.now() - started;
    assert.ok(caught instanceof NeedVisibleChromeError, `unexpected error: ${String(caught)}`);
    assert.equal(caught.context, "Edu Share");
    assert.equal(isServiceStopError(caught), true);
    assert.ok(elapsed < 3_000, `10分待たずに終了する想定 (elapsed=${elapsed}ms)`);
  } finally {
    await browser.close();
  }
});

test("applySciSpaceMetaToPaperPage: ログイン済みなのに「資料情報」が出ないまま期限が来たら「編集する」を押さず理由付きで失敗する", async (t) => {
  setInteractiveUi(false);
  t.after(() => setInteractiveUi(true));
  let editClicks = 0;
  const page = {
    url: () => "https://edushare.example.test/tests/paper-123",
    isClosed: () => false,
    screenshot: async () => Buffer.from(""),
    evaluate: async () => null,
    goto: async () => ({ status: () => 200 }),
    waitForTimeout: async () => {},
    getByRole: (role: string, opts?: { name?: string }) => {
      if (role === "heading" && opts?.name === "資料情報") {
        return { isVisible: async () => false };
      }
      if (role === "alert") {
        return { first: () => ({ innerText: async () => "" }) };
      }
      if (role === "button" && opts?.name === "編集する") {
        return {
          click: async () => { editClicks += 1; },
          isVisible: async () => false,
        };
      }
      return {
        isVisible: async () => false,
        click: async () => {},
        first: () => ({ isVisible: async () => false, innerText: async () => "" }),
      };
    },
    locator: (selector: string) => {
      if (selector === "header") {
        return {
          getByRole: () => ({
            getByRole: (role: string, opts?: { name?: string | RegExp }) => ({
              first: () => ({
                isVisible: async () => role === "button" && opts?.name === "ログアウト",
              }),
            }),
          }),
        };
      }
      if (selector === "body") {
        return { innerText: async () => "他の人の論文ページ" };
      }
      return {
        scrollIntoViewIfNeeded: async () => {},
        getByRole: () => ({
          isVisible: async () => false,
          click: async () => { editClicks += 1; },
        }),
      };
    },
  } as unknown as Page;

  const paperDir = mkdtempSync(join(tmpdir(), "edushare-meta-"));
  t.after(() => rmSync(paperDir, { recursive: true, force: true }));
  const state = emptyState({
    filename: "paper.pdf",
    inboxPdfPath: "/inbox/paper.pdf",
    paperDir,
  });
  state.eduShareTestUrl = "https://edushare.example.test/tests/paper-123";
  state.filesPaste = "Title: Sample Paper";

  await assert.rejects(
    applySciSpaceMetaToPaperPage(page, {
      paperDir: state.paperDir,
      state,
      waitMs: 30,
      pollMs: 10,
      loginConfirmMs: 10,
      loginPollMs: 10,
    }),
    (err) => err instanceof Error && /資料情報.*表示されませんでした/.test(err.message) && /ログイン済み/.test(err.message),
  );
  assert.equal(editClicks, 0);
});

test("waitUntilUploadForm: ログイン後の再読込で一瞬だけ未ログイン表示が出ても「ログアウト」に切り替われば例外を投げない", { timeout: 5_000 }, async (t) => {
  setInteractiveUi(true);
  t.after(() => setInteractiveUi(true));
  let visited = 0;
  let pollInConfirm = 0;
  let formReady = false;
  let currentUrl = `${uploadAuth.baseUrl}/auth/login`;
  let unblocked = false;
  const page = {
    url: () => currentUrl,
    isClosed: () => {
      if (unblocked) currentUrl = `${uploadAuth.baseUrl}/upload`;
      return false;
    },
    bringToFront: async () => {
      unblocked = true;
    },
    goto: async (url: string) => {
      visited += 1;
      currentUrl = url;
      return { status: () => 200 };
    },
    waitForTimeout: async () => {
      formReady = true;
    },
    getByRole: (role: string, opts?: { name?: string }) => {
      if (role === "button" && opts?.name === "アップロードして取り込み") {
        return { count: async () => (formReady ? 1 : 0) };
      }
      return { count: async () => 0 };
    },
    locator: (selector: string) => {
      if (selector === "header") {
        return {
          getByRole: () => ({
            getByRole: (role: string, opts?: { name?: string | RegExp }) => ({
              first: () => ({
                isVisible: async () => {
                  if (visited === 0) return false;
                  if (role === "button" && opts?.name === "ログアウト") {
                    return pollInConfirm >= 2;
                  }
                  if (role === "link") {
                    pollInConfirm += 1;
                    return pollInConfirm < 2;
                  }
                  return false;
                },
              }),
            }),
          }),
        };
      }
      if (selector.startsWith("input[type=\"file\"]")) {
        return { count: async () => (formReady ? 1 : 0) };
      }
      return {
        count: async () => 0,
        innerText: async () => (!unblocked && visited === 0 ? "ログインが必要" : "アップロード"),
      };
    },
  } as unknown as Page;

  await waitUntilUploadForm(page, uploadAuth, { confirmMs: 120, pollMs: 20 });
  assert.equal(visited, 1);
  assert.equal(formReady, true);
});
