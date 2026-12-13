import { noteKickoffFailure } from "../give-up.ts";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Locator, Page, Route } from "playwright";
import { pauseIfBlocked } from "../human.ts";
import { setSourcePdf } from "../source-upload.ts";
import { log, warn } from "../log.ts";
import { isTargetClosedError } from "../browser.ts";
import {
  failedStudioArtifactSummaries,
  hasBusyStudioArtifact,
  hasFailedStudioArtifact,
  hasInProgressStudioArtifact,
  hasReadyStudioArtifact,
  hasStudioArtifact,
  inProgressStudioArtifactSummaries,
  openStudioArtifact,
  refusedVideoArtifactCount,
  studioArtifactCards,
  type StudioArtifactKind,
} from "../studio-artifact-cards.ts";
import {
  firstPendingStudioStage,
  effectiveStudioSkip,
  firstUnstartedStudioStage,
  hasStudioStarted,
  isCompleted,
  markCompleted,
  markStudioStarted,
  noteVideoKickoffPress,
  noteVideoRefusal,
  requiredStudioStages,
  saveState,
  studioKickoffSettled,
  unmarkStudioStarted,
  waitingStudioStage,
  type PaperState,
  type StageId,
  type StudioStageId,
} from "../state.ts";
import {
  clickFirstByName,
  saveFailureShot,
  waitForAnyVisible,
  waitForDownloadTo,
} from "../ui.ts";
import {
  STUDIO_RELATIVE_TIME,
  formatVideoScan,
  isChatCustomizeLabel,
  isSlideReadyNotificationText,
  isStudioArtifactViewerText,
  isStudioGenerateLabel,
  isVideoGenerationInProgress,
  scanStudioVideoOutputs,
  studioText,
  shouldKickoffSlides,
  shouldKickoffVideo,
  isAdoptableExplainerVideoText,
  shouldAdoptStudioVideoForState,
  studioOutputScanIncomplete,
  studioVideoGenerationDone,
  isSlideDeckCardText,
  hasSlideDeckInStudioText,
  isPresenterSlideFormatText,
  textLooksLikeGenerating,
  type VideoKickoffScan,
} from "../studio-cards.ts";
import { decideIncompleteStudioScan, GenerationWaitingError, STUDIO_EMPTY_REVISIT_MS, clearHarvestRetry, GENERATION_START_GRACE_MS } from "../waiting.ts";
import {
  loadNotebookQuota,
  notebookGenerationPause,
  NotebookQuotaPauseError,
  StudioQuotaReachedError,
  type NotebookQuotaConfig,
} from "../notebook-quota.ts";
import { VIDEO_MIN_BYTES, isRealVideoFile, videoFileReady } from "../video-file.ts";
import { formatStudioGenerateJa } from "../studio-select.ts";

const NOTEBOOK_APP_HOST = /(?:notebooklm|notebook)\.google\.com/i;
/** /notebook/creating は作成中の仮 URL。UUID 付きだけをノート本体とみなす */
const NOTEBOOK_DOC_PATH =
  /(?:notebooklm|notebook)\.google\.com\/notebook\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function artifactReady(path: string, minBytes: number): boolean {
  try {
    if (!existsSync(path) || statSync(path).size <= minBytes) return false;
    if (/\.mp4$/i.test(path)) return isRealVideoFile(path);
    return true;
  } catch {
    return false;
  }
}

/** Chrome の printToPDF でノート画面を焼いた PDF（1枚の UI キャプチャ） */
export function looksLikeNotebookUiPdf(buf: Buffer): boolean {
  const head = buf.subarray(0, Math.min(buf.length, 160_000)).toString("latin1");
  return /Gemini Notebook|ノートブックを作成|ソースを追加|ウェブで新しいソース/.test(head);
}

function isRealSlidePdf(buf: Buffer): boolean {
  if (buf.length < 80_000) return false;
  if (buf.subarray(0, 5).toString("utf8") !== "%PDF-") return false;
  if (looksLikeNotebookUiPdf(buf)) return false;
  return true;
}

