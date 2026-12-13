import assert from "node:assert/strict";
import { test } from "node:test";
import { quizSubmitSchema } from "./api-input-schemas.ts";
import { gradeWithClaude, stripForClient, type QuizAnthropicClient } from "./claude-quiz.ts";
import {
  isMcAnswerCorrect,
  isMultiAnswerMc,
  mcCorrectIndices,
  mcPickedIndices,
  parseCorrectIndicesField,
  parseStoredAnswers,
} from "./mc-answer.ts";
import { isStoredQuestionLike } from "./is-stored-question.ts";
import { parseNotebookLmCsv } from "./notebooklm-csv.ts";
import { buildQuestionPerformanceAttempts } from "./question-performance.ts";
import type { MultipleChoiceQuestion, StoredQuestion } from "./types.ts";

const multi: MultipleChoiceQuestion = {
  id: "m1",
  type: "multiple_choice",
  prompt: "当てはまるものをすべて選びなさい",
  options: ["甲", "乙", "丙", "丁"],
  correctIndex: 0,
  correctIndices: [0, 2],
};
const single: MultipleChoiceQuestion = {
  id: "s1",
  type: "multiple_choice",
  prompt: "一つ選びなさい",
  options: ["a", "b", "c", "d"],
  correctIndex: 1,
};

test("正答の番号: 複数正答は昇順の配列、旧データ・不正な配列は correctIndex だけ", () => {
  assert.deepEqual(mcCorrectIndices(multi), [0, 2]);
  assert.deepEqual(mcCorrectIndices(single), [1]);
  assert.deepEqual(mcCorrectIndices({ ...single, correctIndices: [1] }), [1]);
  assert.deepEqual(mcCorrectIndices({ ...single, correctIndices: [1, 9] }), [1]);
  assert.deepEqual(mcCorrectIndices({ ...single, correctIndices: [1, 1] }), [1]);
  assert.equal(isMultiAnswerMc(multi), true);
  assert.equal(isMultiAnswerMc(single), false);
});

test("正誤: 複数正答は選んだ集合が完全に一致したときだけ正解（順不同・部分点なし）", () => {
  assert.equal(isMcAnswerCorrect(multi, [0, 2]), true);
  assert.equal(isMcAnswerCorrect(multi, [2, 0]), true);
  assert.equal(isMcAnswerCorrect(multi, [0]), false);
  assert.equal(isMcAnswerCorrect(multi, [0, 1, 2]), false);
  assert.equal(isMcAnswerCorrect(multi, [0, 0]), false);
  assert.equal(isMcAnswerCorrect(multi, 0), false);
  assert.equal(isMcAnswerCorrect(multi, undefined), false);
  assert.equal(isMcAnswerCorrect(single, 1), true);
  assert.equal(isMcAnswerCorrect(single, [1]), false);
  assert.equal(isMcAnswerCorrect(single, 0), false);
  assert.deepEqual(mcPickedIndices([3, 1, 1, 9, -1, 1.5], 4), [1, 3]);
  assert.deepEqual(mcPickedIndices(2, 4), [2]);
  assert.deepEqual(mcPickedIndices("x", 4), []);
});

test("CSV 取り込み: 正答欄「A,C」などは複数正答として残し、黙って捨てない", () => {
  const csv = [
    "Question,Option A,Option B,Option C,Option D,Correct Answer,Hint",
    '当てはまるものをすべて選べ,甲,乙,丙,丁,"A,C",ヒント',
    "当てはまるものをすべて選べ2,甲,乙,丙,丁,B、D,",
    "一つ選べ,a,b,c,d,B,",
    '本文が一致,"A,B",x,y,z,"A,B",',
    '範囲外,甲,乙,丙,丁,"A,E",',
  ].join("\n");
  const { questions, mode } = parseNotebookLmCsv(csv);
  assert.equal(mode, "quiz");
  const byPrompt = new Map(questions.map((q) => [q.prompt, q]));
  const q1 = byPrompt.get("当てはまるものをすべて選べ") as MultipleChoiceQuestion;
  assert.equal(q1.correctIndex, 0);
  assert.deepEqual(q1.correctIndices, [0, 2]);
  const q2 = byPrompt.get("当てはまるものをすべて選べ2") as MultipleChoiceQuestion;
  assert.deepEqual(q2.correctIndices, [1, 3]);
  const q3 = byPrompt.get("一つ選べ") as MultipleChoiceQuestion;
  assert.equal(q3.correctIndex, 1);
  assert.equal(q3.correctIndices, undefined);
  const q4 = byPrompt.get("本文が一致") as MultipleChoiceQuestion;
  assert.equal(q4.correctIndex, 0);
  assert.equal(q4.correctIndices, undefined);
  assert.equal(byPrompt.has("範囲外"), false);
});

