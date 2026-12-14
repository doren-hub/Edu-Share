import { archivedDone } from "./artifact-record.ts";
import { readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import type { AppConfig } from "./config.ts";
import {
  extractPaperContentKeyFromPdf,
  findContentDuplicateMatch,
  loadExistingMatchTargets,
  movePdfToHold,
  type PaperContentKey,
} from "./content-match.ts";
import { assertPageAlive, isTargetClosedError, isTargetClosedMessage, recoverStuckPage } from "./browser.ts";
import {
  ensurePaperDir,
  existingWorkPapersExcept,
  hasDoneMarker,
  moveInboxPdfToPaperDir,
  resolvePaperPdfPath,
  writeDoneMarker,
  type InboxPdf,
} from "./inbox.ts";
import { error as logError, firstLine, log, warn } from "./log.ts";
import { isServiceStopError } from "./human.ts";
import { classifyFailureKind } from "./run-report.ts";
import { matchesExistingPaper, titleUsableForExistingMatch, type ExistingPaper } from "./match.ts";
import { isSciSpaceRecordUrl } from "./scispace-record-url.ts";
import {
  bindEduSharePaper,
  clearStage,
  doneMarkerPath,
  effectiveStudioSelected,
  effectiveStudioSkip,
  emptyState,
  firstPendingStudioStage,
  isCompleted,
  loadState,
  markCompleted,
  saveState,
  STAGES,
  studioKickoffBegun,
  studioKickoffSettled,
  unmarkStudioStarted,
  type PaperState,
  type StageId,
  type StudioStageId,
} from "./state.ts";
import {
  attachEduShareVideo,
  applySciSpaceMetaToPaperPage,
  runEduShareMaterials,
  runEduShareUpload,
  saveSciSpaceUrlOnEduShare,
  verifyEduSharePaper,
} from "./steps/edushare.ts";
import { runNotebookLm } from "./steps/notebooklm.ts";
import {
  captureSciSpaceCardMeta,
  captureSciSpaceRecordUrl,
  runSciSpaceMeta,
  runSciSpaceUpload,
} from "./steps/scispace.ts";
import {
  descriptionLooksIncomplete,
  descriptionUsable,
  hasBadPaperMeta,
  looksLikePdfApiSummary,
  sciSpaceDescriptionUsable,
  needsSciSpaceCardRecapture,
  reconcileMetaFromFilesPaste,
  sciSpaceTldrLooksLikeChrome,
  sciSpaceTitleLooksLikeChrome,
  tldrUsable,
} from "./scispace-card.ts";
import { harvestBackoffMs, applyHarvestFailure, GenerationWaitingError, isRetryCooling } from "./waiting.ts";
import { currentNotebookQuotaPause, NotebookQuotaPauseError, STUDIO_QUOTA_MESSAGE, StudioQuotaReachedError } from "./notebook-quota.ts";
import { needsLocalVideoFile, videoFileReady } from "./video-file.ts";
import { formatStudioGenerateJa, missingStudioStages } from "./studio-select.ts";
import {
  hasAnyStudioArtifact,
  hasPendingStudioHarvest,
  missingEduUploads,
  shouldSkipNotebookVisit,
} from "./harvest.ts";

import { extractPdfText } from "./pdf-text.ts";
import { isScannedPdfText } from "./pdf-grounding.ts";

export type BatchResult = {
  processed: string[];
  skipped: string[];
  failed: string[];
};

function applyFromStage(state: PaperState, from: StageId | null): void {
  if (!from) return;
  const idx = STAGES.indexOf(from);
  if (idx < 0) return;
  state.completed = state.completed.filter((s) => {
    const i = STAGES.indexOf(s);
    return i >= 0 && i < idx;
  });
  if (state.waitingFor && STAGES.indexOf(state.waitingFor) >= idx) {
    state.waitingFor = "";
    state.generationStartedAt = "";
  }
  state.studioStarted = (state.studioStarted ?? []).filter((s) => STAGES.indexOf(s) < idx);
  saveState(state);
}

/** ファイル名では一致しない既存スキップは、タイトル誤判定のことがあるのでやり直す */
function undoTitleOnlyExistingSkip(state: PaperState, existing: ExistingPaper[]): boolean {
  if (!state.skippedAlreadyUploaded || state.eduShareTestId) return false;
  const byFile = matchesExistingPaper(existing, {
    filename: state.filename,
  });
  if (byFile) return false;
  log(
    `前回の既存スキップを取り消します（${state.filename}: PDF 名称では一致しません）`,
  );
  state.skippedAlreadyUploaded = false;
  clearStage(state, "sci-meta");
  state.title = "";
  state.filesPaste = "";
  state.tldr = "";
  state.venue = "";
  state.doi = "";
  if (!isSciSpaceRecordUrl(state.scispaceUrl)) state.scispaceUrl = "";
  state.lastError = "";
  saveState(state);
  return true;
}

function adoptExistingEduSharePaper(
  state: PaperState,
  hit: ExistingPaper,
  baseUrl: string,
): boolean {
  if (!hit.id) return false;
  const url = hit.url || `${baseUrl.replace(/\/$/, "")}/tests/${hit.id}`;
  log(`Edu Share に既存なので論文ページへつなぎます: ${hit.filename || hit.title || hit.id}`);
  if (bindEduSharePaper(state, hit.id, url)) {
    log(`Edu Share の論文 ID が変わったので資料を載せ直します`);
  }
  state.skippedAlreadyUploaded = false;
  state.lastError = "";
  if (!state.completed.includes("edu-upload")) markCompleted(state, "edu-upload");
  else saveState(state);
  return true;
}

export async function repairSciSpaceRecordLinks(
  page: Page,
  cfg: AppConfig,
): Promise<{ updated: string[]; failed: string[] }> {
  const updated: string[] = [];
  const failed: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(cfg.workDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b, "en"));
  } catch {
    return { updated, failed };
  }
  for (const name of names) {
    const paperDir = join(cfg.workDir, name);
    const fallback = emptyState({
      filename: `${name}.pdf`,
      inboxPdfPath: join(paperDir, `${name}.pdf`),
      paperDir,
    });
    const state = loadState(paperDir, fallback);
    if (cfg.onlyFilename && state.filename !== cfg.onlyFilename) continue;
    if (!state.eduShareTestUrl || !state.filename) continue;
    if (isSciSpaceRecordUrl(state.scispaceUrl)) continue;
    log(`--- SciSpace リンク補修 ${state.filename} ---`);
    try {
      if (!isSciSpaceRecordUrl(state.scispaceUrl)) {
        await captureSciSpaceRecordUrl(page, {
          folderUrl: cfg.scispaceFolderUrl,
          filename: state.filename,
          paperDir,
          state,
        });
        saveState(state);
      }
      if (!isSciSpaceRecordUrl(state.scispaceUrl)) {
        throw new Error(`SciSpace の個別ページ URL がありません（${state.filename}）`);
      }
      await saveSciSpaceUrlOnEduShare(page, state);
      updated.push(state.filename);
    } catch (e) {
      if (isServiceStopError(e)) throw e;
      const msg = firstLine(e);
      state.lastError = msg;
      saveState(state);
      logError(`${state.filename}: SciSpace リンク補修に失敗: ${msg}`);
      failed.push(state.filename);
    }
  }
  return { updated, failed };
}