function slidesArtifactReady(path: string): boolean {
  if (!artifactReady(path, 80_000)) return false;
  try {
    return isRealSlidePdf(readFileSync(path));
  } catch {
    return false;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function isNotebookAppUrl(url: string): boolean {
  return NOTEBOOK_APP_HOST.test(url);
}

function isNotebookDocumentUrl(url: string): boolean {
  return NOTEBOOK_DOC_PATH.test(url);
}

function canonicalNotebookUrl(url: string): string {
  try {
    const u = new URL(url);
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return url.split(/[?#]/)[0];
  }
}

function forgetUnstableNotebook(state: PaperState): void {
  if (state.notebooklmUrl) {
    const cleaned = canonicalNotebookUrl(state.notebooklmUrl);
    if (cleaned !== state.notebooklmUrl) {
      state.notebooklmUrl = cleaned;
      saveState(state);
    }
  }
  if (isNotebookDocumentUrl(state.notebooklmUrl)) return;
  if (!state.notebooklmUrl && !state.completed.includes("nlm-create")) return;
  warn(
    `ノート URL が未確定のため作成からやり直します: ${state.notebooklmUrl || "(空)"}`,
  );
  state.notebooklmUrl = "";
  state.completed = state.completed.filter((s) => s !== "nlm-create");
  saveState(state);
}

async function notebookBody(page: Page): Promise<string> {
  return page.locator("body").innerText({ timeout: 8_000 }).catch(() => "");
}

async function isVisibleNow(loc: Locator): Promise<boolean> {
  return loc.first().isVisible({ timeout: 0 }).catch(() => false);
}

async function innerTextNow(loc: Locator, timeoutMs = 3_000): Promise<string> {
  return loc.first().innerText({ timeout: timeoutMs }).catch(() => "");
}

async function attrNow(loc: Locator, name: string): Promise<string> {
  return (await loc.first().getAttribute(name, { timeout: 0 }).catch(() => "")) ?? "";
}

function textHasSourceProcessing(t: string): boolean {
  return /取り込み中|処理中|読み込んでいます|Uploading|Processing source|ソースを処理/i.test(t);
}

const SOURCE_ADD_UI =
  /ソースを追加|Add source|パソコンから|From computer|ファイルをアップロード|Upload file|Google Drive|Choose file|コピーしたテキスト|Copied text/;

async function sourceAddUiVisible(page: Page): Promise<boolean> {
  const dlg = page.getByRole("dialog").or(page.locator('[role="dialog"], [aria-modal="true"]'));
  if (!(await isVisibleNow(dlg))) return false;
  const t = (await innerTextNow(dlg)).trim();
  return SOURCE_ADD_UI.test(t);
}

function pdfFileNames(pdfPath: string): { name: string; stem: string } {
  const name = pdfPath.split(/[/\\]/).pop() ?? "";
  return { name, stem: name.replace(/\.pdf$/i, "") };
}

function textHasPdfName(t: string, pdfPath: string): boolean {
  const { name, stem } = pdfFileNames(pdfPath);
  return Boolean((name && t.includes(name)) || (stem.length > 4 && t.includes(stem)));
}

function textHasZeroSources(t: string): boolean {
  return /0\s*個のソース|0\s*件のソース|0 sources/i.test(t);
}

function textHasEmptySourceList(t: string): boolean {
  return /保存したソースがここに表示されます|ファイルやウェブサイトなどを追加/.test(t);
}

function textHasReadySources(t: string): boolean {
  if (textHasZeroSources(t) || textHasEmptySourceList(t)) return false;
  return /[1-9]\d*\s*件のソース|[1-9]\d*\s*個のソース|[1-9]\d*\s*sources/i.test(t);
}

async function expandNotebookPanels(page: Page): Promise<void> {
  await dismissSourceDeleteMenu(page);
  await dismissStudioViewer(page);
  const t = await notebookBody(page);
  if (textHasReadySources(t) && !textHasZeroSources(t)) {
    if (!(await isVisibleNow(page.getByText("スライド資料", { exact: false })))) {
      await clickFirstByName(page, [/^Studio$/i, /スタジオ/], { timeoutMs: 4_000 });
      await page.waitForTimeout(400);
    }
  }
  await openSourcesPanel(page);
}

async function openSourcesPanel(page: Page): Promise<void> {
  if (await page.getByText("ソースを追加", { exact: false }).first().isVisible({ timeout: 0 }).catch(() => false)) {
    return;
  }
  await clickFirstByName(page, [/ソースを追加/, /^ソース$/, /Sources/i], { timeoutMs: 4_000 });
  await page.waitForTimeout(400);
}

async function waitUntilNotebookIdle(page: Page, timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const t = await notebookBody(page);
    if (!/Loading Notebook/i.test(t) && isNotebookDocumentUrl(page.url())) return;
    await page.waitForTimeout(500);
  }
}

async function ensureOnNotebook(page: Page, url: string): Promise<void> {
  const want = canonicalNotebookUrl(url);
  const here = canonicalNotebookUrl(page.url());
  if (!want || here !== want || /addSource=/i.test(page.url())) {
    log(`既存ノートを開きます: ${want}`);
    await page.goto(want, { waitUntil: "domcontentloaded", timeout: 60_000 });
    log(`ノートを開きました: ${page.url()}`);
    await pauseIfBlocked(page, "NotebookLM");
  }
  await dismissNotebookLmPopups(page);
  log("お知らせ確認を終えました");
  await waitUntilNotebookIdle(page);
  await expandNotebookPanels(page);
  log("ノートのソース / Studio パネルを確認しました");
}

async function forgetMissingSource(page: Page, state: PaperState, pdfPath: string): Promise<void> {
  if (!isCompleted(state, "nlm-upload")) return;
  if (
    hasStudioStarted(state, "nlm-video") ||
    isCompleted(state, "nlm-slides") ||
    isCompleted(state, "nlm-quiz") ||
    isCompleted(state, "nlm-flashcards")
  ) {
    return;
  }
  await dismissNotebookLmPopups(page);
  await expandNotebookPanels(page);
  const t = await notebookBody(page);
  if (textHasReadySources(t) && (textHasPdfName(t, pdfPath) || !textHasEmptySourceList(t))) return;
  warn("ソース PDF が見つからないためアップロードからやり直します");
  state.completed = state.completed.filter((s) => s === "nlm-create");
  saveState(state);
}

const SOURCE_READY_MS = 8 * 60_000;
const SLIDE_MS = 20 * 60_000;
const VIDEO_MS = 90 * 60_000;
const STUDIO_START_STALL_MS = 40_000;
const QUIZ_MS = 8 * 60_000;
/** 生成中を確認してから Chrome を明け渡すまでの猶予（すぐ終わる生成はここで完了させる） */
const YIELD_AFTER_GENERATING_MS = 12_000;

const ANNOUNCEMENT_TEXT =
  /Gemini Notebook の使用方法|上限は 5 時間|バックグラウンド キュー|What's new|新機能/;

async function studioCustomizeVisible(page: Page): Promise<boolean> {
  const dialog = await studioCustomizeRoot(page);
  if (!dialog) return false;
  const t = await innerTextNow(dialog);
  return /後で生成|質問の数|をカスタマイズ|難易度レベル|希望するトピック|Generate later/i.test(t);
}

async function dismissPointerBlockers(page: Page): Promise<void> {
  await dismissSourceDeleteMenu(page);
  await dismissStudioCustomize(page);
  await page.keyboard.press("Escape").catch(() => undefined);
  const backdrop = page.locator(".cdk-overlay-backdrop-showing, .cdk-overlay-backdrop").first();
  if (await isVisibleNow(backdrop)) {
    await backdrop.click({ force: true, timeout: 1_000 }).catch(() => undefined);
    await page.keyboard.press("Escape").catch(() => undefined);
  }
  await page.waitForTimeout(200);
}

async function dismissStudioCustomize(page: Page): Promise<void> {
  if (!(await studioCustomizeVisible(page))) return;
  log("Studio のカスタマイズ画面を閉じます（後で生成は押しません）");
  const dialog = await studioCustomizeRoot(page);
  if (!dialog) return;
  const close = dialog.getByRole("button", { name: /閉じる|Close|^×$|^✕$/i });
  if (await isVisibleNow(close)) {
    await close.first().click({ timeout: 3_000 }).catch(() => undefined);
  } else {
    await page.keyboard.press("Escape").catch(() => undefined);
  }
  await page.waitForTimeout(400);
}

async function announcementVisible(page: Page): Promise<boolean> {
  if (await studioCustomizeVisible(page)) return false;
  if (await sourceAddUiVisible(page)) return false;
  const dlg = page.getByRole("dialog").or(page.locator('[role="dialog"], [aria-modal="true"]'));
  if (!(await isVisibleNow(dlg))) return false;
  const t = (await innerTextNow(dlg)).trim();
  return /Gemini Notebook の使用方法|上限は 5 時間|バックグラウンド キュー|What's new/i.test(t);
}

/** What's new / 利用上限のお知らせなど、ホーム操作を塞ぐモーダルを閉じる */
async function dismissNotebookLmPopups(page: Page): Promise<void> {
  for (let i = 0; i < 6; i++) {
    if (await studioCustomizeVisible(page)) return;
    if (await sourceAddUiVisible(page)) return;
    if (!(await announcementVisible(page))) return;

    const dialog = page.getByRole("dialog").or(page.locator('[role="dialog"], [aria-modal="true"]'));
    const namedClose = dialog.getByRole("button", { name: /閉じる|Close|Dismiss/i });
    const labeled = page.locator(
      '[aria-label="閉じる"], [aria-label="Close"], [aria-label="Dismiss"], [aria-label="close"]',
    );

    let clicked = false;
    if (await isVisibleNow(namedClose)) {
      await namedClose.first().click({ force: true, timeout: 3000 }).catch(() => undefined);
      clicked = true;
    } else if (await isVisibleNow(labeled)) {
      await labeled.first().click({ force: true, timeout: 3000 }).catch(() => undefined);
      clicked = true;
    } else {
      const xMark = dialog.getByRole("button", { name: /^×$|^✕$|^x$/i });
      if (await isVisibleNow(xMark)) {
        await xMark.first().click({ force: true, timeout: 3000 }).catch(() => undefined);
        clicked = true;
      } else {
        const n = await dialog.getByRole("button").count().catch(() => 0);
        if (n > 0) {
          // 先頭は「試してみる / 後で生成」などの CTA になりやすいので押さない
          await dialog
            .getByRole("button")
            .nth(n - 1)
            .click({ force: true, timeout: 3000 })
            .catch(() => undefined);
          clicked = true;
        } else {
          const box = await dialog.first().boundingBox().catch(() => null);
          if (box) {
            await page.mouse.click(box.x + box.width - 28, box.y + 28);
            clicked = true;
          }
        }
      }
    }

    if (!clicked) {
      const heading = page.getByText(ANNOUNCEMENT_TEXT).first();
      if (await isVisibleNow(heading)) {
        const box = await heading
          .evaluate((el) => {
            let n: HTMLElement | null = el as HTMLElement;
            while (n && n !== document.body) {
              const st = getComputedStyle(n);
              const role = n.getAttribute("role");
              if (
                role === "dialog" ||
                n.getAttribute("aria-modal") === "true" ||
                st.position === "fixed"
              ) {
                const r = n.getBoundingClientRect();
                if (r.width > 200 && r.height > 120) {
                  return { x: r.x, y: r.y, w: r.width, h: r.height };
                }
              }
              n = n.parentElement;
            }
            const r = (el as HTMLElement).getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height };
          })
          .catch(() => null);
        if (box) {
          await page.mouse.click(box.x + box.w - 28, box.y + 28);
        }
      }
    }

    if (!(await sourceAddUiVisible(page))) {
      await page.keyboard.press("Escape").catch(() => undefined);
    }

    await page.waitForTimeout(500);
    if (!(await announcementVisible(page))) {
      log("NotebookLM のお知らせダイアログを閉じました");
      return;
    }
  }
  if (await sourceAddUiVisible(page)) return;
  warn("お知らせダイアログが残っている可能性があります（Escape は送りません）");
}

async function ensureNotebookLmHome(page: Page, homeUrl: string): Promise<void> {
  await page.goto(homeUrl, { waitUntil: "domcontentloaded" });
  await pauseIfBlocked(page, "NotebookLM");
  if (/accounts\.google\.com|signin\.google/i.test(page.url())) {
    throw new Error("NotebookLM のログインが完了していません（待ち中に画面は触りません）");
  }
  if (!isNotebookAppUrl(page.url())) {
    await page.goto(homeUrl, { waitUntil: "domcontentloaded" });
  }
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
  await dismissNotebookLmPopups(page);
}

const CREATE_NOTEBOOK_NAME =
  /ノートブックを新規作成|ノートブックを作成|新しいノートブック|新規ノートブック|ノートを作成|Create new notebook|New notebook/i;

function createNotebookLocators(page: Page) {
  return [
    page.getByRole("button", { name: CREATE_NOTEBOOK_NAME }),
    page.getByRole("link", { name: CREATE_NOTEBOOK_NAME }),
    page.getByLabel(CREATE_NOTEBOOK_NAME),
    page.getByText("ノートブックを新規作成", { exact: false }),
    page.getByText("新しいノートブック", { exact: false }),
    page.getByText("ノートブックを作成", { exact: false }),
    page.getByText("Create new notebook", { exact: false }),
    page.getByText("New notebook", { exact: false }),
    page.locator("button, [role='button'], a").filter({
      hasText: /ノートブックを新規作成|ノートブックを作成|New notebook|Create new notebook/i,
    }),
  ];
}

async function createNotebook(page: Page, homeUrl: string): Promise<string> {
  await ensureNotebookLmHome(page, homeUrl);
  await dismissNotebookLmPopups(page);
  const loc = await waitForAnyVisible(page, createNotebookLocators(page), 30_000);
  if (!loc) {
    throw new Error(
      "NotebookLM の新規ノート作成ボタンが見つかりません（「ノートブックを新規作成」等）。failures のスクリーンショットと *-dom.json を確認してください。",
    );
  }
  await loc.click();
  await page.waitForURL(NOTEBOOK_DOC_PATH, { timeout: 90_000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
  await dismissNotebookLmPopups(page);
  const url = page.url();
  if (!isNotebookDocumentUrl(url)) {
    throw new Error(
      `ノート作成後の URL が想定外です: ${url}（/notebook/creating ではなく UUID のノート画面まで待ちます）`,
    );
  }
  const ready = await waitForAnyVisible(
    page,
    [
      page.getByRole("button", { name: /ソースを追加|Add source/i }),
      page.getByText(/ソースを追加|Add source/i),
      page.getByRole("button", { name: /^Studio$/i }),
      page.getByText(/^Studio$/),
    ],
    45_000,
  );
  if (!ready) {
    warn("ノート URL は確定しましたが、ソース追加 / Studio が見えません");
  }
  const settled = page.url();
  log(`NotebookLM ノート: ${settled}`);
  return settled;
}

async function confirmSourceInsert(page: Page): Promise<void> {
  const names = [/挿入/, /^Insert$/i, /ソースを挿入/, /追加する/, /^Add$/i, /アップロード$/, /^Upload$/i];
  for (const name of names) {
    const btn = page.getByRole("button", { name });
    if (await btn.first().isVisible({ timeout: 0 }).catch(() => false)) {
      await btn.first().click({ timeout: 5_000 }).catch(() => undefined);
      log("ソース追加の確定ボタンをクリックしました");
      return;
    }
  }
}

async function attachPdfAsSource(page: Page, pdfPath: string): Promise<void> {
  await openSourcesPanel(page);
  if (await sourceAddUiVisible(page)) {
    log("ソース追加ダイアログは既に開いています");
  } else {
    const addClicked = await clickFirstByName(page, [/^\+?\s*ソースを追加$/, /ソースを追加/, /Add source/i]);
    if (!addClicked) warn("「ソースを追加」をクリックできませんでした");
    await page.waitForTimeout(800);
  }

  const method = await setSourcePdf(page, pdfPath);
  log(`${method === "input" ? "file input" : "file chooser"} で PDF をセットしました`);
  await page.waitForTimeout(800);
  await confirmSourceInsert(page);
  await page.waitForTimeout(400);
  await confirmSourceInsert(page);
}

async function uploadPdfToNotebook(page: Page, pdfPath: string): Promise<void> {
  await dismissNotebookLmPopups(page);
  await openSourcesPanel(page);
  const t0 = await notebookBody(page);
  if (textHasReadySources(t0) && !textHasZeroSources(t0)) {
    log("NotebookLM にソース PDF が既にあります");
    return;
  }
  if (textHasZeroSources(t0) || textHasEmptySourceList(t0)) log("ソース 0 件のため追加します");

  await attachPdfAsSource(page, pdfPath);

  log("NotebookLM に PDF を渡しました。取り込み待ち…");
  const start = Date.now();
  const minReadyAt = Date.now() + 8_000;
  let lastHint = "件数未確認";
  let lastLog = 0;
  let retried = false;
  while (Date.now() - start < SOURCE_READY_MS) {
    if (await sourceAddUiVisible(page)) {
      lastHint = "ソース追加ダイアログが残っている";
      await confirmSourceInsert(page);
      await page.waitForTimeout(1000);
      continue;
    }
    const t = await notebookBody(page);
    if (/Loading Notebook/i.test(t)) {
      lastHint = "ノート読み込み中";
      await page.waitForTimeout(1000);
      continue;
    }
    if (/取り込みに失敗|failed to add source/i.test(t)) {
      throw new Error("NotebookLM のソース取り込みに失敗しました");
    }
    const named = textHasPdfName(t, pdfPath);
    const zero = textHasZeroSources(t);
    const empty = textHasEmptySourceList(t);
    const counted = textHasReadySources(t);
    const processing = textHasSourceProcessing(t);
    if (counted && !zero && !empty && Date.now() >= minReadyAt) {
      log(`ソース取り込み完了（${named ? "PDF 名と" : ""}件数を確認）`);
      return;
    }
    lastHint = processing
      ? "取り込み中"
      : zero || empty
        ? "まだ 0 個のソース"
        : counted
          ? "件数はあるが待機中"
          : named
            ? "ファイル名はあるが件数未確認（ダイアログの名前の可能性）"
            : "PDF 名未検出";
    const elapsed = Date.now() - start;
    if (elapsed - lastLog >= 15_000) {
      log(`ソース取り込み待ち ${Math.round(elapsed / 1000)}秒: ${lastHint}`);
      lastLog = elapsed;
    }
    if (!retried && !processing && (zero || empty) && elapsed > 25_000) {
      warn("ソースが 0 のままなので追加をもう一度試します");
      retried = true;
      await attachPdfAsSource(page, pdfPath);
    }
    await page.waitForTimeout(2000);
  }
  throw new Error(`NotebookLM のソース取り込みがタイムアウトしました（${lastHint}）`);
}

export async function studioArtifactViewerOpen(page: Page): Promise<boolean> {
  if (await studioCustomizeVisible(page)) return false;
  const listCards = page.locator("artifact-library-item, .artifact-item-button, [data-artifact-id]");
  const cardCount = Math.min(await listCards.count().catch(() => 0), 8);
  for (let i = 0; i < cardCount; i++) {
    if (await isVisibleNow(listCards.nth(i))) return false;
  }
  const appRoots = page.locator("app-root[data-app-data], [data-app-data]");
  const appCount = Math.min(await appRoots.count().catch(() => 0), 4);
  for (let i = 0; i < appCount; i++) {
    if (await isVisibleNow(appRoots.nth(i))) return true;
  }
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    const fRoots = frame.locator("app-root[data-app-data], [data-app-data]");
    if (await isVisibleNow(fRoots)) return true;
  }
  const t = await notebookBody(page);
  return isStudioArtifactViewerText(t);
}

/** スライド/動画/クイズ/単語帳のビューアが Studio 一覧・作成タイルを隠すので閉じる */
export async function dismissStudioViewer(page: Page): Promise<void> {
  for (let i = 0; i < 5; i++) {
    if (!(await studioArtifactViewerOpen(page))) return;
    log("Studio の成果物ビューアを閉じます");
    const hit = await clickFirstByName(
      page,
      [
        /^閉じる$/,
        /^Close$/i,
        /collapse_content/,
        /close_fullscreen/,
        /arrow_back/,
        /戻る/,
      ],
      { timeoutMs: 1_500 },
    );
    if (!hit || (await studioArtifactViewerOpen(page))) {
      const studioCrumb = await page
        .evaluate(`(() => {
          const nodes = Array.from(document.querySelectorAll("button, [role='button'], a"));
          for (const el of nodes) {
            const r = el.getBoundingClientRect();
            if (r.width < 8 || r.height < 8 || r.bottom < 0 || r.top > window.innerHeight) continue;
            const t = ((el.innerText || "") + " " + (el.getAttribute("aria-label") || "")).replace(/\\s+/g, " ").trim();
            if (/^(?:Studio|スタジオ)(?:\\s*chevron_right)?$/i.test(t) ||
                (/^(?:アプリ|App)$/i.test(t) && /chevron_right/.test(el.nextElementSibling?.textContent || ""))) {
              el.click();
              return true;
            }
          }
          return false;
        })()`)
        .catch(() => false);
      if (!studioCrumb || (await studioArtifactViewerOpen(page))) {
        await page.keyboard.press("Escape").catch(() => undefined);
      }
    }
    await page.waitForTimeout(400);
  }
}

export async function returnToStudioList(page: Page): Promise<void> {
  await dismissStudioViewer(page);
  await dismissPointerBlockers(page);
  await expandNotebookPanels(page);
  if (!(await studioArtifactViewerOpen(page))) {
    await revealStudioOutputs(page);
  }
}

async function openStudio(page: Page): Promise<void> {
  await dismissStudioViewer(page);
  const slide = page.getByText("スライド資料", { exact: false });
  if (await isVisibleNow(slide) && !(await studioArtifactViewerOpen(page))) return;
  await clickFirstByName(page, [/Studio/i, /スタジオ/]);
  await page.waitForTimeout(800);
}

async function studioOutputCount(page: Page): Promise<number> {
  return page.getByText(STUDIO_RELATIVE_TIME).count().catch(() => 0);
}

async function clickStudioShowMore(page: Page): Promise<void> {
  const buttons = page.getByRole("button", { name: /もっと見る|Show more|See more/i });
  const n = Math.min(await buttons.count().catch(() => 0), 6);
  for (let i = 0; i < n; i++) {
    const btn = buttons.nth(i);
    if (!(await isVisibleNow(btn))) continue;
    const box = await btn.boundingBox().catch(() => null);
    if (!box || box.x < 720) continue;
    await btn.click({ timeout: 3_000 }).catch(() => undefined);
    await page.waitForTimeout(350);
  }
}

async function revealStudioOutputs(page: Page): Promise<void> {
  await dismissSourceDeleteMenu(page);
  await page.getByText(/^Studio$/).first().scrollIntoViewIfNeeded().catch(() => undefined);
  await page
    .evaluate(`(() => {
      const nodes = Array.from(document.querySelectorAll("h2, h3, div, span"));
      const header = nodes.find((el) => ((el.innerText || "").trim() === "Studio");
      let p = header;
      for (let i = 0; i < 10 && p; i++) {
        if (p.scrollHeight > p.clientHeight + 80) {
          p.scrollTop = p.scrollHeight;
          return true;
        }
        p = p.parentElement;
      }
      return false;
    })()`)
    .catch(() => false);
  await clickStudioShowMore(page);
  const duration = page.getByText(/\b\d{1,2}:\d{2}\s*·\s*解説/).first();
  if (await duration.isVisible({ timeout: 0 }).catch(() => false)) {
    await duration.scrollIntoViewIfNeeded().catch(() => undefined);
  }
  await page.waitForTimeout(200);
}

async function waitUntilStudioOutputsReady(page: Page, timeoutMs = 45_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (page.isClosed()) return false;
    await dismissStudioViewer(page);
    await revealStudioOutputs(page);
    const t = await notebookBody(page).catch(() => "");
    if (!(await studioArtifactViewerOpen(page)) && !studioOutputScanIncomplete(t)) return true;
    await page.waitForTimeout(500).catch(() => undefined);
  }
  warn("Studio 出力カードがまだ出ていません");
  return false;
}

async function logStudioCardSummaries(page: Page): Promise<void> {
  await revealStudioOutputs(page);
  const rows = await studioCardTexts(page);
  const scan = scanStudioVideoOutputs([...rows, await notebookBody(page)]);
  log(`Studio 出力カード: ${rows.map((t) => t.replace(/\s+/g, " ").trim().slice(0, 80)).join(" || ") || "(なし)"}`);
  log(`Studio ${formatVideoScan(scan)}`);
}

async function studioHasSlideDeckOutput(page: Page): Promise<boolean> {
  await dismissStudioViewer(page);
  await expandNotebookPanels(page);
  await dismissStudioCustomize(page);
  if (await studioArtifactViewerOpen(page)) {
    warn("Studio 成果物ビューアが開いたままのため、スライド出力判定を保留します");
    return false;
  }
  await revealStudioOutputs(page);
  if (await hasReadyStudioArtifact(page, "slides")) return true;
  await page.waitForTimeout(400);
  const body = await notebookBody(page);
  const studioAt = body.search(/Studio/);
  const snippet = body.replace(/\s+/g, " ").slice(Math.max(0, studioAt), Math.max(0, studioAt) + 500);
  log(`Studio付近: ${snippet.slice(0, 400)}`);
  if (/Illuminated Horizons/.test(body)) {
    log("本文に既存スライド（Illuminated Horizons）があります");
    return true;
  }
  if (await hasReadyStudioArtifact(page, "slides")) return true;
  if (hasSlideDeckInStudioText(body)) return true;
  if (
    isSlideReadyNotificationText(body) &&
    (await hasStudioArtifact(page, "slides")) &&
    !(await hasBusyStudioArtifact(page, "slides"))
  ) {
    log("スライド完了通知と Studio スライドカードを確認しました");
    return true;
  }
  const stamps = page.getByText(STUDIO_RELATIVE_TIME);
  const n = await stamps.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const card = stamps.nth(i).locator("xpath=ancestor::*[.//button][1]");
    const text = await card.innerText({ timeout: 2_000 }).catch(() => "");
    if (isSlideDeckCardText(text)) return true;
  }
  return false;
}

async function openStudioCardMatching(page: Page, kind: StudioArtifactKind): Promise<boolean> {
  await returnToStudioList(page);
  const opened = await openStudioArtifact(page, kind);
  if (opened) await page.waitForTimeout(1500);
  return opened;
}

async function waitForStudioOutputs(page: Page, timeoutMs = 10_000): Promise<number> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await expandNotebookPanels(page);
    const n = await studioOutputCount(page);
    if (n > 0) return n;
    await page.waitForTimeout(500);
  }
  return 0;
}

