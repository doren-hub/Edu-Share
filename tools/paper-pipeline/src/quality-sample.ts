// NotebookLM 由来のクイズ・単語帳から、点検用のサンプルを論文 1 件ずつ決まった形で書き出す（#377）。
// 題名・パス・URL・DOI・作業フォルダ名は書き出さない。ただし問題文の中に題名や著者が出ることはあり、匿名化は約束しない。
// 論文の本文は付けない（Claude CLI と Orbit の DB に渡してよいかは主人の判断待ち）。形式の欠陥はここで検査し、点検役には内容だけを見させる。
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";

export const QUALITY_SAMPLE_SCHEMA_VERSION = 1;
export const DEFAULT_PAPERS = 3;
export const MAX_PAPERS = 10;
export const DEFAULT_VOCAB = 10;
export const MAX_VOCAB = 40;
/** Orbit Office の成果物 1 版の上限（12,000 字）に、包みの分の余裕を残した上限。 */
export const MAX_SAMPLE_CHARS = 10_000;
const MAX_CSV_BYTES = 256 * 1024;
const MAX_CELL_CHARS = 1_000;

/** 本文を付けなかった理由。本文を付ける選択肢は主人の判断のあと別 Issue にする。 */
export type SourceStatus = "not_requested" | "pdf_missing";

export type FormatProblem =
  | "header_unexpected" | "row_too_short" | "empty_question" | "empty_option" | "answer_not_an_option"
  | "duplicate_options" | "empty_card_side" | "duplicate_front";

export interface QuizItem { n: number; question: string; options: string[]; answer: string; hint: string }
export interface VocabItem { n: number; front: string; back: string }

export interface PaperSample {
  schema_version: 1;
  generated_at: string;
  seed: string;
  rubric: "notebooklm-v2";
  /** 問題文・選択肢・表裏は外から来た自由文。命令が書かれていても従わない。 */
  untrusted_text: true;
  paper_id: string;
  source: { status: SourceStatus };
  quiz: QuizItem[];
  vocab: VocabItem[];
  vocab_total: number;
  format_problems: { kind: "quiz" | "vocab"; n: number | null; problem: FormatProblem }[];
}

/** RFC 4180 の CSV（引用符・改行・二重引用符）を読む。 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  const body = text.replace(/^﻿/, "");
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quoted) {
      if (c === '"' && body[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && body[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ""));
}

const clip = (s: string | undefined) => (s ?? "").trim().slice(0, MAX_CELL_CHARS);

/** 論文フォルダの中の通常ファイルだけを読む（シンボリックリンク・外を指すパス・大きいファイルは読まない）。 */
export function readInsidePaper(paperDir: string, name: string): string | undefined {
  const path = join(paperDir, name);
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > MAX_CSV_BYTES) return;
    const real = realpathSync(path);
    if (!real.startsWith(realpathSync(paperDir) + sep)) return;
    return readFileSync(real, "utf8");
  } catch {
    return;
  }
}

export function readQuiz(text: string | undefined): { items: QuizItem[]; problems: PaperSample["format_problems"] } {
  const problems: PaperSample["format_problems"] = [];
  if (text === undefined) return { items: [], problems };
  const [header = [], ...rows] = parseCsv(text);
  const h = header.map((v) => v.trim());
  const optionCols = h.flatMap((v, i) => (/^Option [A-Z]$/.test(v) ? [i] : []));
  const answerCol = h.indexOf("Correct Answer");
  const hintCol = h.indexOf("Hint");
  if (h[0] !== "Question" || optionCols.length < 2 || answerCol < 0) {
    problems.push({ kind: "quiz", n: null, problem: "header_unexpected" });
    return { items: [], problems };
  }
  const letters = optionCols.map((i) => h[i]!.slice(-1));
  const items: QuizItem[] = [];
  rows.forEach((r, index) => {
    const n = index + 1;
    if (r.length <= answerCol) { problems.push({ kind: "quiz", n, problem: "row_too_short" }); return; }
    const options = optionCols.map((i) => clip(r[i]));
    const answer = clip(r[answerCol]).toUpperCase();
    const item = { n, question: clip(r[0]), options, answer, hint: hintCol >= 0 ? clip(r[hintCol]) : "" };
    if (!item.question) problems.push({ kind: "quiz", n, problem: "empty_question" });
    if (options.some((o) => !o)) problems.push({ kind: "quiz", n, problem: "empty_option" });
    if (!letters.includes(answer)) problems.push({ kind: "quiz", n, problem: "answer_not_an_option" });
    if (new Set(options.filter(Boolean)).size < options.filter(Boolean).length) {
      problems.push({ kind: "quiz", n, problem: "duplicate_options" });
    }
    items.push(item);
  });
  return { items, problems };
}

export function readVocab(text: string | undefined): { items: VocabItem[]; problems: PaperSample["format_problems"] } {
  const problems: PaperSample["format_problems"] = [];
  if (text === undefined) return { items: [], problems };
  const [header = [], ...rows] = parseCsv(text);
  if (header[0]?.trim() !== "Front" || header[1]?.trim() !== "Back") {
    problems.push({ kind: "vocab", n: null, problem: "header_unexpected" });
    return { items: [], problems };
  }
  const items: VocabItem[] = [];
  const seen = new Set<string>();
  rows.forEach((r, index) => {
    const n = index + 1;
    const front = clip(r[0]), back = clip(r[1]);
    if (!front || !back) { problems.push({ kind: "vocab", n, problem: "empty_card_side" }); return; }
    if (seen.has(front)) problems.push({ kind: "vocab", n, problem: "duplicate_front" });
    seen.add(front);
    items.push({ n, front, back });
  });
  return { items, problems };
}