export async function repairSciSpaceCardMeta(
  page: Page,
  cfg: AppConfig,
  _existing: ExistingPaper[] = [],
  deps: {
    recoverStuckPage: typeof recoverStuckPage;
    captureSciSpaceCardMeta: (
      page: Page,
      opts: Parameters<typeof captureSciSpaceCardMeta>[1],
    ) => Promise<number | void>;
    applySciSpaceMetaToPaperPage: typeof applySciSpaceMetaToPaperPage;
  } = {
    recoverStuckPage,
    captureSciSpaceCardMeta,
    applySciSpaceMetaToPaperPage,
  },
): Promise<{ updated: string[]; failed: string[] }> {
  const updated: string[] = [];
  const failed: string[] = [];
  let archivedPdfReadCount = 0;
  let archivedPdfReadBytes = 0;
  let names: string[] = [];
  try {
    names = readdirSync(cfg.workDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b, "en"));
  } catch {
    return { updated, failed };
  }
  for (const name of names) {
    const paperDir = join(cfg.workDir, name);
    const fallback = emptyState({
      filename: `${name}.pdf`,
      inboxPdfPath: join(paperDir, `${name}.pdf`),
      paperDir,
    });
    const state = loadState(paperDir, fallback);
    if (cfg.onlyFilename && state.filename !== cfg.onlyFilename) continue;
    if (!state.eduShareTestUrl || !state.filename) continue;
    if (!needsSciSpaceCardRecapture(state) && !hasBadPaperMeta(state)) continue;
    if (needsLocalVideoFile(state)) {
      log(`${state.filename}: MP4 取得を先にするため SciSpace メタ補修は後回しにします`);
      continue;
    }
    if (isRetryCooling(state) && !hasBadPaperMeta(state)) {
      log(`${state.filename}: SciSpace メタ補修はクールダウン中（${state.harvestRetryAt} まで）`);
      continue;
    }
    log(`--- SciSpace メタ補修 ${state.filename} ---`);
    const before = {
      title: state.title,
      filesPaste: state.filesPaste,
      tldr: state.tldr,
      venue: state.venue,
      doi: state.doi,
    };
    try {
      if (!(await deps.recoverStuckPage(page))) {
        throw new Error("ブラウザが閉じられています");
      }
      if (hasBadPaperMeta(state) && !needsSciSpaceCardRecapture(state)) {
        reconcileMetaFromFilesPaste(state);
        saveState(state);
        log(`${state.filename}: Files 行からメタを戻します title=${state.title.slice(0, 80)}`);
        await deps.applySciSpaceMetaToPaperPage(page, { paperDir, state });
        state.lastError = "";
        saveState(state);
        updated.push(state.filename);
        continue;
      }
      const pdfPath = resolvePaperPdfPath(state, paperDir);
      const readBytes = await deps.captureSciSpaceCardMeta(page, {
        folderUrl: cfg.scispaceFolderUrl,
        filename: state.filename,
        paperDir,
        state,
        pdfPath,
        allowArchivedPdf: true,
      });
      if (typeof readBytes === "number" && readBytes > 0) {
        archivedPdfReadCount += 1;
        archivedPdfReadBytes += readBytes;
      }
      const oldTitleOk = titleUsableForExistingMatch(before.title, state.filename);
      const newTitleOk = titleUsableForExistingMatch(state.title, state.filename);
      const titleChrome = sciSpaceTitleLooksLikeChrome(state.title);
      const tldrChrome = sciSpaceTldrLooksLikeChrome(state.tldr);
      if (titleChrome || (oldTitleOk && !newTitleOk)) {
        log(`${state.filename}: SciSpace 画面の文言なので前回のメタを残します`);
        state.title = before.title;
        state.filesPaste = before.filesPaste;
        state.venue = before.venue;
        state.doi = before.doi;
      }
      if (tldrChrome) {
        log(`${state.filename}: SciSpace 画面の文言なので前回の TL;DR を残します`);
        state.tldr = descriptionUsable(before.tldr)
          ? before.tldr
          : tldrUsable(before.tldr)
            ? before.tldr
            : "";
      } else if (!descriptionUsable(state.tldr) && descriptionUsable(before.tldr)) {
        state.tldr = before.tldr;
      } else if (!tldrUsable(state.tldr) && tldrUsable(before.tldr)) {
        state.tldr = before.tldr;
      }
      if (titleChrome || (oldTitleOk && !newTitleOk)) {
        state.lastError = "";
        saveState(state);
        if (oldTitleOk) {
          await deps.applySciSpaceMetaToPaperPage(page, { paperDir, state });
        }
        continue;
      }
      saveState(state);
      const changed =
        before.title !== state.title ||
        before.filesPaste !== state.filesPaste ||
        before.tldr !== state.tldr ||
        before.venue !== state.venue ||
        before.doi !== state.doi;
      const needsTldr = !descriptionUsable(state.tldr);
      if (!changed && needsTldr) {
        log(`${state.filename}: TL;DR が無いので Edu Share の説明を埋めます`);
      } else if (!changed) {
        log(`${state.filename}: SciSpace メタは変更なし。Edu Share の説明を入れます`);
      }
      log(
        `${state.filename}: メタを更新 title=${state.title.slice(0, 80)}`,
      );
      await deps.applySciSpaceMetaToPaperPage(page, { paperDir, state });
      if (needsSciSpaceCardRecapture(state) && /Files に .+ が見つかりません/.test(state.lastError)) {
        log(`${state.filename}: Files に無いので後回しにします`);
      } else {
        state.lastError = "";
      }
      if (isSciSpaceRecordUrl(state.scispaceUrl)) {
        markCompleted(state, "sci-meta");
      }
      saveState(state);
      updated.push(state.filename);
    } catch (e) {
      if (isServiceStopError(e)) throw e;
      const msg = firstLine(e);
      state.lastError = msg;
      saveState(state);
      logError(`${state.filename}: SciSpace メタ補修に失敗: ${msg}`);
      failed.push(state.filename);
    }
  }
  log(`SciSpace メタ補修: 保管先から読んだ PDF ${archivedPdfReadCount} 件（合計 ${archivedPdfReadBytes} バイト）`);
  return { updated, failed };
}

