import assert from "node:assert/strict";
import { test } from "node:test";
import { stripForClient } from "./claude-quiz.ts";
import { isMcAnswerCorrect, mcCorrectIndices, shuffleMcOptions } from "./mc-answer.ts";
import { buildQuestionPerformanceAttempts, makeQuestionPerformanceKey } from "./question-performance.ts";
import type { MultipleChoiceQuestion } from "./types.ts";

function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

const allA: MultipleChoiceQuestion = {
  id: "q",
  type: "multiple_choice",
  prompt: "p",
  options: ["正答", "誤1", "誤2", "誤3"],
  correctIndex: 0,
};

test("並べ替え: 同じ内容の選択肢が正答のまま、採点も一致する", () => {
  const rng = seeded(1);
  for (let i = 0; i < 50; i++) {
    const q = shuffleMcOptions(allA, rng);
    assert.deepEqual([...q.options].sort(), [...allA.options].sort());
    assert.equal(q.options[q.correctIndex], "正答");
    assert.equal(isMcAnswerCorrect(q, q.options.indexOf("正答")), true);
    assert.equal(isMcAnswerCorrect(q, q.options.indexOf("誤1")), false);
  }
  assert.equal(allA.correctIndex, 0, "元の設問は変えない");
});

test("並べ替え: 全問 A の教材でも先頭が正答になる割合が偏らない", () => {
  const rng = seeded(7);
  const counts = [0, 0, 0, 0];
  const N = 2000;
  for (let i = 0; i < N; i++) counts[shuffleMcOptions(allA, rng).correctIndex]!++;
  for (const c of counts) assert.ok(c > N * 0.2 && c < N * 0.3, `偏り: ${counts.join(",")}`);
});

test("並べ替え: 複数正答は同じ内容の集合が正答のままで、correctIndex は先頭", () => {
  const multi: MultipleChoiceQuestion = {
    ...allA,
    options: ["甲", "乙", "丙", "丁"],
    correctIndex: 0,
    correctIndices: [0, 2],
  };
  const rng = seeded(3);
  for (let i = 0; i < 50; i++) {
    const q = shuffleMcOptions(multi, rng);
    const idx = mcCorrectIndices(q);
    assert.deepEqual(idx.map((n) => q.options[n]).sort(), ["丙", "甲"]);
    assert.equal(q.correctIndex, idx[0]);
    assert.equal(isMcAnswerCorrect(q, idx), true);
    assert.equal(isMcAnswerCorrect(q, [idx[0]!]), false);
  }
});

test("並べ替え: 「上記のすべて」は末尾に残し、文字で選択肢を指す設問は並べ替えない", () => {
  const all: MultipleChoiceQuestion = {
    ...allA,
    options: ["甲", "乙", "丙", "上記のすべて"],
    correctIndex: 3,
  };
  const rng = seeded(5);
  for (let i = 0; i < 30; i++) {
    const q = shuffleMcOptions(all, rng);
    assert.equal(q.options[3], "上記のすべて");
    assert.equal(q.correctIndex, 3);
  }
  const letter: MultipleChoiceQuestion = {
    ...allA,
    options: ["甲", "乙", "A と B の両方", "どちらでもない"],
    correctIndex: 2,
  };
  assert.equal(shuffleMcOptions(letter, rng), letter);
  const rationale: MultipleChoiceQuestion = { ...allA, notebookLmCsvRationale: "選択肢 A が正しい" };
  assert.equal(shuffleMcOptions(rationale, rng), rationale);
});

test("成績の鍵: 並べ替えても、再度並べ替えても同じ設問として数える", () => {
  const rng = seeded(11);
  const base = makeQuestionPerformanceKey("t", allA);
  let q = allA;
  for (let i = 0; i < 5; i++) {
    q = shuffleMcOptions(q, rng);
    assert.equal(makeQuestionPerformanceKey("t", q), base);
  }
});

test("受験画面へ渡す設問に元の並びを含めない / 結果の集計は並べ替え後の正答で数える", () => {
  const q = shuffleMcOptions(allA, seeded(2));
  const [client] = stripForClient([q]);
  assert.equal("originalOptionOrder" in client!, false);
  assert.equal("correctIndex" in client!, false);
  const [row] = buildQuestionPerformanceAttempts({
    testId: "t",
    questions: [q],
    answers: { q: q.options.indexOf("正答") },
    feedback: null,
  });
  assert.equal(row!.correct, true);
});

test("出題の開始: セッション保存の前に選択肢を並べ替える", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../app/api/tests/[id]/start/route.ts", import.meta.url), "utf8");
  const shuffleAt = src.indexOf("shuffleMcOptions(q)");
  const insertAt = src.indexOf('.from("quiz_sessions")\n      .insert(');
  assert.ok(shuffleAt > 0 && insertAt > shuffleAt);
});
