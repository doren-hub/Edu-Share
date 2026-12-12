import test from "node:test";
import assert from "node:assert/strict";
import type { Locator } from "playwright";
import {
  classifySciSpaceSaveNote,
  limitAuthorNames,
  limitVenue,
  shortenAtBoundary,
  usableDoiForEduShare,
  usableYearForEduShare,
} from "./edushare-limits.ts";
import { looksLikePdfHeaderJunk, titleRejectedAsNonTitle, metadataPasteFromCard, titleLooksLikeBadSciSpaceCapture } from "./scispace-card.ts";
import { applyExtractedCard } from "./steps/scispace.ts";
import { usableEduShareTitle, usableEduShareVenue, waitForSciSpaceSaveResult } from "./steps/edushare.ts";
import { pushUniqueFailed } from "./run-report.ts";
import { emptyState } from "./state.ts";

const FILLER = " lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore";
// 打ち切られた 5 件の題名（先頭は実物、後ろは実物と同じ長さになるまで埋めた）
const REAL_TITLES: Record<string, string> = {
  s11: ("IP: 31.20.17.123 On: Wed, 19 Oct 2022 18:49:55 Copyright: Aerospace Medical Association Delivered by Ingenta" + FILLER.repeat(3)).slice(0, 258),
  "2594-2166-mye-36-03-813-en": ("e-ISSN 2594-2166 Medicina y ética, vol. 36 núm. 3, july-september, 2025 Modafinil," + FILLER.repeat(3)).slice(0, 210),
  MRSG_2025_2_50_57: ("Rudolph, Thomas; Eggenschwiler, Matthias; Hauschke, Andreas Article The customer spending map: Suggested Citation:" + FILLER.repeat(4)).slice(0, 351),
  hogcycle: ("THE HOG CYCLE Ángel Muñoz Alamillos. Universidad Nacional de Educación a Distancia. Spain." + FILLER.repeat(3)).slice(0, 258),
  roniesofutomationtillnresolvedfterllheseears_4830: ("This article has been accepted for inclusion in a future issue of this journal. Content is" + FILLER.repeat(3)).slice(0, 228),
};

test("打ち切られた 5 件の題名は題名として採用しない", () => {
  for (const [name, title] of Object.entries(REAL_TITLES)) {
    assert.ok(titleLooksLikeBadSciSpaceCapture(title), name);
  }
});

test("200 字以内でも PDF の頭の印字・雑誌名・著者一覧・引用文・決まり文句は題名にしない", () => {
  for (const t of [
    "IP: 31.20.17.123 On: Wed, 19 Oct 2022 18:49:55 Copyright: Aerospace Medical Association",
    "e-ISSN 2594-2166 Medicina y ética, vol. 36 núm. 3, july-september, 2025",
    "Rudolph, Thomas; Eggenschwiler, Matthias; Hauschke, Andreas Article The customer spending map",
    "Suggested Citation: Rudolph (2025) The customer spending map",
    "This article has been accepted for inclusion in a future issue of this journal.",
  ]) {
    assert.ok(looksLikePdfHeaderJunk(t), t);
    assert.ok(titleLooksLikeBadSciSpaceCapture(t), t);
  }
  assert.equal(titleLooksLikeBadSciSpaceCapture("Deep Residual Learning for Image Recognition"), false);
});

test("すでに悪い題名が state.title にある論文は、補修でファイル名の題名に戻る", () => {
  for (const [name, bad] of Object.entries(REAL_TITLES)) {
    const state = emptyState({ filename: `${name}.pdf`, inboxPdfPath: `/tmp/${name}.pdf`, paperDir: "/tmp" });
    state.title = bad;
    const card = { title: "", yearAuthorLine: "", authors: "", publicationYear: "", venue: "", doi: "", paste: "", tldr: "" };
    applyExtractedCard(state, `${name}.pdf`, card);
    assert.equal(state.title, name);
  }
  // 引用文・雑誌名の形の題名も同じ関数で判定されて戻る
  for (const bad of ["Commun. Math. Phys. 12, 3—4 (2020)", "Journal of Applied Physics, vol. 5"]) {
    const st = emptyState({ filename: "c.pdf", inboxPdfPath: "/tmp/c.pdf", paperDir: "/tmp" });
    st.title = bad;
    assert.ok(titleRejectedAsNonTitle(bad), bad);
    applyExtractedCard(st, "c.pdf", { title: "", yearAuthorLine: "", authors: "", publicationYear: "", venue: "", doi: "", paste: "", tldr: "" });
    assert.equal(st.title, "c");
  }
  // 200 字以内でも頭の印字なら戻す
  const state = emptyState({ filename: "s11.pdf", inboxPdfPath: "/tmp/s11.pdf", paperDir: "/tmp" });
  state.title = "IP: 31.20.17.123 On: Wed, 19 Oct 2022 18:49:55 Copyright: Aerospace Medical Association";
  applyExtractedCard(state, "s11.pdf", { title: "", yearAuthorLine: "", authors: "", publicationYear: "", venue: "", doi: "", paste: "", tldr: "" });
  assert.equal(state.title, "s11");
});