export const MAX_DESC_REPAIR_ATTEMPTS = 5;

export function needsDescriptionRepair(
  state: Pick<PaperState, "tldr" | "descRepairRetryAt" | "descRepairGaveUp" | "descRepairAttempts">,
  now = Date.now(),
): boolean {
  if (state.descRepairGaveUp || state.descRepairAttempts >= MAX_DESC_REPAIR_ATTEMPTS) return false;
  if ((Date.parse(state.descRepairRetryAt) || 0) > now) return false;
  const t = (state.tldr ?? "").trim();
  if (!t) return true;
  if (looksLikePdfApiSummary(t)) return true;
  return descriptionLooksIncomplete(t);
}

/** 説明欄を SciSpace TL;DR 優先で作り直す（無ければ PDF 要約） */
export async function repairPaperDescriptions(
  page: Page,
  cfg: AppConfig,
  deps: {
    extractPdfText: typeof extractPdfText;
    recoverStuckPage: typeof recoverStuckPage;
    captureSciSpaceCardMeta: (
      page: Page,
      opts: Parameters<typeof captureSciSpaceCardMeta>[1],
    ) => Promise<number | void>;
    applySciSpaceMetaToPaperPage: typeof applySciSpaceMetaToPaperPage;
    now: typeof Date.now;
  } = {
    extractPdfText,
    recoverStuckPage,
    captureSciSpaceCardMeta,
    applySciSpaceMetaToPaperPage,
    now: Date.now,
  },
): Promise<{ updated: string[]; failed: string[] }> {
  const updated: string[] = [];
  const failed: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(cfg.workDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b, "en"));
  } catch {
    return { updated, failed };
  }
  for (const name of names) {
    const paperDir = join(cfg.workDir, name);
    const fallback = emptyState({
      filename: `${name}.pdf`,
      inboxPdfPath: join(paperDir, `${name}.pdf`),
      paperDir,
    });
    const state = loadState(paperDir, fallback);
    if (cfg.onlyFilename && state.filename !== cfg.onlyFilename) continue;
    if (!state.eduShareTestUrl || !state.eduShareTestId) continue;
    if (state.descRepairGaveUp || state.descRepairAttempts >= MAX_DESC_REPAIR_ATTEMPTS) {
      state.descRepairGaveUp ||= `説明欄補修が上限 ${MAX_DESC_REPAIR_ATTEMPTS} 回に達しました`;
      saveState(state);
      log(`${state.filename}: ${state.descRepairGaveUp}`);
      continue;
    }
    if (!needsDescriptionRepair(state, deps.now())) continue;
    const pdfPath = resolvePaperPdfPath(state, paperDir);
    const pdfText = pdfPath ? await deps.extractPdfText(pdfPath) : undefined;
    if (pdfText !== undefined && isScannedPdfText(pdfText)) {
      state.descRepairGaveUp = "スキャン PDF のため説明欄補修を行いません";
      saveState(state);
      log(`${state.filename}: ${state.descRepairGaveUp}`);
      continue;
    }
    state.descRepairAttempts++;
    state.descRepairRetryAt = new Date(deps.now() + harvestBackoffMs(state.descRepairAttempts - 1)).toISOString();
    saveState(state);
    log(`--- 説明欄補修 ${state.filename} ---`);
    try {
      if (!(await deps.recoverStuckPage(page))) {
        throw new Error("ブラウザが閉じられています");
      }
      const previousTldr = state.tldr;
      if (looksLikePdfApiSummary(state.tldr)) {
        state.tldr = "";
        saveState(state);
      }
      await deps.captureSciSpaceCardMeta(page, {
        folderUrl: cfg.scispaceFolderUrl,
        filename: state.filename,
        paperDir,
        state,
        pdfPath,
      });
      saveState(state);
      const gotDescription = sciSpaceDescriptionUsable(state.tldr) || descriptionUsable(state.tldr);
      if (!gotDescription) {
        const keep = previousTldr.trim() && !descriptionLooksIncomplete(previousTldr);
        if (keep) {
          state.tldr = previousTldr;
          saveState(state);
          log(`${state.filename}: SciSpace の説明が取れないので、元の説明を残します`);
          await deps.applySciSpaceMetaToPaperPage(page, { paperDir, state });
        } else {
          log(`${state.filename}: 説明を埋められないので、この回は説明補修を終えます`);
          saveState(state);
        }
        continue;
      }
      state.descRepairAttempts = 0;
      state.descRepairRetryAt = "";
      state.descRepairGaveUp = "";
      saveState(state);
      if (!sciSpaceDescriptionUsable(state.tldr)) {
        log(`${state.filename}: SciSpace TL;DR が取れないので PDF 要約にフォールバックします`);
      }
      await deps.applySciSpaceMetaToPaperPage(page, { paperDir, state });
      saveState(state);
      updated.push(state.filename);
    } catch (e) {
      if (isServiceStopError(e)) throw e;
      const msg = firstLine(e);
      state.lastError = msg;
      saveState(state);
      logError(`${state.filename}: 説明欄補修に失敗: ${msg}`);
      failed.push(state.filename);
    } finally {
      if (state.descRepairAttempts >= MAX_DESC_REPAIR_ATTEMPTS) {
        state.descRepairGaveUp = `説明欄補修が上限 ${MAX_DESC_REPAIR_ATTEMPTS} 回に達しました`;
        saveState(state);
        log(`${state.filename}: ${state.descRepairGaveUp}`);
      }
    }
  }
  return { updated, failed };
}