async function openLatestStudioOutput(page: Page): Promise<boolean> {
  const time = page.getByText(STUDIO_RELATIVE_TIME);
  if (!(await time.first().isVisible({ timeout: 0 }).catch(() => false))) return false;
  await time.first().click({ timeout: 8_000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
  return true;
}

async function logVisibleButtonNames(page: Page): Promise<void> {
  try {
    const names = (await page.evaluate(`(() => {
      const out = [];
      const walk = (root) => {
        for (const el of root.querySelectorAll("button, [role='button']")) {
          const t = ((el.innerText || el.getAttribute("aria-label") || "")).replace(/\\s+/g, " ").trim();
          if (t) out.push(t.slice(0, 80));
        }
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      walk(document);
      return out.slice(0, 80);
    })()`)) as string[];
    log(`見えるボタン: ${names.join(" | ") || "(なし)"}`);
  } catch (e) {
    warn(`ボタン一覧を取れません: ${e instanceof Error ? e.message : e}`);
  }
}

async function clickFailedStudioRetry(page: Page): Promise<boolean> {
  const retry = page.getByRole("button", { name: /再試行|Retry/i });
  if (await retry.first().isVisible({ timeout: 0 }).catch(() => false)) {
    log("Studio: 失敗した生成の再試行をクリックします");
    await retry.first().click({ timeout: 8_000 });
    await page.waitForTimeout(1000);
    return true;
  }
  return clickFirstByName(page, [/^再試行$/, /^Retry$/i], { timeoutMs: 3_000 });
}

function textLooksLikeStudioFailure(t: string): boolean {
  return /再試行/.test(t) && /削除/.test(t);
}

/** 生成ボタンを押してから UI に sync が出るまでの猶予。ここを過ぎても出力が無ければやり直し。 */

function generationStartIsRecent(state: PaperState): boolean {
  const t = Date.parse(state.generationStartedAt || "");
  if (!Number.isFinite(t) || t <= 0) return false;
  const age = Date.now() - t;
  return age >= 0 && age < GENERATION_START_GRACE_MS;
}

async function studioHasCardMatching(page: Page, kind: StudioArtifactKind): Promise<boolean> {
  await dismissStudioViewer(page);
  await expandNotebookPanels(page);
  return hasStudioArtifact(page, kind);
}

async function studioHasReadyCardMatching(page: Page, kind: StudioArtifactKind): Promise<boolean> {
  await dismissStudioViewer(page);
  await expandNotebookPanels(page);
  return hasReadyStudioArtifact(page, kind);
}

async function clickStudioGenerate(page: Page): Promise<boolean> {
  const skipLater = /後で|later|スケジュール|Generate later/i;
  const preferNow = /今すぐ|Generate now/i;

  const nowHit = await clickFirstByName(
    page,
    [/今すぐ生成/, /Generate now/i, /^今すぐ$/],
    { timeoutMs: 3_000 },
  );
  if (nowHit) return true;

  const overlay = page.locator("[role='dialog'], .cdk-overlay-pane, [aria-modal='true']");
  const overlayOpen = await overlay.first().isVisible().catch(() => false);
  if (!overlayOpen) {
    const customizeBtns = page.getByRole("button", { name: /カスタマイズ|Customize/i });
    const n = Math.min(await customizeBtns.count().catch(() => 0), 12);
    for (let i = 0; i < n; i++) {
      const btn = customizeBtns.nth(i);
      if (!(await isVisibleNow(btn))) continue;
      const text = `${await innerTextNow(btn, 0)} ${await attrNow(btn, "aria-label")}`;
      if (isChatCustomizeLabel(text)) continue;
      log("Studio: カスタマイズを開いてから生成します");
      await btn.click({ timeout: 3_000 }).catch(() => undefined);
      await page.waitForTimeout(800);
      break;
    }
  }

  const dialog = page.getByRole("dialog").or(page.locator(".cdk-overlay-pane"));
  if (await dialog.first().isVisible().catch(() => false)) {
    await dialog
      .first()
      .evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      })
      .catch(() => undefined);
  }
  await page.keyboard.press("End").catch(() => undefined);
  await page.waitForTimeout(400);
  await checkStudioQuota(page);

  const roots = [
    ...(await dialog.first().isVisible().catch(() => false) ? [dialog.first()] : []),
    page.locator("body"),
  ];
  const candidates: { btn: ReturnType<Page["locator"]>; now: boolean }[] = [];
  for (const root of roots) {
    const btns = root.getByRole("button").filter({ hasText: /生成|Generate/i });
    const n = await btns.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const b = btns.nth(i);
      const text = `${(await b.innerText({ timeout: 0 }).catch(() => "")).replace(/\s+/g, " ")} ${
        await attrNow(b, "aria-label")
      }`;
      if (!isStudioGenerateLabel(text) && skipLater.test(text)) continue;
      if (/ノートブックを作成/.test(text) || skipLater.test(text) || isChatCustomizeLabel(text)) continue;
      if (!/生成|Generate|作成/i.test(text)) continue;
      candidates.push({ btn: b, now: preferNow.test(text) });
    }
  }
  candidates.sort((a, b) => Number(b.now) - Number(a.now));
  for (const { btn } of candidates) {
    if (!(await btn.isVisible().catch(() => false))) {
      await btn.scrollIntoViewIfNeeded().catch(() => undefined);
    }
    if (!(await btn.isEnabled().catch(() => false))) continue;
    const text = `${await innerTextNow(btn, 0)} ${await attrNow(btn, "aria-label")}`;
    if (isChatCustomizeLabel(text) || /ノートブックを作成/.test(text)) continue;
    await btn.click({ timeout: 5_000, force: true }).catch(() => undefined);
    return true;
  }
  return clickFirstByName(
    page,
    [/^生成$/, /^作成$/, /今すぐ生成/, /Generate now/i, /動画を生成/, /スライド.*生成/],
    { timeoutMs: 4_000 },
  );
}

async function clickStudioTile(page: Page, labels: (string | RegExp)[]): Promise<boolean> {
  await openStudio(page);
  await page.getByText(/^Studio$/).first().scrollIntoViewIfNeeded().catch(() => undefined);
  if (await clickFirstByName(page, labels, { timeoutMs: 4_000 })) {
    log(`Studio: タイルをクリックしました（${String(labels[0])}）`);
    return true;
  }
  for (const label of labels) {
    const re = typeof label === "string" ? new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : label;
    const tiles = page.locator("button, [role='button'], a").filter({ hasText: re });
    const n = Math.min(await tiles.count().catch(() => 0), 20);
    for (let i = n - 1; i >= 0; i--) {
      const t = tiles.nth(i);
      if (!(await t.isVisible({ timeout: 0 }).catch(() => false))) continue;
      await t.scrollIntoViewIfNeeded().catch(() => undefined);
      await t.click({ force: true, timeout: 5_000 });
      log(`Studio: テキスト一致でタイルをクリックしました（${String(label)}）`);
      return true;
    }
    const texts = page.getByText(re);
    const m = Math.min(await texts.count().catch(() => 0), 20);
    for (let i = 0; i < m; i++) {
      const el = texts.nth(i);
      if (!(await el.isVisible({ timeout: 0 }).catch(() => false))) continue;
      await el.scrollIntoViewIfNeeded().catch(() => undefined);
      await el.click({ force: true, timeout: 5_000 }).catch(() => undefined);
      log(`Studio: 見出しをクリックしました（${String(label)}）`);
      return true;
    }
  }
  return false;
}

const VIDEO_CUSTOMIZE_TITLE = /^(動画解説をカスタマイズ|Customize (?:video|Video Overview))$/i;

async function videoFormatSelected(el: Locator, timeout = 3_000): Promise<boolean> {
  // Material radio labels and native inputs are on separate branches of the tile.
  return el.evaluate(node => {
    const tile = node.closest("mat-radio-button, label");
    const radio = node instanceof HTMLInputElement && node.type === "radio"
      ? node : tile?.querySelector("input[type='radio']");
    // Native state is authoritative, even when a wrapper has stale ARIA/classes.
    if (radio instanceof HTMLInputElement) return radio.checked;
    const control = node.closest("[aria-checked], [aria-selected], [aria-pressed]");
    if (!control) return false;
    return ["aria-checked", "aria-selected", "aria-pressed"].some(attr => control.getAttribute(attr) === "true");
  }, undefined, { timeout }).catch(() => false);
}

/** Fail closed: clicking alone is not proof that the format is selected. */
export async function selectExplainerVideoFormat(page: Page, timeoutMs = 20_000): Promise<void> {
  // Do not race this operation against a timer: Playwright actions must settle before
  // cleanup and before a caller can start another operation on the same page.
  const deadline = performance.now() + timeoutMs;
  const remaining = () => {
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw new Error("動画形式の選択がタイムアウトしました");
    return ms;
  };
  let root: Locator | null = null;
  try {
    remaining();
    root = await studioCustomizeRoot(page, true);
    remaining();
    if (!root) throw new Error("動画形式: カスタマイズを開けないため生成を中止します（再試行可能）");
    const formatGroups = root.getByRole("radiogroup", { name: /^(形式|Format)$/i }).or(
      root.locator('[role="radiogroup"][aria-labelledby~="templateFormat-label"]'),
    );
    // When radio groups exist, never fall back to visual-style controls.
    const scope = await root.getByRole("radiogroup").count() ? formatGroups : root;
    const groups = [scope.getByRole("radio"), scope.getByRole("tab"), scope.getByRole("button"),
      scope.getByRole("option"), scope.getByText(/^(説明動画|説明|解説|解説動画|Explainer)$/i)];
    for (const group of groups) {
      remaining();
      const n = Math.min(await group.count().catch(() => 0), 40);
      for (let i = 0; i < n; i++) {
        remaining();
        const el = group.nth(i);
        if (!(await isVisibleNow(el))) continue;
        // A disappearing candidate must not leave an unlimited (timeout: 0) read.
        const text = await el.evaluate(node => `${(node as HTMLElement).innerText ?? node.textContent ?? ""} ${node.getAttribute("aria-label") ?? ""}`,
          undefined, { timeout: remaining() }).catch(() => "");
        remaining();
        if (/短め|ショート|Short\b|Brief|シネマティック|Cinematic/i.test(text)) continue;
        if (!/説明動画|Explainer|解説動画/i.test(text) && !/(?:^|\s)(説明|解説)(?:\s|$)/.test(text)) continue;
        const selected = await videoFormatSelected(el, remaining());
        remaining();
        if (!selected) await el.click({ timeout: Math.min(5_000, remaining()) });
        for (let attempt = 0; attempt < 10; attempt++) {
          const confirmed = await videoFormatSelected(el, remaining());
          remaining();
          if (confirmed) {
            log("動画形式: 説明動画の選択状態を確認しました");
            return;
          }
          await page.waitForTimeout(Math.min(100, remaining()));
        }
      }
    }
    throw new Error("動画形式: 解説を選べない・選択状態を確認できないため生成を中止します（再試行可能）");
  } catch (error) {
    // Cleanup is a separate, awaited phase (at most one bounded close action).
    // Never leave a background close that could dismiss the next operation's UI.
    if (root && await isVisibleNow(root)) {
      const close = root.getByRole("button", { name: /閉じる|Close|^×$|^✕$/i }).first();
      if (await isVisibleNow(close)) await close.click({ timeout: 1_000 }).catch(() => undefined);
      else await page.keyboard.press("Escape").catch(() => undefined);
    }
    throw error;
  }
}

/** The current UI opens customization by clicking the tile itself. */
export async function openVideoCustomize(page: Page): Promise<boolean> {
  await openStudio(page);
  const tiles = page.getByRole("button", { name: /^(動画解説|Video overview|ビデオ概要)$/i });
  const n = Math.min(await tiles.count(), 20);
  for (let i = 0; i < n; i++) {
    const tile = tiles.nth(i);
    if (!(await isVisibleNow(tile))) continue;
    const before = (await studioArtifactCards(page)).filter(card => card.kind === "video").length;
    await tile.click({ timeout: 5_000 });
    for (let attempt = 0; attempt < 24; attempt++) {
      if (await studioCustomizeRoot(page, true)) return true;
      await page.waitForTimeout(250);
    }
    const after = (await studioArtifactCards(page)).filter(card => card.kind === "video").length;
    if (after > before || isVideoGenerationInProgress(await notebookBody(page))) {
      const message = "動画カスタマイズ未確認のまま生成開始を検出: この開始操作を中止し、形式確認済みの解説動画だけを収集します";
      warn(message);
      await dismissStudioCustomize(page);
      // tryKickoffStudio persists this message and applies the existing bounded retry/cooldown.
      throw new Error(message);
    }
    await dismissStudioCustomize(page);
    await logVideoCustomizeDiagnostics(page);
    return false; // Never click a second tile after an unconfirmed action.
  }
  await logVideoCustomizeDiagnostics(page);
  return false;
}

/** Restrict diagnostics to tile controls; omit unknown strings, URLs and user content. */
export async function logVideoCustomizeDiagnostics(page: Page): Promise<void> {
  const info = await page.locator("button, [role='button'], a")
    .filter({ hasText: /動画解説|Video overview|ビデオ概要/i }).evaluateAll(tiles => {
      const safe = (value: string | null) => (value ?? "").match(/動画解説|Video overview|ビデオ概要|カスタマイズ|Customize|編集|Edit|edit_square|tune|videocam/gi)?.join(" ").slice(0, 80) ?? "";
      return tiles.slice(0, 3).map(tile => Array.from((tile.parentElement ?? tile).querySelectorAll("button, [role], mat-icon, a"))
        .slice(0, 16).map(el => ({ tag: el.tagName.slice(0, 30),
          role: ["button", "img", "link"].includes(el.getAttribute("role") ?? "") ? el.getAttribute("role") : "",
          ariaLabel: safe(el.getAttribute("aria-label")), text: safe(el.textContent) })));
    }).catch(() => []);
  warn(`動画カスタマイズ: タイル周辺の要素（許可した UI 語のみ） ${JSON.stringify(info).slice(0, 2500)}`);
}

async function studioCustomizeRoot(page: Page, videoOnly = false): Promise<Locator | null> {
  const title = page.getByText(VIDEO_CUSTOMIZE_TITLE);
  const videoRoots = [
    page.locator("[role='dialog'], [aria-modal='true'], .cdk-overlay-pane").filter({ has: title }),
    // Role-less modal: take the nearest heading ancestor containing its generation action.
    title.locator("xpath=ancestor::*[not(self::body) and not(self::html) and .//button[normalize-space(.)='生成' or normalize-space(.)='Generate' or normalize-space(.)='今すぐ生成' or normalize-space(.)='Generate now' or normalize-space(.)='後で生成' or normalize-space(.)='Generate later']][1]"),
  ];
  const groups = videoOnly ? videoRoots : [...videoRoots, page.getByRole("dialog"), page.locator(".cdk-overlay-pane")];
  for (const group of groups) {
    for (let i = 0; i < Math.min(await group.count(), 20); i++) {
      const root = group.nth(i);
      if (await isVisibleNow(root)) return root;
    }
  }
  return null;
}

