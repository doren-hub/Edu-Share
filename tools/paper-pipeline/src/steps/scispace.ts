import type { Page } from "playwright";
import { assertPageAlive, isTargetClosedError, pageAlive, recoverStuckPage } from "../browser.ts";
import {
  containsForeignPdf,
  isolateSciSpaceCardTextKeepLines,
  doiFromHrefOrText,
  extractSciSpaceCardMeta,
  metadataPasteFromCard,
  looksLikeCitationTitle,
  looksLikeSciSpaceNav,
  looksLikeVenueLine,
  pickBestSciSpaceCardText,
  isolateSciSpaceCardText,
  isDummySciSpacePaste,
  rawFilesCardPaste,
  filesRowHasTruncatedAuthors,
  preferExpandedAuthorPaste,
  replaceYearAuthorLine,
  stripTldrSnippetNumbers,
  titleLooksLikeFilename,
  titleRejectedAsNonTitle,
  venueLooksLikeBadSciSpaceCapture,
  looksLikePublisherOrPaywall,
  looksLikeUnansweredSciSpaceResponse,
  looksLikeUrlOrDomain,
  isTitleGroundedInPdfText,
  isDescriptionGroundedInPdfText,
  isDoiGroundedInPdfText,
  findReferencesSectionIndex,
  tldrUsable,
  descriptionUsable,
} from "../scispace-card.ts";
import { isShorterTitle, isValidAuthorName, titleHasPdfContinuation, titleKey, titleLooksTruncated, verifiedReferenceTitle } from "../bibliography.ts";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { validArchive } from "../artifact-record.ts";
import { doiSharedWithOtherPapers } from "../audit-dois.ts";
import { extractPdfText } from "../pdf-text.ts";
import { looksLikePersonName, parseFirstPageTitleAndAuthor } from "../content-match.ts";
import { isScannedPdfText, PDF_TITLE_CHECK_PREFIX_CHARS } from "../pdf-grounding.ts";
import { arxivIdFromFilename, fetchArxivAbstract, fetchArxivAtom, parseArxivAtomAuthors, parseArxivAtomTitle, parseArxivAtomYear } from "../arxiv-abstract.ts";
import { bibliographicPasteFromWork, fetchCrossrefWork } from "../crossref.ts";
import {
  canonicalSciSpaceRecordUrl,
  isSciSpaceRecordUrl,
  pickSciSpaceRecordUrl,
} from "../scispace-record-url.ts";
import {
  classifySciSpaceAccess,
  classifySciSpaceWaitState,
  filenameWithoutWhitespace,
  filesListNeedsLoadMore,
  filesTabClickAllowed,
  formatSciSpaceWaitLog,
  isFilesListSearchHint,
  looksLikeSciSpaceChatHome,
  looksLikeSciSpaceFilesTable,
  pageShowsPdfFilename,
  SCISPACE_HEADED_FOLDER_TIMEOUT_MS,
  SCISPACE_HEADLESS_FOLDER_TIMEOUT_MS,
  SCISPACE_WAIT_STATE_LABELS,
} from "../scispace-files-view.ts";
import { readSciSpaceHomeLogin, readSciSpacePageLogin, saveSciSpaceAccessEvidence, watchSciSpaceApis } from "../scispace-access.ts";
import { firstLine, log, warn } from "../log.ts";
import { isAuthorGroundedInPdfFirstPage, splitAuthors } from "../edushare-form.ts";
import { ServiceUnavailableError } from "../run-report.ts";
import { isInteractiveUi, isServiceStopError, LoginWaitTimeoutError, looksLikeBotChallenge, NeedVisibleChromeError } from "../human.ts";
import { isCompleted, markCompleted, saveState, type ArchivedPdfSkipReason, type PaperState } from "../state.ts";
import { saveFailureShot, uploadViaChooserOrInput } from "../ui.ts";

export { isAuthorGroundedInPdfFirstPage };

function filesSearchHint(state: PaperState): string {
  const title = state.title.trim();
  if (!title) return "";
  if (isDummySciSpacePaste(title) || titleLooksLikeFilename(title, state.filename)) return "";
  return title;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function pageText(page: Page): Promise<string> {
  return page.locator("body").innerText({ timeout: 8_000 }).catch(() => "");
}

export async function isNotebooksFilesView(page: Page, folderUrl: string): Promise<boolean> {
  if (!isOnSpecifiedFolder(page, folderUrl)) return false;
  const table = page.locator('table:has(tr), [role="grid"]:has([role="row"]), [role="table"]:has([role="row"])');
  if (!(await table.first().isVisible({ timeout: 0 }).catch(() => false))) return false;
  const upload = await page
    .getByRole("button", { name: /Upload PDFs/i })
    .first()
    .isVisible({ timeout: 0 })
    .catch(() => false);
  const uploadedOn = await page.getByText(/Uploaded on/i).first().isVisible({ timeout: 0 }).catch(() => false);
  const tldrCol = await page.getByText(/^TL;DR$/).first().isVisible({ timeout: 0 }).catch(() => false);
  const filesCount = await page.getByText(/Files\s*\(\d+\)/).first().isVisible({ timeout: 0 }).catch(() => false);
  const sort = await page.getByRole("button", { name: /^Sort$/i }).first().isVisible({ timeout: 0 }).catch(() => false);
  if (upload && (uploadedOn || tldrCol)) return true;
  if (upload && filesCount && uploadedOn) return true;
  if (upload && filesCount && sort) return true;
  const t = await pageText(page);
  if (looksLikeSciSpaceFilesTable(t)) return true;
  return false;
}

export async function hasFilesNoResults(page: Page): Promise<boolean> {
  const noResults = page
    .getByText(/There are no results for|Try searching with a better keyword/i)
    .first();
  if (await noResults.isVisible({ timeout: 0 }).catch(() => false)) return true;
  return false;
}

export async function readFilesSearchQuery(page: Page): Promise<string> {
  const search = page.locator('input[data-test-id="folder-toolbar-search-input"]').first();
  if (await search.isVisible({ timeout: 0 }).catch(() => false)) {
    return (await search.inputValue().catch(() => "")) || "";
  }
  const sort = page.getByRole("button", { name: /^Sort$/i }).first();
  if (await sort.isVisible({ timeout: 0 }).catch(() => false)) {
    const sortBox = await sort.boundingBox().catch(() => null);
    const inputs = page.locator("input:visible");
    const n = await inputs.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const el = inputs.nth(i);
      const box = await el.boundingBox().catch(() => null);
      if (!box) continue;
      const hint = [
        (await el.getAttribute("type").catch(() => "")) || "",
        (await el.getAttribute("placeholder").catch(() => "")) || "",
        (await el.getAttribute("aria-label").catch(() => "")) || "",
      ].join(" ");
      if (!isFilesListSearchHint(hint) && !/^(search|text)$/i.test(hint.trim().split(/\s+/)[0] ?? "")) {
        continue;
      }
      if (/column/i.test(hint)) continue;
      const nearSort = Boolean(sortBox && Math.abs(box.y - sortBox.y) < 90 && box.x >= sortBox.x - 40);
      const inFilesHeader = box.x > 220 && box.y > 70 && box.y < 320;
      if (!nearSort && !inFilesHeader) continue;
      const val = await el.inputValue().catch(() => "");
      if (val) return val;
    }
  }
  return "";
}

function folderPath(folderUrl: string): string {
  try {
    return new URL(folderUrl).pathname.replace(/\/+$/, "");
  } catch {
    return folderUrl;
  }
}

function isOnSpecifiedFolder(page: Page, folderUrl: string): boolean {
  try {
    const current = new URL(page.url());
    return current.origin === new URL(folderUrl).origin && folderPath(current.href) === folderPath(folderUrl);
  } catch {
    return page.url().includes(folderPath(folderUrl));
  }
}

function isAuthUrl(page: Page): boolean {
  try {
    return /accounts\.google\.com|signin\.google|\/signin|\/login/i.test(page.url());
  } catch {
    return false;
  }
}

async function needsSciSpaceLogin(page: Page): Promise<boolean> {
  if (isAuthUrl(page)) return true;
  const visibleLogin =
    (await page.locator('input[type="password"]').first().isVisible({ timeout: 0 }).catch(() => false)) ||
    (await page.locator('input[type="email"]').first().isVisible({ timeout: 0 }).catch(() => false));
  if (!visibleLogin) return false;
  const t = await pageText(page);
  return /log in|sign in|ログイン/i.test(t);
}

