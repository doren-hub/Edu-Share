import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { auditDois, doiSharedWithOtherPapers, groupDuplicateDois } from "./audit-dois.ts";
import { isInvalidAuthorValue } from "./bibliography.ts";
import { extractSciSpaceCardMeta, titleRejectedAsNonTitle } from "./scispace-card.ts";
import { emptyState } from "./state.ts";
import { applyExtractedCard, collectFilesCardCandidates, dropUngroundedSharedDoi, selectOwnRowCandidates } from "./steps/scispace.ts";

const SHARED = "10.62225/2583049X.2023.3.6.4292";
const OWN = "10.1234/own.2025.7";
const BODY = " The study examines multi-channel attribution across marketing channels and discusses its findings in detail.".repeat(12);

function makeWork(): string {
  const root = mkdtempSync(join(tmpdir(), "audit-dois-"));
  const add = (name: string, doi: string, pdfText: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "state.json"), JSON.stringify({ filename: `${name}.pdf`, title: `T ${name}`, doi }));
    writeFileSync(join(dir, `${name}.pdf`), pdfText);
  };
  add("1708473", SHARED, `Advances in attribution\nDOI: ${SHARED}\n${BODY}`);
  add("playbook", SHARED, `Google Performance Max Playbook\n${BODY}`);
  add("MRSG_2025_2_50_57", SHARED, `The customer spending map\n${BODY}`);
  add("alone", OWN, "unique");
  return root;
}

test("groupDuplicateDois: 同じ DOI が複数の論文に付いているものだけを返す（大文字小文字・URL 形式の違いは同じ）", () => {
  const g = groupDuplicateDois([
    { paper: "a", title: "A", doi: SHARED },
    { paper: "b", title: "B", doi: `https://doi.org/${SHARED.toUpperCase()}` },
    { paper: "c", title: "C", doi: OWN },
    { paper: "d", title: "D", doi: "" },
  ]);
  assert.deepEqual([...g.keys()], [SHARED.toLowerCase()]);
  assert.deepEqual(g.get(SHARED.toLowerCase())!.map((p) => p.paper), ["a", "b"]);
});

