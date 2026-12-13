import Anthropic from "@anthropic-ai/sdk";
import { untrustedDocumentInstruction, wrapUntrustedDocument } from "./untrusted-document.ts";
import { anthropicModel } from "./anthropic-config.ts";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { jsonrepair } from "jsonrepair";
import { generatedQuestionSchema, quizTool } from "./quiz-output-schema.ts";
import type { AnswerMap, ClientQuestion, StoredQuestion } from "@/lib/types";
import { csvMcHintTextForStripClient } from "./notebooklm-csv.ts";
import type { QuizContextChunk } from "@/lib/quiz-chunk-coverage";
import { excerptAppearsInJoined } from "./source-excerpt.ts";
import { isMcAnswerCorrect, isMultiAnswerMc } from "./mc-answer.ts";

/** カンマ区切りで複数指定可（先頭から試し、503 等はリトライ後に次へ）。未設定時は 2.5 のみ。 */
export function geminiModelCandidates(): string[] {
  const raw = process.env.GEMINI_MODEL?.trim();
  if (!raw) return ["gemini-2.5-flash"];
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? parts : ["gemini-2.5-flash"];
}

export const geminiRetryMax = Math.min(
  6,
  Math.max(1, Number.parseInt(process.env.GEMINI_RETRY_MAX || "4", 10) || 4),
);

export function isTransientGeminiError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return (
    /\b503\b/.test(msg) ||
    /\b429\b/.test(msg) ||
    /\b500\b/.test(msg) ||
    /Service Unavailable/i.test(msg) ||
    /RESOURCE_EXHAUSTED/i.test(msg) ||
    /try again later/i.test(msg) ||
    /UNAVAILABLE/i.test(msg) ||
    /overloaded/i.test(msg) ||
    /Too Many Requests/i.test(msg)
  );
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

type LlmProvider = "anthropic" | "gemini";

function anthropicConfigured(): boolean {
  const k = process.env.ANTHROPIC_API_KEY?.trim();
  if (!k) return false;
  if (k === "your_anthropic_key") return false;
  if (k.startsWith("your_")) return false;
  // Claude の秘密鍵は sk-ant- で始まる。Google（Gemini）用の AIza... を誤って入れた場合は無効扱い
  if (!k.startsWith("sk-ant")) return false;
  return true;
}

export function geminiKey(): string | undefined {
  const k =
    process.env.GEMINI_API_KEY?.trim() ||
    process.env.GOOGLE_API_KEY?.trim();
  if (!k) return undefined;
  if (k === "your_gemini_key" || k === "your_google_key") return undefined;
  if (k.startsWith("your_")) return undefined;
  return k;
}

function geminiConfigured(): boolean {
  return Boolean(geminiKey());
}

function resolveProvider(): LlmProvider {
  const raw = process.env.LLM_PROVIDER?.replace(/^\uFEFF/, "").trim().toLowerCase();
  if (raw === "gemini") {
    if (!geminiConfigured()) {
      throw new Error(
        "LLM_PROVIDER=gemini ですが GEMINI_API_KEY（または GOOGLE_API_KEY）が未設定かサンプルのままです。Google AI Studio でキーを発行し .env.local に設定し、開発サーバーを再起動してください。",
      );
    }
    return "gemini";
  }
  if (raw === "anthropic") {
    if (!anthropicConfigured()) {
      throw new Error(
        "LLM_PROVIDER=anthropic ですが ANTHROPIC_API_KEY が未設定かサンプルのままです。.env.local を確認し、開発サーバーを再起動してください。",
      );
    }
    return "anthropic";
  }
  if (anthropicConfigured()) return "anthropic";
  if (geminiConfigured()) return "gemini";
  const anth = process.env.ANTHROPIC_API_KEY?.trim();
  const hint =
    anth?.startsWith("AIza") &&
    !process.env.GEMINI_API_KEY?.trim() &&
    !process.env.GOOGLE_API_KEY?.trim()
      ? " ANTHROPIC_API_KEY に Google（Gemini）用のキーが入っている可能性があります。GEMINI_API_KEY に移し、不要なら ANTHROPIC_API_KEY の行は削除またはコメントアウトしてください。"
      : anth?.startsWith("AIza")
        ? " ANTHROPIC_API_KEY に Google 用キーが残っています。Gemini では GEMINI_API_KEY のみを使います（Anthropic は sk-ant- で始まるキー）。"
        : "";
  throw new Error(
    "LLM の API キーがありません。.env.local に ANTHROPIC_API_KEY（sk-ant- で始まる Claude 用）または GEMINI_API_KEY（Google AI Studio）を設定し、保存したうえで開発サーバーを再起動してください。" +
      hint,
  );
}