async function gotoSpecifiedFolder(page: Page, folderUrl: string): Promise<void> {
  log("SciSpace フォルダへ移動します");
  try {
    await page.goto(folderUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  } catch (e) {
    if (isTargetClosedError(e) || page.isClosed() || !(await pageAlive(page))) {
      throw new Error("SciSpace を開く途中でブラウザが閉じられました");
    }
    warn(`SciSpace の初回移動に失敗: ${firstLine(e)}`);
    await assertPageAlive(page);
    await page.goto(folderUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  }
}

let lastFilesTabClickAt = 0;

async function filesTabSelected(page: Page): Promise<boolean> {
  const tab = page.getByRole("tab", { name: /Files\s*\(\d+\)/ }).first();
  if (!(await tab.isVisible({ timeout: 350 }).catch(() => false))) return false;
  const selected = await tab.getAttribute("aria-selected").catch(() => null);
  const pressed = await tab.getAttribute("aria-pressed").catch(() => null);
  return selected === "true" || pressed === "true";
}

async function clickFolderFilesTab(page: Page): Promise<boolean> {
  const selected = await filesTabSelected(page);
  if (
    !filesTabClickAllowed({
      alreadySelected: selected,
      lastClickAt: lastFilesTabClickAt,
      now: Date.now(),
    })
  ) {
    return false;
  }
  const names = [/Files\s*\(\d+\)/];
  for (const name of names) {
    const locs = [
      page.getByRole("tab", { name }),
      page.getByRole("button", { name }),
      page.getByRole("link", { name }),
      page.getByText(name),
    ];
    for (const loc of locs) {
      const el = loc.first();
      if (!(await el.isVisible({ timeout: 350 }).catch(() => false))) continue;
      lastFilesTabClickAt = Date.now();
      await el.click({ timeout: 4_000 }).catch(() => undefined);
      return true;
    }
  }
  return false;
}

const restoringPages = new WeakSet<Page>();

export async function restoreFolderFilesTable(page: Page, folderUrl: string): Promise<void> {
  if (restoringPages.has(page)) return;
  restoringPages.add(page);
  try {
    if (isAuthUrl(page) || (await needsSciSpaceLogin(page))) return;
    if (!isOnSpecifiedFolder(page, folderUrl)) {
      await gotoSpecifiedFolder(page, folderUrl);
      await sleep(800);
    }
    const searchVal = await readFilesSearchQuery(page);
    const noResults = await hasFilesNoResults(page);
    if (searchVal || noResults) {
      log("SciSpace: 検索欄が残っているため検索欄を空にして表を戻します");
      await clearFilesListSearch(page, folderUrl);
    }
    if (await isNotebooksFilesView(page, folderUrl)) return;
    const t = await pageText(page);
    if (looksLikeSciSpaceFilesTable(t)) return;
    // Files タブを連打すると一覧が閉じて表が消える
    if (isOnSpecifiedFolder(page, folderUrl) && /Files\s*\(\d+/i.test(t) && !looksLikeSciSpaceChatHome(t)) {
      return;
    }
    if (await filesTabSelected(page)) return;
    const clicked = await clickFolderFilesTab(page);
    if (clicked) {
      log("SciSpace: Files タブを開きます");
      await sleep(1_200);
    }
  } finally {
    restoringPages.delete(page);
  }
}

export class SciSpaceFolderLoginError extends NeedVisibleChromeError {
  constructor(folderUrl: string, reason: string) {
    super("SciSpace", folderUrl, reason);
  }
}

export async function waitUntilSpecifiedFolderReady(
  page: Page,
  folderUrl: string,
  { headed = isInteractiveUi(), diagnosticsRoot }: { headed?: boolean; diagnosticsRoot?: string } = {},
): Promise<void> {
  log("SciSpace 指定フォルダを開きます");
  await assertPageAlive(page);
  const statuses = watchSciSpaceApis(page, folderUrl);
  const homeUrl = new URL("/", folderUrl).href;
  const timeoutMs = headed ? SCISPACE_HEADED_FOLDER_TIMEOUT_MS : SCISPACE_HEADLESS_FOLDER_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let homePage: Page | undefined;
  let probedHome = false;
  let home: Awaited<ReturnType<typeof readSciSpaceHomeLogin>>;
  let body = "";
  let access: ReturnType<typeof classifySciSpaceAccess>;
  let lastAccess = "";
  let lastNavigation = -Infinity;
  let lastBeat = 0;
  let lastFilesClick = 0;
  let lastClearAt = 0;
  const openFolder = async () => {
    lastNavigation = Date.now();
    delete statuses.folder;
    await page.goto(folderUrl, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(10_000, Math.max(1, deadline - Date.now())),
    }).catch(() => warn("SciSpace: フォルダへの遷移に失敗しました。表示を確認します"));
  };
  const openHome = async () => {
    probedHome = true;
    try {
      homePage = await page.context().newPage();
      const homeStatuses = watchSciSpaceApis(homePage, folderUrl);
      await homePage.goto(homeUrl, {
        waitUntil: "domcontentloaded",
        timeout: Math.min(8_000, Math.max(1, deadline - Date.now())),
      });
      await homePage.getByText(/^(?:Login|Sign up|Sign up for free|My Library)$/i).filter({ visible: true }).first()
        .waitFor({ timeout: Math.min(3_000, Math.max(1, deadline - Date.now())) }).catch(() => undefined);
      home = await readSciSpaceHomeLogin(homePage, homeUrl);
      if (headed && home === "signed_out") await homePage.bringToFront().catch(() => undefined);
      statuses.session ??= homeStatuses.session;
    } catch {
      warn("SciSpace: ホームのログイン状態を確認できませんでした");
    }
  };
  const describe = () => access
    ? `${access.state}: ${SCISPACE_WAIT_STATE_LABELS[access.state]}（${access.reason}）`
    : "SciSpace の指定フォルダで Files 表を確認できませんでした";

  try {
    if (!(await needsSciSpaceLogin(page)) && !isOnSpecifiedFolder(page, folderUrl)) await openFolder();
    while (Date.now() < deadline) {
      if (page.isClosed() || !(await pageAlive(page))) {
        if (headed && access) break;
        throw new Error("SciSpace 待ち中にブラウザが閉じられました");
      }
      const isReady = await isNotebooksFilesView(page, folderUrl);
      if (isReady) {
        log("SciSpace Files 表を確認");
        return;
      }
      body = await pageText(page);
      const botChallenge = await looksLikeBotChallenge(page);
      const loginPage = await needsSciSpaceLogin(page);
      const folderLogin = !loginPage && !botChallenge ? await readSciSpacePageLogin(page) : undefined;
      const signals = {
        body,
        loginPage,
        botChallenge,
        folderStatus: isOnSpecifiedFolder(page, folderUrl) ? statuses.folder : undefined,
        loginState: folderLogin ?? home,
      };
      access = classifySciSpaceAccess(signals);
      if (
        !probedHome && !loginPage && access?.state !== "bot_challenge" && !folderLogin &&
        (access?.state === "auth_required" || deadline - Date.now() <= 12_000)
      ) {
        await openHome();
      }
      if (!folderLogin && homePage && !homePage.isClosed()) {
        home = await readSciSpaceHomeLogin(homePage, homeUrl) ?? home;
      }
      access = classifySciSpaceAccess({ ...signals, loginState: folderLogin ?? home });
      if (access) {
        const message = describe();
        if (lastAccess !== message) {
          log(`SciSpace: ${message}`);
          lastAccess = message;
          if (headed && access.state === "auth_required") {
            log("SciSpace: pipeline 専用の Chrome（tools/paper-pipeline/.chrome-profile）の SciSpace タブでログインしてください。ふだんの Chrome でのログインは効きません");
          }
        }
        if (!headed || Date.now() >= deadline) break;
        // ログイン用の別タブには触らず、失敗が確定したフォルダ画面だけを再確認する。
        if (!loginPage && access.state !== "bot_challenge" && Date.now() - lastNavigation >= 20_000) {
          await openFolder();
        }
        await sleep(Math.max(0, Math.min(2_000, deadline - Date.now())));
        continue;
      }
      const onFolder = isOnSpecifiedFolder(page, folderUrl);
      const searchVal = onFolder ? await readFilesSearchQuery(page) : "";
      const noResults = onFolder && await hasFilesNoResults(page);

      if (
        (noResults || (Boolean(searchVal) && looksLikeSciSpaceFilesTable(body))) &&
        Date.now() - lastClearAt >= 15_000
      ) {
        lastClearAt = Date.now();
        log("SciSpace: 検索結果0件または検索欄が残っているため検索欄を空にして表を戻します");
        await clearFilesListSearch(page, folderUrl);
        lastFilesClick = Date.now();
      } else if (!onFolder && Date.now() - lastNavigation >= 20_000) {
        await openFolder();
      } else if (onFolder && Date.now() - lastFilesClick >= 15_000) {
        lastFilesClick = Date.now();
        await restoreFolderFilesTable(page, folderUrl);
      }
      if (Date.now() - lastBeat >= 15_000) {
        lastBeat = Date.now();
        const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
        const hasTable = await page
          .locator('table:has(tr), [role="grid"]:has([role="row"]), [role="table"]:has([role="row"])')
          .first()
          .isVisible({ timeout: 0 })
          .catch(() => false);
        const hasFilesTab = await page
          .getByText(/Files\s*\(\d+\)/)
          .first()
          .isVisible({ timeout: 0 })
          .catch(() => false);
        const hasUploadBtn = await page
          .getByRole("button", { name: /Upload PDFs|Upload papers|Upload PDF/i })
          .first()
          .isVisible({ timeout: 0 })
          .catch(() => false);

        const classified = classifySciSpaceWaitState({
          isReady,
          hasTable,
          hasUploadBtn,
          hasFilesTab,
          hasNoResults: noResults,
          hasSearchQuery: Boolean(searchVal),
        });

        log(
          formatSciSpaceWaitLog({
            leftSeconds: left,
            url: new URL(folderUrl).pathname,
            title: "",
            state: classified.state,
            elements: {
              hasTable,
              hasFilesTab,
              hasUploadBtn,
              hasNoResults: noResults,
              hasSearchQuery: Boolean(searchVal),
            },
          }),
        );
      }
      await sleep(Math.max(0, Math.min(2_000, deadline - Date.now())));
    }
    const reason = describe();
    await saveSciSpaceAccessEvidence(page, folderUrl, statuses, body, reason, diagnosticsRoot);
    if (access?.state === "folder_unavailable") {
      throw new ServiceUnavailableError("scispace_folder_unavailable", `SciSpace: 指定フォルダを開けません（${reason}）`);
    }
    if (!headed) throw new SciSpaceFolderLoginError(folderUrl, reason);
    throw new LoginWaitTimeoutError("SciSpace", `指定フォルダを開けず待機時間を超えました（${reason}）`);
  } finally {
    await homePage?.close().catch(() => undefined);
  }
}

async function openNotebooksFilesView(page: Page, folderUrl: string): Promise<void> {
  if (await isNotebooksFilesView(page, folderUrl)) return;
  await waitUntilSpecifiedFolderReady(page, folderUrl);
}

async function uploadPdfToSciSpace(page: Page, pdfPath: string): Promise<void> {
  await clickFolderFilesTab(page);
  await uploadViaChooserOrInput(page, pdfPath, [
    /Upload PDFs/i,
    /Upload papers/i,
    /Upload PDF/i,
    /Add papers/i,
    /PDF をアップロード/,
    /論文をアップロード/,
  ]);
}

function usableSciSpacePaste(
  card: ReturnType<typeof extractSciSpaceCardMeta>,
  filename: string,
): string {
  const stem = filename.replace(/\.pdf$/i, "").toLowerCase();
  const titleKey = card.title.replace(/\.pdf$/i, "").trim().toLowerCase();
  const titleIsFile = !titleKey || titleKey === stem || titleKey === filename.toLowerCase();
  if (titleIsFile && !card.authors && !card.venue && !card.publicationYear) return "";
  return card.paste.slice(0, 4000);
}

async function setFilesSearch(
  page: Page,
  folderUrl: string,
  query: string,
  opts?: { restoreOnFail?: boolean },
): Promise<boolean> {
  const shouldRestore = opts?.restoreOnFail ?? (query !== "");
  const typed = await Promise.race([
    page
      .evaluate((q) => {
        const vis = (el: Element) => {
          const s = window.getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return s.visibility !== "hidden" && s.display !== "none" && r.width > 2 && r.height > 2;
        };
        const upload = Array.from(document.querySelectorAll("button, a, [role='button']")).find((el) => {
          const t = (el.textContent || "").replace(/\s+/g, " ").trim();
          return vis(el) && /^Upload PDFs$/i.test(t);
        });
        if (!upload) return false;
        let root: HTMLElement | null = upload.parentElement;
        let inputs: HTMLInputElement[] = [];
        for (let i = 0; i < 12 && root; i++) {
          inputs = Array.from(root.querySelectorAll("input")).filter((inp) => {
            if (!vis(inp)) return false;
            const hint = `${inp.type} ${inp.placeholder} ${inp.getAttribute("aria-label") ?? ""} ${inp.className}`;
            if (/chat|ask|message|prompt|composer|column/i.test(hint)) return false;
            return inp.type === "search" || inp.type === "text" || /search|filter|find|検索|file|folder/i.test(hint);
          });
          if (inputs.length) break;
          root = root.parentElement;
        }
        const el = inputs[0];
        if (!el) return false;
        const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        desc?.set?.call(el, q);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }, query)
      .catch(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3_000)),
  ]);
  if (!typed) return false;
  await sleep(800);
  if (query !== "" && (await hasFilesNoResults(page))) {
    return false;
  }
  if (!(await isNotebooksFilesView(page, folderUrl))) {
    warn("SciSpace: 検索でフォルダの Files を出たので戻ります");
    if (shouldRestore) {
      await restoreFolderFilesTable(page, folderUrl);
    }
    return false;
  }
  return true;
}

async function closeFilesColumnSettings(page: Page): Promise<void> {
  const heading = page.getByRole("heading", { name: /Column Settings/i }).first();
  const searchCols = page.getByPlaceholder(/Search columns/i).first();
  const open =
    (await heading.isVisible({ timeout: 300 }).catch(() => false)) ||
    (await searchCols.isVisible({ timeout: 200 }).catch(() => false));
  if (!open) return;
  log("SciSpace: Column Settings を閉じます");
  await page.keyboard.press("Escape").catch(() => undefined);
  await sleep(250);
}

async function revealFilesToolbarSearch(page: Page): Promise<void> {
  const sort = page.getByRole("button", { name: /^Sort$/i }).first();
  if (!(await sort.isVisible({ timeout: 500 }).catch(() => false))) return;
  const sortBox = await sort.boundingBox().catch(() => null);
  const inputs = page.locator("input:visible");
  const n = await inputs.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const box = await inputs.nth(i).boundingBox().catch(() => null);
    if (!box) continue;
    const hint = [
      (await inputs.nth(i).getAttribute("type").catch(() => "")) || "",
      (await inputs.nth(i).getAttribute("placeholder").catch(() => "")) || "",
      (await inputs.nth(i).getAttribute("aria-label").catch(() => "")) || "",
    ].join(" ");
    if (/column|chat|composer/i.test(hint)) continue;
    const nearSort = Boolean(sortBox && Math.abs(box.y - sortBox.y) < 90 && box.x >= sortBox.x - 40);
    if (nearSort) return;
  }
  const opened = await page
    .evaluate(() => {
      const vis = (el: Element) => {
        const s = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.visibility !== "hidden" && s.display !== "none" && r.width > 2 && r.height > 2;
      };
      const sortBtn = Array.from(document.querySelectorAll("button, [role='button']")).find(
        (el) => vis(el) && /^Sort$/i.test((el.textContent || "").replace(/\s+/g, " ").trim()),
      );
      if (!sortBtn) return "no-sort";
      const sortBox = sortBtn.getBoundingClientRect();
      const toolbar = sortBtn.parentElement ?? document.body;
      const candidates = Array.from(toolbar.querySelectorAll("button, [role='button'], [aria-label]"));
      const search = candidates.find((el) => {
        if (!vis(el) || el === sortBtn) return false;
        const r = el.getBoundingClientRect();
        if (Math.abs(r.top - sortBox.top) > 24) return false;
        if (r.left < sortBox.right - 4 || r.left > sortBox.right + 88) return false;
        const label = `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${(el.textContent || "").trim()}`;
        if (/column|setting|export|sort|quality|language/i.test(label)) return false;
        if (/search|検索|filter|find/i.test(label)) return true;
        return (el.textContent || "").trim() === "" && r.width <= 48 && r.height <= 48;
      });
      if (!search) return "no-btn";
      (search as HTMLElement).click();
      return "clicked";
    })
    .catch(() => "err");
  if (opened === "clicked") {
    log("SciSpace: Files の検索欄を開きます");
    await sleep(400);
  }
}