test("auditDois: 重複 DOI を見つけ、PDF 本文に無い論文を疑いとして印を付ける", async () => {
  const root = makeWork();
  try {
    const r = await auditDois({
      workDir: root,
      deps: { extractPdfText: async (p) => (await import("node:fs")).readFileSync(p, "utf8") },
    });
    assert.equal(r.total, 4);
    assert.equal(r.duplicateGroups.length, 1);
    const byPaper = Object.fromEntries(r.duplicateGroups[0]!.papers.map((p) => [p.paper, p.groundedInPdf]));
    assert.deepEqual(byPaper, { "1708473": true, playbook: false, MRSG_2025_2_50_57: false });
    assert.equal(r.suspectCount, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dropUngroundedSharedDoi: 他の論文と共有し PDF 本文に無い DOI だけを外し、本文にある DOI・共有していない DOI は残す", () => {
  const root = makeWork();
  try {
    const pdf = (s: string) => `${s}\n${BODY}`;
    const bad = emptyState({ filename: "playbook.pdf", inboxPdfPath: "/tmp/x.pdf", paperDir: join(root, "playbook") });
    bad.doi = SHARED;
    assert.equal(dropUngroundedSharedDoi(bad, bad.paperDir, pdf("Playbook body")), true);
    assert.equal(bad.doi, "");

    const good = emptyState({ filename: "1708473.pdf", inboxPdfPath: "/tmp/x.pdf", paperDir: join(root, "1708473") });
    good.doi = SHARED;
    assert.equal(dropUngroundedSharedDoi(good, good.paperDir, pdf(`Title\nDOI: ${SHARED}`)), false);
    assert.equal(good.doi, SHARED);

    const alone = emptyState({ filename: "alone.pdf", inboxPdfPath: "/tmp/x.pdf", paperDir: join(root, "alone") });
    alone.doi = OWN;
    assert.equal(dropUngroundedSharedDoi(alone, alone.paperDir, pdf("nothing")), false);
    assert.equal(alone.doi, OWN);
    assert.equal(doiSharedWithOtherPapers(root, "alone", OWN), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const EMPTY_CARD = { title: "", yearAuthorLine: "", authors: "", publicationYear: "", venue: "", doi: "", paste: "", tldr: "" };

test("applyExtractedCard: PDF 本文に無い DOI は Files 表から採用せず、本文にある DOI は採用する", () => {
  const filename = "1708473.pdf";
  const mk = () => emptyState({ filename, inboxPdfPath: "/tmp/1708473.pdf", paperDir: "/tmp" });
  const pdf = `Advances in Multi-Channel Attribution Modeling\n${BODY}`;
  const ungrounded = mk();
  applyExtractedCard(ungrounded, filename, { ...EMPTY_CARD, doi: SHARED }, [`https://doi.org/${SHARED}`], pdf);
  assert.equal(ungrounded.doi, "");
  const noPdf = mk();
  applyExtractedCard(noPdf, filename, { ...EMPTY_CARD, doi: SHARED }, [], undefined);
  assert.equal(noPdf.doi, "");
  const grounded = mk();
  applyExtractedCard(grounded, filename, EMPTY_CARD, [`https://doi.org/${SHARED}`], `${pdf}\nDOI: ${SHARED}`);
  assert.equal(grounded.doi, SHARED);
});

test("本文の切れ端・引用文は題名にも著者にも採用しない（#369 の 3 件の文字列）", () => {
  // 題名
  assert.ok(titleRejectedAsNonTitle("Performance Max and"));
  assert.ok(titleRejectedAsNonTitle("Search & Display &"));
  // 末尾が大文字 1 文字などの正しい題名は弾かない
  for (const ok of ["Vitamin A", "Protein Kinase A", "Hepatitis A", "Tools for Part A", "Notes on Plan B"]) {
    assert.equal(titleRejectedAsNonTitle(ok), false, ok);
  }
  assert.ok(
    titleRejectedAsNonTitle(
      "Rudolph, Thomas; Eggenschwiler, Matthias; Hauschke, Andreas Article The customer spending map: Suggested Citation: Rudolph (2025)",
    ),
  );
  // 著者
  assert.ok(isInvalidAuthorValue("overprioritizing bottom-of-funnel activities while neglecting upper-funnel deman"));
  assert.ok(isInvalidAuthorValue("leveraging cutting-edge attribution"));
  assert.equal(isInvalidAuthorValue("van der Berg, Jan"), false);
  assert.equal(isInvalidAuthorValue("Ada Lovelace"), false);
  // 切れ端の題名を持つカードは、PDF 本文に合っていても題名に使わない
  const filename = "68dbf2d7_Google Performance Max & Paid Search Playbook.pdf";
  const st = emptyState({ filename, inboxPdfPath: "/tmp/x.pdf", paperDir: "/tmp" });
  applyExtractedCard(
    st,
    filename,
    { ...EMPTY_CARD, title: "Performance Max and", authors: "overprioritizing bottom-of-funnel activities while neglecting upper-funnel deman" },
    [],
    `Google Performance Max and Paid Search Playbook\n${BODY}`,
  );
  assert.equal(st.title, filename.replace(/\.pdf$/i, ""));
  // Files 行そのものの形でも題名は切れ端にならない
  const meta = extractSciSpaceCardMeta(["1708473.pdf", "Performance Max and", "2023⋅overprioritizing bottom-of-funnel activities while neglecting upper-funnel deman"].join("\n"), "1708473.pdf");
  assert.ok(titleRejectedAsNonTitle(meta.title) || meta.title === "");
});

const ROWS = [
  ["68dbf2d7_Playbook.pdf", "Performance Max Playbook", "2024⋅Alice Smith", "10.1111/playbook.1"],
  ["1708473.pdf", "Advances in Multi-Channel Attribution Modeling", "2023⋅Bob Jones", SHARED],
  ["MRSG_2025_2_50_57.pdf", "The customer spending map", "2025⋅Thomas Rudolph", "10.2222/mrsg.2"],
];

test("selectOwnRowCandidates: 表全体の候補は DOI を捨て、文はこの論文の行までに切る", () => {
  const rowText = (r: string[]) => `${r[0]}\n${r[1]}\n${r[2]}`;
  const entries = [
    { text: rowText(ROWS[1]!), dois: [`https://doi.org/${SHARED}`] },
    { text: ROWS.map(rowText).join("\n"), dois: ROWS.map((r) => `https://doi.org/${r[3]}`) },
    { text: rowText(ROWS[1]!), dois: [`https://doi.org/${SHARED}`, "https://doi.org/10.2222/mrsg.2"] },
  ];
  const r = selectOwnRowCandidates(entries, "1708473.pdf");
  assert.deepEqual(r.dois, [`https://doi.org/${SHARED}`]);
  for (const t of r.texts) assert.ok(!t.includes("mrsg") && !t.includes("MRSG") && !t.includes("Playbook"), t);
});

test("collectFilesCardCandidates: Files 表に複数の行が並んでいても、対象の行の DOI・題名・著者だけを返す（DOM fixture）", async () => {
  const browser = await chromium.launch().catch(async (e) => {
    if (!String(e).includes("Executable doesn't exist")) throw e;
    return chromium.launch({ channel: "chrome" });
  });
  try {
    const page = await browser.newPage();
    const html = `<div role="table">${ROWS.map(
      (r) => `<div role="row" style="display:flex;gap:16px;align-items:center;height:100px"><span>${r[0]}</span><div>${r[1]}</div><div>${r[2]}</div><a href="https://doi.org/${r[3]}">DOI</a></div>`,
    ).join("")}</div>`;
    await page.setContent(html);
    // tsx（esbuild）が page.evaluate に渡す関数へ差し込む __name を、ブラウザ側にも用意する
    await page.evaluate("window.__name = (f) => f");
    const found = await collectFilesCardCandidates(page, "1708473.pdf", "Advances in Multi-Channel Attribution Modeling");
    assert.ok(found.dois.length > 0);
    assert.ok(found.dois.every((d) => d.includes(SHARED)), found.dois.join());
    const all = found.texts.join("\n");
    assert.ok(all.includes("Bob Jones"));
    for (const other of ["Alice Smith", "Thomas Rudolph", "Playbook", "customer spending"]) {
      assert.ok(!all.includes(other), `${other} が混ざっている`);
    }
    // 対象の論文の PDF 本文に DOI が無ければ、行の DOI でも採用しない
    const st = emptyState({ filename: "1708473.pdf", inboxPdfPath: "/tmp/x.pdf", paperDir: "/tmp" });
    applyExtractedCard(st, "1708473.pdf", EMPTY_CARD, found.dois, `Advances in Multi-Channel Attribution Modeling\n${BODY}`);
    assert.equal(st.doi, "");
  } finally {
    await browser.close();
  }
});