/** 最小限の API 境界。注入時はキー・プロバイダー設定なしで Anthropic 経路を使う。 */
export interface QuizAnthropicClient {
  messages: {
    create(params: Anthropic.MessageCreateParamsNonStreaming, options?: { signal?: AbortSignal }): Promise<Pick<Anthropic.Message, "content"> & Partial<Pick<Anthropic.Message, "stop_reason">>>;
  };
}

/** 最小限の API 境界。注入時はキー・プロバイダー設定なしで Gemini 経路を使う。 */
export interface QuizGeminiClient {
  getGenerativeModel(params: {
    model: string;
    systemInstruction?: string;
    generationConfig?: {
      maxOutputTokens?: number;
      temperature?: number;
    };
  }): {
    generateContent(prompt: string, options?: { signal?: AbortSignal }): Promise<{
      response: {
        candidates?: Array<{ finishReason?: string }>;
        text(): string;
      };
    }>;
  };
}

export type QuizLlmClient = QuizAnthropicClient | QuizGeminiClient;

function isAnthropicClient(client: unknown): client is QuizAnthropicClient {
  return typeof client === "object" && client !== null && "messages" in client;
}

function isGeminiClient(client: unknown): client is QuizGeminiClient {
  return typeof client === "object" && client !== null && "getGenerativeModel" in client;
}

async function generateResponse(params: {
  system?: string;
  user: string;
  maxTokens: number;
  temperature: number;
  quiz?: boolean;
  cacheableDocument?: string;
  signal?: AbortSignal;
}, client?: QuizAnthropicClient | QuizGeminiClient): Promise<{ text: string; toolInput?: unknown }> {
  params.signal?.throwIfAborted();
  const provider = isAnthropicClient(client)
    ? "anthropic"
    : isGeminiClient(client)
      ? "gemini"
      : resolveProvider();
  if (provider === "anthropic") {
    const anthropic = isAnthropicClient(client) ? client : new Anthropic({
      apiKey: process.env.ANTHROPIC_API_KEY!.trim(),
    });
    // キャッシュはブロック末尾までの prefix に一致するため、nonce より前に資料を置く。
    const content: string | Anthropic.TextBlockParam[] = params.cacheableDocument
      ? [
          { type: "text", text: params.cacheableDocument, cache_control: { type: "ephemeral" } },
          { type: "text", text: params.user },
        ]
      : params.user;
    let res;
    try {
      res = await anthropic.messages.create({
        model: anthropicModel(),
        max_tokens: params.maxTokens,
        ...(params.quiz ? { tools: [quizTool], tool_choice: { type: "tool" as const, name: quizTool.name } } : {}),
        ...(params.system
          ? { system: params.system, messages: [{ role: "user", content }] }
          : { messages: [{ role: "user", content }] }),
      }, { signal: params.signal });
    } catch (e) {
      params.signal?.throwIfAborted();
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(
        `Claude API の呼び出しに失敗しました（モデル名・APIキー・利用枠を確認）。model=${anthropicModel()} / ${msg}`,
      );
    }
    if (params.quiz && res.stop_reason === "max_tokens") {
      // Log only a fixed classification, before parsing can fail. Never log response content.
      console.warn("quiz_generation_truncated", { provider: "anthropic", reason: "max_tokens" });
    }
    if (params.quiz) {
      const tools = res.content.filter((b) => b.type === "tool_use");
      if (tools.length) {
        if (tools.length !== 1 || tools[0]!.name !== quizTool.name) {
          throw new Error("LLM の出題ツール応答が不正です");
        }
        return { text: "", toolInput: tools[0]!.input };
      }
    }
    return { text: res.content
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("")
      .trim() };
  }

  const gemini = isGeminiClient(client) ? client : undefined;
  return { text: await callGeminiText({
    system: params.system,
    user: params.cacheableDocument ? `${params.user}\n\n${params.cacheableDocument}` : params.user,
    maxTokens: params.maxTokens,
    temperature: params.temperature,
    quiz: params.quiz,
    signal: params.signal,
  }, gemini) };
}

