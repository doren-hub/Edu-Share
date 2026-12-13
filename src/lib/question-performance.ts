import { createHash } from "crypto";
import type { AnswerMap, StoredQuestion } from "@/lib/types";
import { isMcAnswerCorrect, mcOriginalFrame } from "./mc-answer.ts";

const ESSAY_PASS_SCORE = 6;

export function makeQuestionPerformanceKey(
  testId: string,
  q: StoredQuestion,
): string {
  // 選択肢を並べ替えて出題しても同じ設問として数えるため、並べ替え前の並びで鍵を作る
  const parts =
    q.type === "multiple_choice"
      ? (() => {
          const orig = mcOriginalFrame(q);
          return [
            q.type,
            q.prompt.trim(),
            ...orig.options.map((o) => o.trim()),
            String(orig.correctIndex),
          ];
        })()
      : [q.type, q.prompt.trim(), (q.referenceAnswer ?? "").trim()];
  const payload = [testId, ...parts].join("\u001e");
  return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 48);
}

function promptExcerpt(q: StoredQuestion): string {
  const t = q.prompt.trim();
  return t.length <= 200 ? t : `${t.slice(0, 197)}…`;
}

/** PDF 照合がある設問のみ、一覧では根拠抜粋を優先する（それ以外は設問文＝prompt） */
function hasPdfEvidenceAnchor(q: StoredQuestion): boolean {
  if (q.type === "multiple_choice") {
    const rects = q.sourcePdfHighlightRects;
    if (Array.isArray(rects) && rects.length > 0) return true;
    return typeof q.sourcePdfPage === "number" && q.sourcePdfPage >= 1;
  }
  const rects = q.sourcePdfHighlightRects;
  if (Array.isArray(rects) && rects.length > 0) return true;
  return typeof q.sourcePdfPage === "number" && q.sourcePdfPage >= 1;
}

function excerptForPerformanceUi(q: StoredQuestion): string {
  if (!hasPdfEvidenceAnchor(q)) {
    return promptExcerpt(q);
  }
  const s = (q.sourceOriginalText ?? q.sourceExcerpt)?.trim();
  if (s && s.length > 0) {
    return s.length <= 200 ? s : `${s.slice(0, 197)}…`;
  }
  return promptExcerpt(q);
}

export function essayScoreFromFeedback(
  feedback: unknown,
  questionId: string,
): number | null {
  if (!feedback || typeof feedback !== "object") return null;
  const essays = (feedback as { essays?: unknown }).essays;
  if (!Array.isArray(essays)) return null;
  for (const row of essays) {
    if (!row || typeof row !== "object") continue;
    const o = row as Record<string, unknown>;
    if (o.id === questionId && typeof o.score === "number") {
      return o.score;
    }
  }
  return null;
}

export function buildQuestionPerformanceAttempts(params: {
  testId: string;
  questions: StoredQuestion[];
  answers: AnswerMap;
  feedback: unknown;
}) {
  const { testId, questions, answers, feedback } = params;

  return questions.map((q) => {
    const key = makeQuestionPerformanceKey(testId, q);
    const excerpt = excerptForPerformanceUi(q);
    let correct = false;
    if (q.type === "multiple_choice") {
      correct = isMcAnswerCorrect(q, answers[q.id]);
    } else {
      const s = essayScoreFromFeedback(feedback, q.id);
      correct = s !== null && s >= ESSAY_PASS_SCORE;
    }

    return {
      question_key: key,
      prompt_excerpt: excerpt,
      question_type: q.type,
      correct,
    };
  });
}

export type QuestionPerformanceRow = {
  question_key: string;
  prompt_excerpt: string;
  question_type: string;
  attempts: number;
  correct_count: number;
  updated_at: string;
};