async function loadMoreFilesUntilName(page: Page, filename: string, title = ""): Promise<boolean> {
  if (await filesNameVisible(page, filename, title)) return true;
  for (let i = 0; i < 12; i++) {
    const more = page.getByRole("button", { name: /^Load More$/i }).first();
    if (!(await more.isVisible({ timeout: 400 }).catch(() => false))) break;
    log(`SciSpace: Files の Load More を押します (${i + 1})`);
    await more.click({ timeout: 4_000 }).catch(() => undefined);
    await sleep(1_100);
    if (await filesNameVisible(page, filename, title)) return true;
  }
  return filesNameVisible(page, filename, title);
}

export async function fillFilesListSearch(
  page: Page,
  folderUrl: string,
  query: string,
  opts?: { restoreOnFail?: boolean },
): Promise<boolean> {
  const shouldRestore = opts?.restoreOnFail ?? (query !== "");
  await closeFilesColumnSettings(page);
  const search = page.locator('input[data-test-id="folder-toolbar-search-input"]').first();
  if (!(await search.isVisible().catch(() => false))) {
    const trigger = page.locator('button[data-test-id="folder-toolbar-search-trigger"]').first();
    if (await trigger.isVisible().catch(() => false)) {
      await trigger.click({ timeout: 4_000 }).catch(() => undefined);
    }
  }
  if (await search.isVisible().catch(() => false)) {
    await search.fill(query, { timeout: 4_000 });
    await sleep(900);
    if (await isNotebooksFilesView(page, folderUrl)) return true;
    if (query !== "" && (await hasFilesNoResults(page))) {
      return false;
    }
    if (shouldRestore) {
      await restoreFolderFilesTable(page, folderUrl);
    }
    return false;
  }
  await revealFilesToolbarSearch(page);
  const sort = page.getByRole("button", { name: /^Sort$/i }).first();
  if (await sort.isVisible({ timeout: 800 }).catch(() => false)) {
    const sortBox = await sort.boundingBox().catch(() => null);
    const inputs = page.locator("input:visible");
    const n = await inputs.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const el = inputs.nth(i);
      const box = await el.boundingBox().catch(() => null);
      if (!box) continue;
      const hint = [
        (await el.getAttribute("type").catch(() => "")) || "",
        (await el.getAttribute("placeholder").catch(() => "")) || "",
        (await el.getAttribute("aria-label").catch(() => "")) || "",
      ].join(" ");
      if (!isFilesListSearchHint(hint) && !/^(search|text)$/i.test(hint.trim().split(/\s+/)[0] ?? "")) {
        continue;
      }
      if (/column/i.test(hint)) continue;
      const nearSort = Boolean(sortBox && Math.abs(box.y - sortBox.y) < 90 && box.x >= sortBox.x - 40);
      const inFilesHeader = box.x > 220 && box.y > 70 && box.y < 320;
      if (!nearSort && !inFilesHeader) continue;
      await el.fill(query).catch(() => undefined);
      await sleep(900);
      if (await isNotebooksFilesView(page, folderUrl)) return true;
      if (query !== "" && (await hasFilesNoResults(page))) {
        return false;
      }
      warn("SciSpace: 一覧検索で Files を出たので戻ります");
      if (shouldRestore) {
        await restoreFolderFilesTable(page, folderUrl);
      }
      return false;
    }
  }
  return setFilesSearch(page, folderUrl, query, opts);
}

export async function clickFilesSearchClearButton(page: Page): Promise<boolean> {
  const candidates = [
    page.locator('button[data-test-id="folder-toolbar-search-clear"]'),
    page.locator('button[aria-label*="clear" i]'),
    page.locator('button[aria-label*="クリア" i]'),
    page.locator('button[title*="clear" i]'),
    page.locator('button[title*="クリア" i]'),
    page.locator('button:has-text("×")'),
  ];
  for (const loc of candidates) {
    const el = loc.first();
    if (await el.isVisible({ timeout: 0 }).catch(() => false)) {
      await el.click({ timeout: 1000 }).catch(() => undefined);
      return true;
    }
  }
  return false;
}

export async function clearFilesListSearch(page: Page, folderUrl: string): Promise<boolean> {
  await clickFilesSearchClearButton(page).catch(() => false);
  await fillFilesListSearch(page, folderUrl, "", { restoreOnFail: false });
  await sleep(400);
  return isNotebooksFilesView(page, folderUrl);
}

function filenameNeedles(filename: string, title = ""): string[] {
  return [...new Set([filename, filename.replace(/\.pdf$/i, ""), title].filter((s) => s.trim().length >= 4))];
}

async function filesNameVisible(page: Page, filename: string, title = ""): Promise<boolean> {
  const needles = filenameNeedles(filename, title);
  for (const needle of needles) {
    const loc = page.getByText(needle, { exact: false }).first();
    if (!(await loc.isVisible({ timeout: 800 }).catch(() => false))) continue;
    await loc.scrollIntoViewIfNeeded().catch(() => undefined);
    await sleep(300);
    return true;
  }
  return false;
}

async function filesRowAuthorsExpanded(page: Page, filename: string, title = ""): Promise<boolean> {
  const needles = filenameNeedles(filename, title);
  return page
    .evaluate((needles: string[]) => {
      const vis = (el: Element) => {
        const s = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) !== 0 && r.width > 2 && r.height > 2;
      };
      const nodes = Array.from(document.querySelectorAll("a, span, div, p, td, li, h2, h3, button, [role='button']"));
      const nameEl = nodes.find((el) => {
        if (!vis(el)) return false;
        const t = ((el as HTMLElement).innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        return needles.some((n) => n && (t === n || t.endsWith(n) || t.includes(n)));
      }) as HTMLElement | undefined;
      if (!nameEl) return false;
      let cur: HTMLElement | null = nameEl;
      for (let i = 0; i < 14 && cur; i++) {
        const row = (cur.innerText || "").replace(/\s+/g, " ");
        if (/Show\s*Less/i.test(row) && needles.some((n) => n && row.includes(n))) return true;
        cur = cur.parentElement;
      }
      return false;
    }, needles)
    .catch(() => false);
}

async function expandFilesRowAuthors(page: Page, filename: string, title = ""): Promise<boolean> {
  const needles = [filename, filename.replace(/\.pdf$/i, ""), title].filter((s) => s.trim().length >= 4);
  if (await filesRowAuthorsExpanded(page, filename, title)) return true;
  const clicked = await page
    .evaluate((needles: string[]) => {
      const vis = (el: Element) => {
        const s = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) !== 0 && r.width > 2 && r.height > 2;
      };
      const moreOnly = /^(?:\.{2,3}|\u2026)?\s*\+\s*\d+\s*More\s*$/i;
      const nodes = Array.from(document.querySelectorAll("a, span, div, p, td, li, h2, h3, button, [role='button']"));
      const nameHits = nodes.filter((el) => {
        if (!vis(el)) return false;
        const t = ((el as HTMLElement).innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        return needles.some((n) => n && (t === n || t.endsWith(n) || t.includes(n))) && t.length < 180;
      }) as HTMLElement[];
      nameHits.sort((a, b) => {
        const ta = ((a.innerText || a.textContent || "").length);
        const tb = ((b.innerText || b.textContent || "").length);
        return ta - tb;
      });
      const nameEl = nameHits[0];
      if (!nameEl) return "no-name";
      let row: HTMLElement | null = nameEl;
      for (let i = 0; i < 14 && row && row !== document.body; i++) {
        const t = (row.innerText || "").replace(/\s+/g, " ");
        if (/\+\s*\d+\s*More\b/i.test(t) || /Show\s*Less/i.test(t)) break;
        row = row.parentElement;
      }
      if (!row) return "no-row";
      if (/Show\s*Less/i.test(row.innerText || "")) return "already";

      const onlys = Array.from(row.querySelectorAll("button, a, span, div, [role='button']")).filter((el) => {
        if (!vis(el)) return false;
        const t = ((el as HTMLElement).innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        return moreOnly.test(t);
      }) as HTMLElement[];
      onlys.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      if (onlys[0]) {
        onlys[0].click();
        return "clicked-el";
      }

      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.textContent || "";
        const m = text.match(/\+\s*\d+\s*More/i);
        if (!m || m.index == null) continue;
        const range = document.createRange();
        range.setStart(node, m.index);
        range.setEnd(node, m.index + m[0].length);
        const rect = range.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) continue;
        const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) as HTMLElement | null;
        if (!top) continue;
        top.click();
        return "clicked-point";
      }
      return "no-ctrl";
    }, needles)
    .catch(() => "err");

  if (clicked === "already") return true;
  let didClick = clicked === "clicked-el" || clicked === "clicked-point";
  if (!didClick) {
    const name = page.getByText(filename, { exact: false }).first();
    const nameBox = await name.boundingBox().catch(() => null);
    if (nameBox) {
      const loc = page.getByText(/\+\s*\d+\s*More/i);
      const n = Math.min(await loc.count().catch(() => 0), 24);
      for (let i = 0; i < n; i++) {
        const box = await loc.nth(i).boundingBox().catch(() => null);
        if (!box) continue;
        if (Math.abs(box.y + box.height / 2 - (nameBox.y + nameBox.height / 2)) > 72) continue;
        await loc
          .nth(i)
          .click({
            timeout: 2_000,
            position: { x: Math.max(4, box.width - 10), y: Math.max(2, Math.min(box.height / 2, box.height - 2)) },
          })
          .catch(() => undefined);
        didClick = true;
        break;
      }
    }
  }
  if (!didClick) return false;
  log("SciSpace: 省略著者（+N More）を展開します");
  const until = Date.now() + 4_000;
  while (Date.now() < until) {
    if (await filesRowAuthorsExpanded(page, filename, title)) return true;
    await sleep(200);
  }
  return filesRowAuthorsExpanded(page, filename, title);
}

async function scrollFilesForName(page: Page, filename: string, title = ""): Promise<boolean> {
  if (await filesNameVisible(page, filename, title)) return true;
  const firstPdf = page.getByText(/\.pdf\b/).first();
  if (await firstPdf.isVisible({ timeout: 800 }).catch(() => false)) {
    await firstPdf.hover().catch(() => undefined);
    await sleep(200);
  }
  for (let i = 0; i < 8; i++) {
    if (await filesNameVisible(page, filename, title)) return true;
    await page.mouse.wheel(0, 900);
    await sleep(160);
  }
  return filesNameVisible(page, filename, title);
}