async function generateText(params: {
  system?: string; user: string; maxTokens: number; temperature: number; signal?: AbortSignal;
}, client?: QuizAnthropicClient | QuizGeminiClient): Promise<string> {
  return (await generateResponse(params, client)).text;
}

export async function callGeminiText(params: {
  system?: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
  quiz?: boolean;
  signal?: AbortSignal;
}, geminiClient?: QuizGeminiClient): Promise<string> {
  let genAI: QuizGeminiClient;
  if (geminiClient) {
    genAI = geminiClient;
  } else {
    const k = geminiKey();
    if (!k) {
      throw new Error(
        "GEMINI_API_KEY（または GOOGLE_API_KEY）が未設定かサンプルのままです。Google AI Studio でキーを発行し .env.local に設定し、開発サーバーを再起動してください。",
      );
    }
    genAI = new GoogleGenerativeAI(k);
  }
  const models = geminiModelCandidates();
  let lastMsg = "";

  for (const modelName of models) {
    const model = genAI.getGenerativeModel({
      model: modelName,
      ...(params.system ? { systemInstruction: params.system } : {}),
      generationConfig: {
        maxOutputTokens: params.maxTokens,
        temperature: params.temperature,
      },
    });

    for (let attempt = 0; attempt < geminiRetryMax; attempt++) {
      params.signal?.throwIfAborted();
      try {
        const result = await model.generateContent(params.user, { signal: params.signal });
        // text() uses the first candidate. Diagnose before text extraction or JSON parsing can fail.
        if (params.quiz && result.response.candidates?.[0]?.finishReason === "MAX_TOKENS") {
          console.warn("quiz_generation_truncated", { provider: "gemini", reason: "max_tokens" });
        }
        return result.response.text().trim();
      } catch (e) {
        params.signal?.throwIfAborted();
        lastMsg = e instanceof Error ? e.message : String(e);
        const retry = isTransientGeminiError(e) && attempt < geminiRetryMax - 1;
        if (retry) {
          await sleep(700 * 2 ** attempt, params.signal);
          continue;
        }
        break;
      }
    }
  }

  const is429 =
    isTransientGeminiError(lastMsg) &&
    (/\b429\b/.test(lastMsg) ||
      /RESOURCE_EXHAUSTED/i.test(lastMsg) ||
      /Too Many Requests/i.test(lastMsg));
  if (is429) {
    throw new Error(
      "Gemini API の無料枠上限（429）に達しました。少し待ってからもう一度お試しください。",
    );
  }

  throw new Error(
    `Gemini API の呼び出しに失敗しました（モデル名・APIキー・利用枠・混雑時の再試行を確認）。models=[${models.join(", ")}] retries=${geminiRetryMax} / ${lastMsg}`,
  );
}

/**
 * 先頭の `[` から、文字列リテラルを考慮して対応する `]` までを切り出す。
 * `lastIndexOf("]")` だと配列内の `]` やトークン切れで誤スライスになることがある。
 */
