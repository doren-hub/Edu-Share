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