async function checkStudioQuota(page: Page): Promise<void> {
  const root = await studioCustomizeRoot(page) ?? page;
  const later = await root.getByRole("button", { name: /^(後で生成|Generate later)$/i }).all();
  for (const button of later) {
    if (!(await isVisibleNow(button))) continue;
    const generate = await root.getByRole("button", {
      name: /^(生成|作成|今すぐ(?:生成|作成)?|Generate(?: now)?|動画を生成|スライド.*生成)$/i,
    }).all();
    for (const action of generate) {
      if (await isVisibleNow(action) && await action.isEnabled({ timeout: 500 }).catch(() => false)) return;
    }
    throw new StudioQuotaReachedError();
  }
}

async function clickExplainerGenerate(page: Page): Promise<boolean> {
  const root = await studioCustomizeRoot(page, true);
  if (!root) return false;
  // Recheck after scanning existing outputs, immediately before generation.
  await selectExplainerVideoFormat(page);
  // Scope to the confirmed customization; never use the page-wide fallback or Generate later.
  const button = root.getByRole("button", { name: /^(生成|今すぐ生成|Generate|Generate now)$/i }).first();
  if (!(await isVisibleNow(button)) || !(await button.isEnabled())) return false;
  await button.click({ timeout: 5_000 });
  return true;
}

async function openStudioCustomizeIfNeeded(page: Page): Promise<Locator | null> {
  const open = await studioCustomizeRoot(page);
  if (open) return open;
  const customizeBtns = page.getByRole("button", { name: /カスタマイズ|Customize/i });
  const n = Math.min(await customizeBtns.count().catch(() => 0), 12);
  for (let i = 0; i < n; i++) {
    const btn = customizeBtns.nth(i);
    if (!(await isVisibleNow(btn))) continue;
    const text = `${await innerTextNow(btn, 0)} ${await attrNow(btn, "aria-label")}`;
    if (isChatCustomizeLabel(text)) continue;
    log("Studio: カスタマイズを開いて形式を選びます");
    await btn.click({ timeout: 3_000 }).catch(() => undefined);
    await page.waitForTimeout(800);
    break;
  }
  return studioCustomizeRoot(page);
}

