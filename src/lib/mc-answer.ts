import type { AnswerMap, MultipleChoiceQuestion } from "./types.ts";

type McCorrectFields = Pick<MultipleChoiceQuestion, "options" | "correctIndex" | "correctIndices">;

/**
 * 正答の番号（0 始まり・昇順）。
 * `correctIndices` が 2 つ以上の有効な番号を持つときだけ複数正答として扱い、
 * それ以外（旧データ・単一正答）は `[correctIndex]` を返す。
 */
export function mcCorrectIndices(q: McCorrectFields): number[] {
  const raw = q.correctIndices;
  if (Array.isArray(raw)) {
    const set = new Set<number>();
    for (const n of raw) {
      if (Number.isInteger(n) && n >= 0 && n < q.options.length) set.add(n);
    }
    if (set.size >= 2 && set.size === raw.length) {
      return [...set].sort((a, b) => a - b);
    }
  }
  return [q.correctIndex];
}

/** 「すべて選べ」型（正答が 2 つ以上）の設問か */
export function isMultiAnswerMc(q: McCorrectFields): boolean {
  return mcCorrectIndices(q).length >= 2;
}

/** 回答値から選んだ番号を取り出す（重複・範囲外・整数以外は捨て、昇順） */
export function mcPickedIndices(answer: unknown, optionCount: number): number[] {
  const list = Array.isArray(answer) ? answer : typeof answer === "number" ? [answer] : [];
  const set = new Set<number>();
  for (const n of list) {
    if (typeof n === "number" && Number.isInteger(n) && n >= 0 && n < optionCount) set.add(n);
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * 選択式の正誤。単一正答は従来どおり番号 1 つの一致。
 * 複数正答は、選んだ番号の集合が正答の集合と完全に一致したときだけ正解（部分点なし）。
 */
export function isMcAnswerCorrect(q: McCorrectFields, answer: unknown): boolean {
  const correct = mcCorrectIndices(q);
  if (correct.length === 1) {
    return typeof answer === "number" && answer === q.correctIndex;
  }
  if (!Array.isArray(answer)) return false;
  if (answer.length !== correct.length) return false;
  const picked = mcPickedIndices(answer, q.options.length);
  return picked.length === correct.length && picked.every((n, i) => n === correct[i]);
}

/** 保存済み設問の correctIndices を読み戻す（整数の配列のときだけ残す） */
export function parseCorrectIndicesField(raw: unknown): { correctIndices?: number[] } {
  if (Array.isArray(raw) && raw.length > 0 && raw.every((n) => Number.isInteger(n))) {
    return { correctIndices: raw as number[] };
  }
  return {};
}

/**
 * 保存済みの回答（answers_json）を読み戻す。
 * 選択式の番号・番号の配列（複数正答）・記述式の文字列だけを残す。
 */
export function parseStoredAnswers(raw: unknown): AnswerMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: AnswerMap = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "string") out[k] = v;
    else if (Array.isArray(v) && v.every((n) => Number.isInteger(n))) out[k] = v as number[];
  }
  return out;
}

/** 有効な並べ替え（0..n-1 の順列）か */
function isPermutation(p: unknown, n: number): p is number[] {
  if (!Array.isArray(p) || p.length !== n) return false;
  const seen = new Set<number>();
  for (const v of p) {
    if (!Number.isInteger(v) || v < 0 || v >= n || seen.has(v)) return false;
    seen.add(v);
  }
  return true;
}

/** 並べ替え前の（元の）選択肢の並びと正答の番号。並べ替えていなければそのまま。 */
export function mcOriginalFrame(
  q: McCorrectFields & { originalOptionOrder?: number[] },
): { options: string[]; correctIndex: number } {
  const order = q.originalOptionOrder;
  if (!isPermutation(order, q.options.length)) {
    return { options: q.options, correctIndex: q.correctIndex };
  }
  const options: string[] = new Array(q.options.length);
  order.forEach((orig, i) => {
    options[orig] = q.options[i]!;
  });
  const correctIndex = Math.min(...mcCorrectIndices(q).map((i) => order[i]!));
  return { options, correctIndex };
}

/** 他の選択肢を文字で指す（「A と B の両方」など）。並べ替えると意味が変わるので並べ替えない。 */
const LETTER_REFERENCE =
  /(選択肢|オプション|option|choice|answer)\s*[(（]?[A-Fa-f][)）]?(?![A-Za-z])|(^|[^A-Za-z])[A-F]\s*(と|および|及び|か|または|or|and|&|,|、)\s*[A-F]([^A-Za-z]|$)|\b(both|neither)\s+[(（]?[A-F][)）]?(?![A-Za-z])/i;

/** 「上記のすべて」など他の選択肢全体を指す。並べ替えるときは末尾に置いたままにする。 */
const WHOLE_SET_REFERENCE =
  /上記|以上のすべて|以上のいずれも|いずれも(正しく|誤り|当てはまら)|どれも(正しく|誤り|当てはまら)|すべて(が|は)?(正しい|誤り)|all of the above|none of the above|any of the above|both of the above|neither of the above/i;

/**
 * 選択式の選択肢を並べ替えて、正答の番号も合わせて付け替える（元の設問は変えない）。
 * - 単一・複数どちらの正答でも、同じ内容の選択肢が正答のままになる。
 * - 「上記のすべて」型は末尾に残し、文字で他の選択肢を指す設問は並べ替えない。
 * - `rng` は [0, 1) の乱数（テスト用に差し替え可）。
 */
export function shuffleMcOptions<
  T extends McCorrectFields & { originalOptionOrder?: number[]; notebookLmCsvRationale?: string; notebookLmCsvHint?: string },
>(q: T, rng: () => number = Math.random): T {
  const n = q.options.length;
  if (n < 2) return q;
  const texts = [
    ...q.options,
    q.notebookLmCsvRationale ?? "",
    q.notebookLmCsvHint ?? "",
  ];
  if (texts.some((t) => LETTER_REFERENCE.test(t))) return q;

  const movable: number[] = [];
  const pinned: number[] = [];
  q.options.forEach((o, i) => (WHOLE_SET_REFERENCE.test(o) ? pinned : movable).push(i));
  for (let i = movable.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = movable[i]!;
    movable[i] = movable[j]!;
    movable[j] = t;
  }
  // order[新しい番号] = 今の番号
  const order = [...movable, ...pinned];
  const newOfOld = new Array<number>(n);
  order.forEach((oldIdx, newIdx) => {
    newOfOld[oldIdx] = newIdx;
  });

  const correct = mcCorrectIndices(q)
    .map((i) => newOfOld[i]!)
    .sort((a, b) => a - b);
  const prior = isPermutation(q.originalOptionOrder, n)
    ? q.originalOptionOrder
    : order.map((_, i) => i);
  const next: T = {
    ...q,
    options: order.map((i) => q.options[i]!),
    correctIndex: correct[0]!,
    originalOptionOrder: order.map((i) => prior[i]!),
  };
  if (correct.length >= 2) next.correctIndices = correct;
  else delete next.correctIndices;
  return next;
}
