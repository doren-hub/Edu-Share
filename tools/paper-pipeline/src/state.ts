import type { ArtifactArchive } from "./artifact-record.ts";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STAGES = [
  "sci-upload",
  "nlm-create",
  "nlm-upload",
  "nlm-slides",
  "nlm-video",
  "nlm-quiz",
  "nlm-flashcards",
  "sci-meta",
  "edu-upload",
  "edu-materials",
  "verify",
  "done",
] as const;

export type StageId = (typeof STAGES)[number];

export const STUDIO_STAGES = [
  "nlm-slides",
  "nlm-video",
  "nlm-quiz",
  "nlm-flashcards",
] as const;

export type StudioStageId = (typeof STUDIO_STAGES)[number];

export const SKIP_SLIDES_VIDEO_STAGES: readonly StudioStageId[] = ["nlm-slides", "nlm-video"];

export type ArchivedPdfSkipReason =
  | "no_record"
  | "missing"
  | "unreadable"
  | "size_mismatch"
  | "sha256_mismatch";

export type ArchivedPdfSkip = {
  reason: ArchivedPdfSkipReason;
  at: string;
};

export type PaperState = {
  artifactArchive?: ArtifactArchive;
  /** メタ補修で保管先の PDF を読めなかった理由（次に正しく読めたら消す） */
  archivedPdfSkip?: ArchivedPdfSkip;
  kickoffFailures?: Partial<Record<StageId, number>>;
  giveUp?: { at: string; reason: string };
  filename: string;
  inboxPdfPath: string;
  paperDir: string;
  completed: StageId[];
  notebooklmUrl: string;
  scispaceUrl: string;
  eduShareTestUrl: string;
  eduShareTestId: string;
  title: string;
  author?: string;
  doi: string;
  venue: string;
  filesPaste: string;
  tldr: string;
  industry?: string;
  slidePdfPath: string;
  videoMp4Path: string;
  quizCsvPath: string;
  vocabCsvPath: string;
  skippedAlreadyUploaded: boolean;
  lastError: string;
  lastFailure?: { stage: string; kind: string };
  waitingFor: StageId | "";
  generationStartedAt: string;
  studioStarted: StageId[];
  /** 生成ボタン失敗などのあと、この時刻まで Studio 開始を飛ばす */
  kickoffRetryAt: string;
  /** kickoffRetryAt の対象段階。他の Studio は後回しにしない */
  kickoffRetryStage: StageId | "";
  /** MP4 取得失敗や SciSpace メタが進まないとき、この時刻まで同じ論文を開かない */
  harvestRetryAt: string;
  /** harvestRetryAt の指数バックオフ用。成功したら 0 に戻す */
  harvestFailures: number;
  descRepairRetryAt: string;
  descRepairAttempts: number;
  descRepairGaveUp: string;
  /** Edu Share に載せ済みの Studio 成果物。利用量待ちの途中アップロード用 */
  eduUploaded: StudioStageId[];
  /** SciSpace カード等の題名が本文と合わない等の理由で弾かれたフラグ。Edu Share への反映を防ぐ */
  sciTitleRejected?: boolean;
  /** PDF と照合して採用した代替題名。現在の題名と一致するときだけ使う。 */
  sciTitleFallback?: string;
  /** 再試行対象として記録済みの失敗カード数（古い失敗カードで無限再生成しないため） */
  studioFailedCount?: Partial<Record<StudioStageId, number>>;
  /** NotebookLM が動画の生成を断った（ソース側の拒否）と判断した印。あると nlm-video を必要な段階から外す */
  videoUnavailable?: { at: string; reason: string };
  /** 動画の拒否カードを確認した数（一時的な失敗は数えない） */
  videoRefusalCount?: number;
  /** 動画の生成ボタンを押した回数（同じ失敗カードを二重に数えないため） */
  videoKickoffPresses?: number;
  /** videoRefusalCount に反映済みの videoKickoffPresses */
  videoRefusalCountedPress?: number;
};