async function selectPresenterSlideFormat(page: Page): Promise<void> {
  log("スライド形式: プレゼンターのスライドを探します");
  const root = await openStudioCustomizeIfNeeded(page);
  if (!root) {
    warn("スライド形式: カスタマイズダイアログが無いので形式選択を飛ばします");
    return;
  }
  const groups = [
    root.getByText(/プレゼンターのスライド|Presenter Slides|Presenter'?s slides/i),
    root.getByRole("radio"),
    root.getByRole("tab"),
    root.getByRole("button"),
    root.locator("[role='option']"),
  ];
  for (const group of groups) {
    const n = Math.min(await group.count().catch(() => 0), 40);
    for (let i = 0; i < n; i++) {
      const el = group.nth(i);
      if (!(await isVisibleNow(el))) continue;
      const text = `${await innerTextNow(el, 0)} ${await attrNow(el, "aria-label")}`
        .replace(/\s+/g, " ")
        .trim();
      if (!isPresenterSlideFormatText(text)) continue;
      await el.click({ timeout: 5_000 });
      log(`スライド形式: プレゼンターのスライドを選びました（${text.slice(0, 40)}）`);
      await page.waitForTimeout(500);
      return;
    }
  }
  const clicked = await clickFirstByName(
    page,
    [/プレゼンターのスライド/, /Presenter Slides/i, /Presenter'?s slides/i],
    { timeoutMs: 4_000 },
  );
  if (clicked) log("スライド形式: プレゼンターのスライドをクリックしました");
  else warn("プレゼンターのスライドが見つかりません。詳細なスライドのまま生成する可能性があります");
}

async function generateStudioItem(
  page: Page,
  labels: (string | RegExp)[],
  timeoutMs: number,
  opts: { explainerVideo?: boolean; stage?: StageId; kickoff?: boolean; kickoffConfirmMs?: number } = {},
): Promise<"complete" | "started"> {
  await returnToStudioList(page);
  await dismissStudioCustomize(page);
  await dismissNotebookLmPopups(page);
  await openSourcesPanel(page);
  const body = await notebookBody(page);
  if (!textHasReadySources(body) || textHasZeroSources(body) || textHasEmptySourceList(body)) {
    throw new Error("ソースが 0 件のため Studio 生成を開始できません");
  }
  log(`Studio: ${String(labels[0])} を開きます`);
  const hit = opts.explainerVideo ? await openVideoCustomize(page) : await clickStudioTile(page, labels);
  if (!hit) {
    await checkStudioQuota(page);
    await logVisibleButtonNames(page);
    throw new Error(`Studio 項目が見つかりません: ${labels[0]}`);
  }
  await dismissSourceDeleteMenu(page);

  let customize = opts.explainerVideo || await waitForAnyVisible(
    page,
    [
      page.getByRole("dialog"),
      page.locator(".cdk-overlay-pane"),
      page.getByRole("button", { name: /^生成$/ }),
      page.getByRole("button", { name: /^作成$/ }),
    ],
    6_000,
  );
  if (!customize) {
    const chevron = page
      .locator("button, [role='button']")
      .filter({ hasText: labels[0] })
      .filter({ hasText: /chevron_forward|chevron_right/i });
    if (await chevron.last().isVisible({ timeout: 0 }).catch(() => false)) {
      log("Studio: タイルの chevron をクリックして生成画面を開きます");
      await chevron.last().click({ timeout: 5_000 }).catch(() => undefined);
      await page.waitForTimeout(800);
      await dismissSourceDeleteMenu(page);
      customize = await waitForAnyVisible(
        page,
        [
          page.getByRole("dialog"),
          page.locator(".cdk-overlay-pane"),
          page.getByRole("button", { name: /^生成$/ }),
          page.getByRole("button", { name: /^作成$/ }),
        ],
        6_000,
      );
    }
  }
  if (!customize) {
    warn("カスタマイズ画面 / 生成ボタンが見えません");
    await logVisibleButtonNames(page);
  }

  await checkStudioQuota(page);
  if (opts.explainerVideo) {
    await selectExplainerVideoFormat(page);
    const existing = scanStudioVideoOutputs(await studioCardTexts(page));
    log(`Studio: 生成前の ${formatVideoScan(existing)}`);
    if (!shouldKickoffVideo(existing)) {
      log("既存の解説動画があるので生成は押しません");
      await dismissStudioCustomize(page);
      await dismissStudioViewer(page);
      return "started";
    }
  }
  if (opts.stage === "nlm-slides") {
    const cards = await studioCardTexts(page, false);
    if (!shouldKickoffSlides(cards)) {
      log("既存のスライドがあるので生成は押しません");
      await dismissStudioCustomize(page);
      await dismissStudioViewer(page);
      return "started";
    }
    await withTimeout(selectPresenterSlideFormat(page), 20_000, "スライド形式の選択がタイムアウトしました").catch(
      (e) => {
        warn(e instanceof Error ? e.message : String(e));
      },
    );
  }
  const outputsBefore = await studioOutputCount(page);
  const failedCardsBefore = (await studioArtifactCards(page)).filter((c) => c.failed).length;
  log(`Studio: 生成前の出力カード ${outputsBefore} 件`);
  let generated: boolean;
  try {
    generated = opts.explainerVideo ? await clickExplainerGenerate(page) : await clickStudioGenerate(page);
  } catch (error) {
    if (opts.explainerVideo) await dismissStudioCustomize(page);
    throw error;
  }
  if (generated) log("Studio: 生成 をクリックしました");
  else {
    await checkStudioQuota(page);
    if (opts.explainerVideo) await dismissStudioCustomize(page);
    await logVisibleButtonNames(page);
    throw new Error("Studio の生成ボタンを押せませんでした（カスタマイズ画面の右下「生成」）");
  }

  if (opts.kickoff) {
    const confirmUntil = Date.now() + (opts.kickoffConfirmMs ?? 8_000);
    while (Date.now() < confirmUntil) {
      if (failedCardsBefore === 0) await clickFailedStudioRetry(page);
      const t = await notebookBody(page);
      const newOutput = (await studioOutputCount(page)) > outputsBefore;
      if (newOutput && !textLooksLikeGenerating(t)) {
        log("Studio: 生成完了とみなします（新しい出力カード）");
        await openLatestStudioOutput(page);
        if (opts.explainerVideo) {
          log("Studio: 動画の長さ表示（ダウンロード可能）を待ちます");
          if (!(await waitUntilVideoDurationVisible(page, 180_000))) {
            warn("動画の長さ表示が出ませんでした。ダウンロードを試みます");
          }
        }
        return "complete";
      }
      const failedCardsNow = (await studioArtifactCards(page)).filter((c) => c.failed).length;
      if (
        failedCardsNow > failedCardsBefore ||
        (failedCardsBefore === 0 && textLooksLikeStudioFailure(t))
      ) {
        throw new Error("Studio 生成が失敗したままです（再試行が出ています）");
      }
      await page.waitForTimeout(1_000);
    }
    await dismissStudioCustomize(page);
    await dismissStudioViewer(page);
    log(
      `Studio: ${opts.stage ?? "項目"} の生成を開始したので、待ち中に他の Studio も始めます`,
    );
    return "started";
  }

  const start = Date.now();
  let loggedWait = false;
  let firstGeneratingAt = 0;
  let lastBeat = Date.now();
  while (Date.now() - start < timeoutMs) {
    await clickFailedStudioRetry(page);
    const t = await notebookBody(page);
    const generating = textLooksLikeGenerating(t);
    if (textLooksLikeStudioFailure(t) && !generating && Date.now() - start > 45_000) {
      throw new Error("Studio 生成が失敗したままです（再試行が出ています）");
    }
    if (generating && !loggedWait) {
      log("Studio: 生成中です");
      loggedWait = true;
      firstGeneratingAt = Date.now();
    }
    if (loggedWait && Date.now() - lastBeat > 60_000) {
      log("Studio: 生成待ちを継続中");
      lastBeat = Date.now();
    }
    if (/失敗|couldn't generate/i.test(t) && /生成|Generate/i.test(t)) {
      warn("生成エラーらしき文言があります。継続して待ちます。");
    }
    const newOutput = (await studioOutputCount(page)) > outputsBefore;
    if (newOutput && !generating && Date.now() - start > 10_000) {
      log("Studio: 生成完了とみなします（新しい出力カード）");
      await openLatestStudioOutput(page);
      if (opts.explainerVideo) {
        log("Studio: 動画の長さ表示（ダウンロード可能）を待ちます");
        if (!(await waitUntilVideoDurationVisible(page, 180_000))) {
          warn("動画の長さ表示が出ませんでした。ダウンロードを試みます");
        }
      }
      return "complete";
    }
    if (!loggedWait && !newOutput && Date.now() - start > STUDIO_START_STALL_MS) {
      await logVisibleButtonNames(page);
      throw new Error(
        "Studio 生成が始まっていません（生成待ちではなく操作失敗）。すぐやり直します",
      );
    }
    if (
      opts.stage &&
      loggedWait &&
      Date.now() - firstGeneratingAt >= YIELD_AFTER_GENERATING_MS
    ) {
      log(`Studio: 生成は継続中。Chrome を他の論文へ明け渡します（${opts.stage}）`);
      throw new GenerationWaitingError(opts.stage);
    }
    await page.waitForTimeout(2000);
  }
  throw new Error("Studio 生成がタイムアウトしました");
}

async function openMenuOnCard(page: Page, anchor: ReturnType<Page["getByText"]>): Promise<boolean> {
  const card = anchor.locator("xpath=ancestor::*[.//button][1]");
  const inCard = card.getByRole("button", {
    name: /more_vert|more_horiz|その他の操作|その他|More options|More actions|メニュー/i,
  });
  if (await inCard.first().isVisible({ timeout: 0 }).catch(() => false)) {
    await inCard.first().click({ timeout: 5_000 });
    await page.waitForTimeout(500);
    return true;
  }
  const buttons = card.getByRole("button");
  const n = await buttons.count().catch(() => 0);
  if (n > 0) {
    await buttons.nth(n - 1).click({ timeout: 5_000 }).catch(() => undefined);
    await page.waitForTimeout(500);
    return true;
  }
  await anchor.click({ timeout: 5_000 }).catch(() => undefined);
  await page.waitForTimeout(800);
  return true;
}

async function openStudioOutputMenu(page: Page): Promise<boolean> {
  await expandNotebookPanels(page);
  const stamp = page.getByText(STUDIO_RELATIVE_TIME).first();
  if (!(await stamp.isVisible({ timeout: 0 }).catch(() => false))) return false;
  return openMenuOnCard(page, stamp);
}

async function studioHasVideoOutput(page: Page): Promise<boolean> {
  await expandNotebookPanels(page);
  return page.getByText(/\b\d{1,2}:\d{2}\b/).first().isVisible({ timeout: 0 }).catch(() => false);
}

async function studioCardTexts(page: Page, includeBody = true): Promise<string[]> {
  await dismissStudioViewer(page);
  await expandNotebookPanels(page);
  if (await studioArtifactViewerOpen(page)) return [];
  const rows: string[] = [];
  const add = (text: string) => {
    const t = text.replace(/\s+/g, " ").trim();
    if (t && !rows.includes(t)) rows.push(t);
  };
  const cards = await studioArtifactCards(page);
  for (const card of cards) {
    if (card.kind !== "other") add(card.text);
  }
  const stamps = page.getByText(STUDIO_RELATIVE_TIME);
  const n = Math.min(await stamps.count().catch(() => 0), 16);
  for (let i = 0; i < n; i++) {
    const card = stamps.nth(i).locator("xpath=ancestor::*[.//button][1]");
    add(await card.innerText({ timeout: 2_000 }).catch(() => ""));
  }
  const durations = page.getByText(/\b\d{1,2}:\d{2}\s*·\s*(解説|Explainer|説明|短め|ショート|Short|Brief)/i);
  const d = Math.min(await durations.count().catch(() => 0), 8);
  for (let i = 0; i < d; i++) {
    const card = durations.nth(i).locator("xpath=ancestor::*[.//button][1]");
    add(await card.innerText({ timeout: 2_000 }).catch(() => ""));
    add(await durations.nth(i).innerText({ timeout: 1_000 }).catch(() => ""));
  }
  if (includeBody) {
    const body = await notebookBody(page);
    // Bypass add's whitespace normalization to preserve panel boundaries for the fallback.
    if (!isStudioArtifactViewerText(body) && body.trim()) rows.push(body);
  }
  return rows;
}

async function scanPageVideoOutputs(page: Page): Promise<VideoKickoffScan> {
  await revealStudioOutputs(page);
  return scanStudioVideoOutputs(await studioCardTexts(page));
}

async function peekStudioVideoOutputs(page: Page): Promise<VideoKickoffScan> {
  return scanPageVideoOutputs(page);
}

async function studioHasExplainerVideoOutput(page: Page, state?: PaperState): Promise<boolean> {
  const scan = await scanPageVideoOutputs(page);
  const adopt = shouldAdoptStudioVideoForState(scan, state);
  if (adopt) return true;
  if (scan.shortCount > 0) log(`短めの動画は採用しません（${formatVideoScan(scan)}）`);
  return false;
}

async function openStudioVideoMenu(page: Page): Promise<boolean> {
  await expandNotebookPanels(page);
  const duration = page.getByText(/\b\d{1,2}:\d{2}\b/).first();
  if (await duration.isVisible().catch(() => false)) {
    return openMenuOnCard(page, duration);
  }
  return openStudioOutputMenu(page);
}

const LIST_ARTIFACTS_IN_PAGE = String.raw`async () => {
  const wiz = window.WIZ_global_data || {};
  const at = wiz.SNlM0e || "";
  const parts = location.pathname.split("/").filter(Boolean);
  const notebookId = parts[parts.length - 1] || "";
  const params = JSON.stringify([
    [2],
    notebookId,
    'NOT artifact.status = "ARTIFACT_STATUS_SUGGESTED"',
  ]);
  const freq = JSON.stringify([[["gArtLc", params, null, "generic"]]]);
  const body = new URLSearchParams({ "f.req": freq });
  if (at) body.set("at", at);
  const res = await fetch(
    "/_/LabsTailwindUi/data/batchexecute?rpcids=gArtLc&source-path=" + encodeURIComponent(location.pathname),
    {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        "x-same-domain": "1",
      },
      body: body.toString(),
    },
  );
  const text = await res.text();
  const urls = [];
  const add = function (s) {
    const u = String(s).replace(/\\u003d/g, "=").replace(/\\u0026/g, "&").replace(/\\\//g, "/");
    if (/^https?:\/\//.test(u) && urls.indexOf(u) < 0) urls.push(u);
  };
  const walk = function (v, depth) {
    if (depth > 12) return;
    if (typeof v === "string") {
      if (/^https?:/.test(v)) add(v);
      if (v.length > 2 && (v.charAt(0) === "[" || v.charAt(0) === "{")) {
        try { walk(JSON.parse(v), depth + 1); } catch (e) {}
      }
      return;
    }
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) walk(v[i], depth + 1);
      return;
    }
    if (v && typeof v === "object") {
      const keys = Object.keys(v);
      for (let i = 0; i < keys.length; i++) walk(v[keys[i]], depth + 1);
    }
  };
  const stripped = text.replace(/^\)\]\}'\s*/, "");
  const lines = stripped.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.charAt(0) !== "[") continue;
    try { walk(JSON.parse(t), 0); } catch (e) {}
  }
  const re = /https?:\\?\/\\?\/[^\s"\\]+/g;
  let m;
  while ((m = re.exec(text))) add(m[0]);
  return { status: res.status, at: Boolean(at), notebookId: notebookId, urls: urls, preview: text.slice(0, 240), raw: text.slice(0, 80_000) };
}`;

async function fetchSlidePdfViaRpc(page: Page, destPath: string): Promise<boolean> {
  const payload = (await page.evaluate(`(${LIST_ARTIFACTS_IN_PAGE})()`).catch((e) => {
    warn(`LIST_ARTIFACTS 失敗: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
    return null;
  })) as {
    status: number;
    at: boolean;
    notebookId: string;
    urls: string[];
    preview: string;
  } | null;
  if (!payload) {
    warn("LIST_ARTIFACTS の応答が空です");
    return false;
  }
  log(
    `LIST_ARTIFACTS status=${payload.status} urls=${payload.urls.length} notebook=${payload.notebookId} at=${payload.at}`,
  );
  const hosts = [
    ...new Set(
      payload.urls.map((u) => {
        try {
          return new URL(u).host;
        } catch {
          return u.slice(0, 40);
        }
      }),
    ),
  ];
  log(`LIST_ARTIFACTS hosts: ${hosts.join(" | ")}`);
  const pdfNamed = payload.urls.filter((u) => /\.pdf(\?|$)/i.test(u) || /\/export|\/download/i.test(u));
  const notThumbs = payload.urls.filter((u) => !/lh3\.googleusercontent\.com/i.test(u));
  const candidates = (pdfNamed.length ? pdfNamed : notThumbs.length ? notThumbs : payload.urls).slice(0, 20);
  log(
    `LIST_ARTIFACTS pdfNamed=${pdfNamed.length} notThumbs=${notThumbs.length} try=${candidates.length}`,
  );
  for (const src of candidates) {
    log(`スライド RPC URL: ${src.slice(0, 120)}`);
    if (await fetchUrlToPdf(page, src, destPath) && (await acceptIfRealSlidePdf(destPath))) {
      return true;
    }
  }
  if (payload.urls.length === 0) {
    warn(`LIST_ARTIFACTS 応答先頭: ${payload.preview.replace(/\s+/g, " ")}`);
  }
  return false;
}

async function fetchUrlToPdf(page: Page, src: string, destPath: string): Promise<boolean> {
  // Embedded PDF viewers can expose inline data URLs; also permits offline fixture verification.
  if (/^data:application\/pdf;base64,/i.test(src)) {
    const b64 = src.replace(/^data:application\/pdf;base64,/i, "").trim();
    const buf = Buffer.from(b64, "base64");
    if (buf.length <= 10_000 || buf.subarray(0, 5).toString("utf8") !== "%PDF-") return false;
    writeFileSync(destPath, buf);
    log(`保存: ${destPath}（${buf.length} bytes）`);
    return true;
  }
  if (!/^https?:/i.test(src)) return false;
  try {
    const res = await page.request.get(src, {
      timeout: 60_000,
      maxRedirects: 10,
      headers: { "Accept-Encoding": "identity" },
    });
    if (!res.ok()) return false;
    const buf = Buffer.from(await res.body());
    if (buf.length <= 10_000) return false;
    const head = buf.subarray(0, 5).toString("utf8");
    if (head !== "%PDF-") {
      warn(`URL は PDF ではありません: ${src.slice(0, 64)}`);
      return false;
    }
    writeFileSync(destPath, buf);
    log(`保存: ${destPath}（${buf.length} bytes）`);
    return true;
  } catch (e) {
    warn(`スライド URL 取得に失敗: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`);
    return false;
  }
}

async function clickSlideOverflowMenu(page: Page): Promise<boolean> {
  const clicked = await page
    .evaluate(() => {
      const all = Array.from(document.querySelectorAll("button, [role='button']"));
      const cands = all.filter((el) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        if (r.width < 8 || r.height < 8 || r.bottom < 0 || r.top > window.innerHeight) return false;
        if (r.x < window.innerWidth * 0.5) return false;
        const t = `${(el as HTMLElement).innerText || ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("data-tooltip") || ""}`;
        return /more_vert|その他の操作|その他のオプション|More options|More actions/i.test(t);
      });
      const el = cands.at(-1) as HTMLElement | undefined;
      el?.click();
      return Boolean(el);
    })
    .catch(() => false);
  if (clicked) {
    await page.waitForTimeout(700);
    log("スライド: その他メニューを開きました");
    await logVisibleButtonNames(page);
    return true;
  }
  return false;
}

async function collectSlidePdfUrls(page: Page): Promise<string[]> {
  return page
    .evaluate(() => {
      const out = new Set<string>();
      for (const el of document.querySelectorAll("iframe, embed, object, a")) {
        const node = el as HTMLIFrameElement & HTMLAnchorElement;
        for (const value of [node.src, node.href, el.getAttribute("src"), el.getAttribute("href"), el.getAttribute("data-src")]) {
          const url = (value ?? "").trim();
          if (url) out.add(url);
        }
      }
      return [...out];
    })
    .catch(() => [] as string[]);
}

async function openSlideDeck(page: Page): Promise<void> {
  await returnToStudioList(page);
  await dismissStudioCustomize(page);
  await logStudioCardSummaries(page);
  if (await openStudioCardMatching(page, "slides")) return;
  const body = await notebookBody(page);
  if (isSlideReadyNotificationText(body)) {
    const cards = (await studioArtifactCards(page)).filter((c) => c.kind === "slides" && !c.busy);
    if (cards[0]) {
      const clicked = await cards[0].target.click({ timeout: 5_000 }).then(() => true).catch(() => false);
      if (clicked) {
        await page.waitForTimeout(1500);
        return;
      }
    }
  }
  const stamps = page.getByText(STUDIO_RELATIVE_TIME);
  const n = await stamps.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const stamp = stamps.nth(i);
    const card = stamp.locator("xpath=ancestor::*[.//button][1]");
    const text = await card.innerText({ timeout: 2_000 }).catch(() => "");
    if (!isSlideDeckCardText(text) && !/Illuminated Horizons|Luminous Black Holes|Radiant Black Holes|The Luminous Void/.test(text)) continue;
    const clicked = await stamp
      .click({ timeout: 5_000 })
      .then(() => true)
      .catch(async () => card.click({ timeout: 5_000 }).then(() => true).catch(() => false));
    if (clicked) {
      await page.waitForTimeout(1500);
      return;
    }
  }
  throw new Error("生成済みのスライドカードが Studio にありません");
}

async function acceptIfRealSlidePdf(destPath: string): Promise<boolean> {
  if (!existsSync(destPath)) return false;
  const buf = readFileSync(destPath);
  if (isRealSlidePdf(buf)) {
    log(`スライド PDF 確定: ${destPath}（${buf.length} bytes）`);
    return true;
  }
  warn(`保存した PDF はスライドではありません（${buf.length} bytes）。破棄します`);
  unlinkSync(destPath);
  return false;
}

async function ensureKeeperTab(page: Page): Promise<void> {
  const ctx = page.context();
  if (ctx.pages().filter((p) => !p.isClosed()).length >= 2) return;
  const keeper = await ctx.newPage();
  await keeper.goto("about:blank").catch(() => undefined);
  await page.bringToFront().catch(() => undefined);
}

async function downloadStudioSlidePdf(page: Page, destPath: string): Promise<void> {
  await withTimeout(
    (async () => {
      await ensureKeeperTab(page);
      await openSlideDeck(page);
      if (await fetchSlidePdfViaRpc(page, destPath)) return;
      const embeds = await collectSlidePdfUrls(page);
      log(`スライド埋め込み ${embeds.length} 件`);
      for (const src of embeds) {
        if (!/pdf|googleusercontent|presentation|slides|drive\.google|^data:application\/pdf/i.test(src)) continue;
        if (await fetchUrlToPdf(page, src, destPath) && (await acceptIfRealSlidePdf(destPath))) {
          return;
        }
      }
      throw new Error(
        "スライド PDF URL を LIST_ARTIFACTS から取れませんでした（Chrome の PDF ダウンロードはタブを落とすので使いません）",
      );
    })(),
    150_000,
    "スライド保存が 150 秒を超えました",
  );
}

async function waitUntilVideoDurationVisible(page: Page, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (page.isClosed()) return false;
    if (await studioHasVideoOutput(page)) return true;
    await page.waitForTimeout(2000).catch(() => undefined);
  }
  return false;
}

const VIDEO_DOWNLOAD_NAMES = [
  /^download$/i,
  /^ダウンロード$/,
  /動画をダウンロード/,
  /Download video/i,
  /Download MP4/i,
  /MP4 をダウンロード/,
];

async function sourceDeleteMenuOpen(page: Page): Promise<boolean> {
  return page.getByText("ソースを削除").first().isVisible({ timeout: 0 }).catch(() => false);
}

async function dismissSourceDeleteMenu(page: Page): Promise<boolean> {
  if (!(await sourceDeleteMenuOpen(page))) return false;
  warn("ソースのメニューを開いてしまったので閉じます（動画のダウンロードではありません）");
  await page.keyboard.press("Escape").catch(() => undefined);
  await page.waitForTimeout(150);
  if (await sourceDeleteMenuOpen(page)) {
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.getByRole("heading").first().click({ timeout: 2_000 }).catch(() => undefined);
    await page.waitForTimeout(150);
  }
  return true;
}

async function clickVideoHeaderDownload(page: Page): Promise<boolean> {
  const names = [
    /^download$/i,
    /^file_download$/,
    /^ダウンロード$/,
    /動画をダウンロード/,
    /Download video/i,
  ];
  for (const name of names) {
    const btn = page.getByRole("button", { name });
    if (await btn.first().isVisible({ timeout: 0 }).catch(() => false)) {
      await btn.first().click({ timeout: 5_000 });
      log("Studio: 動画プレーヤーのダウンロードをクリックしました");
      await page.waitForTimeout(400);
      return true;
    }
  }
  return false;
}

/** Scope collection to an explicitly labelled explainer card. */
export async function clickExplainerCardOverflow(page: Page): Promise<boolean> {
  const cards = await studioArtifactCards(page);
  for (const card of cards) {
    if (card.kind !== "video" || card.busy || !isAdoptableExplainerVideoText(card.text)) continue;
    const buttons = card.row.getByRole("button", { name: /more_vert|more_horiz|その他|More options|More actions/i });
    if (!(await isVisibleNow(buttons.first()))) continue;
    await buttons.first().click({ timeout: 5_000 });
    await page.waitForTimeout(500);
    return !(await dismissSourceDeleteMenu(page));
  }
  return false;
}

async function clickLabeledControl(
  page: Page,
  kind: "download" | "overflow",
): Promise<boolean> {
  const hit = await page
    .evaluate(
      `(() => {
      const which = ${JSON.stringify(kind)};
      const download = (t) => {
        const s = String(t).replace(/\\s+/g, " ").trim();
        if (!s) return false;
        if (/ノートブックを作成|ソースを追加|Google アプリ|ソースを削除/.test(s)) return false;
        if (/\\bdownload\\b|file_download/i.test(s) || /ダウンロード/.test(s)) return true;
        return /動画をダウンロード|Download video|Download MP4|MP4 をダウンロード/i.test(s);
      };
      const overflow = (t) => {
        const s = String(t).replace(/\\s+/g, " ").trim();
        return /more_vert|more_horiz/i.test(s) || /その他の操作|More options|More actions/i.test(s);
      };
      const pred = which === "download" ? download : overflow;
      const nearVideo = (el) => {
        const video = document.querySelector("video");
        if (!video) return false;
        const vr = video.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        if (er.width < 2 || er.height < 2) return false;
        const overlay = el.closest("[role='dialog'], .cdk-overlay-pane");
        if (overlay && overlay.contains(video)) return true;
        const pad = 80;
        return er.left < vr.right + pad && er.right > vr.left - pad && er.top < vr.bottom + pad && er.bottom > vr.top - pad;
      };
      const walk = (root) => {
        const els = Array.from(root.querySelectorAll("button, [role='button'], [role='menuitem']"));
        const ranked = which === "overflow" ? els.filter(nearVideo) : els;
        const seen = new Set();
        for (const el of ranked) {
          if (seen.has(el)) continue;
          seen.add(el);
          const t = ((el.innerText || "") + " " + (el.getAttribute("aria-label") || "")).replace(/\\s+/g, " ").trim();
          if (!pred(t)) continue;
          el.click();
          return true;
        }
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot && walk(el.shadowRoot)) return true;
        }
        return false;
      };
      return walk(document);
    })()`,
    )
    .catch(() => false);
  if (hit) {
    log(kind === "download" ? "Studio: ダウンロードをクリックしました" : "Studio: その他メニューを開きました");
    await page.waitForTimeout(400);
    if (kind === "overflow" && (await dismissSourceDeleteMenu(page))) return false;
  }
  return Boolean(hit);
}

async function clickExplainerDownloadMenuItem(page: Page): Promise<boolean> {
  const hit = String(
    await page
      .evaluate(
        `(() => {
      const label = (el) => ((el.innerText || "") + " " + (el.getAttribute("aria-label") || "")).replace(/\\s+/g, " ").trim();
      const isDl = (t) => {
        if (!t) return false;
        if (/ソースを削除|ソース名を変更|ノートブックを作成|ソースを追加/.test(t)) return false;
        if (/動画をダウンロード|Download video|Download MP4|MP4 をダウンロード|動画（MP4）/i.test(t)) return true;
        if (/^(download|file_download|ダウンロード)$/i.test(t)) return true;
        return /ダウンロード/.test(t) && t.length < 48;
      };
      const walk = (root) => {
        const els = Array.from(root.querySelectorAll("[role='menuitem'], button, [role='button']"));
        for (const el of els) {
          const t = label(el);
          if (!isDl(t)) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) continue;
          el.click();
          return t.slice(0, 80);
        }
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot) {
            const nested = walk(el.shadowRoot);
            if (nested) return nested;
          }
        }
        return "";
      };
      return walk(document);
    })()`,
      )
      .catch(() => ""),
  );
  if (hit) {
    log(`Studio: ダウンロードをクリックしました（${hit}）`);
    await page.waitForTimeout(400).catch(() => undefined);
    return true;
  }
  return false;
}

async function clickNotebookLmVideoDownload(page: Page): Promise<boolean> {
  if (!(await clickExplainerCardOverflow(page))) return false;
  if (await clickExplainerDownloadMenuItem(page)) return true;
  warn("解説カードのメニューにダウンロード項目がありません");
  return false;
}

const STUDIO_DOWNLOAD_URL = /usercontent\.google\.com\/download/i;

async function fetchStudioVideoByIntercept(
  page: Page,
  destPath: string,
  clickDownload: () => Promise<void>,
): Promise<boolean> {
  const context = page.context();
  // Chrome が落ちたあとでも使えるよう、クリックの前に取っておく
  const cookies = (await context.cookies().catch(() => [])) as BrowserCookie[];
  const userAgent = String(await page.evaluate("navigator.userAgent").catch(() => "Mozilla/5.0"));
  let captured = "";
  const handler = async (route: Route) => {
    const req = route.request();
    const u = req.url();
    const studioFile =
      STUDIO_DOWNLOAD_URL.test(u) ||
      (req.isNavigationRequest() && /googleusercontent\.com\/notebooklm\//i.test(u));
    if (!captured && studioFile) {
      captured = u;
      log(`動画ダウンロード URL を横取りしました: ${u.slice(0, 100)}`);
      await route.abort().catch(() => undefined);
      return;
    }
    const type = req.resourceType();
    if ((req.isNavigationRequest() || type === "media") && !/notebook(?:lm)?\.google\.com/i.test(u)) {
      log(`動画候補リクエスト: ${type} ${u.slice(0, 140)}`);
    }
    await route.continue().catch(() => undefined);
  };
  await context.route("**/*", handler);
  try {
    await clickDownload();
    const start = Date.now();
    while (!captured && Date.now() - start < 10_000) {
      await new Promise((r) => setTimeout(r, 200));
    }
  } finally {
    await context.unroute("**/*", handler).catch(() => undefined);
  }
  if (!captured) return false;
  try {
    // クリックの数秒後に Chrome が落ちることがあるので、ブラウザに頼らず Node から取りにいく
    const res = await fetchFollowingRedirects(captured, cookies, userAgent);
    if (!res.ok) {
      warn(`動画 URL の取得に失敗: HTTP ${res.status}`);
      return false;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length <= VIDEO_MIN_BYTES) {
      warn(`動画 URL の応答が小さすぎます: ${buf.length} bytes`);
      return false;
    }
    writeFileSync(destPath, buf);
    if (!isRealVideoFile(destPath)) {
      warn(`動画 URL の応答が MP4 ではありません（先頭 ${buf.subarray(0, 8).toString("latin1")}）`);
      try {
        unlinkSync(destPath);
      } catch {
        /* 次の取得で上書きする */
      }
      return false;
    }
    log(`保存: ${destPath}（${buf.length} bytes）`);
    return true;
  } catch (e) {
    warn(`動画 URL の取得に失敗: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`);
    return false;
  }
}

type BrowserCookie = { name: string; value: string; domain: string; path: string; secure: boolean };

function cookieHeaderFor(cookies: BrowserCookie[], target: URL): string {
  return cookies
    .filter((c) => {
      const domain = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain;
      const hostOk = target.hostname === domain || target.hostname.endsWith(`.${domain}`);
      return hostOk && target.pathname.startsWith(c.path || "/") && (!c.secure || target.protocol === "https:");
    })
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

async function fetchFollowingRedirects(src: string, cookies: BrowserCookie[], userAgent: string): Promise<Response> {
  let url = new URL(src);
  for (let hop = 0; hop < 10; hop++) {
    const headers: Record<string, string> = { "User-Agent": userAgent, "Accept-Encoding": "identity" };
    const cookie = cookieHeaderFor(cookies, url);
    if (cookie) headers.Cookie = cookie;
    const res = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(180_000) });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      url = new URL(location, url);
      continue;
    }
    return res;
  }
  throw new Error("リダイレクトが多すぎます");
}

async function downloadStudioVideoMp4(page: Page, destPath: string): Promise<void> {
  await withTimeout(
    (async () => {
      log("Studio メニューの「動画をダウンロード」を使います");
      await ensureKeeperTab(page);
      if (!(await waitUntilVideoDurationVisible(page, 5_000))) {
        warn("動画の長さ表示が出る前にメニューダウンロードを試みます");
      }
      const clickDownload = async () => {
        for (let i = 0; i < 8; i++) {
          if (page.isClosed()) throw new Error("ブラウザが閉じられています");
          if (await clickNotebookLmVideoDownload(page)) return;
          // Never fall back to an unscoped download control: it may belong to a short video.
          await new Promise((r) => setTimeout(r, 1_000));
        }
        throw new Error("ダウンロード操作が見つかりません");
      };
      // Chrome 自身に保存させると、ダウンロード開始直後にブラウザごと落ちることがある（Chrome 154）。
      // リクエストを横取りして止め、同じ URL を Playwright 側で取りにいく。
      if (!(await fetchStudioVideoByIntercept(page, destPath, clickDownload))) {
        warn("動画のダウンロード URL を横取りできなかったので、Chrome の保存を待ちます");
        await waitForDownloadTo(page, destPath, async () => undefined, 180_000, VIDEO_MIN_BYTES);
      }
      if (!isRealVideoFile(destPath)) {
        throw new Error("Studio の「動画をダウンロード」で MP4 を保存できませんでした");
      }
    })(),
    200_000,
    "動画保存が 200 秒を超えたので打ち切ります",
  );
}

async function downloadCurrentArtifact(
  page: Page,
  destPath: string,
  extraClickNames: (string | RegExp)[],
): Promise<void> {
  const clickDownload = async () => {
    const ok = await clickFirstByName(page, [
      ...extraClickNames,
      /PDF.*ダウンロード/,
      /Download PDF/i,
      /動画をダウンロード/,
      /Download video/i,
      /ダウンロード/,
      /^Download$/i,
    ]);
    if (!ok) throw new Error("ダウンロード操作が見つかりません");
  };
  await waitForDownloadTo(page, destPath, clickDownload, 180_000);
}

function csvCell(s: string): string {
  const t = s.replace(/\r\n/g, "\n");
  if (/[",\n]/.test(t)) return `"${t.replace(/"/g, '""')}"`;
  return t;
}

