// 試験データの論文名・パス・URL はすべて架空。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildQualitySamples, listCandidatePapers, MAX_SAMPLE_CHARS, paperId, parseCsv, readQuiz, readVocab, writeAtomically,
  writeQualitySamples,
} from "./quality-sample.ts";

const TITLE = "Fictional Study Of Imaginary Widgets";
const URL = "https://notebooklm.example/notebook/abc";

const QUIZ = [
  "Question,Option A,Option B,Option C,Option D,Correct Answer,Hint",
  '"What does the widget, in theory, do?",Spins,Glows,"Says ""hi""",Sleeps,B,Think about light',
  "Which is red?,Apple,Sky,Grass,Snow,A,",
].join("\n");
const VOCAB = ["Front,Back", "Widget,An imaginary device", "Gizmo,Another device", "Doohickey,A third device"].join("\n");

function makeWork(papers: Record<string, { quiz?: string; vocab?: string; done?: boolean; pdf?: boolean }>): string {
  const work = mkdtempSync(join(tmpdir(), "quality-work-"));
  for (const [name, p] of Object.entries(papers)) {
    const dir = join(work, name);
    mkdirSync(dir);
    if (p.done !== false) writeFileSync(join(dir, "DONE"), "");
    if (p.quiz !== undefined) writeFileSync(join(dir, "quiz.csv"), p.quiz);
    if (p.vocab !== undefined) writeFileSync(join(dir, "vocab.csv"), p.vocab);
    if (p.pdf) writeFileSync(join(dir, "paper.pdf"), "%PDF-1.4");
    writeFileSync(join(dir, "state.json"), JSON.stringify({ title: TITLE, notebooklmUrl: URL, paperDir: dir }));
  }
  return work;
}

const opts = (workDir: string, over = {}) => ({ workDir, seed: "s1", papers: 3, vocab: 2, now: "2026-12-13T00:00:00.000Z", ...over });

describe("CSV の読み取り", () => {
  it("引用符・カンマ・二重引用符・CRLF を読む", () => {
    assert.deepEqual(parseCsv('a,"b,c","d ""e"""\r\nf,g,h\r\n'), [["a", "b,c", 'd "e"'], ["f", "g", "h"]]);
  });

  it("5 択以上の列も選択肢として読む", () => {
    const { items, problems } = readQuiz("Question,Option A,Option B,Option C,Option D,Option E,Correct Answer,Hint\nQ,a,b,c,d,e,E,h\n");
    assert.equal(items[0]!.options.length, 5);
    assert.deepEqual(problems, []);
  });

  it("形式の欠陥を種類つきで数える", () => {
    const { problems } = readQuiz([
      "Question,Option A,Option B,Option C,Option D,Correct Answer,Hint",
      "Q1,a,a,c,d,A,", "Q2,a,b,c,d,Z,", ",a,b,c,d,A,", "Q4,a",
    ].join("\n"));
    assert.deepEqual(problems.map((p) => [p.n, p.problem]), [
      [1, "duplicate_options"], [2, "answer_not_an_option"], [3, "empty_question"], [4, "row_too_short"],
    ]);
    assert.deepEqual(readQuiz("Foo,Bar\n1,2").problems.map((p) => p.problem), ["header_unexpected"]);
    assert.deepEqual(readVocab("Front,Back\nA,x\nA,y\nB,\n").problems.map((p) => p.problem), ["duplicate_front", "empty_card_side"]);
  });
});