test("Edu Share に送る題名は 200 字以内で、悪い題名は送らない", () => {
  const state = emptyState({ filename: "hogcycle.pdf", inboxPdfPath: "/tmp/hogcycle.pdf", paperDir: "/tmp" });
  state.title = REAL_TITLES.hogcycle;
  assert.equal(usableEduShareTitle(state), "");
  state.title = "A Good Title ".repeat(10).trim();
  assert.ok(usableEduShareTitle(state).length <= 200);
});

test("上限を超える著者・掲載誌は送らない/短くする", () => {
  const many = Array.from({ length: 30 }, (_, i) => `Author${i} Name`).join(", ");
  assert.equal(limitAuthorNames(many).split(", ").length, 24);
  assert.equal(limitAuthorNames(`${"x".repeat(201)}, Good Person`), "Good Person");
  const venue = "Journal of Things ".repeat(40);
  assert.ok(limitVenue(venue).length <= 400);
  assert.ok(shortenAtBoundary("word ".repeat(100), 200).length <= 200);
  assert.equal(shortenAtBoundary("short", 200), "short");

  const card = {
    title: "A Real Title",
    yearAuthorLine: `2024 · ${many}`,
    venue,
  };
  const paste = metadataPasteFromCard(card, "p.pdf");
  const lines = paste.split("\n");
  assert.equal(lines[1]!.replace(/^2024\S*\s*/u, "").split(", ").length, 24);
  assert.ok(lines[2]!.length <= 400);
});

test("DOI は短くせず、形が違う・長すぎる値は送らない", () => {
  assert.equal(usableDoiForEduShare("10.1000/abc.123"), "10.1000/abc.123");
  assert.equal(usableDoiForEduShare("https://doi.org/10.1000/abc.123"), "10.1000/abc.123");
  assert.equal(usableDoiForEduShare(`10.1000/${"a".repeat(200)}`), "");
  assert.equal(usableDoiForEduShare("not a doi"), "");
});

test("発表年は西暦 4 桁以外は送らない", () => {
  assert.equal(usableYearForEduShare("2024"), "2024");
  assert.equal(usableYearForEduShare("24"), "");
  assert.equal(usableYearForEduShare("2024-2025"), "");
  assert.equal(usableYearForEduShare("1850"), "");
});

test("掲載誌が 400 字を超えても Edu Share に送る値は 400 字以内", () => {
  const state = emptyState({ filename: "p.pdf", inboxPdfPath: "/tmp/p.pdf", paperDir: "/tmp" });
  state.venue = "Proceedings of the Long Conference ".repeat(30);
  assert.ok(usableEduShareVenue(state).length <= 400);
});

function fakeSection(noteText: string, waits: { n: number }) {
  return {
    getByText: () => ({
      first: () => ({
        waitFor: async () => { waits.n += 1; },
        innerText: async () => noteText,
      }),
    }),
  } as unknown as Locator;
}

test("SciSpace 欄に「入力が不正です」が出たら待ち切らずそのエラー文で失敗する", async () => {
  const waits = { n: 0 };
  await assert.rejects(
    waitForSciSpaceSaveResult(fakeSection("入力が不正です", waits), 1),
    /メタ情報の保存を断りました: 入力が不正です/,
  );
  assert.equal(waits.n, 1);
});

test("「検出できませんでした」「著者が未設定」は警告で続け、保存成功は saved", async () => {
  const w = { n: 0 };
  assert.equal((await waitForSciSpaceSaveResult(fakeSection("貼り付けから有効な項目を検出できませんでした。", w), 1)).kind, "warning");
  assert.equal((await waitForSciSpaceSaveResult(fakeSection("著者が未設定です", w), 1)).kind, "warning");
  assert.equal((await waitForSciSpaceSaveResult(fakeSection("メタ情報を保存しました。", w), 1)).kind, "saved");
  assert.equal(classifySciSpaceSaveNote("入力が不正です"), "error");
});

test("同じ論文が補修と本処理の両方で失敗しても、失敗は 1 回だけ", () => {
  const failed: string[] = [];
  pushUniqueFailed(failed, ["a.pdf", "b.pdf"]);
  pushUniqueFailed(failed, ["a.pdf"]);
  assert.deepEqual(failed, ["a.pdf", "b.pdf"]);
});