export async function filterFilesList(page: Page, folderUrl: string, filename: string, title = ""): Promise<void> {
  await closeFilesColumnSettings(page);
  if (!(await isNotebooksFilesView(page, folderUrl))) {
    await restoreFolderFilesTable(page, folderUrl);
  }
  if (await filesNameVisible(page, filename, title)) return;

  const stem = filename.replace(/\.pdf$/i, "");
  const queries = [title.slice(0, 48), stem, filename, stem.replace(/\./g, " ")].filter((q) => q.trim().length >= 4);

  try {
    let allQueriesEmpty = queries.length > 0;
    for (const q of queries) {
      if (!(await isNotebooksFilesView(page, folderUrl))) {
        await restoreFolderFilesTable(page, folderUrl);
      }
      if (!(await isNotebooksFilesView(page, folderUrl))) {
        warn(`SciSpace: Files 表に戻れず検索できませんでした（${filename}）`);
        return;
      }
      log(`SciSpace: Files 検索を実行します (${q})`);
      const searchSuccess = await fillFilesListSearch(page, folderUrl, q);
      await sleep(400);

      const noResults = await hasFilesNoResults(page);
      if (noResults) {
        log(`SciSpace: Files 検索が 0 件でした (${q})。検索欄を空にして表を戻します`);
        await clearFilesListSearch(page, folderUrl);
        continue;
      }
      allQueriesEmpty = false;

      if (searchSuccess && (await filesNameVisible(page, filename, title))) {
        return;
      }

      await clearFilesListSearch(page, folderUrl);
    }

    await clearFilesListSearch(page, folderUrl);

    if (allQueriesEmpty) {
      log(`SciSpace: Files 一覧に見つかりません（${filename}）`);
      return;
    }

    await closeFilesColumnSettings(page);
    const listing = await pageText(page);
    if (
      filesListNeedsLoadMore(listing) ||
      (await page.getByRole("button", { name: /^Load More$/i }).first().isVisible({ timeout: 400 }).catch(() => false))
    ) {
      if (await loadMoreFilesUntilName(page, filename, title)) return;
    }
    await scrollFilesForName(page, filename, title);

    if (!(await filesNameVisible(page, filename, title))) {
      log(`SciSpace: Files 一覧に見つかりません（${filename}）`);
    }
  } finally {
    if (!(await filesNameVisible(page, filename, title).catch(() => false))) {
      await clearFilesListSearch(page, folderUrl).catch(() => undefined);
    }
  }
}

type FilesCardCandidates = { texts: string[]; dois: string[] };
type FilesCardEntry = { text: string; dois: string[] };

/**
 * Files 表の祖先要素ごとの候補から、この論文の行だけを残す。
 * ほかの PDF のファイル名を含む（表全体など広すぎる）候補は、DOI リンクを捨て、文はこの論文の行までに切る。
 * 1 つの候補に別々の DOI が並ぶ場合もどれがこの論文の DOI か決められないので DOI は使わない。
 */
export function selectOwnRowCandidates(entries: FilesCardEntry[], filename: string): FilesCardCandidates {
  const texts: string[] = [];
  const dois: string[] = [];
  for (const e of entries) {
    if (containsForeignPdf(e.text, filename)) {
      // 表全体など広すぎる候補: 文はこの論文の行（次のほかの PDF の手前）までに切り、DOI リンクは捨てる
      const own = isolateSciSpaceCardTextKeepLines(e.text, filename);
      if (own.trim() && !containsForeignPdf(own, filename)) texts.push(own);
      continue;
    }
    texts.push(e.text);
    const found = Array.from(new Set(e.dois.map((d) => doiFromHrefOrText(d).toLowerCase()).filter(Boolean)));
    if (found.length === 1) dois.push(...e.dois.filter((d) => doiFromHrefOrText(d)));
  }
  return { texts, dois };
}


async function readFilesRowCardText(page: Page, filename: string): Promise<string> {
  const name = page.getByText(filename, { exact: false }).first();
  if (!(await name.isVisible({ timeout: 800 }).catch(() => false))) return "";
  const handle = await name.elementHandle().catch(() => null);
  if (handle) {
    const band = String(
      await handle
        .evaluate((el, fname) => {
          const own = fname.replace(/\s+/g, "");
          const r = el.getBoundingClientRect();
          const mid = r.top + r.height / 2;
          const seen = new Set<string>();
          const parts: { x: number; t: string }[] = [];
          const walk = (root: Document | ShadowRoot) => {
            for (const n of Array.from(root.querySelectorAll("*"))) {
              if (n.shadowRoot) walk(n.shadowRoot);
              const hr = n.getBoundingClientRect();
              if (hr.height < 4 || hr.width < 4) continue;
              if (Math.abs(hr.top + hr.height / 2 - mid) > 52) continue;
              if (n.children.length > 4) continue;
              const t = ((n as HTMLElement).innerText || "").replace(/\s+/g, " ").trim();
              if (!t || t.length > 1600 || seen.has(t)) continue;
              // 表全体のようにほかの PDF のファイル名を含む要素は、ほかの行の文が混ざるので使わない
              if (/\.pdf/i.test(t.replace(/\s+/g, "").split(own).join(""))) continue;
              seen.add(t);
              parts.push({ x: hr.left, t });
            }
          };
          walk(document);
          parts.sort((a, b) => a.x - b.x || a.t.length - b.t.length);
          return parts.map((p) => p.t).join("\n");
        }, filename)
        .catch(() => ""),
    ).trim();
    await handle.dispose().catch(() => undefined);
    const isolated = isolateSciSpaceCardText(band, filename);
    const raw = rawFilesCardPaste(band, filename) || rawFilesCardPaste(isolated, filename);
    if (raw) return raw;
  }
  let loc = name;
  let best = "";
  for (let i = 0; i < 12; i++) {
    const t = ((await loc.innerText({ timeout: 1_500 }).catch(() => "")) || "").trim();
    const raw = rawFilesCardPaste(t, filename);
    if (raw && !containsForeignPdf(raw, filename)) {
      return raw;
    }
    const isolated = isolateSciSpaceCardText(t, filename);
    if (!isolated) {
      loc = loc.locator("xpath=..");
      continue;
    }
    const stem = filename.replace(/\.pdf$/i, "");
    if (!isolated.includes(filename) && !isolated.includes(stem)) {
      loc = loc.locator("xpath=..");
      continue;
    }
    if (containsForeignPdf(isolated, filename)) {
      loc = loc.locator("xpath=..");
      continue;
    }
    if (isolated.length > best.length) best = isolated;
    loc = loc.locator("xpath=..");
  }
  return best.slice(0, 4000);
}

export async function collectFilesCardCandidates(
  page: Page,
  filename: string,
  title = "",
): Promise<FilesCardCandidates> {
  const stem = filename.replace(/\.pdf$/i, "");
  const empty: FilesCardEntry[] = [];
  const fromDom = selectOwnRowCandidates(await Promise.race([
    page
      .evaluate(
        ({ filename: name, stem: st, title: ti }) => {
          const entries: { text: string; dois: string[] }[] = [];
          const seen = new Set<string>();
          const doisIn = (root: Element) => {
            const out: string[] = [];
            for (const a of Array.from(root.querySelectorAll("a[href]"))) {
              const href = (a as HTMLAnchorElement).href || "";
              if (/doi\.org\/10\.|doi:10\./i.test(href)) out.push(href);
            }
            return out;
          };
          const pushEntry = (root: Element) => {
            const t = ((root as HTMLElement).innerText ?? "").trim();
            if (!t || t.length > 8000 || seen.has(t)) return;
            seen.add(t);
            entries.push({ text: t.slice(0, 4000), dois: doisIn(root) });
          };
          const walkUp = (el: Element) => {
            let cur: HTMLElement | null = el as HTMLElement;
            for (let i = 0; i < 8 && cur && cur !== document.body; i++) {
              pushEntry(cur);
              cur = cur.parentElement;
            }
          };
          const matches = (t: string) =>
            t === name || t === st || t.endsWith(name) || (ti && t.includes(ti));

          const nameHits = Array.from(
            document.querySelectorAll("a, span, div, p, td, li, h2, h3, h4"),
          ).filter((el) => matches((el.textContent ?? "").replace(/\s+/g, " ").trim()));
          for (const el of nameHits) walkUp(el);

          for (const el of Array.from(
            document.querySelectorAll("tr, [role='row'], li, article, [role='listitem']"),
          )) {
            const t = ((el as HTMLElement).innerText ?? "").trim();
            if (!t.includes(name) && !(st && t.includes(st)) && !(ti && t.includes(ti))) continue;
            pushEntry(el);
          }

          if (entries.length === 0) {
            const hay = document.body?.innerText ?? "";
            const idx =
              hay.indexOf(name) >= 0
                ? hay.indexOf(name)
                : hay.indexOf(st) >= 0
                  ? hay.indexOf(st)
                  : ti
                    ? hay.indexOf(ti)
                    : -1;
            if (idx >= 0) entries.push({ text: hay.slice(idx, idx + 2500).trim(), dois: [] });
          }
          return entries.slice(0, 60);
        },
        { filename, stem, title },
      )
      .catch(() => empty),
    new Promise<FilesCardEntry[]>((resolve) => setTimeout(() => resolve(empty), 5_000)),
  ]), filename);
  const row = await readFilesRowCardText(page, filename);
  return {
    texts: [row, ...fromDom.texts].filter((t) => t.trim()),
    dois: fromDom.dois.slice(0, 20),
  };
}

async function collectRecordHrefRows(page: Page): Promise<{ href: string; text: string; row: string }[]> {
  const fromDom = await page
    .evaluate(() =>
      Array.from(document.querySelectorAll("a[href]")).map((a) => {
        const el = a as HTMLAnchorElement;
        const row = el.closest("tr, li, article, [role='row']") as HTMLElement | null;
        return {
          href: el.href || "",
          text: (el.innerText || "").slice(0, 200),
          row: (row?.innerText || "").slice(0, 800),
        };
      }),
    )
    .catch(() => [] as { href: string; text: string; row: string }[]);
  const extra: { href: string; text: string; row: string }[] = [];
  const recs = page.locator('a[href*="/records/"]');
  const n = Math.min(await recs.count().catch(() => 0), 80);
  const base = (() => {
    try {
      return page.url();
    } catch {
      return "https://scispace.com/";
    }
  })();
  for (let i = 0; i < n; i++) {
    const raw = (await recs.nth(i).getAttribute("href").catch(() => "")) || "";
    let href = raw;
    try {
      href = new URL(raw, base).href;
    } catch {
      href = raw;
    }
    const text = ((await recs.nth(i).innerText().catch(() => "")) || "").slice(0, 200);
    extra.push({ href, text, row: text });
  }
  return [...fromDom, ...extra];
}