function pickText(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const t = studioText(obj[k]);
    if (t) return t;
  }
  return "";
}

type ExtractedQuiz = {
  question: string;
  options: string[];
  /** 正答の記号。複数正答（すべて選べ）は「A,C」のようにカンマ区切り */
  correct: string;
  hint: string;
};

type ExtractedCard = { front: string; back: string };

export function normalizeQuizQuestions(arr: unknown[]): ExtractedQuiz[] {
  const out: ExtractedQuiz[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const q = item as Record<string, unknown>;
    const stem = pickText(q, ["question", "questionText", "prompt", "stem", "text", "title"]);
    if (!stem) continue;
    const rawOpts = q.answerOptions ?? q.options ?? q.choices ?? q.answers;
    if (!Array.isArray(rawOpts)) continue;
    const options: { text: string; correct: boolean }[] = [];
    for (const raw of rawOpts) {
      if (typeof raw === "string") {
        options.push({ text: raw.trim(), correct: false });
        continue;
      }
      if (!raw || typeof raw !== "object") continue;
      const o = raw as Record<string, unknown>;
      const text = pickText(o, ["text", "answer", "content", "value", "label", "option"]);
      if (!text) continue;
      options.push({
        text,
        correct: Boolean(o.isCorrect || o.is_correct || o.correct || o.isAnswer || o.is_answer || o.isRight),
      });
    }
    if (options.length < 2) continue;
    if (!options.some((x) => x.correct)) {
      const idxRaw = q.correctAnswerIndex ?? q.correctIndex ?? q.answerIndex;
      const idx = typeof idxRaw === "number" ? idxRaw : Number(idxRaw);
      if (Number.isInteger(idx) && options[idx]) options[idx].correct = true;
      else {
        const lab = pickText(q, ["correctAnswer", "correct", "answer"]);
        if (/^[A-Za-z]$/.test(lab) && options[lab.toUpperCase().charCodeAt(0) - 65]) {
          options[lab.toUpperCase().charCodeAt(0) - 65]!.correct = true;
        } else if (lab) {
          const hit = options.find((x) => x.text === lab);
          if (hit) hit.correct = true;
        }
      }
    }
    const correctLetters = options.flatMap((x, i) =>
      x.correct ? [String.fromCharCode(65 + i)] : [],
    );
    if (correctLetters.length === 0) continue;
    out.push({
      question: stem,
      options: options.map((x) => x.text),
      correct: correctLetters.join(","),
      hint: pickText(q, ["hint", "hintText", "clue", "tip"]),
    });
  }
  return out;
}

function looksLikeCard(o: unknown): boolean {
  if (!o || typeof o !== "object" || Array.isArray(o)) return false;
  const r = o as Record<string, unknown>;
  const front = pickText(r, ["front", "f", "term", "question", "prompt", "word"]);
  const back = pickText(r, ["back", "b", "definition", "answer", "explanation", "meaning"]);
  return Boolean(front && back && !r.answerOptions && !r.options);
}

function normalizeCards(arr: unknown[]): ExtractedCard[] {
  const out: ExtractedCard[] = [];
  for (const item of arr) {
    if (!looksLikeCard(item)) continue;
    const r = item as Record<string, unknown>;
    out.push({
      front: pickText(r, ["front", "f", "term", "question", "prompt", "word"]),
      back: pickText(r, ["back", "b", "definition", "answer", "explanation", "meaning"]),
    });
  }
  return out;
}

function walkFindQuiz(data: unknown, depth = 0): ExtractedQuiz[] {
  if (!data || typeof data !== "object" || depth > 8) return [];
  if (Array.isArray(data)) {
    const qs = normalizeQuizQuestions(data);
    if (qs.length) return qs;
    for (const x of data) {
      const found = walkFindQuiz(x, depth + 1);
      if (found.length) return found;
    }
    return [];
  }
  const o = data as Record<string, unknown>;
  if (Array.isArray(o.quiz)) {
    const qs = normalizeQuizQuestions(o.quiz);
    if (qs.length) return qs;
  }
  for (const v of Object.values(o)) {
    const found = walkFindQuiz(v, depth + 1);
    if (found.length) return found;
  }
  return [];
}

function walkFindCards(data: unknown, depth = 0): ExtractedCard[] {
  if (!data || typeof data !== "object" || depth > 8) return [];
  if (Array.isArray(data)) {
    const cards = normalizeCards(data);
    if (cards.length) return cards;
    for (const x of data) {
      const found = walkFindCards(x, depth + 1);
      if (found.length) return found;
    }
    return [];
  }
  const o = data as Record<string, unknown>;
  for (const key of ["cards", "flashcards"]) {
    if (Array.isArray(o[key])) {
      const cards = normalizeCards(o[key] as unknown[]);
      if (cards.length) return cards;
    }
  }
  for (const v of Object.values(o)) {
    const found = walkFindCards(v, depth + 1);
    if (found.length) return found;
  }
  return [];
}