function sliceBalancedJsonArray(source: string): string | null {
  const start = source.indexOf("[");
  if (start === -1) return null;
  const stack: ("[" | "{")[] = [];
  let inString = false;
  let escape = false;
  for (let i = start; i < source.length; i++) {
    const c = source[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (inString) {
      if (c === "\\") escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === "[") {
      stack.push("[");
      continue;
    }
    if (c === "{") {
      stack.push("{");
      continue;
    }
    if (c === "]") {
      const p = stack.pop();
      if (p !== "[") return null;
      if (stack.length === 0) return source.slice(start, i + 1);
      continue;
    }
    if (c === "}") {
      const p = stack.pop();
      if (p !== "{") return null;
      continue;
    }
  }
  return null;
}

function stripJsonNoise(s: string): string {
  return s.replace(/\u0000/g, "");
}

/**
 * LLM が返す「ほぼ JSON」の配列をパースする。
 * フェンス除去・バランス切り出し・jsonrepair・切れ尾の接尾辞修復を段階的に試す。
 */
function extractJsonArray(text: string): unknown {
  let t = text.trim().replace(/^\uFEFF/, "");
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) t = fenced[1]!.trim();

  const start = t.indexOf("[");
  if (start === -1) {
    throw new Error("LLM の応答に JSON 配列が含まれていません");
  }

  const balanced = sliceBalancedJsonArray(t);
  const end = t.lastIndexOf("]");
  const legacySlice =
    end > start ? stripJsonNoise(t.slice(start, end + 1)) : "";
  const fromBracket = stripJsonNoise(t.slice(start));

  const candidates: string[] = [];
  const push = (s: string | null | undefined) => {
    const u = typeof s === "string" ? s.trim() : "";
    if (u.length > 0 && !candidates.includes(u)) candidates.push(u);
  };
  push(balanced != null ? stripJsonNoise(balanced) : null);
  push(legacySlice);
  push(fromBracket);
  push(stripJsonNoise(t));

  // Valid JSON never needs repair; only malformed legacy text reaches it.
  for (const raw of candidates) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch { /* Try the next extraction before repairing. */ }
  }

  const suffixes = ["", "]", "}]", '"}]', '"]}', '"}]}', '"]}]}', '"}}]'];

  let lastPrimary = "";
  let lastRepair = "";
  for (const raw0 of candidates) {
    const baseVariants: string[] = [raw0];
    try {
      const jr = jsonrepair(raw0);
      if (jr !== raw0) baseVariants.push(jr);
    } catch {
      /* jsonrepair 単体が落ちる長大・壊れ入力はスキップ */
    }
    for (const raw of baseVariants) {
      for (const suf of suffixes) {
        const candidate = raw + suf;
        try {
          const parsed = JSON.parse(candidate) as unknown;
          if (Array.isArray(parsed)) return parsed;
        } catch (e) {
          if (!lastPrimary) lastPrimary = e instanceof Error ? e.message : String(e);
        }
        try {
          const repaired = jsonrepair(candidate);
          const parsed = JSON.parse(repaired) as unknown;
          if (Array.isArray(parsed)) return parsed;
        } catch (e) {
          if (!lastRepair) lastRepair = e instanceof Error ? e.message : String(e);
        }
      }
    }
  }

  const preview = stripJsonNoise(t).slice(0, 200).replace(/\s+/g, " ");
  const hint = lastRepair || lastPrimary || "unknown";
  throw new Error(
    `LLM の JSON の解析に失敗しました（${hint}）。応答の先頭 200 文字: ${preview}`,
  );
}

function resolvePdfPageForExcerpt(
  excerpt: string | undefined,
  chunks: QuizContextChunk[],
): number | null {
  const ex = excerpt?.replace(/\s+/g, " ").trim().toLowerCase();
  if (!ex || ex.length < 8) return null;
  const needle = ex.slice(0, Math.min(100, ex.length));
  const shortNeedle = needle.slice(0, Math.min(60, needle.length));
  for (const c of chunks) {
    if (c.pdfPage == null) continue;
    const hay = c.content.replace(/\s+/g, " ").trim().toLowerCase();
    if (hay.includes(shortNeedle)) return c.pdfPage;
  }
  return null;
}

function attachSourcePdfPages(questions: StoredQuestion[], chunks: QuizContextChunk[]): void {
  for (const q of questions) {
    const p = resolvePdfPageForExcerpt(q.sourceExcerpt, chunks);
    if (p == null) continue;
    q.sourcePdfPage = p;
  }
}