async function findSciSpaceRecordUrl(
  page: Page,
  folderUrl: string,
  filename: string,
): Promise<string> {
  const fromList = pickSciSpaceRecordUrl(await collectRecordHrefRows(page), filename);
  if (fromList) return fromList;

  const popupP = page.context().waitForEvent("page", { timeout: 8_000 }).catch(() => null);
  const name = page.getByText(filename, { exact: false }).first();
  if (await name.isVisible({ timeout: 0 }).catch(() => false)) {
    await name.click({ timeout: 8_000 }).catch(() => undefined);
  } else {
    const stem = filename.replace(/\.pdf$/i, "");
    await page.getByText(stem, { exact: false }).first().click({ timeout: 8_000 }).catch(() => undefined);
  }
  await page.waitForTimeout(1200);
  if (isSciSpaceRecordUrl(page.url())) {
    const url = canonicalSciSpaceRecordUrl(page.url());
    await page.goto(folderUrl, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    return url;
  }
  const popup = await popupP;
  if (popup) {
    await popup.waitForLoadState("domcontentloaded").catch(() => undefined);
    const href = popup.url();
    await popup.close().catch(() => undefined);
    if (isSciSpaceRecordUrl(href)) return canonicalSciSpaceRecordUrl(href);
  }
  return pickSciSpaceRecordUrl(await collectRecordHrefRows(page), filename);
}

async function readFilesRowTldr(page: Page, filename: string): Promise<string> {
  const opener = /((?:The paper|This paper|The study|This study|本研究[はが]|本論文[はが])[\s\S]{40,1500})/;
  const name = page.getByText(filename, { exact: false }).first();
  if (!(await name.isVisible({ timeout: 500 }).catch(() => false))) return "";
  let loc = name;
  for (let i = 0; i < 12; i++) {
    if (!(await loc.count().catch(() => 0))) break;
    const t = ((await loc.innerText({ timeout: 1_500 }).catch(() => "")) || "").trim();
    const pdfs = t.match(/[\w.-]+\.pdf/gi) || [];
    const uniq = [...new Set(pdfs.map((p) => p.toLowerCase()))];
    if (uniq.length > 1) {
      loc = loc.locator("xpath=..");
      continue;
    }
    const m = t.replace(/\s+/g, " ").match(opener);
    if (
      m?.[1] &&
      pageShowsPdfFilename(t, filename)
    ) {
      return m[1].replace(/\s+/g, " ").trim().slice(0, 2000);
    }
    loc = loc.locator("xpath=..");
  }
  return "";
}

export async function readFilesColumnTldr(page: Page, filename: string): Promise<string> {
  const raw = String(
    await page
      .evaluate(
        `(function () {
      const name = ${JSON.stringify(filename)};
      const matchesFilename = ${pageShowsPdfFilename.toString()};
      const opener = /^(The paper|This paper|The study|This study|本研究|本論文)\\b/i;
      const looksName = (t) => {
        return matchesFilename(t, name);
      };
      const nodes = Array.from(document.querySelectorAll("a, span, div, p, td, li, h2, h3, h4"));
      const hit = nodes.find((el) => looksName(el.textContent || "") &&
        !Array.from(el.children).some((child) => looksName(child.textContent || "")));
      // Read short terminal responses too; the prose heuristic below deliberately
      // ignores short text and cannot distinguish them from a pending empty cell.
      const row = hit && hit.closest('tr, [role="row"]');
      const rendered = row && row.querySelector('[data-markdown-renderer-content="true"]');
      if (rendered) return (rendered.innerText || rendered.textContent || "").trim().slice(0, 2000);
      const fromKids = (root) => {
        const whole = ((root.innerText || "") + "");
        const pdfs = whole.match(/[\\w.-]+\\.pdf/gi) || [];
        const uniq = [];
        for (const p of pdfs) {
          const k = p.toLowerCase();
          if (uniq.indexOf(k) < 0) uniq.push(k);
        }
        if (uniq.length > 1) return "";
        const kids = Array.from(root.children || []);
        let openerHit = "";
        for (const k of kids) {
          const t = ((k.innerText || "") + "").replace(/\\s+/g, " ").trim();
          if (t.length < 80) continue;
          if (t.indexOf(name) >= 0) continue;
          if (/pdf upload|uploaded on/i.test(t)) continue;
          if ((t.match(/[\\w.-]+\\.pdf/gi) || []).length) continue;
          if (opener.test(t) && t.length > openerHit.length) openerHit = t;
        }
        if (openerHit) return openerHit.slice(0, 2000);
        return "";
      };
      let cur = hit;
      for (let i = 0; i < 12 && cur && cur !== document.body; i++) {
        const got = fromKids(cur);
        if (got) return got;
        cur = cur.parentElement;
      }
      const rows = Array.from(document.querySelectorAll('[role="row"], tr, article, li'));
      for (const row of rows) {
        const text = ((row.innerText || "") + "").trim();
        if (!matchesFilename(text, name)) continue;
        const got = fromKids(row);
        if (got) return got;
        const m = text.replace(/\\s+/g, " ").match(/((?:The paper|This paper|本研究[はが]|本論文[はが])[\\s\\S]{40,1500})/);
        if (m && m[1]) return m[1].replace(/\\s+/g, " ").trim().slice(0, 2000);
      }
      return "";
    })()`,
      )
      .catch(() => ""),
  ).trim();
  return raw;
}

/**
 * 別の論文と同じ DOI が付いていて、この PDF 本文では確かめられない DOI を外す（#369 で付いた誤りの補修）。
 * state.doi は一度入ると上書きされないので、外さないと取り直しても同じ DOI が残る。
 */
export function dropUngroundedSharedDoi(state: PaperState, paperDir: string, pdfText: string | undefined): boolean {
  const doi = state.doi.trim();
  if (!doi || !pdfText || isDoiGroundedInPdfText(doi, pdfText)) return false;
  let shared = false;
  try {
    shared = doiSharedWithOtherPapers(dirname(paperDir), basename(paperDir), doi);
  } catch {
    return false;
  }
  if (!shared) return false;
  warn(`SciSpace: DOI ${doi} はほかの論文にも付いていて、この PDF 本文に無いので外して取り直します`);
  state.doi = "";
  return true;
}

export type ArchivedPdfReadResult =
  | { ok: true; buffer: Buffer; bytesRead: number }
  | { ok: false; reason: Exclude<ArchivedPdfSkipReason, "no_record">; bytesRead: number };

/**
 * 保管先の PDF を読み取り専用で 1 回だけ Buffer として読み、記録のサイズ・SHA-256 と照合する。
 * 例外メッセージにパスが含まれうるため、呼び出し元のログには理由（reason）のみを出しパスを出さない。
 */
export function readArchivedPdfBuffer(record: {
  path: string;
  bytes: number;
  sha256?: string;
}): ArchivedPdfReadResult {
  let buf: Buffer;
  try {
    buf = readFileSync(record.path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return {
      ok: false,
      reason: code === "ENOENT" ? "missing" : "unreadable",
      bytesRead: 0,
    };
  }
  if (buf.length !== record.bytes) {
    return { ok: false, reason: "size_mismatch", bytesRead: buf.length };
  }
  if (typeof record.sha256 === "string" && record.sha256.trim() !== "") {
    const actualSha = createHash("sha256").update(buf).digest("hex").toLowerCase();
    const expectedSha = record.sha256.trim().toLowerCase();
    if (actualSha !== expectedSha) {
      return { ok: false, reason: "sha256_mismatch", bytesRead: buf.length };
    }
  }
  return { ok: true, buffer: buf, bytesRead: buf.length };
}

function isRegularFilePath(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export async function captureSciSpaceCardMeta(
  page: Page,
  opts: {
    folderUrl: string;
    filename: string;
    paperDir: string;
    state: PaperState;
    pdfPath?: string;
    allowArchivedPdf?: boolean;
  },
): Promise<number> {
  const { folderUrl, filename, paperDir, state } = opts;
  let pdfText: string | undefined;
  let archivedPdfBytes = 0;
  let localPdfPath: string | undefined;
  let archivedBuffer: Buffer | undefined;
  if (opts.allowArchivedPdf) {
    localPdfPath =
      typeof opts.pdfPath === "string" && opts.pdfPath.trim() !== ""
        ? opts.pdfPath
        : typeof state.inboxPdfPath === "string" &&
            state.inboxPdfPath.trim() !== "" &&
            isRegularFilePath(state.inboxPdfPath)
          ? state.inboxPdfPath
          : undefined;
    if (localPdfPath) {
      pdfText = await extractPdfText(localPdfPath);
      if (pdfText !== undefined && state.archivedPdfSkip) {
        delete state.archivedPdfSkip;
      }
    } else if (validArchive(state.artifactArchive) && state.artifactArchive.files.pdf) {
      const readRes = readArchivedPdfBuffer(state.artifactArchive.files.pdf);
      archivedPdfBytes = readRes.bytesRead;
      if (readRes.ok) {
        archivedBuffer = readRes.buffer;
        pdfText = await extractPdfText(archivedBuffer);
        delete state.archivedPdfSkip;
      } else {
        state.archivedPdfSkip = { reason: readRes.reason, at: new Date().toISOString() };
        warn(`${filename}: 保管先の PDF を使えないため PDF 本文なしで補修を続けます (${readRes.reason})`);
      }
    } else {
      state.archivedPdfSkip = { reason: "no_record", at: new Date().toISOString() };
      warn(`${filename}: 保管先の PDF 記録がないため PDF 本文なしで補修を続けます (no_record)`);
    }
  } else {
    localPdfPath = "pdfPath" in opts ? opts.pdfPath : state.inboxPdfPath;
    pdfText = localPdfPath ? await extractPdfText(localPdfPath) : undefined;
  }
  dropUngroundedSharedDoi(state, paperDir, pdfText);
  try {
    if (!(await recoverStuckPage(page))) {
      throw new Error("ブラウザが閉じられています");
    }
    await openNotebooksFilesView(page, folderUrl);
    const searchTitle = filesSearchHint(state);
    await filterFilesList(page, folderUrl, filename, searchTitle);
    await expandFilesRowAuthors(page, filename, searchTitle);
    if (looksLikeSciSpaceNav(state.tldr) || looksLikeUnansweredSciSpaceResponse(state.tldr)) state.tldr = "";
    if (!(await isNotebooksFilesView(page, folderUrl))) {
      warn("SciSpace: Files 以外の画面に出たのでフォルダへ戻ります");
      await openNotebooksFilesView(page, folderUrl);
    }
    log("SciSpace: Files の TL;DR 列をコピーします");
    let filesTldr = "";
    let filesTldrUnanswered = false;
    const until = Date.now() + 60_000;
    let missingNameStreak = 0;
    while (Date.now() < until) {
      if (!(await isNotebooksFilesView(page, folderUrl))) {
        await restoreFolderFilesTable(page, folderUrl);
      }
      if (!(await filesNameVisible(page, filename, searchTitle))) {
        await filterFilesList(page, folderUrl, filename, searchTitle);
        if (!(await filesNameVisible(page, filename, searchTitle))) {
          missingNameStreak += 1;
          if (missingNameStreak >= 2) {
            warn(`SciSpace: Files に ${filename} が見つからないので TL;DR 待ちを打ち切ります`);
            break;
          }
        } else {
          missingNameStreak = 0;
        }
      } else {
        missingNameStreak = 0;
      }
      await expandFilesRowAuthors(page, filename, searchTitle);
      filesTldr = await readFilesColumnTldr(page, filename);
      if (!looksLikeUnansweredSciSpaceResponse(filesTldr) && !(descriptionUsable(filesTldr) || tldrUsable(filesTldr))) {
        filesTldr = await readFilesRowTldr(page, filename);
      }
      if (looksLikeUnansweredSciSpaceResponse(filesTldr)) {
        filesTldrUnanswered = true;
        filesTldr = "";
        log("SciSpace: Files の TL;DR は未回答なので、行の書誌を取得し要約は別経路で補います");
        break;
      }
      if (descriptionUsable(filesTldr) || tldrUsable(filesTldr)) break;
      await sleep(2_000);
    }
    if (!filesTldrUnanswered && !(descriptionUsable(filesTldr) || tldrUsable(filesTldr))) {
      const dump = String(
        await page
          .evaluate(
            `(function () {
        const name = ${JSON.stringify(filename)};
        const el = Array.from(document.querySelectorAll("a, span, div, p, td")).find(function (e) {
          const t = (e.textContent || "").replace(/\\s+/g, " ").trim();
          return t === name || t.indexOf(name) >= 0;
        });
        if (!el) {
          var hay = (document.body && document.body.innerText) || "";
          return "filename node なし bodyHas=" + (hay.indexOf(name) >= 0) + " stemHas=" + (hay.indexOf(${JSON.stringify(filename.replace(/\.pdf$/i, ""))}) >= 0) + " sample=" + hay.replace(/\\s+/g, " ").slice(0, 180);
        }
        var cur = el;
        var info = [];
        for (var i = 0; i < 8 && cur && cur !== document.body; i++) {
          var kids = Array.from(cur.children).map(function (k) {
            var t = ((k.innerText || "") + "").replace(/\\s+/g, " ").trim();
            return t.slice(0, 70) + " len=" + t.length;
          });
          info.push("L" + i + " kids=" + kids.length + " " + kids.join(" || "));
          cur = cur.parentElement;
        }
        return info.join("\\n");
      })()`,
          )
          .catch((e) => String(e)),
      );
      warn(`Files TL;DR 列が取れません（${filename}）\n${dump.slice(0, 1200)}`);
      await restoreFolderFilesTable(page, folderUrl);
      await filterFilesList(page, folderUrl, filename, searchTitle);
      if (!(await isNotebooksFilesView(page, folderUrl))) {
        throw new Error(`SciSpace の Files 表を開けません（${filename}）`);
      }
      filesTldr = await readFilesColumnTldr(page, filename);
    }
    // A virtualized row may disappear after restoring the table. Locate it with
    // the file search still active before deciding that the file is absent.
    if (!(await filesNameVisible(page, filename, searchTitle))) {
      await filterFilesList(page, folderUrl, filename, searchTitle);
    }
    if (!(await filesNameVisible(page, filename, searchTitle))) {
      const filled = await fillDummyCardFromKnownIds(filename, state.doi);
      if (filled) {
        applyExtractedCard(state, filename, extractSciSpaceCardMeta(filled, filename), [], pdfText);
        state.filesPaste = filled;
        log("SciSpace: Files に無いので既知の書誌を使います");
      } else {
        state.lastError = `SciSpace Files に ${filename} が見つかりません`;
        warn(state.lastError);
        saveState(state);
        return archivedPdfBytes;
      }
    }
    await expandFilesRowAuthors(page, filename, searchTitle);
    const found = await collectFilesCardCandidates(page, filename, searchTitle);
    let filesPaste = "";
    for (const t of found.texts) {
      filesPaste = rawFilesCardPaste(t, filename);
      if (filesPaste) break;
    }
    if (!filesPaste) {
      filesPaste = rawFilesCardPaste(pickBestSciSpaceCardText(found.texts, filename), filename);
    }
    if (!filesPaste && state.title && !isDummySciSpacePaste(state.title)) {
      const best = found.texts.find((t) => t.includes(state.title) && /Uploaded on|PDF UPLOAD/i.test(t)) || "";
      if (best && !isDummySciSpacePaste(best)) filesPaste = `${filename}\n${best}`.slice(0, 4000);
    }
    if (filesPaste && containsForeignPdf(filesPaste, filename)) {
      warn(`SciSpace Files の取得に他の PDF が混ざっていたので、${filename} のカードだけ使います`);
      filesPaste = rawFilesCardPaste(filesPaste, filename);
    }
    if (!filesPaste || isDummySciSpacePaste(filesPaste)) {
      if (filesPaste) warn("SciSpace Files がデモカード（Dewdney 等）なので捨てます");
      filesPaste = (await fillDummyCardFromKnownIds(filename, state.doi)) || "";
    }
    if (filesPaste && /Show\s*Less/i.test(filesPaste)) {
      filesPaste = preferExpandedAuthorPaste(filesPaste);
    }
    if (filesRowHasTruncatedAuthors(filesPaste)) {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          log("SciSpace: 省略著者の展開を再試行します");
          await page.waitForTimeout(1000);
        }
        await expandFilesRowAuthors(page, filename, searchTitle);
        const again = await collectFilesCardCandidates(page, filename, searchTitle);
        for (const t of again.texts) {
          const next = preferExpandedAuthorPaste(rawFilesCardPaste(t, filename));
          if (next && !filesRowHasTruncatedAuthors(next)) {
            filesPaste = next;
            break;
          }
          if (next && next.length > filesPaste.length) filesPaste = next;
        }
        filesPaste = preferExpandedAuthorPaste(filesPaste);
        if (!filesRowHasTruncatedAuthors(filesPaste)) break;
      }
    }
    if (filesRowHasTruncatedAuthors(filesPaste)) {
      const filled = await fillTruncatedAuthorsFromArxiv(filesPaste, filename);
      if (!filesRowHasTruncatedAuthors(filled)) {
        filesPaste = filled;
      } else {
        const fromCrossref = await fillTruncatedAuthorsFromCrossref(filesPaste, filename, state.doi);
        if (!filesRowHasTruncatedAuthors(fromCrossref)) {
          filesPaste = fromCrossref;
        } else {
          warn("SciSpace: 著者の +N More を展開できなかったので、省略表記のまま Edu Share に渡し著者名としては保存しません");
        }
      }
    }
    applyExtractedCard(state, filename, extractSciSpaceCardMeta(filesPaste, filename), found.dois, pdfText);
    if (descriptionUsable(filesTldr) || tldrUsable(filesTldr)) {
      const stripped = stripTldrSnippetNumbers(filesTldr).slice(0, 2000);
      if (
        !looksLikeUnansweredSciSpaceResponse(stripped) &&
        (pdfText === undefined || isDescriptionGroundedInPdfText(stripped, pdfText))
      ) {
        state.tldr = stripped;
        log("SciSpace: Files の TL;DR 列を使います");
      }
    }
    if (filesPaste && !isDummySciSpacePaste(filesPaste)) {
      state.filesPaste = filesPaste;
      log("SciSpace: Files 行を加工せず貼り付けます");
    }
    if (!rawFilesCardPaste(state.filesPaste, filename)) {
      throw new Error(`SciSpace Files 列のメタが取れません（${filename}）`);
    }

    if (!(await isNotebooksFilesView(page, folderUrl))) {
      await restoreFolderFilesTable(page, folderUrl);
      await filterFilesList(page, folderUrl, filename, filesSearchHint(state));
    }
    if (!isSciSpaceRecordUrl(state.scispaceUrl)) {
      state.scispaceUrl = await findSciSpaceRecordUrl(page, folderUrl, filename);
    }
    if (!isSciSpaceRecordUrl(state.scispaceUrl)) {
      throw new Error(`SciSpace の個別ページ URL が見つかりません（${filename}）`);
    }

    let recordCandidateDoi = "";
    if (sciSpaceMetaStillIncomplete(state, filename) || sciSpaceTldrStillIncomplete(state)) {
      const res = await fillMetaFromRecordPage(page, state, filename, pdfText);
      if (res?.candidateDoi) recordCandidateDoi = res.candidateDoi;
    }
    if (descriptionUsable(filesTldr) || tldrUsable(filesTldr)) {
      const stripped = stripTldrSnippetNumbers(filesTldr).slice(0, 2000);
      if (
        !looksLikeUnansweredSciSpaceResponse(stripped) &&
        (pdfText === undefined || isDescriptionGroundedInPdfText(stripped, pdfText))
      ) {
        state.tldr = stripped;
      }
    }

    await verifySciSpaceBibliography(state, filename, pdfText, fetchCrossrefWork, recordCandidateDoi);
    if (pdfText !== undefined) {
      if (state.title && !isTitleGroundedInPdfText(state.title, pdfText)) {
        state.title = filename.replace(/\.pdf$/i, "");
      }
      if (state.tldr && !isDescriptionGroundedInPdfText(state.tldr, pdfText)) {
        state.tldr = "";
      }
    }
    if (looksLikeUnansweredSciSpaceResponse(state.title)) {
      state.title = filename.replace(/\.pdf$/i, "");
    }
    await fillMissingSciSpaceTitle(state, pdfText, () =>
      archivedBuffer
        ? extractPdfText(archivedBuffer, 1)
        : localPdfPath
          ? extractPdfText(localPdfPath, 1)
          : Promise.resolve(undefined),
    );
    if (looksLikeUnansweredSciSpaceResponse(state.tldr)) {
      state.tldr = "";
    }

    log(
      `SciSpace メタ: title=${state.title.slice(0, 80)} doi=${state.doi || "(なし)"} venue=${state.venue || "(なし)"}`,
    );
    log(
      `SciSpace TL;DR: ${descriptionUsable(state.tldr) || tldrUsable(state.tldr) ? "あり" : "なし"}`,    );
    log(`SciSpace 個別ページ: ${state.scispaceUrl}`);
    return archivedPdfBytes;
  } catch (e) {
    if (isServiceStopError(e)) throw e;
    await saveFailureShot(page, paperDir, "scispace-meta");
    throw e;
  }
}

/** Fill a missing or filename-only title after the SciSpace sources have been checked. */
export async function fillMissingSciSpaceTitle(
  state: PaperState,
  pdfText: string | undefined,
  readFirstPage: () => Promise<string | undefined>,
  lookupArxiv: typeof fetchArxivAtom = fetchArxivAtom,
): Promise<void> {
  const { filename } = state;
  if (!titleLooksLikeFilename(state.title.trim(), filename)) return;

  if (pdfText && !isScannedPdfText(pdfText)) {
    const prefix = ` ${titleKey(pdfText.slice(0, PDF_TITLE_CHECK_PREFIX_CHARS))} `;
    const id = arxivIdFromFilename(filename);
    let arxivTitle = "";
    if (id) {
      try {
        arxivTitle = parseArxivAtomTitle(await lookupArxiv(id));
      } catch {
        warn(`SciSpace: arXiv の題名を取得できませんでした（${id}）`);
      }
    }

    const arxivTitleMatches = usableRecordTitle(arxivTitle, filename) &&
      prefix.includes(` ${titleKey(arxivTitle)} `) &&
      isTitleGroundedInPdfText(arxivTitle, pdfText);
    const firstPage = arxivTitleMatches ? "" : await readFirstPage();
    const title = arxivTitleMatches
      ? arxivTitle
      : parseFirstPageTitleAndAuthor(firstPage?.slice(0, PDF_TITLE_CHECK_PREFIX_CHARS) ?? "").title ?? "";
    if (usableRecordTitle(title, filename) && isTitleGroundedInPdfText(title, pdfText)) {
      state.title = title;
      state.sciTitleFallback = title;
      state.sciTitleRejected = false;
      log(`SciSpace: ${arxivTitleMatches ? "arXiv の書誌" : "PDF の先頭ページ"}から題名を補いました`);
      return;
    }
  }

  state.sciTitleRejected = true;
  warn(`SciSpace: PDF で確認できる題名が見つかりません（${filename}）`);
}

/** Verify against this PDF's DOI, preserving existing metadata when lookup cannot confirm it. */
export async function verifySciSpaceBibliography(
  state: PaperState,
  filename: string,
  pdfText: string | undefined,
  lookup: typeof fetchCrossrefWork = fetchCrossrefWork,
  candidateDoi?: string,
): Promise<void> {
  if (!pdfText) return;
  if (titleLooksTruncated(state.title) || titleHasPdfContinuation(state.title, pdfText)) {
    state.sciTitleRejected = true;
  }
  const refIndex = findReferencesSectionIndex(pdfText);
  const preRef = refIndex >= 0 ? pdfText.slice(0, refIndex) : pdfText;
  const prefix = preRef.slice(0, PDF_TITLE_CHECK_PREFIX_CHARS);
  const doiToVerify = (prefix ? doiFromHrefOrText(prefix) : "") || (!state.doi.trim() && candidateDoi ? candidateDoi.trim() : "");
  if (doiToVerify) {
    try {
      const work = await lookup(doiToVerify);
      const candidate = state.sciTitleRejected || titleLooksLikeFilename(state.title, filename)
        ? extractSciSpaceCardMeta(state.filesPaste, filename).title : state.title;
      const title = verifiedReferenceTitle(candidate, pdfText, doiToVerify, work);
      if (title) {
        state.title = title;
        state.sciTitleRejected = false;
        if (!state.doi.trim() && work) state.doi = work.doi;
        if (work && venueLooksLikeBadSciSpaceCapture(state.venue) && !venueLooksLikeBadSciSpaceCapture(work.venue)) {
          state.venue = work.venue;
        }
      }
    } catch (error) {
      warn(`SciSpace: 原本 DOI の公式書誌を確認できません: ${firstLine(error)}`);
    }
  }
}

async function fillTruncatedAuthorsFromArxiv(paste: string, filename: string): Promise<string> {
  const id = arxivIdFromFilename(filename);
  if (!id) return paste;
  log(`SciSpace: arXiv の著者一覧で省略を補います (${id})`);
  const xml = await fetchArxivAtom(id);
  const authors = parseArxivAtomAuthors(xml);
  if (authors.length < 2) return paste;
  const ya = extractSciSpaceCardMeta(paste, filename);
  const year = ya.publicationYear || parseArxivAtomYear(xml);
  if (!year) return paste;
  const sep = (ya.yearAuthorLine.match(/[\u00B7\u2022\u2027\u2219\u22C5\u30FB\uFF65]/) ?? ["⋅"])[0]!;
  const line = `${year}${sep}${authors.join(", ")}`;
  log(`SciSpace: arXiv 著者 ${authors.length} 名を Files 行に入れます`);
  return replaceYearAuthorLine(paste, line);
}

async function fillTruncatedAuthorsFromCrossref(paste: string, filename: string, doi = ""): Promise<string> {
  const key = doi.trim() || doiFromHrefOrText(paste);
  if (!key) return paste;
  try {
    const work = await fetchCrossrefWork(key);
    if (!work || work.authors.length < 2) return paste;
    const ya = extractSciSpaceCardMeta(paste, filename);
    const year = ya.publicationYear || work.year;
    if (!year) return paste;
    const sep = (ya.yearAuthorLine.match(/[\u00B7\u2022\u2027\u2219\u22C5\u30FB\uFF65]/) ?? ["⋅"])[0]!;
    const line = `${year}${sep}${work.authors.join(", ")}`;
    log(`SciSpace: Crossref 著者 ${work.authors.length} 名を Files 行に入れます`);
    return replaceYearAuthorLine(paste, line);
  } catch {
    return paste;
  }
}

async function fillDummyCardFromArxiv(filename: string): Promise<string> {
  const id = arxivIdFromFilename(filename);
  if (!id) return "";
  log(`SciSpace: デモカードだったので arXiv の書誌で補います (${id})`);
  const xml = await fetchArxivAtom(id);
  const title = parseArxivAtomTitle(xml);
  const authors = parseArxivAtomAuthors(xml);
  const year = parseArxivAtomYear(xml);
  if (!title || authors.length === 0) return "";
  const line = year ? `${year}⋅${authors.join(", ")}` : authors.join(", ");
  return [filename, title, line, "arXiv"].join("\n");
}

async function fillDummyCardFromDoi(filename: string, doi: string): Promise<string> {
  const key = doi.trim();
  if (!key) return "";
  log(`SciSpace: デモカードだったので DOI の書誌で補います (${key})`);
  const work = await fetchCrossrefWork(key);
  if (!work) return "";
  return bibliographicPasteFromWork(filename, work);
}

async function fillDummyCardFromKnownIds(filename: string, doi: string): Promise<string> {
  return (await fillDummyCardFromArxiv(filename)) || (await fillDummyCardFromDoi(filename, doi));
}

function sciSpaceMetaStillIncomplete(state: PaperState, filename: string): boolean {
  if (titleLooksLikeFilename(state.title, filename)) return true;
  if (isDummySciSpacePaste(state.title) || isDummySciSpacePaste(state.filesPaste)) return true;
  if (!state.filesPaste.trim()) return true;
  return false;
}

function sciSpaceTldrStillIncomplete(state: PaperState): boolean {
  return !descriptionUsable(state.tldr) && !tldrUsable(state.tldr);
}

export function applyExtractedCard(
  state: PaperState,
  filename: string,
  card: ReturnType<typeof extractSciSpaceCardMeta>,
  dois: string[] = [],
  pdfText?: string,
): void {
  const titleGrounded = pdfText === undefined || isTitleGroundedInPdfText(card.title, pdfText);
  if (
    card.title &&
    !looksLikeSciSpaceNav(card.title) &&
    !looksLikeUnansweredSciSpaceResponse(card.title) &&
    !titleLooksLikeFilename(card.title, filename) &&
    !titleRejectedAsNonTitle(card.title) &&
    !isDummySciSpacePaste(card.title) &&
    !isDummySciSpacePaste(card.authors) &&
    !looksLikeUnansweredSciSpaceResponse(card.authors) &&
    titleGrounded
  ) {
    if (!isShorterTitle(card.title, state.title) &&
        (!state.title || titleLooksLikeFilename(state.title, filename) || titleRejectedAsNonTitle(state.title) ||
          (isShorterTitle(state.title, card.title) && pdfText !== undefined && isTitleGroundedInPdfText(card.title, pdfText)))) {
      state.title = card.title;
    }
    state.sciTitleRejected = false;
  } else {
    if (
      !state.title ||
      isDummySciSpacePaste(state.title) ||
      titleRejectedAsNonTitle(state.title) ||
      looksLikeUnansweredSciSpaceResponse(state.title) ||
      (pdfText !== undefined && !isTitleGroundedInPdfText(state.title, pdfText))
    ) {
      state.title = filename.replace(/\.pdf$/i, "");
    }
    if (card.title && !titleLooksLikeFilename(card.title, filename)) {
      state.sciTitleRejected = true;
    } else {
      state.sciTitleRejected = false;
    }
  }
  if (
    card.venue &&
    !looksLikeSciSpaceNav(card.venue) &&
    !venueLooksLikeBadSciSpaceCapture(card.venue, card.authors) &&
    !looksLikeUnansweredSciSpaceResponse(card.venue)
  ) {
    if (venueLooksLikeBadSciSpaceCapture(state.venue, card.authors)) state.venue = card.venue;
  } else if (venueLooksLikeBadSciSpaceCapture(state.venue, card.authors) || looksLikeUnansweredSciSpaceResponse(state.venue)) {
    state.venue = "";
  }
  // Files 表の DOI も個別ページと同じく、この PDF 本文にあるものだけ採用する
  const doi = [card.doi, ...dois.map((d) => doiFromHrefOrText(d))].find((d) => d && isDoiGroundedInPdfText(d, pdfText)) || "";
  if (doi && !state.doi.trim()) state.doi = doi;
  const filesTldrOpener =
    /^(The paper|This paper|The study|This study|本研究|本論文)\b/i;
  const descGrounded = pdfText === undefined || isDescriptionGroundedInPdfText(card.tldr, pdfText);
  if (
    card.tldr &&
    !looksLikeUnansweredSciSpaceResponse(card.tldr) &&
    (tldrUsable(card.tldr) || descriptionUsable(card.tldr)) &&
    filesTldrOpener.test(card.tldr) &&
    descGrounded
  ) {
    state.tldr = card.tldr;
  } else if (
    pdfText !== undefined &&
    state.tldr &&
    !isDescriptionGroundedInPdfText(state.tldr, pdfText)
  ) {
    state.tldr = "";
  }
}

const READ_SCISPACE_ABSTRACT = `(() => {
  const label = /^(abstract|tl;\\s*dr|tldr|要旨|summary)$/i;
  const skip = /explain math|generate summary|chat with pdf|select a statement|read pdf in full screen/i;
  const nodes = Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,p,div,section,article"));
  const found = [];
  for (let i = 0; i < nodes.length; i++) {
    const head = ((nodes[i].innerText || "")).trim().split("\\n")[0] || "";
    if (!label.test(head) || head.length > 24) continue;
    const buf = [];
    for (let j = i + 1; j < Math.min(i + 16, nodes.length); j++) {
      const n = ((nodes[j].innerText || "")).replace(/\\s+/g, " ").trim();
      if (!n || n.length < 60) {
        if (label.test(n) || /^(references|figures|pdf|introduction)$/i.test(n)) break;
        continue;
      }
      if (skip.test(n) || n.length > 4000) continue;
      if (label.test(n.split(" ")[0] || "")) break;
      buf.push(n);
      if (buf.join(" ").length > 500) break;
    }
    const t = buf.join(" ").trim();
    if (t.length >= 120) found.push(t);
  }
  found.sort((a, b) => b.length - a.length);
  return found[0] || "";
})()`;

async function readSciSpaceAbstractSection(page: Page): Promise<string> {
  const fromDom = String((await page.evaluate(READ_SCISPACE_ABSTRACT).catch(() => "")) || "").trim();
  if (tldrUsable(fromDom)) return fromDom.slice(0, 2000);
  const byRole = page.getByRole("heading", { name: /^(Abstract|TL;DR|要旨)$/i }).first();
  if (await byRole.isVisible({ timeout: 0 }).catch(() => false)) {
    const nearby = ((await byRole.locator("xpath=following::*[self::p or self::div][1]").innerText({ timeout: 4_000 }).catch(() => "")) || "").trim();
    if (tldrUsable(nearby)) return nearby.slice(0, 2000);
  }
  return "";
}

async function fillTldrFallbacks(
  page: Page,
  card: ReturnType<typeof extractSciSpaceCardMeta>,
  filename: string,
): Promise<void> {
  if (tldrUsable(card.tldr)) return;
  const section = await readSciSpaceAbstractSection(page);
  if (tldrUsable(section)) {
    log("SciSpace: 個別ページの Abstract / TL;DR を使います");
    card.tldr = section;
    return;
  }
  const arxivId = arxivIdFromFilename(filename);
  if (!arxivId) return;
  log(`SciSpace: arXiv の要旨を取ります (${arxivId})`);
  const abs = await fetchArxivAbstract(arxivId).catch(() => {
    warn(`SciSpace: arXiv の要旨を取得できませんでした（${arxivId}）`);
    return "";
  });
  if (tldrUsable(abs)) {
    log("SciSpace: arXiv の要旨を TL;DR に使います");
    card.tldr = abs.slice(0, 2000);
  }
}

export async function fillMetaFromRecordPage(
  page: Page,
  state: PaperState,
  filename: string,
  pdfText?: string,
  opts?: { initialWaitMs?: number; pollTimeoutMs?: number },
): Promise<{ candidateDoi?: string }> {
  log("SciSpace: Files カードが薄いので個別ページからメタを取ります");
  try {
    await page.goto(state.scispaceUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
  } catch (e) {
    warn(`SciSpace: 個別ページを開けません（${filename}）: ${firstLine(e)}`);
    return {};
  }
  await sleep(opts?.initialWaitMs ?? 2_500);

  const filesCard = extractSciSpaceCardMeta(state.filesPaste, filename);
  const knownTitle = usableRecordTitle(state.title, filename) ? state.title : filesCard.title;

  let pageConfirmed = false;
  let pageHeading = "";
  let ogDesc = "";
  let body = "";

  const checkStart = Date.now();
  const pollTimeout = opts?.pollTimeoutMs ?? 6_000;
  while (Date.now() - checkStart < pollTimeout) {
    const h1 = ((await page.locator("h1").first().innerText({ timeout: 2_000 }).catch(() => "")) || "").trim();
    const og = ((await page.locator('meta[property="og:title"]').getAttribute("content").catch(() => "")) || "").trim();
    ogDesc = (
      (await page.locator('meta[property="og:description"]').getAttribute("content").catch(() => "")) ||
      (await page.locator('meta[name="description"]').getAttribute("content").catch(() => "")) ||
      ""
    ).trim();
    pageHeading = [og, h1].find((t) => t.length > 12 && usableRecordTitle(t, filename)) ?? "";
    const pTitle = await page.title().catch(() => "");
    const quickText = [pTitle, h1, og, ogDesc].filter(Boolean).join("\n");

    if (isRecordPageConfirmedForPaper(quickText, filename, { knownTitle, pdfText, heading: pageHeading })) {
      pageConfirmed = true;
      break;
    }
    const sampleText = await pageText(page);
    if (isRecordPageConfirmedForPaper(sampleText, filename, { knownTitle, pdfText, heading: pageHeading })) {
      pageConfirmed = true;
      body = sampleText;
      break;
    }
    await sleep(opts?.pollTimeoutMs !== undefined ? 10 : 1_000);
  }

  if (!pageConfirmed) {
    warn(`SciSpace: 個別ページが今の論文（${filename}）のものと確認できないため、個別ページからのメタ情報取得をスキップします`);
    return {};
  }
  if (!body) {
    body = await pageText(page);
  }

  const raw = [pageHeading, ogDesc, body].filter(Boolean).join("\n");
  const card = extractSciSpaceCardMeta(raw, filename);
  if (isDummySciSpacePaste(card.title) || isDummySciSpacePaste(card.authors) || isDummySciSpacePaste(pageHeading)) {
    warn("SciSpace: 個別ページもデモカードなので捨てます");
    return {};
  }
  if ((!card.title || titleLooksLikeFilename(card.title, filename) || looksLikeSciSpaceNav(card.title) || looksLikeCitationTitle(card.title) || looksLikeVenueLine(card.title)) && pageHeading) {
    card.title = pageHeading;
    card.paste = metadataPasteFromCard(card, filename);
  }
  if ((!tldrUsable(card.tldr)) && tldrUsable(ogDesc)) {
    card.tldr = ogDesc.slice(0, 2000);
  }
  await fillTldrFallbacks(page, card, filename);
  if (venueLooksLikeBadSciSpaceCapture(card.venue) && filesCard.venue) {
    card.venue = filesCard.venue;
    card.paste = metadataPasteFromCard(card, filename);
  }
  applyRecordPageCard(state, filename, card, pageHeading, pdfText);
  return { candidateDoi: card.doi };
}

export function usableRecordTitle(title: string, filename: string): boolean {
  return Boolean(title.trim()) && !titleLooksLikeFilename(title, filename) &&
    !titleRejectedAsNonTitle(title) && !looksLikeSciSpaceNav(title) &&
    !isDummySciSpacePaste(title) &&
    !looksLikeUrlOrDomain(title);
}

export function isRecordPageConfirmedForPaper(
  pageContent: string,
  filename: string,
  options?: {
    knownTitle?: string;
    pdfText?: string;
    heading?: string;
  },
): boolean {
  if (!pageContent.trim()) return false;
  const normContent = filenameWithoutWhitespace(pageContent);

  // 1. ファイル名（または stem）が出ていること
  const stem = filename.replace(/\.pdf$/i, "").trim();
  if (normContent.includes(filenameWithoutWhitespace(filename))) return true;
  if (stem.length >= 4 && normContent.includes(filenameWithoutWhitespace(stem))) return true;

  // 2. 既知の題名が出ていること
  const knownTitle = options?.knownTitle?.trim();
  if (knownTitle && usableRecordTitle(knownTitle, filename)) {
    const cleanKnown = filenameWithoutWhitespace(knownTitle);
    if (cleanKnown.length >= 8 && normContent.includes(cleanKnown)) return true;
    if (pageContent.toLowerCase().includes(knownTitle.toLowerCase())) return true;
  }

  // 3. 見出しが PDF 本文でグラウンディングされていること
  const heading = options?.heading?.trim();
  if (heading && usableRecordTitle(heading, filename) && options?.pdfText) {
    if (isTitleGroundedInPdfText(heading, options.pdfText)) {
      if (pageContent.toLowerCase().includes(heading.toLowerCase())) return true;
      const cleanHeading = filenameWithoutWhitespace(heading);
      if (cleanHeading.length >= 8 && normContent.includes(cleanHeading)) return true;
    }
  }

  return false;
}

export function groundedAuthorsFromRecordCard(
  authors: string,
  pdfText?: string,
  title?: string,
): string {
  if (!authors.trim() || !pdfText || isScannedPdfText(pdfText)) return "";
  const parts = splitAuthors(authors);
  const grounded = parts.filter((name) => isAuthorGroundedInPdfFirstPage(name, pdfText, title));
  return grounded.join(", ");
}

/** Keep source provenance: body text needs stronger evidence than Files or a heading. */
export function applyRecordPageCard(
  state: PaperState,
  filename: string,
  card: ReturnType<typeof extractSciSpaceCardMeta>,
  heading: string,
  pdfText?: string,
): void {
  const filesTitle = extractSciSpaceCardMeta(state.filesPaste, filename).title;
  const key = (value: string) => value.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
  const pdfTitle = pdfText
    ? parseFirstPageTitleAndAuthor(pdfText.slice(0, PDF_TITLE_CHECK_PREFIX_CHARS)).title ?? ""
    : "";
  const isPdfTitleFragment = (candidate: string) => usableRecordTitle(pdfTitle, filename) &&
    Boolean(key(candidate)) && key(candidate) !== key(pdfTitle) && key(pdfTitle).includes(key(candidate));
  const savedTitle = state.title;
  const savedTitleUsable = !state.sciTitleRejected && usableRecordTitle(savedTitle, filename) &&
    !isPdfTitleFragment(savedTitle) &&
    (pdfText === undefined || isTitleGroundedInPdfText(savedTitle, pdfText)) &&
    // Do not preserve the very same unverified body candidate via saved state.
    (key(savedTitle) !== key(card.title) || key(savedTitle) === key(filesTitle) ||
      (usableRecordTitle(pdfTitle, filename) && key(savedTitle) === key(pdfTitle)));
  const title = usableRecordTitle(heading, filename) ? heading
    : usableRecordTitle(filesTitle, filename) && !isPdfTitleFragment(filesTitle) ? filesTitle
    : usableRecordTitle(card.title, filename) && pdfText &&
      usableRecordTitle(pdfTitle, filename) && key(card.title) === key(pdfTitle) &&
      isTitleGroundedInPdfText(card.title, pdfText) ? card.title : "";
  // Preserve complete saved titles when only the summary needs filling.
  // An unsupported body capture must not defeat the selected Files source.
  if (!usableRecordTitle(heading, filename) && !savedTitleUsable) state.title = filename.replace(/\.pdf$/i, "");

  // 個別ページのページ全体の文字から取った DOI は、その論文の PDF の本文にある場合だけ採用する
  const doi = card.doi && isDoiGroundedInPdfText(card.doi, pdfText) ? card.doi : "";

  // ページ全体の文字から取った著者も、PDF の先頭ページにある名前だけ採用する
  const verifiedAuthors = groundedAuthorsFromRecordCard(card.authors, pdfText, state.title);
  const authors = verifiedAuthors;
  const yearAuthorLine = authors ? (card.publicationYear ? `${card.publicationYear}⋅${authors}` : authors) : "";

  applyExtractedCard(state, filename, { ...card, title, doi, authors, yearAuthorLine }, [], pdfText);
  if (savedTitleUsable && (!title || state.title === savedTitle)) {
    state.title = savedTitle;
    state.sciTitleRejected = false;
  } else if (!title || titleLooksLikeFilename(state.title, filename)) {
    state.sciTitleRejected = true;
  }

  // Files 行に著者が無い場合、検証済み著者のみを反映したカード行で補う
  if (authors && !extractSciSpaceCardMeta(state.filesPaste, filename).authors) {
    const pasteTitle = usableRecordTitle(heading, filename) ? heading : title || state.title;
    state.filesPaste = metadataPasteFromCard(
      { title: pasteTitle, yearAuthorLine, venue: card.venue },
      filename,
    );
  }
}

export async function captureSciSpaceRecordUrl(
  page: Page,
  opts: { folderUrl: string; filename: string; paperDir: string; state: PaperState },
): Promise<string> {
  const { folderUrl, filename, paperDir, state } = opts;
  if (isSciSpaceRecordUrl(state.scispaceUrl)) return state.scispaceUrl;
  try {
    await openNotebooksFilesView(page, folderUrl);
    await filterFilesList(page, folderUrl, filename, filesSearchHint(state));
    const url = await findSciSpaceRecordUrl(page, folderUrl, filename);
    if (!isSciSpaceRecordUrl(url)) {
      throw new Error(`SciSpace の個別ページ URL が見つかりません（${filename}）`);
    }
    state.scispaceUrl = url;
    log(`SciSpace 個別ページ: ${url}`);
    return url;
  } catch (e) {
    if (isServiceStopError(e)) throw e;
    await saveFailureShot(page, paperDir, "scispace-record");
    throw e;
  }
}

/** Files に載ったあとカードメタが出るまでの猶予。NotebookLM 待ちのあいだに進む想定。 */
const SCISPACE_META_POLL_MS = 90_000;

async function collectUsableFilesCard(
  page: Page,
  folderUrl: string,
  filename: string,
  timeoutMs: number,
): Promise<FilesCardCandidates> {
  const start = Date.now();
  let last: FilesCardCandidates = { texts: [], dois: [] };
  let logged = false;
  while (Date.now() - start < timeoutMs) {
    await filterFilesList(page, folderUrl, filename);
    last = await collectFilesCardCandidates(page, filename);
    const filesPaste = pickBestSciSpaceCardText(last.texts, filename);
    const card = extractSciSpaceCardMeta(filesPaste, filename);
    if (usableSciSpacePaste(card, filename)) return last;
    if (!logged) {
      log("SciSpace: カードのメタが出るまで待ちます");
      logged = true;
    }
    await sleep(10_000);
  }
  return last;
}

export async function runSciSpaceUpload(
  page: Page,
  opts: {
    folderUrl: string;
    pdfPath: string;
    filename: string;
    paperDir: string;
    state: PaperState;
  },
): Promise<void> {
  const { folderUrl, pdfPath, filename, paperDir, state } = opts;
  if (isCompleted(state, "sci-upload")) return;
  try {
    log("SciSpace に PDF を先に載せます（メタは NotebookLM のあとで取ります）");
    await openNotebooksFilesView(page, folderUrl);
    const listed = async () => pageShowsPdfFilename(await pageText(page), filename);
    if (await listed()) {
      log("SciSpace Files に同じ PDF 名があるので、再アップロードはしません");
    } else {
      await uploadPdfToSciSpace(page, pdfPath);
      const start = Date.now();
      let found = false;
      while (Date.now() - start < 180_000) {
        if (page.isClosed() || !(await pageAlive(page))) {
          throw new Error("SciSpace アップロード待ち中にブラウザが閉じられました");
        }
        if (await listed()) {
          found = true;
          break;
        }
        await sleep(2000);
      }
      if (!found) {
        throw new Error("SciSpace の Files に PDF 名が出ていません（アップロード未完了）");
      }
    }
    markCompleted(state, "sci-upload");
  } catch (e) {
    if (isServiceStopError(e)) throw e;
    await saveFailureShot(page, paperDir, "scispace-upload");
    throw e;
  }
}

export async function runSciSpaceMeta(
  page: Page,
  opts: {
    folderUrl: string;
    filename: string;
    paperDir: string;
    state: PaperState;
    pdfPath?: string;
  },
): Promise<void> {
  const { folderUrl, filename, paperDir, state, pdfPath } = opts;
  const pasteOk = Boolean(rawFilesCardPaste(state.filesPaste, filename));
  if (isCompleted(state, "sci-meta") && isSciSpaceRecordUrl(state.scispaceUrl) && pasteOk) {
    return;
  }
  log("SciSpace メタを集めます");
  await captureSciSpaceCardMeta(page, { folderUrl, filename, paperDir, state, pdfPath });
  if (!isSciSpaceRecordUrl(state.scispaceUrl)) {
    await captureSciSpaceRecordUrl(page, { folderUrl, filename, paperDir, state });
  }
  if (!isSciSpaceRecordUrl(state.scispaceUrl)) {
    throw new Error(`SciSpace の個別ページ URL が見つかりません（${filename}）`);
  }
  if (!rawFilesCardPaste(state.filesPaste, filename)) {
    throw new Error(`SciSpace Files 列のメタが取れません（${filename}）`);
  }
  markCompleted(state, "sci-meta");
}

export async function runSciSpace(
  page: Page,
  opts: {
    folderUrl: string;
    pdfPath: string;
    filename: string;
    paperDir: string;
    state: PaperState;
  },
): Promise<void> {
  const { folderUrl, pdfPath, filename, paperDir, state } = opts;
  await runSciSpaceUpload(page, { folderUrl, pdfPath, filename, paperDir, state });
  await runSciSpaceMeta(page, { folderUrl, pdfPath, filename, paperDir, state });
}