/** 動画の拒否が何回続いたら動画なしにするか */
export const VIDEO_REFUSAL_LIMIT = 2;

export const VIDEO_UNAVAILABLE_REASON =
  "NotebookLM が動画解説の生成を断りました（動画解説を生成できませんでした。新しいソースを試してください）";

/** 動画の生成ボタンを押した（開始できた、または失敗カードが出た）ことを数える */
export function noteVideoKickoffPress(state: PaperState): void {
  state.videoKickoffPresses = (state.videoKickoffPresses ?? 0) + 1;
  saveState(state);
}

/**
 * 動画の拒否を記録する。上限に達して動画なしになったら true。
 * 画面上の拒否カードの枚数と、生成を押した回数のうち大きいほうで数える
 * （再試行が同じカードを使い回しても、押すたびに 1 回ぶん進む）。
 */
export function noteVideoRefusal(
  state: PaperState,
  observedCards: number,
  now: Date = new Date(),
): boolean {
  if (state.videoUnavailable) return true;
  const prev = state.videoRefusalCount ?? 0;
  let count = Math.max(prev, Math.floor(observedCards));
  const presses = state.videoKickoffPresses ?? 0;
  if (presses > (state.videoRefusalCountedPress ?? 0)) {
    count = Math.max(count, prev + 1);
    state.videoRefusalCountedPress = presses;
  }
  state.videoRefusalCount = count;
  if (count >= VIDEO_REFUSAL_LIMIT) {
    state.videoUnavailable = { at: now.toISOString(), reason: VIDEO_UNAVAILABLE_REASON };
    state.kickoffRetryAt = "";
    state.kickoffRetryStage = "";
    state.studioStarted = (state.studioStarted ?? []).filter((s) => s !== "nlm-video");
    if (state.waitingFor === "nlm-video") {
      state.waitingFor = "";
      if (!waitingStudioStage(state)) state.generationStartedAt = "";
    }
    state.lastError = "";
  }
  saveState(state);
  return Boolean(state.videoUnavailable);
}

/** 動画が作れない論文では nlm-video を飛ばす段階に加える */
export function effectiveStudioSkip(
  state: Pick<PaperState, "videoUnavailable">,
  skip: readonly StudioStageId[] = [],
): readonly StudioStageId[] {
  if (!state.videoUnavailable || skip.includes("nlm-video")) return skip;
  return [...skip, "nlm-video"];
}

/** この論文で扱う Studio 段階（動画が作れない論文では動画を除く） */
export function effectiveStudioSelected(
  state: Pick<PaperState, "videoUnavailable">,
  selected: readonly StudioStageId[],
): StudioStageId[] {
  return selected.filter((s) => !(s === "nlm-video" && state.videoUnavailable));
}

export function emptyState(partial: Pick<PaperState, "filename" | "inboxPdfPath" | "paperDir">): PaperState {
  return {
    filename: partial.filename,
    inboxPdfPath: partial.inboxPdfPath,
    paperDir: partial.paperDir,
    completed: [],
    notebooklmUrl: "",
    scispaceUrl: "",
    eduShareTestUrl: "",
    eduShareTestId: "",
    title: "",
    author: "",
    doi: "",
    venue: "",
    filesPaste: "",
    tldr: "",
    industry: "",
    slidePdfPath: "",
    videoMp4Path: "",
    quizCsvPath: "",
    vocabCsvPath: "",
    skippedAlreadyUploaded: false,
    lastError: "",
    waitingFor: "",
    generationStartedAt: "",
    studioStarted: [],
    kickoffRetryAt: "",
    kickoffRetryStage: "",
    harvestRetryAt: "",
    harvestFailures: 0,
    descRepairRetryAt: "",
    descRepairAttempts: 0,
    descRepairGaveUp: "",
    eduUploaded: [],
    sciTitleRejected: false,
  };
}

export function statePath(paperDir: string): string {
  return join(paperDir, "state.json");
}