function reopenStudioFollowup(
  state: PaperState,
  selected: readonly StudioStageId[],
  paperDir: string,
): boolean {
  const missing = missingStudioStages(state, selected);
  if (missing.length === 0) return false;
  for (const stage of missing) {
    clearStage(state, stage);
    unmarkStudioStarted(state, stage);
  }
  for (const stage of ["edu-materials", "verify", "done"] as const) {
    clearStage(state, stage);
  }
  if (missing.includes(state.waitingFor as StudioStageId)) {
    state.waitingFor = "";
    state.generationStartedAt = "";
  }
  state.skippedAlreadyUploaded = false;
  saveState(state);
  try {
    unlinkSync(doneMarkerPath(paperDir));
  } catch {
    /* 無ければ続行 */
  }
  log(`後から生成: ${formatStudioGenerateJa(missing)}（${state.filename}）`);
  return true;
}

export async function processOnePaper(
  page: Page,
  cfg: AppConfig,
  item: InboxPdf,
  _existing: ExistingPaper[] = [],
  opts: { skipStudio?: boolean; skipKickoff?: boolean; onStudioQuota?: () => void } = {},
): Promise<"done" | "skipped" | "failed" | "waiting" | "quota"> {
  ensurePaperDir(item.paperDir);
  let state = loadState(
    item.paperDir,
    emptyState({
      filename: item.filename,
      inboxPdfPath: item.absPath,
      paperDir: item.paperDir,
    }),
  );
  if (hasDoneMarker(item.paperDir) && archivedDone(state)) {
    log(`スキップ（外部保管済み）: ${item.filename}`);
    return "skipped";
  }
  state.inboxPdfPath = item.absPath;
  state.filename = item.filename;
  state.paperDir = item.paperDir;
  if (state.waitingFor && isCompleted(state, state.waitingFor)) {
    log(`${item.filename}: ${state.waitingFor} は完了済みなので待ちを外します`);
    state.waitingFor = "";
    state.generationStartedAt = "";
  }
  saveState(state);

  // 動画を断られた論文では nlm-video を必要な段階から外す（NotebookLM の処理後に取り直す）
  let selected = effectiveStudioSelected(state, cfg.studioGenerate);
  const studioSkipNow = () => effectiveStudioSkip(state, cfg.studioSkip);
  if (isRetryCooling(state) && !hasPendingStudioHarvest(state, selected)) {
    const until = state.harvestRetryAt || state.kickoffRetryAt;
    log(`${item.filename}: 同じ失敗の再試行を遅らせます（${until} まで）`);
    if (!state.waitingFor) state.waitingFor = firstPendingStudioStage(state, studioSkipNow()) || "nlm-video";
    saveState(state);
    return "waiting";
  }

  if (hasDoneMarker(item.paperDir) && needsLocalVideoFile(state)) {
    log(`${item.filename}: 完了済みだが動画 MP4 が無いので Edu Share へ載せ直します`);
    clearStage(state, "done");
    clearStage(state, "verify");
    saveState(state);
    try {
      unlinkSync(doneMarkerPath(item.paperDir));
    } catch {
      /* 無ければ続行 */
    }
  } else if (hasDoneMarker(item.paperDir) && needsSciSpaceCardRecapture(state)) {
    if (/Files に .+ が見つかりません/.test(state.lastError)) {
      log(`${item.filename}: Files に無いので SciSpace メタ取り直しは後回しにします`);
      return "skipped";
    }
    log(`${item.filename}: 完了済みだが SciSpace メタが不足なので取り直します`);
    clearStage(state, "done");
    saveState(state);
    try {
      unlinkSync(doneMarkerPath(item.paperDir));
    } catch {
      /* 無ければ続行 */
    }
  } else if (hasDoneMarker(item.paperDir) && missingEduUploads(state, selected).length > 0) {
    log(`${item.filename}: 完了済みだが Edu Share に未反映の生成物があるので載せます`);
    clearStage(state, "done");
    clearStage(state, "verify");
    saveState(state);
    try {
      unlinkSync(doneMarkerPath(item.paperDir));
    } catch {
      /* 無ければ続行 */
    }
  } else if (hasDoneMarker(item.paperDir)) {
    if (!reopenStudioFollowup(state, selected, item.paperDir)) {
      log(`スキップ（作業完了済み）: ${item.filename}`);
      return "skipped";
    }
  }

  undoTitleOnlyExistingSkip(state, existingWorkPapersExcept(cfg.workDir, item.paperDir));

  if (
    state.skippedAlreadyUploaded &&
    !state.eduShareTestId &&
    !state.eduShareTestUrl
  ) {
    log(`スキップ（既存アップロード・前回判定）: ${item.filename}`);
    return "skipped";
  }
  if (state.skippedAlreadyUploaded) {
    if (!reopenStudioFollowup(state, selected, item.paperDir)) {
      log(`スキップ（指定した生成物は揃っています）: ${item.filename}`);
      return "skipped";
    }
  }

  const existing = existingWorkPapersExcept(cfg.workDir, item.paperDir);
  const early = matchesExistingPaper(existing, {
    filename: item.filename,
  });
  if (early && !state.eduShareTestId) {
    if (adoptExistingEduSharePaper(state, early, cfg.eduShareBaseUrl)) {
      reopenStudioFollowup(state, selected, item.paperDir);
    } else {
      log(`スキップ（作業フォルダに既存: ${early.filename || early.title}）: ${item.filename}`);
      state.skippedAlreadyUploaded = true;
      saveState(state);
      return "skipped";
    }
  }

  if (state.completed.length === 0 && !state.eduShareTestId) {
    const matchTargets = await loadExistingMatchTargets(cfg.workDir, cfg.duplicatesDir, item.paperDir);
    let contentKey: PaperContentKey;
    try {
      contentKey = await extractPaperContentKeyFromPdf(item.absPath);
    } catch {
      contentKey = {};
    }
    const dupMatch = findContentDuplicateMatch(contentKey, matchTargets, item.stem);
    if (dupMatch.matched && dupMatch.target) {
      const dest = movePdfToHold(item.absPath, cfg.holdDir);
      log(
        `同一論文が既に存在するため inbox から hold/ へ移動します: ${item.filename} → ${dest} (一致先: ${dupMatch.target.label}, 理由: ${dupMatch.reason})`,
      );
      state.skippedAlreadyUploaded = true;
      saveState(state);
      return "skipped";
    }
  }

  applyFromStage(state, cfg.fromStage && cfg.onlyFilename ? cfg.fromStage : null);

  const skipStudioAfterDisconnect =
    isTargetClosedMessage(state.lastError) &&
    studioKickoffSettled(state, studioSkipNow()) &&
    videoFileReady(item.paperDir, state.videoMp4Path);
  let skipKickoff = opts.skipKickoff === true || (await currentNotebookQuotaPause(cfg)) != null;
  const forceSkipStudio = opts.skipStudio === true || skipStudioAfterDisconnect;
  const skipStudio =
    forceSkipStudio ||
    shouldSkipNotebookVisit(state, selected, {
      skipKickoff,
      skipStudio: forceSkipStudio,
    });

  delete state.lastFailure;
  let currentStage = "pipeline";
  try {
    currentStage = "scispace-upload";
    await runSciSpaceUpload(page, {
      folderUrl: cfg.scispaceFolderUrl,
      pdfPath: item.absPath,
      filename: item.filename,
      paperDir: item.paperDir,
      state,
    });

    if (skipStudio) {
      log(`${item.filename}: Studio は開かず、SciSpace メタ / Edu Share を先に進めます`);
    } else {
      currentStage = "notebooklm";
      try {
        await runNotebookLm(page, {
          homeUrl: cfg.notebooklmUrl,
          pdfPath: item.absPath,
          paperDir: item.paperDir,
          state,
          studioSkip: studioSkipNow(),
          quota: cfg,
          skipKickoff,
        });
      } catch (e) {
        if (!(e instanceof StudioQuotaReachedError)) throw e;
        skipKickoff = true;
        if (opts.onStudioQuota) opts.onStudioQuota();
        else log(STUDIO_QUOTA_MESSAGE);
      }
      if (state.videoUnavailable) {
        selected = effectiveStudioSelected(state, cfg.studioGenerate);
      }
    }

    if (!(await recoverStuckPage(page))) {
      throw new Error("ブラウザが閉じられています");
    }
    await assertPageAlive(page);
    currentStage = "scispace-meta";
    await runSciSpaceMeta(page, {
      folderUrl: cfg.scispaceFolderUrl,
      filename: item.filename,
      paperDir: item.paperDir,
      state,
      pdfPath: item.absPath,
    });
    if (state.eduShareTestUrl && state.filesPaste.trim()) {
      currentStage = "edushare-scispace-meta";
      await applySciSpaceMetaToPaperPage(page, { paperDir: item.paperDir, state });
    }
    if (needsSciSpaceCardRecapture(state) && !needsLocalVideoFile(state) && !isRetryCooling(state)) {
      const wait = applyHarvestFailure(state);
      log(
        `${item.filename}: SciSpace メタがまだ足りないので ${Math.round(wait / 60_000)} 分後に取り直します`,
      );
      saveState(state);
    }

    const afterSci = matchesExistingPaper(existingWorkPapersExcept(cfg.workDir, item.paperDir), {
      filename: item.filename,
    });
    if (afterSci && !state.eduShareTestId) {
      if (!adoptExistingEduSharePaper(state, afterSci, cfg.eduShareBaseUrl)) {
        log(
          `SciSpace 後スキップ（作業フォルダに既存: ${afterSci.filename || afterSci.title}）。PDF は入力側に残します。`,
        );
        state.skippedAlreadyUploaded = true;
        saveState(state);
        return "skipped";
      }
    }

    const canHarvestEdu = hasAnyStudioArtifact(state, selected);
    if (skipKickoff) {
      if (canHarvestEdu) {
        log(
          `${item.filename}: 利用量回復待ちのため、できている生成物を Edu Share / SciSpace へ先に載せます`,
        );
        currentStage = "edushare-upload";
        await runEduShareUpload(page, {
          baseUrl: cfg.eduShareBaseUrl,
          email: cfg.eduShareEmail,
          password: cfg.eduSharePassword,
          pdfPath: item.absPath,
          paperDir: item.paperDir,
          state,
        });
        currentStage = "edushare-materials";
        await runEduShareMaterials(page, {
          paperDir: item.paperDir,
          state,
          selected,
        });
        currentStage = "edushare-video";
        await attachEduShareVideo(page, state);
      } else {
        log(`${item.filename}: Notebook 利用量のため生成は止め、SciSpace まで進めました`);
      }
      const stillPending = firstPendingStudioStage(state, studioSkipNow());
      if (
        stillPending ||
        !isCompleted(state, "sci-meta") ||
        missingEduUploads(state, selected).length > 0
      ) {
        return "quota";
      }
    }

    currentStage = "edushare-upload";
    await runEduShareUpload(page, {
      baseUrl: cfg.eduShareBaseUrl,
      email: cfg.eduShareEmail,
      password: cfg.eduSharePassword,
      pdfPath: item.absPath,
      paperDir: item.paperDir,
      state,
    });

    currentStage = "edushare-materials";
    await runEduShareMaterials(page, { paperDir: item.paperDir, state, selected });
    currentStage = "edushare-video";
    await attachEduShareVideo(page, state);
    const pendingStudio = firstPendingStudioStage(state, studioSkipNow());
    if (pendingStudio) {
      log(
        `${item.filename}: SciSpace / Edu Share まで進めたので、残りの ${pendingStudio} は生成待ちとして明け渡します`,
      );
      throw new GenerationWaitingError(pendingStudio);
    }
    if (
      !studioSkipNow().includes("nlm-video") &&
      state.completed.includes("nlm-video") &&
      !videoFileReady(item.paperDir, state.videoMp4Path)
    ) {
      warn("解説動画の MP4 がまだ無いので、Edu Share 確認は後回しにします");
      const wait = applyHarvestFailure(state);
      log(`${item.filename}: MP4 取得を ${Math.round(wait / 60_000)} 分後にやり直します`);
      saveState(state);
      throw new GenerationWaitingError("nlm-video");
    }
    currentStage = "verify";
    await verifyEduSharePaper(page, {
      paperDir: item.paperDir,
      state,
      studioSkip: studioSkipNow(),
    });

    delete state.lastFailure;
    moveInboxPdfToPaperDir(item.absPath, item.paperDir);
    markCompleted(state, "done");
    writeDoneMarker(item.paperDir);
    log(`完了: ${item.filename} → ${item.paperDir}`);
    return "done";
  } catch (e) {
    if (isServiceStopError(e)) throw e;
    if (e instanceof GenerationWaitingError) {
      delete state.lastFailure;
      recordGenerationWaiting(state, e.stage);
      log(`${item.filename}: 生成待ち（${e.stage}）。Chrome を明け渡します`);
      return "waiting";
    }
    if (e instanceof NotebookQuotaPauseError) {
      delete state.lastFailure;
      state.lastError = "";
      saveState(state);
      log(`${item.filename}: ${e.message}`);
      return "quota";
    }
    const msg = firstLine(e);
    state.lastError = msg;
    if (isTargetClosedError(e) && studioKickoffBegun(state, studioSkipNow())) {
      delete state.lastFailure;
      const stage = firstPendingStudioStage(state, studioSkipNow()) || state.waitingFor || "nlm-video";
      state.waitingFor = stage;
      if (!state.generationStartedAt) state.generationStartedAt = new Date().toISOString();
      saveState(state);
      log(`${item.filename}: ブラウザ切断のため Studio 再生成はせず、Chrome を明け渡します`);
      return "waiting";
    }
    state.lastFailure = { stage: currentStage, kind: classifyFailureKind(e) };
    saveState(state);
    logError(`${item.filename}: ${msg}`);
    return "failed";
  }
}
/** 待機だけでは開始済みにしない。開始成功は NotebookLM 側で記録する。 */
export function recordGenerationWaiting(state: PaperState, stage: StageId): void {
  state.waitingFor = stage;
  if (!state.kickoffRetryStage) state.lastError = "";
  saveState(state);
}