export async function generateQuizFromContext(params: {
  contextChunks: QuizContextChunk[];
  documentType: "past_exam" | "paper";
  nonce: string;
}, client?: QuizAnthropicClient | QuizGeminiClient): Promise<StoredQuestion[]> {
  const joined = params.contextChunks
    .map((c, i) => {
      const tag =
        c.pdfPage != null ? `--- 抜粋 ${i + 1} (PDF p.${c.pdfPage}) ---` : `--- 抜粋 ${i + 1} ---`;
      return `${tag}\n${c.content}`;
    })
    .join("\n\n");
  const joinedForValidate = joined.replace(/---\s*抜粋\s*\d+\s*---\s*/g, "\n");

  const system = `あなたは教材設計の専門家です。与えられた抜粋のみを根拠に、日本語のテスト問題を生成します。
${untrustedDocumentInstruction}
厳守:
- 参考文献・文献一覧・References / Bibliography に相当する段落からは設問を作らない。本文のみを根拠にする（該当箇所が抜粋に含まれていても無視する）。
- 抜粋に無い事実を捏造しない（不足なら「抜粋の範囲では判断できない」系の設問にする）
- 選択式は4択、正解は1つ。correctIndexは0始まり。
- 記述式は短答〜中程度（200字以内想定）で採点可能な明確な問い。
- 設問タイプをランダムにミックス（毎回バラつかせる）。合計6〜9問。
- 各設問に必須フィールド sourceExcerpt を付ける。値は JSON を復号した「抜粋」ブロック（--- 抜粋 N --- 以降の本文）から、設問の根拠となった部分を**改変せずに連続コピー**した文字列（最低16文字。可能なら80文字以上推奨）。空白の増減のみ可。
- 出題ツールがある場合は submit_quiz の questions に設問配列を渡す。ツールがない場合はJSON配列のみ（前後に説明文を付けない）。各要素は次のいずれかの形:
  {"id":"q1","type":"multiple_choice","sourceExcerpt":"（抜粋からの原文コピー）","prompt":"...","options":["A","B","C","D"],"correctIndex":0}
  {"id":"e1","type":"essay","sourceExcerpt":"（抜粋からの原文コピー）","prompt":"...","referenceAnswer":"採点用の模範解答（短く）"}`;

  const user = `document_type: ${params.documentType}
session_entropy: ${params.nonce}`;
  const cacheableDocument = `抜粋:\n${wrapUntrustedDocument(joined)}`;

  const response = await generateResponse({
    quiz: true,
    cacheableDocument,
    system,
    user,
    maxTokens: 8192,
    temperature: 0.9,
  }, client);

  // A present but invalid tool payload must never be rescued by accompanying text.
  let parsed: unknown;
  if ("toolInput" in response) {
    const input = response.toolInput;
    if (!input || typeof input !== "object" || !("questions" in input) || !Array.isArray(input.questions)) {
      throw new Error("LLM の出題ツール入力に questions 配列がありません");
    }
    parsed = input.questions;
  } else {
    // Gemini and legacy text-only responses retain the repair fallback.
    parsed = extractJsonArray(response.text);
  }
  if (!Array.isArray(parsed)) throw new Error("Expected JSON array");

  const out: StoredQuestion[] = [];
  const ids = new Set<string>();
  // Mutually exclusive reasons: count each rejected question once, in validation order.
  const excluded = { schema_validation: 0, duplicate_id: 0, source_not_found: 0 };
  for (const rawItem of parsed) {
    const validation = generatedQuestionSchema.safeParse(rawItem);
    if (!validation.success) {
      excluded.schema_validation++;
      continue;
    }
    const item = validation.data;
    if (ids.has(item.id)) {
      excluded.duplicate_id++;
      continue;
    }
    const sourceExcerpt = item.sourceExcerpt.replace(/\s+/g, " ").trim();
    if (!excerptAppearsInJoined(sourceExcerpt, joinedForValidate)) {
      excluded.source_not_found++;
      continue;
    }
    ids.add(item.id);
    if (item.type === "multiple_choice") {
      out.push({
        id: item.id,
        type: "multiple_choice",
        prompt: item.prompt,
        options: item.options,
        correctIndex: item.correctIndex,
        sourceExcerpt,
      });
    } else {
      out.push({
        id: item.id,
        type: "essay",
        prompt: item.prompt,
        referenceAnswer:
          typeof item.referenceAnswer === "string"
            ? item.referenceAnswer
            : undefined,
        sourceExcerpt,
      });
    }
  }

  // Only aggregate counts cross the logging boundary: no IDs, schema errors or model text.
  console.info("quiz_generation_validation", {
    received: parsed.length,
    accepted: out.length,
    excluded,
  });

  // 3 問未満でも返す。不足分は API 側で同一教材の過去セッションからランダム補填する。
  attachSourcePdfPages(out, params.contextChunks);
  return out;
}

export function stripForClient(questions: StoredQuestion[]): ClientQuestion[] {
  return questions.map((q) => {
    if (q.type === "multiple_choice") {
      const hintText = csvMcHintTextForStripClient(q);
      const {
        correctIndex: _c,
        correctIndices: _ci,
        originalOptionOrder: _oo,
        sourceExcerpt: _s,
        sourcePdfPage: _p,
        sourceOriginalText: _o,
        sourcePdfHighlightRects: _hr,
        sourcePdfHighlightMeta: _hm,
        notebookLmCsvRationale: _nr,
        notebookLmCsvHint: _nh,
        ...rest
      } = q;
      return {
        ...rest,
        ...(hintText ? { notebookLmCsvHint: hintText } : {}),
        ...(isMultiAnswerMc(q) ? { multipleAnswers: true as const } : {}),
      };
    }
    const {
      referenceAnswer: _r,
      sourceExcerpt: _s,
      sourcePdfPage: _p,
      sourceOriginalText: _o,
      sourcePdfHighlightRects: _hr,
      sourcePdfHighlightMeta: _hm,
      ...rest
    } = q;
    return rest;
  });
}