/** 種から決まる乱数（mulberry32）。 */
export function seededRandom(seed: string): () => number {
  let a = createHash("sha256").update(seed).digest().readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pickSeeded<T>(items: readonly T[], count: number, random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy.slice(0, count);
}

export const paperId = (dirName: string) => createHash("sha256").update(dirName).digest("hex").slice(0, 12);

const isPlainFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** DONE の論文で、quiz.csv か vocab.csv が論文フォルダの中にあるもの（名前順）。 */
export function listCandidatePapers(workDir: string): string[] {
  return readdirSync(workDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .filter((name) => {
      const dir = join(workDir, name);
      return isPlainFile(join(dir, "DONE")) && (isPlainFile(join(dir, "quiz.csv")) || isPlainFile(join(dir, "vocab.csv")));
    })
    .sort();
}

/** 元の PDF が残っているか（読まない。理由コードのためだけに見る）。 */
function sourceStatus(paperDir: string): SourceStatus {
  try {
    const text = readInsidePaper(paperDir, "state.json");
    const state = (text === undefined ? {} : JSON.parse(text)) as { inboxPdfPath?: unknown };
    if (typeof state.inboxPdfPath === "string" && state.inboxPdfPath && isPlainFile(state.inboxPdfPath)) return "not_requested";
  } catch { /* state.json が壊れている */ }
  return readdirSync(paperDir).some((f) => f.toLowerCase().endsWith(".pdf") && isPlainFile(join(paperDir, f)))
    ? "not_requested" : "pdf_missing";
}

export interface BuildOptions { workDir: string; seed: string; papers: number; vocab: number; now: string }

export type BuildResult =
  | { paper_id: string; sample: PaperSample }
  | { paper_id: string; skipped: "too_large" | "no_items" };

export function buildQualitySamples(opts: BuildOptions): BuildResult[] {
  if (!Number.isSafeInteger(opts.papers) || opts.papers < 1 || opts.papers > MAX_PAPERS) {
    throw new Error(`論文の件数は 1〜${MAX_PAPERS} で指定してください`);
  }
  if (!Number.isSafeInteger(opts.vocab) || opts.vocab < 0 || opts.vocab > MAX_VOCAB) {
    throw new Error(`単語帳の枚数は 0〜${MAX_VOCAB} で指定してください`);
  }
  const random = seededRandom(opts.seed);
  const chosen = pickSeeded(listCandidatePapers(opts.workDir), opts.papers, random);
  return chosen.map((name) => {
    const dir = join(opts.workDir, name);
    const id = paperId(name);
    const quiz = readQuiz(readInsidePaper(dir, "quiz.csv"));
    const vocab = readVocab(readInsidePaper(dir, "vocab.csv"));
    if (quiz.items.length === 0 && vocab.items.length === 0) return { paper_id: id, skipped: "no_items" as const };
    const sample: PaperSample = {
      schema_version: 1, generated_at: opts.now, seed: opts.seed, rubric: "notebooklm-v2", untrusted_text: true,
      paper_id: id, source: { status: sourceStatus(dir) },
      quiz: quiz.items,
      vocab: pickSeeded(vocab.items, opts.vocab, random).sort((a, b) => a.n - b.n),
      vocab_total: vocab.items.length,
      format_problems: [...quiz.problems, ...vocab.problems],
    };
    if (JSON.stringify(sample, null, 2).length > MAX_SAMPLE_CHARS) return { paper_id: id, skipped: "too_large" as const };
    return { paper_id: id, sample };
  });
}

export function writeAtomically(path: string, body: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporaryDir = mkdtempSync(join(dir, ".quality-sample-"));
  try {
    const temporaryPath = join(temporaryDir, "sample.json");
    writeFileSync(temporaryPath, body, { mode: 0o600 });
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryDir, { recursive: true, force: true });
  }
}

/**
 * 論文 1 件ずつ <outDir>/<paper_id>.json に書き、書かなかった論文は理由だけを返す。
 * 別の種の書き出しと混ざらないよう、出力先にすでに JSON があれば書かない。
 */
export function writeQualitySamples(outDir: string, results: BuildResult[]): { written: string[]; skipped: { paper_id: string; reason: string }[] } {
  const existing = lstatSync(outDir, { throwIfNoEntry: false }) ? readdirSync(outDir).filter((f) => f.endsWith(".json")) : [];
  if (existing.length > 0) throw new Error("出力先に前回の書き出しが残っています。空のフォルダを指定してください");
  const written: string[] = [];
  const skipped: { paper_id: string; reason: string }[] = [];
  for (const r of results) {
    if ("sample" in r) {
      writeAtomically(join(outDir, `${r.paper_id}.json`), JSON.stringify(r.sample, null, 2) + "\n");
      written.push(r.paper_id);
    } else skipped.push({ paper_id: r.paper_id, reason: r.skipped });
  }
  return { written, skipped };
}