export function doneMarkerPath(paperDir: string): string {
  return join(paperDir, "DONE");
}

export function loadState(paperDir: string, fallback: PaperState): PaperState {
  const p = statePath(paperDir);
  if (!existsSync(p)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as Partial<PaperState>;
    const studioStarted = Array.isArray(parsed.studioStarted)
      ? parsed.studioStarted.filter((s): s is StageId => isStageId(s))
      : [];
    const eduUploaded = Array.isArray(parsed.eduUploaded)
      ? parsed.eduUploaded.filter((s): s is StudioStageId =>
          (STUDIO_STAGES as readonly string[]).includes(s),
        )
      : [];
    return {
      ...fallback,
      ...parsed,
      studioStarted,
      eduUploaded,
      kickoffRetryStage:
        parsed.kickoffRetryStage && isStageId(parsed.kickoffRetryStage) ? parsed.kickoffRetryStage : "",
      harvestRetryAt: typeof parsed.harvestRetryAt === "string" ? parsed.harvestRetryAt : "",
      harvestFailures: Math.max(0, Math.floor(Number(parsed.harvestFailures) || 0)),
      descRepairRetryAt: typeof parsed.descRepairRetryAt === "string" ? parsed.descRepairRetryAt : "",
      descRepairAttempts: Math.max(0, Math.floor(Number(parsed.descRepairAttempts) || 0)),
      descRepairGaveUp: typeof parsed.descRepairGaveUp === "string" ? parsed.descRepairGaveUp : "",
      sciTitleRejected: Boolean(parsed.sciTitleRejected),
      studioFailedCount:
        parsed.studioFailedCount && typeof parsed.studioFailedCount === "object"
          ? Object.fromEntries(
              Object.entries(parsed.studioFailedCount).filter(
                ([k, v]) =>
                  (STUDIO_STAGES as readonly string[]).includes(k) &&
                  typeof v === "number" &&
                  Number.isFinite(v) &&
                  v >= 0,
              ),
            )
          : undefined,
      videoUnavailable:
        parsed.videoUnavailable &&
        typeof parsed.videoUnavailable === "object" &&
        typeof parsed.videoUnavailable.at === "string" &&
        typeof parsed.videoUnavailable.reason === "string"
          ? { at: parsed.videoUnavailable.at, reason: parsed.videoUnavailable.reason }
          : undefined,
      videoRefusalCount: Math.max(0, Math.floor(Number(parsed.videoRefusalCount) || 0)),
      videoKickoffPresses: Math.max(0, Math.floor(Number(parsed.videoKickoffPresses) || 0)),
      videoRefusalCountedPress: Math.max(0, Math.floor(Number(parsed.videoRefusalCountedPress) || 0)),
      industry: typeof parsed.industry === "string" ? parsed.industry : fallback.industry ?? "",
      paperDir,
      inboxPdfPath:
        typeof parsed.inboxPdfPath === "string" && parsed.inboxPdfPath.trim() !== ""
          ? parsed.inboxPdfPath
          : fallback.inboxPdfPath,
    };
  } catch {
    return fallback;
  }
}

export function saveState(state: PaperState): void {
  mkdirSync(state.paperDir, { recursive: true });
  writeFileSync(statePath(state.paperDir), JSON.stringify(state, null, 2), "utf8");
}

export function markCompleted(state: PaperState, stage: StageId): void {
  if (!state.completed.includes(stage)) state.completed.push(stage);
  if (state.waitingFor === stage) {
    state.waitingFor = "";
    if (!waitingStudioStage(state)) {
      state.generationStartedAt = "";
    }
  }
  saveState(state);
}

export function hasStudioStarted(state: PaperState, stage: StageId): boolean {
  return (state.studioStarted ?? []).includes(stage) || state.waitingFor === stage;
}

export function firstPendingStudioStage(
  state: PaperState,
  skip: readonly StudioStageId[] = [],
): StudioStageId | undefined {
  const eff = effectiveStudioSkip(state, skip);
  return STUDIO_STAGES.find((s) => !isCompleted(state, s) && !eff.includes(s));
}