export async function gradeWithClaude(params: {
  questions: StoredQuestion[];
  answers: AnswerMap;
  signal?: AbortSignal;
  failOnError?: boolean;
}, client?: QuizAnthropicClient | QuizGeminiClient): Promise<{
  scoreMc: number;
  scoreEssay: number;
  scoreTotal: number;
  feedback: unknown;
}> {
  let mcCorrect = 0;
  let mcTotal = 0;
  for (const q of params.questions) {
    if (q.type !== "multiple_choice") continue;
    mcTotal += 1;
    const a = params.answers[q.id];
    if (isMcAnswerCorrect(q, a)) mcCorrect += 1;
  }

  const essays = params.questions.filter((q) => q.type === "essay");
  let essayPoints = 0;
  let essayMax = 0;
  const perEssay: Array<{
    id: string;
    score: number;
    max: number;
    comment: string;
  }> = [];

  params.signal?.throwIfAborted();
  const provider = isAnthropicClient(client)
    ? "anthropic"
    : isGeminiClient(client)
      ? "gemini"
      : resolveProvider();
  const apiLabel = provider === "anthropic" ? "Claude API" : "Gemini API";

  for (const q of essays) {
    params.signal?.throwIfAborted();
    essayMax += 10;
    const ans = params.answers[q.id];
    const answerText = typeof ans === "string" ? ans : "";

    const prompt = `次の記述式問題を採点してください。0〜10の整数点。簡潔な講評（日本語1〜3文）。
出力はJSONのみ: {"score":0,"comment":"..."}

${wrapUntrustedDocument(`問題: ${q.prompt}\n模範解答（参考）: ${q.referenceAnswer ?? "（なし）"}\n受験者の回答: ${answerText || "（未回答）"}`)}`;

    let text: string;
    try {
      text = await generateText({
        system: untrustedDocumentInstruction,
        user: prompt,
        maxTokens: 400,
        temperature: 0.2,
        signal: params.signal,
      }, client);
      params.signal?.throwIfAborted();
    } catch (e) {
      params.signal?.throwIfAborted();
      if (params.failOnError) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      perEssay.push({
        id: q.id,
        score: 0,
        max: 10,
        comment: `${apiLabel} エラー: ${msg}`,
      });
      continue;
    }

    try {
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      const rawObj = text.slice(start, end + 1);
      let json: { score?: unknown; comment?: string };
      try {
        json = JSON.parse(rawObj) as { score?: unknown; comment?: string };
      } catch {
        json = JSON.parse(jsonrepair(rawObj)) as { score?: unknown; comment?: string };
      }
      if (params.failOnError && (typeof json.score !== "number" || !Number.isFinite(json.score))) {
        throw new Error("採点結果に有効な点数がありません");
      }
      const s = Math.min(10, Math.max(0, Math.round(Number(json.score ?? 0))));
      essayPoints += s;
      perEssay.push({
        id: q.id,
        score: s,
        max: 10,
        comment: String(json.comment ?? ""),
      });
    } catch (e) {
      if (params.failOnError) throw e;
      perEssay.push({
        id: q.id,
        score: 0,
        max: 10,
        comment: "採点に失敗しました（形式エラー）",
      });
    }
  }

  const mcScore100 =
    mcTotal === 0 ? 0 : Math.round((mcCorrect / mcTotal) * 100);
  const essayScore100 =
    essayMax === 0 ? 0 : Math.round((essayPoints / essayMax) * 100);

  const parts: number[] = [];
  if (mcTotal > 0) parts.push(mcScore100);
  if (essayMax > 0) parts.push(essayScore100);
  const scoreTotal =
    parts.length === 0 ? 0 : Math.round(parts.reduce((a, b) => a + b, 0) / parts.length);

  return {
    scoreMc: mcScore100,
    scoreEssay: essayScore100,
    scoreTotal,
    feedback: {
      multipleChoice: { correct: mcCorrect, total: mcTotal },
      essays: perEssay,
    },
  };
}