describe("点検用サンプルの書き出し", () => {
  it("DONE で CSV のある論文だけを候補にする", () => {
    const work = makeWork({ a: { quiz: QUIZ }, b: { vocab: VOCAB }, c: { quiz: QUIZ, done: false }, d: {} });
    assert.deepEqual(listCandidatePapers(work), ["a", "b"]);
  });

  it("題名・URL・パス・フォルダ名を書き出さない", () => {
    const folder = `2401.00001 ${TITLE}`;
    const work = makeWork({ [folder]: { quiz: QUIZ, vocab: VOCAB } });
    const out = mkdtempSync(join(tmpdir(), "quality-out-"));
    const { written } = writeQualitySamples(out, buildQualitySamples(opts(work)));
    assert.deepEqual(written, [paperId(folder)]);
    const text = readFileSync(join(out, `${paperId(folder)}.json`), "utf8");
    for (const secret of [TITLE, URL, work, "2401.00001"]) assert.ok(!text.includes(secret), secret);
    const sample = JSON.parse(text);
    assert.equal(sample.untrusted_text, true);
    assert.equal(sample.quiz[0].question, "What does the widget, in theory, do?");
    assert.equal(sample.vocab.length, 2);
    assert.equal(sample.vocab_total, 3);
  });

  it("論文フォルダの外を指す CSV やシンボリックリンクは読まない", () => {
    const work = makeWork({ a: { vocab: VOCAB } });
    const outside = join(mkdtempSync(join(tmpdir(), "outside-")), "quiz.csv");
    writeFileSync(outside, QUIZ);
    symlinkSync(outside, join(work, "a", "quiz.csv"));
    const [result] = buildQualitySamples(opts(work));
    assert.ok(result && "sample" in result);
    assert.equal(result.sample.quiz.length, 0);
  });

  it("本文は付けず、PDF の有無を理由コードで書く", () => {
    const work = makeWork({ a: { quiz: QUIZ, pdf: true }, b: { quiz: QUIZ } });
    const byId = Object.fromEntries(buildQualitySamples(opts(work)).map((r) => [r.paper_id, r]));
    const a = byId[paperId("a")]!, b = byId[paperId("b")]!;
    assert.ok("sample" in a && "sample" in b);
    assert.deepEqual(a.sample.source, { status: "not_requested" });
    assert.deepEqual(b.sample.source, { status: "pdf_missing" });
    assert.ok(!JSON.stringify(a.sample).includes("%PDF"));
  });

  it("同じ種なら同じ論文・同じ単語を選ぶ", () => {
    const papers = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`p${i}`, { quiz: QUIZ, vocab: VOCAB }]));
    const work = makeWork(papers);
    const pick = (seed: string) => buildQualitySamples(opts(work, { seed })).map((r) => [r.paper_id, "sample" in r ? r.sample.vocab.map((v) => v.n) : []]);
    assert.deepEqual(pick("same"), pick("same"));
    assert.notDeepEqual(pick("same"), pick("other"));
  });

  it("上限を超える論文は書き出さずに理由を返す", () => {
    const long = "x".repeat(900);
    const rows = Array.from({ length: 20 }, (_, i) => `Q${i} ${long},a,b,c,d,A,`);
    const work = makeWork({ big: { quiz: ["Question,Option A,Option B,Option C,Option D,Correct Answer,Hint", ...rows].join("\n") } });
    const out = mkdtempSync(join(tmpdir(), "quality-out-"));
    const result = writeQualitySamples(out, buildQualitySamples(opts(work)));
    assert.deepEqual(result, { written: [], skipped: [{ paper_id: paperId("big"), reason: "too_large" }] });
    assert.deepEqual(readdirSync(out), []);
    assert.ok(MAX_SAMPLE_CHARS < 12_000);
  });

  it("件数の範囲外は拒む", () => {
    const work = makeWork({ a: { quiz: QUIZ } });
    assert.throws(() => buildQualitySamples(opts(work, { papers: 0 })));
    assert.throws(() => buildQualitySamples(opts(work, { papers: 11 })));
    assert.throws(() => buildQualitySamples(opts(work, { vocab: 41 })));
  });

  it("書き出しは一時ファイルを残さない", () => {
    const work = makeWork({ a: { quiz: QUIZ } });
    const out = mkdtempSync(join(tmpdir(), "quality-out-"));
    writeQualitySamples(out, buildQualitySamples(opts(work)));
    assert.deepEqual(readdirSync(out), [`${paperId("a")}.json`]);
  });

  it("既にあるファイルを中身ごと置き換え、一時フォルダを残さない", () => {
    const out = mkdtempSync(join(tmpdir(), "quality-out-"));
    const path = join(out, "x.json");
    writeFileSync(path, '{"old": true, "padding": "' + "o".repeat(500) + '"}\n');
    writeAtomically(path, '{"new":1}\n');
    assert.equal(readFileSync(path, "utf8"), '{"new":1}\n');
    assert.deepEqual(readdirSync(out), ["x.json"]);
  });

  it("出力先に前回の書き出しがあれば書かない（種の違う書き出しを混ぜない）", () => {
    const work = makeWork({ a: { quiz: QUIZ } });
    const out = mkdtempSync(join(tmpdir(), "quality-out-"));
    writeFileSync(join(out, "old.json"), "{}");
    assert.throws(() => writeQualitySamples(out, buildQualitySamples(opts(work))), /前回の書き出し/);
    assert.deepEqual(readdirSync(out), ["old.json"]);
  });

  it("小文字の正答も選択肢の記号として扱う", () => {
    const { items, problems } = readQuiz("Question,Option A,Option B,Option C,Option D,Correct Answer,Hint\nQ,a,b,c,d,b,\n");
    assert.equal(items[0]!.answer, "B");
    assert.deepEqual(problems, []);
  });
});