export function firstUnstartedStudioStage(
  state: PaperState,
  skip: readonly StudioStageId[] = [],
): StudioStageId | undefined {
  const eff = effectiveStudioSkip(state, skip);
  return STUDIO_STAGES.find(
    (s) => !isCompleted(state, s) && !eff.includes(s) && !hasStudioStarted(state, s),
  );
}

export function waitingStudioStage(
  state: PaperState,
  skip: readonly StudioStageId[] = [],
): StudioStageId | undefined {
  const eff = effectiveStudioSkip(state, skip);
  return STUDIO_STAGES.find((s) => !isCompleted(state, s) && !eff.includes(s) && hasStudioStarted(state, s));
}

/** スライド・動画・クイズ・単語帳のうち、この論文で扱うもの */
export function requiredStudioStages(skip: readonly StudioStageId[] = []): StudioStageId[] {
  return STUDIO_STAGES.filter((s) => !skip.includes(s));
}

export function studioKickoffBegun(state: PaperState, skip: readonly StudioStageId[] = []): boolean {
  return requiredStudioStages(effectiveStudioSkip(state, skip)).some(
    (s) => isCompleted(state, s) || hasStudioStarted(state, s),
  );
}

/** 4種それぞれが生成待ち（開始済み）か完了 */
export function studioKickoffSettled(state: PaperState, skip: readonly StudioStageId[] = []): boolean {
  return requiredStudioStages(effectiveStudioSkip(state, skip)).every(
    (s) => isCompleted(state, s) || hasStudioStarted(state, s),
  );
}

export function markStudioStarted(state: PaperState, stage: StageId): void {
  if (!state.generationStartedAt) state.generationStartedAt = new Date().toISOString();
  if (state.kickoffFailures) delete state.kickoffFailures[stage];
  if (!state.studioStarted) state.studioStarted = [];
  if (!state.studioStarted.includes(stage)) state.studioStarted.push(stage);
  saveState(state);
}

export function markEduUploaded(state: PaperState, stage: StudioStageId): void {
  if (!state.eduUploaded) state.eduUploaded = [];
  if (!state.eduUploaded.includes(stage)) state.eduUploaded.push(stage);
  saveState(state);
}

export function unmarkEduUploaded(state: PaperState, stage: StudioStageId): void {
  state.eduUploaded = (state.eduUploaded ?? []).filter((s) => s !== stage);
  saveState(state);
}

/** 論文ページの testId が変わったら、載せ済み印と完了マーカーを捨てて載せ直す */
export function bindEduSharePaper(state: PaperState, id: string, url: string): boolean {
  const nextId = id.trim();
  const nextUrl = url.trim();
  if (!nextId) return false;
  const prev = (state.eduShareTestId || "").trim();
  state.eduShareTestId = nextId;
  if (nextUrl) state.eduShareTestUrl = nextUrl;
  if (!prev || prev === nextId) {
    saveState(state);
    return false;
  }
  state.eduUploaded = [];
  for (const stage of ["edu-materials", "verify", "done"] as const) {
    clearStage(state, stage);
  }
  try {
    unlinkSync(doneMarkerPath(state.paperDir));
  } catch {
    /* 無ければ続行 */
  }
  saveState(state);
  return true;
}

export function unmarkStudioStarted(state: PaperState, stage: StageId): void {
  state.studioStarted = (state.studioStarted ?? []).filter((s) => s !== stage);
  if (state.waitingFor === stage) {
    state.waitingFor = "";
    state.generationStartedAt = "";
  }
  saveState(state);
}

export function isCompleted(state: PaperState, stage: StageId): boolean {
  return state.completed.includes(stage) || state.completed.includes("done");
}

export function clearStage(state: PaperState, stage: StageId): void {
  state.completed = state.completed.filter((s) => s !== stage);
}

export function isStageId(s: string): s is StageId {
  return (STAGES as readonly string[]).includes(s);
}