export function quizToCsv(questions: ExtractedQuiz[]): string {
  const maxOpt = Math.max(4, ...questions.map((q) => q.options.length));
  const head = ["Question"];
  for (let i = 0; i < maxOpt; i++) head.push(`Option ${String.fromCharCode(65 + i)}`);
  head.push("Correct Answer", "Hint");
  const lines = [head.map(csvCell).join(",")];
  for (const q of questions) {
    const row = [q.question];
    for (let i = 0; i < maxOpt; i++) row.push(q.options[i] ?? "");
    row.push(q.correct, q.hint);
    lines.push(row.map(csvCell).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

function cardsToCsv(cards: ExtractedCard[]): string {
  const lines = ["Front,Back"];
  for (const c of cards) lines.push([c.front, c.back].map(csvCell).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

async function readStudioAppData(page: Page): Promise<unknown | null> {
  let best: string | null = null;
  for (const frame of page.frames()) {
    const raw = (await frame
      .evaluate(`(() => {
        const el = document.querySelector("app-root[data-app-data], [data-app-data]");
        return el ? el.getAttribute("data-app-data") : null;
      })()`)
      .catch(() => null)) as string | null;
    if (raw && raw.length > 2 && (!best || raw.length > best.length)) best = raw;
  }
  if (!best) return null;
  try {
    return JSON.parse(best);
  } catch {
    return null;
  }
}

async function exportCsvViaExtension(page: Page, destPath: string): Promise<void> {
  await dismissStudioCustomize(page);
  const start = Date.now();
  let opened = false;
  while (Date.now() - start < 8_000) {
    opened = await clickFirstByName(page, [/^Export$/i, /書き出し/, /エクスポート/], {
      timeoutMs: 1_500,
    });
    if (opened) break;
    await page.waitForTimeout(400);
  }
  if (!opened) {
    throw new Error("Export 拡張のボタンがありません");
  }
  await page.waitForTimeout(600);
  await waitForDownloadTo(
    page,
    destPath,
    async () => {
      const csv = await clickFirstByName(page, [/^CSV$/, /CSV.*Spreadsheet/i, /Spreadsheet/i]);
      if (!csv) throw new Error("Export 拡張の CSV が見つかりません");
    },
    60_000,
  );
}

/** 読み取れなかったビューアの中身を failures/ に残す。形が変わったときの調査用 */
function dumpStudioAppData(destPath: string, kind: string, data: unknown): void {
  try {
    const out = join(dirname(destPath), "failures", `${kind}-app-data.json`);
    writeFileSync(out, JSON.stringify(data, null, 1).slice(0, 400_000), "utf8");
    warn(`読み取れなかった中身を残しました: ${out}`);
  } catch {
    /* 調査用。書けなくても続行 */
  }
}

/**
 * クイズの元データ（ビューアの data-app-data）を quiz.csv の隣に残す。
 * 正答の印（isCorrect など）が CSV に正しく移ったかを後から確かめるため。
 */
function saveQuizSourceData(destPath: string, data: unknown): void {
  try {
    const text = JSON.stringify(data);
    if (text.length > 5_000_000) {
      warn(`クイズの元データが大きいので残しません（${text.length} 文字）`);
      return;
    }
    writeFileSync(join(dirname(destPath), "quiz-app-data.json"), text, "utf8");
  } catch (e) {
    warn(`クイズの元データを残せませんでした: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function saveStudioArtifactCsv(
  page: Page,
  destPath: string,
  kind: "quiz" | "flashcards",
): Promise<void> {
  await dismissStudioCustomize(page);
  const deadline = Date.now() + 20_000;
  let data: unknown = null;
  while (Date.now() < deadline) {
    data = await readStudioAppData(page);
    if (data) break;
    await page.waitForTimeout(500);
  }
  if (data) {
    if (kind === "quiz") {
      const questions = walkFindQuiz(data);
      if (questions.length < 3) {
        throw new Error(`クイズの選択問題が足りません（${questions.length} 問）`);
      }
      writeFileSync(destPath, quizToCsv(questions), "utf8");
      saveQuizSourceData(destPath, data);
    } else {
      const cards = walkFindCards(data);
      if (cards.length < 3) {
        dumpStudioAppData(destPath, "flashcards", data);
        throw new Error(`単語帳カードが足りません（${cards.length} 件）`);
      }
      writeFileSync(destPath, cardsToCsv(cards), "utf8");
    }
    log(`保存: ${destPath}`);
    return;
  }
  warn("data-app-data が無いので Export 拡張を試します");
  await exportCsvViaExtension(page, destPath);
}

function collectErrMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function unmarkStaleStudioStarts(
  page: Page,
  state: PaperState,
  skipKickoff = false,
): Promise<void> {
  await dismissStudioViewer(page);
  if (await studioArtifactViewerOpen(page)) {
    log("Studio 成果物ビューアが開いたままのため、開始記録のリセットは保留します");
    return;
  }
  const body = await notebookBody(page);
  const busySlidesSummaries = await inProgressStudioArtifactSummaries(page, "slides");
  const busyVideoSummaries = await inProgressStudioArtifactSummaries(page, "video");
  const failedSlidesSummaries = await failedStudioArtifactSummaries(page, "slides");
  const failedVideoSummaries = await failedStudioArtifactSummaries(page, "video");
  const busySlides = busySlidesSummaries.length > 0;
  const busyVideo = busyVideoSummaries.length > 0;
  const ackSlidesFailed = state.studioFailedCount?.["nlm-slides"] ?? 0;
  const ackVideoFailed = state.studioFailedCount?.["nlm-video"] ?? 0;
  if (failedSlidesSummaries.length < ackSlidesFailed || failedVideoSummaries.length < ackVideoFailed) {
    state.studioFailedCount = {
      ...state.studioFailedCount,
      "nlm-slides": failedSlidesSummaries.length,
      "nlm-video": failedVideoSummaries.length,
    };
    saveState(state);
  }
  const failedSlides = failedSlidesSummaries.length > ackSlidesFailed;
  const failedVideo = failedVideoSummaries.length > ackVideoFailed;
  const startRecent = generationStartIsRecent(state);
  if (startRecent && !failedSlides && !failedVideo) {
    log("生成開始から間もないので、出力カードがまだ無くてもやり直ししません（理由: 生成開始猶予内）");
    return;
  }
  if (failedSlides || failedVideo) {
    log(
      `Studio 失敗カードを検出したため待機を打ち切ります: ${[...failedSlidesSummaries, ...failedVideoSummaries].join(" | ")}`,
    );
  }
  const anyGenerating = busySlides || busyVideo;
  if (anyGenerating) {
    log(
      `Studio 生成中カード検出: ${[...busySlidesSummaries, ...busyVideoSummaries].join(" | ")}`,
    );
  }
  if (studioOutputScanIncomplete(body) && !busySlides && !busyVideo && !failedSlides && !failedVideo) {
    const decision = decideIncompleteStudioScan({
      generationStartedAt: state.generationStartedAt,
      generating: anyGenerating,
    });
    const action = skipKickoff && decision === "unmark" ? "cooldown" : decision;
    if (action === "keep") {
      log("Studio 出力カードがまだ無いので開始記録はそのままにします");
      return;
    }
    if (action === "cooldown") {
      const until = new Date(Date.now() + STUDIO_EMPTY_REVISIT_MS).toISOString();
      const stage = waitingStudioStage(state) ?? firstPendingStudioStage(state) ?? "nlm-video";
      log(`Studio 出力カードがまだ無いので、${until} まで同じ論文を開き直しません`);
      state.kickoffRetryAt = until;
      state.kickoffRetryStage = stage;
      saveState(state);
      throw new GenerationWaitingError(stage);
    }
    log("Studio 出力カードが長時間無いので開始記録を捨ててやり直します");
  }
  if (hasStudioStarted(state, "nlm-slides") && !isCompleted(state, "nlm-slides") && (!startRecent || failedSlides)) {
    const hasSlideCard =
      busySlides ||
      (await hasReadyStudioArtifact(page, "slides")) ||
      (await studioHasCardMatching(page, "slides")) ||
      isSlideReadyNotificationText(body);
    if (!hasSlideCard) {
      log(
        failedSlides
          ? "nlm-slides は失敗カード（再試行）があるため、やり直しします"
          : "nlm-slides は開始記録があるが出力も生成中もないので、やり直しします",
      );
      if (failedSlides) {
        state.studioFailedCount = { ...state.studioFailedCount, "nlm-slides": failedSlidesSummaries.length };
      }
      unmarkStudioStarted(state, "nlm-slides");
      if (state.waitingFor === "nlm-slides") state.waitingFor = "";
      saveState(state);
    }
  }
  if (hasStudioStarted(state, "nlm-video") && !isCompleted(state, "nlm-video") && (!startRecent || failedVideo)) {
    const scan = await scanPageVideoOutputs(page);
    const hasVideoProgress = scan.explainerCount + scan.shortCount > 0 || busyVideo;
    if (!hasVideoProgress && failedVideo && (await giveUpVideoIfRefused(page, state))) {
      return;
    }
    if (!hasVideoProgress) {
      log(
        failedVideo
          ? "nlm-video は失敗カード（再試行）があるため、やり直しします"
          : "nlm-video は開始記録があるが出力も生成中もないので、やり直しします",
      );
      if (failedVideo) {
        state.studioFailedCount = { ...state.studioFailedCount, "nlm-video": failedVideoSummaries.length };
      }
      unmarkStudioStarted(state, "nlm-video");
      state.kickoffRetryAt = "";
      if (state.waitingFor === "nlm-video") state.waitingFor = "";
      saveState(state);
    }
  }
}

/**
 * 動画の失敗カードが「動画解説を生成できませんでした」というソース側の拒否なら数える。
 * 所定の回数に達したら動画なしの状態を保存して true を返す（一時的な失敗は数えない）。
 */
export async function giveUpVideoIfRefused(page: Page, state: PaperState): Promise<boolean> {
  if (state.videoUnavailable) return true;
  const refused = await refusedVideoArtifactCount(page).catch(() => 0);
  if (refused === 0) return false;
  if (!noteVideoRefusal(state, refused)) {
    log(`nlm-video: NotebookLM が動画解説を断りました（${refused} 件目）。もう一度だけ試します`);
    return false;
  }
  log(
    `動画は NotebookLM に断られたので動画なしで登録します（${state.videoUnavailable!.at} に確定: ${state.videoUnavailable!.reason}）`,
  );
  return true;
}

export async function tryKickoffStudio(
  page: Page,
  state: PaperState,
  stage: StageId,
  labels: (string | RegExp)[],
  timeoutMs: number,
  extra: { explainerVideo?: boolean; kickoffConfirmMs?: number } = {},
): Promise<"complete" | "started" | "skipped"> {
  if (state.giveUp) throw new Error(state.giveUp.reason);
  if (state.kickoffRetryStage === stage && Date.parse(state.kickoffRetryAt) > Date.now()) return "skipped";
  if (hasStudioStarted(state, stage)) {
    log(`${stage} はすでに開始済み。待ち中に他の Studio を進めます`);
    return "skipped";
  }
  log(`後で作成は使わず、${stage} を今すぐ生成します`);
  try {
    const r = await generateStudioItem(page, labels, timeoutMs, {
      ...extra,
      stage,
      kickoff: true,
    });
    if (stage === "nlm-video") noteVideoKickoffPress(state);
    markStudioStarted(state, stage);
    if (!state.kickoffRetryStage || state.kickoffRetryStage === stage) {
      state.kickoffRetryAt = "";
      state.kickoffRetryStage = "";
      state.lastError = "";
    }
    saveState(state);
    return r;
  } catch (e) {
    if (e instanceof StudioQuotaReachedError) throw e;
    if (e instanceof GenerationWaitingError) {
      markStudioStarted(state, e.stage);
      throw e;
    }
    const msg = collectErrMsg(e);
    if (/ソースが 0 件のため|Studio 生成が失敗したままです/.test(msg)) {
      if (stage === "nlm-video") {
        noteVideoKickoffPress(state);
        if (await giveUpVideoIfRefused(page, state)) return "skipped";
      }
      throw e instanceof Error ? e : new Error(msg);
    }
    warn(`${stage} の開始に失敗したので後でやり直します: ${msg}`);
    state.lastError = msg;
    if (noteKickoffFailure(state, stage)) throw new Error(state.giveUp!.reason);
    return "skipped";
  }
}

export async function collectReadyStudio(
  page: Page,
  paperDir: string,
  state: PaperState,
  ctx: { skipVideoDownload: boolean },
): Promise<void> {
  await returnToStudioList(page);
  if (!isCompleted(state, "nlm-slides")) {
    const dest = join(paperDir, "slides.pdf");
    try {
      if (slidesArtifactReady(dest)) {
        log(`既存のスライド PDF を使います: ${dest}`);
        state.slidePdfPath = dest;
        markCompleted(state, "nlm-slides");
      } else if (await studioHasSlideDeckOutput(page)) {
        if (existsSync(dest)) {
          warn("既存 slides.pdf は NotebookLM 画面のため取り直します");
          unlinkSync(dest);
        }
        log("既存のスライド出力から PDF を保存します");
        try {
          await downloadStudioSlidePdf(page, dest);
        } finally {
          await returnToStudioList(page);
        }
        if (slidesArtifactReady(dest)) {
          state.slidePdfPath = dest;
          markCompleted(state, "nlm-slides");
        }
      }
    } catch (e) {
      warn(`スライドの保存はまだできません: ${collectErrMsg(e)}`);
      await returnToStudioList(page).catch(() => undefined);
    }
  }

  const videoDest = join(paperDir, "video.mp4");
  if (artifactReady(videoDest, VIDEO_MIN_BYTES)) {
    if (state.videoMp4Path !== videoDest) {
      log(`既存の動画 MP4 を使います: ${videoDest}`);
      state.videoMp4Path = videoDest;
      saveState(state);
    }
    if (!state.completed.includes("nlm-video") && !state.completed.includes("done")) {
      markCompleted(state, "nlm-video");
    }
    if (state.harvestFailures || state.harvestRetryAt) {
      clearHarvestRetry(state);
      saveState(state);
    }
  } else if (!ctx.skipVideoDownload) {
    try {
      await returnToStudioList(page);
      if (await studioHasExplainerVideoOutput(page, state)) {
        await dismissPointerBlockers(page);
        log("既存の Studio 動画から MP4 を保存します（再生せず、再生成しません）");
        await downloadStudioVideoMp4(page, videoDest);
        if (artifactReady(videoDest, VIDEO_MIN_BYTES)) {
          state.videoMp4Path = videoDest;
          clearHarvestRetry(state);
          saveState(state);
          if (!state.completed.includes("nlm-video") && !state.completed.includes("done")) {
            markCompleted(state, "nlm-video");
          }
        }
      }
    } catch (e) {
      const msg = collectErrMsg(e);
      if (
        isTargetClosedError(e) ||
        /ダウンロードボタンが見つかりません|ダウンロード操作が見つかりません|動画保存が |LIST_ARTIFACTS|Chrome ダウンロード|動画をダウンロード/.test(msg)
      ) {
        ctx.skipVideoDownload = true;
      }
      warn(`動画の保存はまだできません: ${msg}`);
      if (isTargetClosedError(e) || page.isClosed()) return;
      await returnToStudioList(page).catch(() => undefined);
    }
  }

  if (!isCompleted(state, "nlm-quiz")) {
    const dest = join(paperDir, "quiz.csv");
    try {
      if (existsSync(dest) && statSync(dest).size > 80) {
        state.quizCsvPath = dest;
        markCompleted(state, "nlm-quiz");
      } else {
        await returnToStudioList(page);
        if (await studioHasReadyCardMatching(page, "quiz")) {
          log("既存のクイズを開きます（再生成しません）");
          try {
            if (!(await openStudioCardMatching(page, "quiz"))) {
              await clickFirstByName(page, [/^クイズ$/, /^Quiz$/i, /開く/, /Open/i]);
            }
            await page.waitForTimeout(1500);
            await saveStudioArtifactCsv(page, dest, "quiz");
          } finally {
            await returnToStudioList(page);
          }
          if (existsSync(dest)) {
            state.quizCsvPath = dest;
            markCompleted(state, "nlm-quiz");
          }
        }
      }
    } catch (e) {
      warn(`クイズの保存はまだできません: ${collectErrMsg(e)}`);
      await returnToStudioList(page).catch(() => undefined);
    }
  }

  if (!isCompleted(state, "nlm-flashcards")) {
    const dest = join(paperDir, "vocab.csv");
    try {
      if (existsSync(dest) && statSync(dest).size > 80) {
        state.vocabCsvPath = dest;
        markCompleted(state, "nlm-flashcards");
      } else {
        await returnToStudioList(page);
        if (await studioHasReadyCardMatching(page, "flashcards")) {
          log("既存の単語帳を開きます（再生成しません）");
          try {
            if (!(await openStudioCardMatching(page, "flashcards"))) {
              await clickFirstByName(page, [/単語帳/, /フラッシュカード/, /単語カード/, /Flashcard/i, /開く/]);
            }
            await page.waitForTimeout(1500);
            await saveStudioArtifactCsv(page, dest, "flashcards");
          } finally {
            await returnToStudioList(page);
          }
          if (existsSync(dest)) {
            state.vocabCsvPath = dest;
            markCompleted(state, "nlm-flashcards");
          }
        }
      }
    } catch (e) {
      warn(`単語帳の保存はまだできません: ${collectErrMsg(e)}`);
      await returnToStudioList(page).catch(() => undefined);
    }
  }
}

export async function runStudioParallel(
  page: Page,
  paperDir: string,
  state: PaperState,
  skipStudio: readonly StudioStageId[] = [],
  skipKickoff = false,
  opts: { outputReadyTimeoutMs?: number; kickoffConfirmMs?: number } = {},
): Promise<void> {
  await returnToStudioList(page);
  if (!skipKickoff && firstUnstartedStudioStage(state, skipStudio)) {
    const body = await notebookBody(page);
    if (textHasZeroSources(body) || textHasEmptySourceList(body)) {
      throw new Error("ソースが 0 件のため Studio 生成を開始できません");
    }
  }
  const outputsReady = await waitUntilStudioOutputsReady(page, opts.outputReadyTimeoutMs ?? 45_000);
  await logStudioCardSummaries(page);
  await unmarkStaleStudioStarts(page, state, skipKickoff);

  const want = (stage: StudioStageId) => !effectiveStudioSkip(state, skipStudio).includes(stage);
  if (skipStudio.length) {
    log(`Studio 生成対象: ${formatStudioGenerateJa(requiredStudioStages(effectiveStudioSkip(state, skipStudio)))}`);
  }

  let videoScan: VideoKickoffScan | undefined;
  const studioCollect = { skipVideoDownload: !want("nlm-video") };
  const videoKickoffCooling =
    want("nlm-video") &&
    !isCompleted(state, "nlm-video") &&
    !hasStudioStarted(state, "nlm-video") &&
    state.kickoffRetryStage === "nlm-video" &&
    (Date.parse(state.kickoffRetryAt || "") || 0) > Date.now();
  if (want("nlm-video") && !isCompleted(state, "nlm-video") && !videoKickoffCooling) {
    videoScan = await peekStudioVideoOutputs(page);
    log(`動画スキャン: ${formatVideoScan(videoScan)}`);
    if (!shouldKickoffVideo(videoScan) || (await hasInProgressStudioArtifact(page, "video"))) {
      log(`既存の解説動画があるので再生成しません（${formatVideoScan(videoScan)}）`);
      markStudioStarted(state, "nlm-video");
    } else if (!outputsReady && hasStudioStarted(state, "nlm-video")) {
      log("Studio 出力カード待ちのため、既存の動画タイルは開きません");
    }
  } else if (videoKickoffCooling) {
    log("nlm-video は開始クールダウン中のため、動画タイルは開きません");
  }

  await collectReadyStudio(page, paperDir, state, studioCollect);

  const kick = async (
    stage: StageId,
    labels: (string | RegExp)[],
    timeoutMs: number,
    extra: { explainerVideo?: boolean } = {},
  ): Promise<void> => {
    if (skipKickoff) return;
    await returnToStudioList(page);
    const r = await tryKickoffStudio(page, state, stage, labels, timeoutMs, {
      ...extra,
      kickoffConfirmMs: opts.kickoffConfirmMs,
    });
    await returnToStudioList(page);
    if (r === "complete") await collectReadyStudio(page, paperDir, state, studioCollect);
  };

  if (skipKickoff) {
    log("Notebook 利用量のため新規生成はせず、できている成果物だけ集めます");
  }

  if (want("nlm-slides") && !isCompleted(state, "nlm-slides")) {
    await returnToStudioList(page);
    const body = await notebookBody(page);
    const slideCards = await studioCardTexts(page, false);
    const hasSlides =
      (await studioHasCardMatching(page, "slides")) ||
      !shouldKickoffSlides(slideCards) ||
      isSlideReadyNotificationText(body) ||
      (await studioHasSlideDeckOutput(page));
    if (hasSlides) {
      log("既存のスライドまたは生成中スライドがあるため再生成しません");
      markStudioStarted(state, "nlm-slides");
      if (!isCompleted(state, "nlm-slides") && (await studioHasSlideDeckOutput(page))) {
        await collectReadyStudio(page, paperDir, state, studioCollect);
      }
    } else if ((await studioArtifactViewerOpen(page)) || /Loading Notebook/i.test(body)) {
      log("Studio 一覧に戻れていないため、スライドの生成開始を保留します");
      state.kickoffRetryAt = new Date(Date.now() + 180_000).toISOString();
      state.kickoffRetryStage = "nlm-slides";
      saveState(state);
    } else {
      await kick("nlm-slides", [/スライド資料/, /Slide deck/i, /スライドデッキ/], SLIDE_MS);
    }
  }
  if (want("nlm-video") && !isCompleted(state, "nlm-video")) {
    await returnToStudioList(page);
    const cooldown = Date.parse(state.kickoffRetryAt || "") || 0;
    const body = await notebookBody(page);
    const viewerOpen = await studioArtifactViewerOpen(page);
    const busyVideoSummaries = await inProgressStudioArtifactSummaries(page, "video");
    const busyVideo = busyVideoSummaries.length > 0;
    if (
      state.kickoffRetryStage === "nlm-video" &&
      cooldown > Date.now() &&
      !hasStudioStarted(state, "nlm-video")
    ) {
      log(
        `nlm-video の開始に失敗した直後なので、${new Date(cooldown).toISOString()} まで生成開始を飛ばします`,
      );
    } else if ((!outputsReady || viewerOpen) && hasStudioStarted(state, "nlm-video")) {
      log("Studio 出力カード待ちのため、動画の生成タイルは開きません");
    } else {
      videoScan = await scanPageVideoOutputs(page);
      if (!shouldKickoffVideo(videoScan) || busyVideo) {
        if (busyVideo) {
          log(`nlm-video 生成中カード検出: ${busyVideoSummaries.join(" | ")}`);
        }
        markStudioStarted(state, "nlm-video");
      } else if (hasStudioStarted(state, "nlm-video")) {
        const failedVideoCount = (await failedStudioArtifactSummaries(page, "video")).length;
        const failedVideo = failedVideoCount > (state.studioFailedCount?.["nlm-video"] ?? 0);
        const waitReason = failedVideo
          ? ""
          : viewerOpen
            ? "成果物ビューア表示中"
            : studioOutputScanIncomplete(body)
              ? "Studio 出力未読込"
              : generationStartIsRecent(state)
                ? "生成開始猶予内"
                : "";
        if (failedVideo && (await giveUpVideoIfRefused(page, state))) {
          /* 動画なしで進める */
        } else if (waitReason) {
          log(`nlm-video の出力カードはまだ無いが生成中・確認待ちなので、開始は維持します（理由: ${waitReason}）`);
        } else {
          log(
            failedVideo
              ? "nlm-video は失敗カード（再試行）があるため、生成をやり直します"
              : "nlm-video は開始記録があるが出力カードが無いので、生成をやり直します",
          );
          if (failedVideo) {
            state.studioFailedCount = { ...state.studioFailedCount, "nlm-video": failedVideoCount };
            saveState(state);
          }
          unmarkStudioStarted(state, "nlm-video");
          await kick(
            "nlm-video",
            [/動画解説/, /Video overview/i, /^動画$/, /ビデオ概要/],
            VIDEO_MS,
            { explainerVideo: true },
          );
        }
      } else if (viewerOpen || /Loading Notebook/i.test(body)) {
        log("Studio 一覧がまだ見えないため、動画の生成開始を後回しにします");
        state.kickoffRetryAt = new Date(Date.now() + 180_000).toISOString();
        state.kickoffRetryStage = "nlm-video";
        saveState(state);
      } else {
        await kick(
          "nlm-video",
          [/動画解説/, /Video overview/i, /^動画$/, /ビデオ概要/],
          VIDEO_MS,
          { explainerVideo: true },
        );
      }
    }
  }
  if (want("nlm-quiz") && !isCompleted(state, "nlm-quiz")) {
    await returnToStudioList(page);
    if (await studioHasCardMatching(page, "quiz")) markStudioStarted(state, "nlm-quiz");
    else await kick("nlm-quiz", [/^クイズ$/, /^Quiz$/i], QUIZ_MS);
  }
  if (want("nlm-flashcards") && !isCompleted(state, "nlm-flashcards")) {
    await returnToStudioList(page);
    if (await studioHasCardMatching(page, "flashcards")) {
      markStudioStarted(state, "nlm-flashcards");
    } else {
      await kick(
        "nlm-flashcards",
        [/フラッシュ/, /フラッシュカード/, /単語帳/, /単語カード/, /Flashcard/i, /Flash cards/i],
        QUIZ_MS,
      );
    }
  }

  await collectReadyStudio(page, paperDir, state, studioCollect);

  if (want("nlm-video") && !isCompleted(state, "nlm-video")) {
    videoScan = await scanPageVideoOutputs(page);
    if (studioVideoGenerationDone(videoScan)) {
      log(
        `解説動画の生成は終わっているので、MP4 が無くても次の作業へ進みます（${formatVideoScan(videoScan)}）`,
      );
      markCompleted(state, "nlm-video");
    }
  }

  await returnToStudioList(page);

  const pending = firstPendingStudioStage(state, skipStudio);
  if (!pending) return;
  if (skipKickoff) {
    log(`Notebook 利用量のため ${pending} 以降の生成は後回しにします`);
    return;
  }
  if (!studioKickoffSettled(state, skipStudio)) {
    const unstarted = firstUnstartedStudioStage(state, skipStudio) ?? pending;
    const waitingStage = waitingStudioStage(state, skipStudio);
    const cooldown = Date.parse(state.kickoffRetryAt || "") || 0;
    if (cooldown > Date.now()) {
      throw new GenerationWaitingError(waitingStage ?? unstarted);
    }
    const body = await notebookBody(page).catch(() => "");
    const anyCardInProgress =
      (await hasInProgressStudioArtifact(page, "slides")) ||
      (await hasInProgressStudioArtifact(page, "video")) ||
      (await hasInProgressStudioArtifact(page, "quiz")) ||
      (await hasInProgressStudioArtifact(page, "flashcards"));
    if (
      (await studioArtifactViewerOpen(page)) ||
      studioOutputScanIncomplete(body) ||
      anyCardInProgress ||
      Boolean(waitingStage)
    ) {
      log("Studio 出力カードまたは他教材の生成待ちなので、この論文は後回しにします");
      state.kickoffRetryAt = new Date(Date.now() + 180_000).toISOString();
      state.kickoffRetryStage = unstarted;
      saveState(state);
      throw new GenerationWaitingError(waitingStage ?? unstarted);
    }
    throw new Error(`${unstarted} を開始できませんでした`);
  }
  const waitingStage = waitingStudioStage(state, skipStudio) ?? pending;
  throw new GenerationWaitingError(waitingStage);
}

export async function runNotebookLm(
  page: Page,
  opts: {
    homeUrl: string;
    pdfPath: string;
    paperDir: string;
    state: PaperState;
    skipSlidesVideo?: boolean;
    studioSkip?: readonly StudioStageId[];
    quota?: NotebookQuotaConfig;
    skipKickoff?: boolean;
  },
): Promise<void> {
  const { homeUrl, pdfPath, paperDir, state, skipSlidesVideo = false } = opts;
  const skipKickoff = opts.skipKickoff === true;
  const skipStudio: readonly StudioStageId[] = effectiveStudioSkip(
    state,
    opts.studioSkip ?? (skipSlidesVideo ? ["nlm-slides", "nlm-video"] : []),
  );
  forgetUnstableNotebook(state);
  const should = (id: Parameters<typeof isCompleted>[1]) => !isCompleted(state, id);
  const wantStudio = (id: StudioStageId) => !skipStudio.includes(id);
  const needVideoFile =
    wantStudio("nlm-video") &&
    !videoFileReady(paperDir, state.videoMp4Path) &&
    (state.completed.includes("nlm-video") || state.completed.includes("done"));
  const shouldStudio = (id: StudioStageId) => {
    if (!wantStudio(id)) return false;
    return should(id);
  };
  if (
    !needVideoFile &&
    !should("nlm-create") &&
    !should("nlm-upload") &&
    !shouldStudio("nlm-slides") &&
    !shouldStudio("nlm-video") &&
    !shouldStudio("nlm-quiz") &&
    !shouldStudio("nlm-flashcards")
  ) {
    if (needVideoFile) {
      log(
        "解説動画は生成済みです。MP4 の RPC 保存は Chrome を落とすことがあるので Studio は開かず、SciSpace / Edu Share を先に進めます",
      );
    }
    return;
  }

  try {
    if (should("nlm-create")) {
      if (skipKickoff) {
        log("Notebook 利用量のためノート作成は後回しにします");
        return;
      }
      state.notebooklmUrl = canonicalNotebookUrl(await createNotebook(page, homeUrl));
      markCompleted(state, "nlm-create");
    } else if (state.notebooklmUrl) {
      await ensureOnNotebook(page, state.notebooklmUrl);
    }

    await forgetMissingSource(page, state, pdfPath);

    if (should("nlm-upload")) {
      if (skipKickoff) {
        log("Notebook 利用量のため PDF 掲載は後回しにします");
        return;
      }
      if (!state.notebooklmUrl) {
        await page.goto(homeUrl, { waitUntil: "domcontentloaded" });
      } else {
        await ensureOnNotebook(page, state.notebooklmUrl);
      }
      await uploadPdfToNotebook(page, pdfPath);
      if (isNotebookDocumentUrl(page.url())) state.notebooklmUrl = canonicalNotebookUrl(page.url());
      else if (!state.notebooklmUrl) state.notebooklmUrl = canonicalNotebookUrl(page.url());
      markCompleted(state, "nlm-upload");
    }

    const kicking =
      shouldStudio("nlm-slides") ||
      shouldStudio("nlm-video") ||
      shouldStudio("nlm-quiz") ||
      shouldStudio("nlm-flashcards");
    if (kicking && !skipKickoff && !needVideoFile && opts.quota && !opts.quota.ignoreNotebookQuota) {      const quota = await loadNotebookQuota(opts.quota);
      const pause = notebookGenerationPause(
        quota,
        Date.now(),
        opts.quota.notebookShortStopPercent,
        opts.quota.notebookWeeklyStopPercent,
      );
      if (pause && quota) throw new NotebookQuotaPauseError(pause, quota);
    }
    if (kicking || needVideoFile) {
      if (!state.notebooklmUrl) {
        if (skipKickoff && !needVideoFile) return;
        throw new Error("NotebookLM の URL がありません");
      }
      if (needVideoFile) {
        log("解説動画は生成済みなので、MP4 だけ Studio から保存して Edu Share へ載せます");
      }
      await ensureOnNotebook(page, state.notebooklmUrl);
      await runStudioParallel(page, paperDir, state, skipStudio, skipKickoff || needVideoFile);
    }
  } catch (e) {
    if (e instanceof GenerationWaitingError) throw e;
    if (e instanceof NotebookQuotaPauseError) throw e;
    if (e instanceof StudioQuotaReachedError) throw e;
    if (skipKickoff && isTargetClosedError(e)) {
      warn("利用量待ちの収集中にブラウザが閉じました。手元のファイルで続けます");
      return;
    }
    await saveFailureShot(page, paperDir, "notebooklm");
    throw e;
  }
}