test("受験用: 複数正答の印だけ渡し、正答の番号は渡さない", () => {
  const [m, s] = stripForClient([multi, single]) as Array<Record<string, unknown>>;
  assert.equal(m!.multipleAnswers, true);
  assert.equal("correctIndex" in m!, false);
  assert.equal("correctIndices" in m!, false);
  assert.equal("multipleAnswers" in s!, false);
});

test("採点・統計: 複数正答の設問を集合の一致で数える", async () => {
  // 選択式だけなので LLM は呼ばれない
  const client: QuizAnthropicClient = {
    messages: { create: async () => assert.fail("unexpected API call") },
  };
  const questions: StoredQuestion[] = [multi, single];
  const ok = await gradeWithClaude({ questions, answers: { m1: [2, 0], s1: 1 } }, client);
  assert.equal(ok.scoreMc, 100);
  const partial = await gradeWithClaude({ questions, answers: { m1: [0], s1: 1 } }, client);
  assert.equal(partial.scoreMc, 50);
  const attempts = buildQuestionPerformanceAttempts({
    testId: "t1",
    questions,
    answers: { m1: [0, 2], s1: 0 },
    feedback: {},
  });
  assert.deepEqual(attempts.map((a) => a.correct), [true, false]);
});

test("提出の入力: 番号の配列を受け付け、整数以外・長すぎる配列は拒む", () => {
  assert.equal(quizSubmitSchema.safeParse({ answers: { m1: [0, 2], s1: 1, e1: "x" } }).success, true);
  assert.equal(quizSubmitSchema.safeParse({ answers: { m1: [0.5] } }).success, false);
  assert.equal(quizSubmitSchema.safeParse({ answers: { m1: ["0"] } }).success, false);
  assert.equal(quizSubmitSchema.safeParse({ answers: { m1: new Array(11).fill(0) } }).success, false);
});

test("結果画面の読み戻し: 保存済みの複数正答・番号の配列の回答を落とさない", () => {
  const answers = parseStoredAnswers({ m1: [0, 2], s1: 1, e1: "文", bad: [0.5], nul: null });
  assert.deepEqual(answers, { m1: [0, 2], s1: 1, e1: "文" });
  assert.deepEqual(parseCorrectIndicesField([0, 2]), { correctIndices: [0, 2] });
  assert.deepEqual(parseCorrectIndicesField(["0"]), {});
  assert.deepEqual(parseCorrectIndicesField(undefined), {});
  const restored = { ...single, ...parseCorrectIndicesField(multi.correctIndices), correctIndex: 0, options: multi.options };
  assert.equal(isMcAnswerCorrect(restored, answers.m1), true);
  assert.equal(isStoredQuestionLike(multi), true);
  assert.equal(isStoredQuestionLike({ ...multi, correctIndices: "x" }), false);
});

test("NotebookLM の quiz.csv: 6 択（Option F まで）をすべて読み、正答が F でも取り込む", () => {
  const csv = [
    "Question,Option A,Option B,Option C,Option D,Option E,Option F,Correct Answer",
    "六択の最後が正答,甲,乙,丙,丁,戊,己,F. 己",
    "六択の記号だけ,甲,乙,丙,丁,戊,己,F",
    "六択の複数,甲,乙,丙,丁,戊,己,\"A,F\"",
    "四択,甲,乙,丙,丁,,,B",
  ].join("\n");
  const { questions } = parseNotebookLmCsv(csv);
  const byPrompt = new Map(questions.map((q) => [q.prompt, q as MultipleChoiceQuestion]));
  const a = byPrompt.get("六択の最後が正答")!;
  assert.equal(a.options.length, 6);
  assert.equal(a.correctIndex, 5);
  assert.equal(byPrompt.get("六択の記号だけ")!.correctIndex, 5);
  assert.deepEqual(byPrompt.get("六択の複数")!.correctIndices, [0, 5]);
  const d = byPrompt.get("四択")!;
  assert.equal(d.options.length, 4);
  assert.equal(d.correctIndex, 1);
});
