import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import {
  eduShareHeaderAuthState,
  eduShareHeaderSignedOutNow,
  isEduShareSignedOut,
  isInteractiveUi,
  isServiceStopError,
  LoginWaitTimeoutError,
  NeedVisibleChromeError,
  waitUntilUnblocked,
} from "../human.ts";
import { ServiceUnavailableError } from "../run-report.ts";
import { error, log, warn } from "../log.ts";
import { isOtherIndustryValue, pickPaperIndustry, titlesLikelySame, type ExistingPaper } from "../match.ts";
import {
  stripTldrSnippetNumbers,
  descriptionUsable,
  doiFromHrefOrText,
  eduShareSciSpaceMetadataPaste,
  extractSciSpaceCardMeta,
  isDummySciSpacePaste,
  isTitlePrefixOf,
  looksLikeEditorField,
  looksLikePageRange,
  looksLikePdfApiSummary,
  looksLikeUnansweredSciSpaceResponse,
  reconcileMetaFromFilesPaste,
  sciSpaceDescriptionUsable,
  titleLooksLikeBadSciSpaceCapture,
  titleLooksLikeFilename,
  titleLooksLikeVenueOrConference,
  venueLooksLikeBadSciSpaceCapture,
} from "../scispace-card.ts";
import {
  authorFromFilesPaste,
  choosePaperAuthor,
  FALLBACK_AUTHOR_NAME,
  isAuthorRequiredError,
  materialCarouselShowLabel,
  notebookLmCsvPoolImported,
  notebookLmCsvStatusLine,
  paperMaterialIsRegistered,
  SLIDE_MATERIAL_HEADING,
  VIDEO_MATERIAL_HEADING,
} from "../edushare-form.ts";
import { isValidAuthorName, titleKey } from "../bibliography.ts";
import { findReferencesSectionIndex, PDF_TITLE_CHECK_PREFIX_CHARS } from "../pdf-grounding.ts";
import { parseFirstPageTitleAndAuthor } from "../content-match.ts";
import { extractPdfText } from "../pdf-text.ts";
import { fetchCrossrefWork } from "../crossref.ts";
import {
  bindEduSharePaper,
  isCompleted,
  markCompleted,
  markEduUploaded,
  saveState,
  unmarkEduUploaded,
  type PaperState,
  type StudioStageId,
} from "../state.ts";
import { fillIfVisible, saveFailureShot } from "../ui.ts";
import {
  EDU_TITLE_MAX,
  SCISPACE_SAVE_NOTE_RE,
  classifySciSpaceSaveNote,
  limitVenue,
  shortenAtBoundary,
  usableDoiForEduShare,
  usableYearForEduShare,
} from "../edushare-limits.ts";
import { videoArtifactPath, videoFileReady, ensureUploadableVideo, VIDEO_UPLOAD_MAX_BYTES } from "../video-file.ts";

function shouldSkipSciSpacePaste(paste: string, filename: string): boolean {
  const t = paste.trim().toLowerCase();
  if (!t) return true;
  const stem = filename.replace(/\.pdf$/i, "").toLowerCase();
  if (t === stem || t === filename.toLowerCase()) return true;
  if (isDummySciSpacePaste(paste)) return true;
  return /\b(?:a\.\s*einstein|albert einstein)\b/i.test(paste);
}

export function usableEduShareTitle(state: PaperState): string {
  if (state.sciTitleRejected) return "";
  const card = extractSciSpaceCardMeta(state.filesPaste, state.filename);
  const filesTitle = card.title.trim();
  const filesTitleUsable =
    Boolean(filesTitle) &&
    !isDummySciSpacePaste(filesTitle) &&
    !titleLooksLikeFilename(filesTitle, state.filename) &&
    !titleLooksLikeBadSciSpaceCapture(filesTitle);

  let t = state.title.trim();
  const titleFromPdfFallback = t === state.sciTitleFallback;
  const candidateNeedsFallback =
    !t ||
    isDummySciSpacePaste(t) ||
    titleLooksLikeFilename(t, state.filename) ||
    titleLooksLikeBadSciSpaceCapture(t) ||
    (!titleFromPdfFallback && (
      titleLooksLikeVenueOrConference(t, card.venue, state.venue) ||
      (filesTitleUsable && isTitlePrefixOf(t, filesTitle))
    ));

  if (candidateNeedsFallback) {
    t = filesTitleUsable ? filesTitle : "";
  }
  if (!t || isDummySciSpacePaste(t) || titleLooksLikeFilename(t, state.filename) || titleLooksLikeBadSciSpaceCapture(t)) {
    return "";
  }
  return shortenAtBoundary(t, EDU_TITLE_MAX);
}

export function usableEduShareVenue(state: PaperState): string {
  const card = extractSciSpaceCardMeta(state.filesPaste, state.filename);
  let v = state.venue.trim();
  if (!v || isDummySciSpacePaste(v) || /^(null|undefined)$/i.test(v) || venueLooksLikeBadSciSpaceCapture(v, card.authors)) {
    v = card.venue.trim();
  }
  if (!v || isDummySciSpacePaste(v) || /^(null|undefined)$/i.test(v) || venueLooksLikeBadSciSpaceCapture(v, card.authors)) {
    return "";
  }
  return limitVenue(v);
}

function usableEduShareYear(state: PaperState): string {
  return usableYearForEduShare(extractSciSpaceCardMeta(state.filesPaste, state.filename).publicationYear);
}

async function pageBodyText(page: Page, timeoutMs = 8_000): Promise<string> {
  return page.locator("body").innerText({ timeout: timeoutMs }).catch(() => "");
}

async function ensureYearPicklist(page: Page, year: string): Promise<boolean> {
  const raw = await page
    .evaluate(async (y: string) => {
      const res = await fetch("/api/picklists", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ category: "publication_year", value: y }),
      });
      return JSON.stringify({ ok: res.ok, status: res.status });
    }, year)
    .catch(() => "");
  try {
    const parsed = JSON.parse(raw) as { ok?: boolean; status?: number };
    return Boolean(parsed.ok) || parsed.status === 409;
  } catch {
    return false;
  }
}

async function uploadFormReady(page: Page): Promise<boolean> {
  if (!/\/upload(?:[?#]|$)/.test(page.url())) return false;
  const input = page.locator('input[type="file"][accept*="pdf"], input[type="file"]');
  if ((await input.count()) === 0) return false;
  const t = await pageBodyText(page);
  if (/ログインが必要/.test(t)) return false;
  return Boolean(await page.getByRole("button", { name: "アップロードして取り込み" }).count());
}

function onEduShareLoginPage(page: Page): boolean {
  return /\/auth\/(?:login|signup)(?:[/?#]|$)/.test(page.url());
}

async function gotoEduShare(page: Page, url: string): Promise<void> {
  const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch((error: unknown) => {
    if (error instanceof Error && (error.name === "TimeoutError" || /net::ERR_(?!ABORTED\b)/.test(error.message))) {
      throw new ServiceUnavailableError("edushare_unreachable", "Edu Share のページに接続できません");
    }
    throw error;
  });
  if (response && response.status() >= 500) {
    throw new ServiceUnavailableError("edushare_unreachable", `Edu Share が HTTP ${response.status()} を返しました`);
  }
}

export async function submitEduShareCredentials(
  page: Page,
  email: string,
  password: string,
): Promise<void> {
  if (!onEduShareLoginPage(page) || !email || !password) return;
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: /ログイン/ }).click();
  await page.waitForURL((u) => !/\/auth\/login/.test(u.href), { timeout: 30_000 }).catch(
    () => undefined,
  );
}

export async function maybeLoginEduShare(
  page: Page,
  baseUrl: string,
  email: string,
  password: string,
): Promise<void> {
  if (onEduShareLoginPage(page)) {
    await submitEduShareCredentials(page, email, password);
    return;
  }
  const t = await pageBodyText(page);
  if (!/ログインが必要/.test(t) && !(await eduShareHeaderSignedOutNow(page))) return;
  const nav = page.locator("header").getByRole?.("navigation");
  const loginLink = nav
    ? nav.getByRole("link", { name: "ログイン", exact: true })
    : page.getByRole("link", { name: /^ログイン$/ });
  if (await loginLink.first().isVisible({ timeout: 0 }).catch(() => false)) {
    await loginLink.first().click();
    await page.waitForTimeout(800);
  } else if (baseUrl) {
    await gotoEduShare(page, `${baseUrl.replace(/\/$/, "")}/auth/login`);
  }
  await submitEduShareCredentials(page, email, password);
}

type EduShareAuth = { baseUrl: string; email: string; password: string };
type EduShareLoginCheckOpts = { confirmMs?: number; pollMs?: number };

async function handleEduShareLogin(
  page: Page,
  cfg: EduShareAuth,
  opts?: EduShareLoginCheckOpts,
): Promise<boolean> {
  if (!(await isEduShareSignedOut(page, opts))) return false;
  const loginUrl =
    !onEduShareLoginPage(page) && cfg.baseUrl
      ? `${cfg.baseUrl.replace(/\/$/, "")}/auth/login`
      : page.url();
  if (!isInteractiveUi()) throw new NeedVisibleChromeError("Edu Share", loginUrl);
  await page.bringToFront();
  await maybeLoginEduShare(page, cfg.baseUrl, cfg.email, cfg.password);
  log("Edu Share: このウィンドウでログインしてください");
  await waitUntilUnblocked(page, "Edu Share");
  return true;
}

async function gotoLoggedIn(
  page: Page,
  url: string,
  cfg: EduShareAuth,
  opts?: EduShareLoginCheckOpts,
): Promise<void> {
  await gotoEduShare(page, url);
  if (await handleEduShareLogin(page, cfg, opts)) await gotoEduShare(page, url);
}

async function ensurePaperPageLoggedIn(
  page: Page,
  paperUrl: string,
  paperId?: string,
): Promise<void> {
  const onPaper =
    /\/tests\//.test(page.url()) &&
    Boolean(paperId) &&
    page.url().includes(paperId!);
  const cfg: EduShareAuth = { baseUrl: new URL(paperUrl).origin, email: "", password: "" };
  if (!onPaper) {
    await gotoLoggedIn(page, paperUrl, cfg);
    return;
  }
  if (await handleEduShareLogin(page, cfg)) {
    await gotoEduShare(page, paperUrl);
  }
}

export async function waitUntilUploadForm(
  page: Page,
  cfg: EduShareAuth,
  opts?: EduShareLoginCheckOpts,
): Promise<void> {
  const url = `${cfg.baseUrl}/upload`;
  const deadline = Date.now() + 30_000;
  while (true) {
    if (await uploadFormReady(page)) return;
    if (await handleEduShareLogin(page, cfg, opts)) {
      await gotoEduShare(page, url);
      if (await uploadFormReady(page)) return;
      // Login was completed but this visit still requires authentication.
      if (await isEduShareSignedOut(page, opts)) {
        throw new LoginWaitTimeoutError("Edu Share", "ログイン後もアップロード画面に入れません");
      }
    }
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(500);
  }
  throw new Error("Edu Share の PDF アップロード画面を確認できません");
}

export async function collectExistingPapers(
  page: Page,
  baseUrl: string,
  auth: { email: string; password: string },
): Promise<ExistingPaper[]> {
  await gotoLoggedIn(page, `${baseUrl}/tests/paper`, { baseUrl, ...auth });
  await page.waitForTimeout(800);
  const papers: ExistingPaper[] = [];
  const cards = page.locator('a[href*="/tests/"]');
  const n = await cards.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const card = cards.nth(i);
    const href = ((await card.getAttribute("href").catch(() => "")) || "").trim();
    const m = href.match(/\/tests\/([0-9a-f-]{8,})/i);
    const title = ((await card.locator("h2").innerText().catch(() => "")) || "").trim();
    const fromAttr = ((await card.getAttribute("data-pdf-filename").catch(() => "")) || "").trim();
    const body = ((await card.innerText().catch(() => "")) || "").trim();
    const fromText = body.match(/\b([\w.\-]+\.pdf)\b/i)?.[1] ?? "";
    const filename = fromAttr || fromText;
    if (!title && !m && !filename) continue;
    papers.push({
      title,
      doi: "",
      filename: filename || undefined,
      id: m?.[1],
      url: m ? `${baseUrl.replace(/\/$/, "")}/tests/${m[1]}` : undefined,
    });
  }
  const withName = papers.filter((p) => p.filename).length;
  log(`Edu Share 論文一覧: タイトル ${papers.filter((p) => p.title).length} / PDF名 ${withName}`);
  return papers;
}

async function waitAutofillSettled(page: Page): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 120_000) {
    const t = await pageBodyText(page);
    if (/自動入力しました|自動入力はスキップ|自動入力に失敗/.test(t)) return;
    if (!/自動入力しています/.test(t) && Date.now() - start > 8_000) {
      const industry = await page.locator("#paper-industry").inputValue().catch(() => "");
      const title = await page.locator('label').filter({ hasText: "タイトル" }).locator("input").inputValue().catch(() => "");
      if (industry || title) return;
    }
    await page.waitForTimeout(500);
  }
  warn("PDF 自動入力の完了表示を確認できませんでした");
}

export async function ensureIndustry(page: Page, haystack: string, state?: PaperState): Promise<void> {
  const select = page.locator("#paper-industry");
  if (!(await select.isVisible({ timeout: 0 }).catch(() => false))) {
    await select.waitFor({ state: "visible", timeout: 8_000 }).catch(() => undefined);
  }
  if (!(await select.isVisible({ timeout: 0 }).catch(() => false))) {
    warn("業界欄が見えないのでスキップ");
    return;
  }
  const current = await select.inputValue().catch(() => "");
  const options = await select.locator("option").allTextContents();
  const values = options.map((o) => o.trim()).filter((o) => o && o !== "選択してください");
  const best = pickPaperIndustry(values, haystack);
  if (best && (isOtherIndustryValue(current) || current !== best)) {
    await select.selectOption({ label: best }).catch(async () => {
      await select.selectOption(best);
    });
    log(`業界: ${best}`);
    if (state) {
      state.industry = best;
      if (state.paperDir) saveState(state);
    }
    return;
  }
  if (best && current === best) {
    log(`業界（維持）: ${current}`);
    if (state) {
      state.industry = current;
      if (state.paperDir) saveState(state);
    }
    return;
  }
  if (!best && current && !isOtherIndustryValue(current)) {
    log(`業界（既存維持）: ${current}`);
    if (state) {
      state.industry = current;
      if (state.paperDir) saveState(state);
    }
    return;
  }
  // 自動入力が「その他」を選んでいるとき、内容欄に文字があればそのまま使う。空なら Edu Share に断られるので未選択へ戻す。
  if (current.trim()) {
    const otherText = await page
      .locator("label")
      .filter({ hasText: /^(業界|分野) 1（その他の内容）/ })
      .first()
      .locator("input")
      .inputValue()
      .catch(() => "");
    if (otherText.trim()) {
      log(`業界（その他の内容を維持）: ${otherText.trim()}`);
      if (state) {
        state.industry = `その他（${otherText.trim()}）`;
        if (state.paperDir) saveState(state);
      }
      return;
    }
    await select.selectOption({ value: "" }).catch(async () => {
      await select.selectOption({ label: "選択してください" });
    });
  }
  warn("業界を自動判定できませんでした。空のままアップロードします");
  if (state) {
    state.industry = "業界未判定";
    if (state.paperDir) saveState(state);
  }
}

async function uploadFormAlert(page: Page): Promise<string> {
  const loc = page
    .locator(".bg-red-50, p.text-red-800, p.text-red-700, .bg-amber-50")
    .filter({ hasNotText: /このページを削除|削除中/ });
  const n = await loc.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const el = loc.nth(i);
    if (!(await el.isVisible({ timeout: 0 }).catch(() => false))) continue;
    const t = ((await el.innerText().catch(() => "")) || "").trim();
    if (!t || /このページを削除|削除中/.test(t)) continue;
    return t.split("\n")[0]?.trim() || t;
  }
  return "";
}

export async function ensureExpertNamePicklist(page: Page, name: string): Promise<boolean> {
  const raw = await page
    .evaluate(async (val: string) => {
      const res = await fetch("/api/picklists", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ category: "expert_name", value: val }),
      });
      return JSON.stringify({ ok: res.ok, status: res.status });
    }, name)
    .catch(() => "");
  try {
    const parsed = JSON.parse(raw) as { ok?: boolean; status?: number };
    return Boolean(parsed.ok) || parsed.status === 409;
  } catch {
    return false;
  }
}

async function resolvePaperAuthorContext(
  state: PaperState,
  deps = {
    extractPdfText,
    fetchCrossrefWork,
  },
): Promise<{ pdfText?: string; doiAuthor?: string }> {
  let pdfText: string | undefined;
  const pdfPath =
    state.inboxPdfPath && existsSync(state.inboxPdfPath)
      ? state.inboxPdfPath
      : state.paperDir && existsSync(join(state.paperDir, state.filename))
        ? join(state.paperDir, state.filename)
        : "";
  if (pdfPath) {
    pdfText = await deps.extractPdfText(pdfPath);
  }

  const fromPaste = authorFromFilesPaste(state.filesPaste, state.title);
  if (fromPaste) return { pdfText };

  if (pdfText) {
    const fromPdf = parseFirstPageTitleAndAuthor(pdfText).author;
    if (fromPdf && isValidAuthorName(fromPdf, state.title)) {
      return { pdfText };
    }
  }

  const refIndex = pdfText ? findReferencesSectionIndex(pdfText) : -1;
  const preRef = pdfText ? (refIndex >= 0 ? pdfText.slice(0, refIndex) : pdfText) : "";
  const prefix = preRef.slice(0, PDF_TITLE_CHECK_PREFIX_CHARS);
  const doi = state.doi || (prefix ? doiFromHrefOrText(prefix) : "");
  let doiAuthor: string | undefined;
  if (doi) {
    try {
      const work = await deps.fetchCrossrefWork(doi);
      if (work && work.authors.length > 0) {
        const workKey = titleKey(work.title);
        const titleMatches = state.title
          ? titlesLikelySame(work.title, state.title)
          : Boolean(prefix && workKey && titleKey(prefix).includes(workKey));
        if (titleMatches) {
          const first = work.authors[0]?.trim();
          if (first && isValidAuthorName(first, state.title)) {
            doiAuthor = first;
          }
        }
      }
    } catch {
      /* ignore network errors */
    }
  }

  return { pdfText, doiAuthor };
}

export async function ensurePaperAuthor(
  page: Page,
  state: PaperState,
  deps = {
    extractPdfText,
    fetchCrossrefWork,
    ensureExpertNamePicklist,
  },
): Promise<void> {
  const select = page.locator("#paper-author-0");
  if (!(await select.isVisible({ timeout: 0 }).catch(() => false))) {
    await select.waitFor({ state: "visible", timeout: 8_000 }).catch(() => undefined);
  }
  if (!(await select.isVisible({ timeout: 0 }).catch(() => false))) {
    warn("著者欄が見えないのでスキップ");
    return;
  }
  const current = (await select.inputValue().catch(() => "")).trim();
  const values = await select.locator("option").evaluateAll((opts) =>
    opts.map((o) => ((o as HTMLOptionElement).value ?? "").trim()),
  );

  const context = await resolvePaperAuthorContext(state, deps);

  const choice = choosePaperAuthor({
    current,
    optionValues: values,
    filesPaste: state.filesPaste,
    title: state.title,
    filename: state.filename,
    pdfText: context.pdfText,
    doiAuthor: context.doiAuthor,
  });

  if (choice.action === "keep") {
    log(`著者（維持）: ${choice.value}`);
    state.author = choice.value;
    if (state.paperDir) saveState(state);
    return;
  }
  if (choice.action === "select") {
    await select.selectOption(choice.value);
    log(`著者: ${choice.value}`);
    state.author = choice.value;
    if (state.paperDir) saveState(state);
    return;
  }

  // choice.action === "other"
  // 選択肢にない妥当な著者名の場合、先に選択肢へ追加してから素の名前を選ぶ
  if (
    isValidAuthorName(choice.value, state.title) &&
    choice.value !== FALLBACK_AUTHOR_NAME
  ) {
    const added = await deps.ensureExpertNamePicklist(page, choice.value);
    if (added) {
      await page
        .evaluate(
          ({ selId, name }) => {
            const sel = document.getElementById(selId) as HTMLSelectElement | null;
            if (sel && !Array.from(sel.options).some((o) => o.value === name)) {
              const opt = document.createElement("option");
              opt.value = name;
              opt.textContent = name;
              sel.appendChild(opt);
            }
          },
          { selId: "paper-author-0", name: choice.value },
        )
        .catch(() => undefined);

      const selected = await select.selectOption(choice.value).then(() => true).catch(() => false);
      if (selected) {
        log(`著者: ${choice.value}`);
        state.author = choice.value;
        if (state.paperDir) saveState(state);
        return;
      }
    }
  }

  await select.selectOption("その他");
  await page.waitForTimeout(300);
  const other = page.getByLabel(/著者 1（その他の内容）/);
  await other.waitFor({ state: "visible", timeout: 5_000 });
  await other.fill(choice.value);
  await other.blur();
  await page.waitForTimeout(400);
  log(`著者（その他）: ${choice.value}`);
  state.author = choice.value;
  if (state.paperDir) saveState(state);
}

async function waitForEduSharePaperPage(page: Page, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastAlert = "";
  while (Date.now() < deadline) {
    if (/\/tests\/[0-9a-f-]{8,}/i.test(page.url()) && !/\/upload/.test(page.url())) return;
    lastAlert = await uploadFormAlert(page);
    if (lastAlert) throw new Error(lastAlert);
    await page.waitForTimeout(500);
  }
  const leftover = lastAlert || (await uploadFormAlert(page));
  throw new Error(
    leftover
      ? leftover
      : `page.waitForURL: Timeout ${timeoutMs}ms exceeded（まだ ${page.url()}）`,
  );
}

export async function runEduShareUpload(
  page: Page,
  opts: {
    baseUrl: string;
    email: string;
    password: string;
    pdfPath: string;
    paperDir: string;
    state: PaperState;
  },
): Promise<void> {
  const { baseUrl, pdfPath, paperDir, state } = opts;
  if (isCompleted(state, "edu-upload")) return;

  try {
    await gotoEduShare(page, `${baseUrl}/upload`);
    await waitUntilUploadForm(page, { baseUrl, email: opts.email, password: opts.password });
    log(`Edu Share アップロード画面: ${page.url()}`);

    const typeSelect = page.locator("select").filter({ has: page.locator('option[value="paper"]') });
    if (await typeSelect.count()) {
      await typeSelect.first().selectOption("paper");
    }

    const pdfInput = page.locator('input[type="file"]').first();
    await pdfInput.setInputFiles(pdfPath);
    await waitAutofillSettled(page);

    if (await typeSelect.count()) {
      await typeSelect.first().selectOption("paper").catch(() => undefined);
    }

    const metaBox = page.locator("textarea.font-mono").first();
    const paste = shouldSkipSciSpacePaste(state.filesPaste, state.filename)
      ? ""
      : eduShareSciSpaceMetadataPaste(state.filesPaste, state.filename, {
          currentTitle: state.title,
          currentVenue: state.venue,
          sciTitleRejected: state.sciTitleRejected,
        });
    if (paste) {
      const filled = await fillIfVisible(metaBox, paste, "SciSpace 貼り付け欄");
      if (filled) {
        const apply = page.getByRole("button", { name: "貼り付けから項目に反映" });
        if (await apply.isVisible({ timeout: 0 }).catch(() => false)) {
          await apply.click({ timeout: 8_000 }).catch(() => undefined);
          await page
            .getByText(/貼り付けを反映|検出できませんでした/)
            .first()
            .waitFor({ timeout: 20_000 })
            .catch(() => undefined);
        }
      }
    }

    if (state.title === state.sciTitleFallback) {
      const title = usableEduShareTitle(state);
      if (title && !(await fillReactControl(page.getByLabel("タイトル", { exact: true }), title, "タイトル"))) {
        throw new Error("補完した論文タイトルをアップロード画面に入力できませんでした");
      }
    }

    const uploadDoi = usableDoiForEduShare(state.doi);
    if (uploadDoi) {
      const doiInput = page.locator('input[placeholder*="10."]').first();
      const cur = await doiInput.inputValue().catch(() => "");
      if (!cur.trim()) await fillIfVisible(doiInput, uploadDoi, "DOI");
    }

    if (state.tldr.trim() && !/agent gallery|^home\b/i.test(state.tldr)) {
      const desc = page.locator("label").filter({ hasText: "説明" }).locator("textarea");
      await fillIfVisible(desc, state.tldr.slice(0, 2000), "説明");
    }

    await ensureIndustry(page, [state.title, state.venue, state.tldr].filter(Boolean).join("\n"), state);
    await ensurePaperAuthor(page, state);

    const submit = async () => {
      await page.getByRole("button", { name: "アップロードして取り込み" }).click();
    };
    await submit();
    try {
      await waitForEduSharePaperPage(page, 180_000);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (isAuthorRequiredError(msg)) {
        log("著者が未選択だったので入れて再送信します");
        await ensurePaperAuthor(page, state);
        await submit();
        await waitForEduSharePaperPage(page, 180_000);
      } else {
        throw e;
      }
    }
    state.eduShareTestUrl = page.url();
    const m = page.url().match(/\/tests\/([0-9a-f-]{8,})/i);
    const newId = m?.[1] ?? "";
    if (newId) {
      if (bindEduSharePaper(state, newId, page.url())) {
        log("Edu Share: 論文 ID が変わったので資料を載せ直します");
      }
    } else {
      state.eduShareTestId = "";
    }
    log(`Edu Share 論文ページ: ${state.eduShareTestUrl}`);
    markCompleted(state, "edu-upload");
  } catch (e) {
    if (isServiceStopError(e)) throw e;
    await saveFailureShot(page, paperDir, "edushare-upload");
    throw e;
  }
}

async function expandSection(page: Page, heading: string): Promise<void> {
  const box = paperSection(page, heading);
  await box.scrollIntoViewIfNeeded().catch(() => undefined);
  const closeBtn = box.getByRole("button", { name: "閉じる" });
  if (await closeBtn.isVisible({ timeout: 0 }).catch(() => false)) return;
  const edit = box.getByRole("button", { name: "編集する" });
  if (await edit.isVisible({ timeout: 0 }).catch(() => false)) {
    await edit.click({ timeout: 5_000 });
    await closeBtn.waitFor({ state: "visible", timeout: 8_000 }).catch(() => undefined);
  }
}

async function fillReactControl(loc: Locator, value: string, label: string): Promise<boolean> {
  if (!(await loc.first().isVisible({ timeout: 0 }).catch(() => false))) {
    warn(`${label} が見えないのでスキップ`);
    return false;
  }
  const ok = await loc
    .first()
    .evaluate((el, text) => {
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return false;
      el.focus();
      const proto = Object.getOwnPropertyDescriptor(
        el instanceof HTMLTextAreaElement
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype,
        "value",
      );
      if (proto?.set) proto.set.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return el.value === text;
    }, value)
    .catch(() => false);
  if (ok) return true;
  if (!value.trim()) return false;
  return fillIfVisible(loc, value, label);
}

async function saveExternalUrlOnEduShare(
  page: Page,
  state: PaperState,
  opts: {
    heading: "NotebookLM" | "SciSpace";
    url: string;
    dataField: string;
    logLabel: string;
  },
): Promise<void> {
  if (!state.eduShareTestUrl || !opts.url) return;
  await ensurePaperPageLoggedIn(page, state.eduShareTestUrl, state.eduShareTestId);
  const box = paperSection(page, opts.heading);
  await expandSection(page, opts.heading);
  const urlInput = box.locator(
    `input[data-field="${opts.dataField}"], input[placeholder*="${opts.heading === "NotebookLM" ? "notebook" : "scispace"}"]`,
  );
  if (!(await urlInput.first().isVisible({ timeout: 0 }).catch(() => false))) {
    await expandSection(page, opts.heading);
  }
  await urlInput.first().waitFor({ state: "visible", timeout: 8_000 }).catch(() => undefined);
  const filled = await fillReactControl(urlInput, opts.url, opts.logLabel);
  if (!filled) {
    warn(`${opts.logLabel} 欄を開けません url=${page.url().slice(0, 80)}`);
    if (state.eduShareTestId) {
      const field =
        opts.dataField === "notebooklm-notebook-url"
          ? "notebooklm_notebook_url"
          : "scispace_project_url";
      const ok = await patchEduShareJson(page, state.eduShareTestId, { [field]: opts.url });
      if (ok) log(`Edu Share: ${opts.logLabel}を API で保存 ${opts.url}`);
    }
    return;
  }
  await box.getByRole("button", { name: "リンクを保存" }).click({ timeout: 8_000 });
  const saved = await box
    .getByText("保存しました。")
    .first()
    .waitFor({ timeout: 15_000 })
    .then(() => true)
    .catch(() => false);
  if (!saved && state.eduShareTestId) {
    const field =
      opts.dataField === "notebooklm-notebook-url"
        ? "notebooklm_notebook_url"
        : "scispace_project_url";
    const ok = await patchEduShareJson(page, state.eduShareTestId, { [field]: opts.url });
    if (ok) {
      log(`Edu Share: ${opts.logLabel}を API で保存 ${opts.url}`);
      return;
    }
  }
  await page.waitForTimeout(400);
  log(`Edu Share: ${opts.logLabel}を保存 ${opts.url}`);
}

export async function saveSciSpaceUrlOnEduShare(page: Page, state: PaperState): Promise<void> {
  await saveExternalUrlOnEduShare(page, state, {
    heading: "SciSpace",
    url: state.scispaceUrl,
    dataField: "scispace-project-url",
    logLabel: "SciSpace 個別リンク",
  });
}

function paperSection(page: Page, heading: string) {
  return page
    .locator("section, div.rounded-lg")
    .filter({ has: page.getByRole("heading", { name: heading, exact: true }) })
    .last();
}

function parseSummarizeEvaluate(raw: unknown): {
  ok?: boolean;
  body?: { summary?: string; error?: string };
  summary?: string;
} {
  if (raw && typeof raw === "object") return raw as { ok?: boolean; body?: { summary?: string; error?: string }; summary?: string };
  try {
    return JSON.parse(String(raw || "{}")) as {
      ok?: boolean;
      body?: { summary?: string; error?: string };
      summary?: string;
    };
  } catch {
    return {};
  }
}

async function fillReactTextarea(loc: Locator, value: string, label: string): Promise<boolean> {
  return fillReactControl(loc, value.slice(0, 2000), label);
}

async function patchEduShareJson(
  page: Page,
  testId: string,
  body: Record<string, unknown>,
): Promise<boolean> {
  const path = `/api/tests/${testId}`;
  const raw = await page
    .evaluate(
      async (args: { path: string; body: Record<string, unknown> }) => {
        const res = await fetch(args.path, {
          method: "PATCH",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(args.body),
        });
        const text = await res.text();
        try {
          return JSON.stringify({ ok: res.ok, status: res.status, body: JSON.parse(text) });
        } catch {
          return JSON.stringify({
            ok: res.ok,
            status: res.status,
            body: { error: text.slice(0, 200) },
          });
        }
      },
      { path, body },
    )
    .catch((e) => JSON.stringify({ ok: false, body: { error: String(e) } }));
  const parsed = parseSummarizeEvaluate(raw);
  return Boolean(parsed.ok);
}

async function patchEduShareDescription(
  page: Page,
  testId: string,
  description: string | null,
): Promise<boolean> {
  const ok = await patchEduShareJson(page, testId, { description });
  if (!ok) warn("Edu Share: 説明の API 保存に失敗");
  return ok;
}

async function fillTldrFromPdfSummarize(page: Page, state: PaperState): Promise<boolean> {
  const id = (state.eduShareTestId || "").trim();
  if (!id) return false;
  log("Edu Share: PDF 要約 API で説明を作ります");
  const path = `/api/tests/${id}/summarize`;
  page.setDefaultTimeout(180_000);
  const raw = await page
    .evaluate(
      `(async () => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 170000);
      try {
        const res = await fetch(${JSON.stringify(path)}, { method: "POST", credentials: "include", signal: ac.signal });
        const text = await res.text();
        try { return JSON.stringify({ ok: res.ok, status: res.status, body: JSON.parse(text) }); }
        catch { return JSON.stringify({ ok: res.ok, status: res.status, body: { error: text.slice(0, 200) } }); }
      } finally { clearTimeout(timer); }
    })()`,
    )
    .catch((e) => JSON.stringify({ ok: false, body: { error: String(e) } }));
  page.setDefaultTimeout(30_000);
  const parsed = parseSummarizeEvaluate(raw);
  const summary = (parsed.body?.summary || parsed.summary || "").trim();
  if (descriptionUsable(summary)) {
    state.tldr = summary.slice(0, 2000);
    log("Edu Share: PDF 要約を説明に入れました");
    return true;
  }
  warn(
    `Edu Share: PDF 要約 API が使えません（ok=${String(parsed.ok)} ${(parsed.body?.error || summary.slice(0, 60) || "不明").slice(0, 80)}）`,
  );
  return false;
}

/**
 * SciSpace 欄の中だけで保存結果の文を待つ。「入力が不正です」などの保存失敗は待ち切らずに
 * そのエラー文で失敗にする。「検出できませんでした」「著者が未設定」は警告として続ける。
 */
export async function waitForSciSpaceSaveResult(
  sci: Pick<Locator, "getByText">,
  timeoutMs = 60_000,
): Promise<{ kind: "saved" | "warning"; text: string }> {
  const note = sci.getByText(SCISPACE_SAVE_NOTE_RE).first();
  await note.waitFor({ timeout: timeoutMs });
  const text = ((await note.innerText().catch(() => "")) || "").trim();
  const kind = classifySciSpaceSaveNote(text);
  if (kind === "error") {
    const msg = `Edu Share がメタ情報の保存を断りました: ${text.slice(0, 300)}`;
    error(msg);
    throw new Error(msg);
  }
  return { kind, text };
}

export async function applySciSpaceMetaToPaperPage(
  page: Page,
  opts: {
    paperDir: string;
    state: PaperState;
    waitMs?: number;
    pollMs?: number;
    loginConfirmMs?: number;
    loginPollMs?: number;
  },
): Promise<void> {
  const { paperDir, state } = opts;
  if (!state.eduShareTestUrl) throw new Error("Edu Share の論文 URL がありません");
  if (reconcileMetaFromFilesPaste(state)) saveState(state);
  const paste = shouldSkipSciSpacePaste(state.filesPaste, state.filename)
    ? ""
    : eduShareSciSpaceMetadataPaste(state.filesPaste, state.filename, {
        currentTitle: state.title,
        currentVenue: state.venue,
        sciTitleRejected: state.sciTitleRejected,
      });
  const rawTldr = state.tldr.trim();
  const tldr = sciSpaceDescriptionUsable(rawTldr)
    ? rawTldr
    : descriptionUsable(rawTldr)
      ? rawTldr
      : stripTldrSnippetNumbers(rawTldr);
  let tldrOk = sciSpaceDescriptionUsable(tldr) || descriptionUsable(rawTldr);
  const waitMs = opts.waitMs ?? 10 * 60_000;
  const pollMs = Math.max(10, opts.pollMs ?? 800);
  const loginOpts: EduShareLoginCheckOpts = {
    confirmMs: opts.loginConfirmMs,
    pollMs: opts.loginPollMs,
  };
  const authCfg: EduShareAuth = {
    baseUrl: new URL(state.eduShareTestUrl).origin,
    email: "",
    password: "",
  };

  try {
    await gotoEduShare(page, state.eduShareTestUrl);
    await page.waitForTimeout(pollMs);
    const deadline = Date.now() + waitMs;
    let ready = false;
    while (true) {
      if (await handleEduShareLogin(page, authCfg, loginOpts)) {
        await gotoEduShare(page, state.eduShareTestUrl);
        if (await isEduShareSignedOut(page, loginOpts)) {
          throw new LoginWaitTimeoutError("Edu Share", "ログイン後も論文ページに入れません");
        }
      }
      if (await page.getByRole("heading", { name: "資料情報" }).isVisible().catch(() => false)) {
        ready = true;
        break;
      }
      if (Date.now() >= deadline) break;
      await page.waitForTimeout(pollMs);
    }

    if (!ready) {
      const authState = await eduShareHeaderAuthState(page);
      const authLabel =
        authState === "signed_in"
          ? "ログイン済み"
          : authState === "signed_out"
            ? "未ログイン"
            : "ログイン状態不明";
      const body = (await pageBodyText(page)).trim();
      const loading = /読み込み中|loading/i.test(body) ? "・読み込み中" : "";
      const alert = ((await page.getByRole("alert").first().innerText().catch(() => "")) || "").trim();
      const detail = [authLabel + loading, alert ? `alert=${alert.slice(0, 80)}` : ""]
        .filter(Boolean)
        .join(" / ");
      throw new Error(`Edu Share の論文ページで「資料情報」が表示されませんでした（${detail}）`);
    }

    if (paste) {
      const sci = paperSection(page, "SciSpace");
      await sci.scrollIntoViewIfNeeded();
      if (!(await sci.getByRole("button", { name: "閉じる" }).isVisible().catch(() => false))) {
        await sci.getByRole("button", { name: "編集する" }).click();
        await page.waitForTimeout(500);
      }
      const pasteBox = sci.locator("textarea.font-mono");
      await pasteBox.waitFor({ state: "visible", timeout: 15_000 });
      if (!(await fillReactTextarea(pasteBox, paste, "論文ページ SciSpace 貼り付け"))) {
        throw new Error("SciSpace 貼り付け欄に入力できませんでした");
      }
      await sci.getByRole("button", { name: "貼り付けを反映して保存" }).click();
      const { kind, text } = await waitForSciSpaceSaveResult(sci);
      if (kind === "warning") {
        warn(`SciSpace 貼り付けは入れましたが、項目への反映はしませんでした: ${text}`);
      } else {
        log("Edu Share: メタ情報（タイトル・年著者・掲載・DOI）を保存");
      }
    }

    const info = paperSection(page, "資料情報");
    await info.scrollIntoViewIfNeeded();
    if (!(await info.getByRole("button", { name: "閉じる" }).isVisible().catch(() => false))) {
      await info.getByRole("button", { name: "編集する" }).click();
      await page.waitForTimeout(500);
    }
    const descBox = info.locator("label").filter({ hasText: "説明" }).locator("textarea");
    await descBox.waitFor({ state: "visible", timeout: 15_000 }).catch(() => undefined);
    const wantTitle = usableEduShareTitle(state);
    if (wantTitle) {
      await fillReactControl(
        info.locator("label").filter({ hasText: "タイトル" }).locator("input"),
        wantTitle,
        "資料情報のタイトル",
      );
    }
    const wantVenue = usableEduShareVenue(state);
    if (wantVenue) {
      await fillReactControl(
        info.locator("label").filter({ hasText: /^掲載/ }).locator("input"),
        wantVenue,
        "資料情報の掲載",
      );
    }
    const wantDoi = usableDoiForEduShare(state.doi);
    if (state.doi.trim() && !wantDoi) warn("DOI の形でない、または長すぎるので Edu Share に送りません");
    if (wantDoi) {
      await fillReactControl(
        info.locator("label").filter({ hasText: /^DOI/ }).locator("input"),
        wantDoi,
        "資料情報の DOI",
      );
    }
    const wantYear = usableEduShareYear(state);
    if (wantYear) {
      if (await ensureYearPicklist(page, wantYear)) {
        const yearSel = page.locator("#paper-year");
        if (await yearSel.isVisible({ timeout: 0 }).catch(() => false)) {
          await yearSel.selectOption(wantYear).catch(() => undefined);
        }
      } else {
        warn(`発表年 ${wantYear} を候補に追加できませんでした`);
      }
    }
    await ensureIndustry(page, [state.title, state.venue, tldr].filter(Boolean).join("\n"), state);
    await ensurePaperAuthor(page, state);
    if (!tldrOk && (await fillTldrFromPdfSummarize(page, state))) {
      tldrOk = true;
    }
    if (!tldrOk) {
      const sumBtn = page.getByRole("button", { name: /PDF内容を要約|要約中/ });
      if (await sumBtn.first().isVisible({ timeout: 3_000 }).catch(() => false)) {
        log("Edu Share: SciSpace の TL;DR が無いので PDF を要約します");
        await sumBtn.first().click();
        const until = Date.now() + 180_000;
        while (Date.now() < until) {
          const v = ((await descBox.inputValue().catch(() => "")) || "").trim();
          if (descriptionUsable(v)) {
            state.tldr = v.slice(0, 2000);
            tldrOk = true;
            log("Edu Share: PDF 要約を説明に入れました");
            break;
          }
          await page.waitForTimeout(1500);
        }
        if (!descriptionUsable(state.tldr)) warn("Edu Share: PDF 要約が説明欄に入りませんでした");
      } else {
        warn("Edu Share: PDF内容を要約ボタンが見つかりません");
      }
    }
    const desc = (tldrOk ? state.tldr.trim() || tldr : tldr).slice(0, 2000);
    if (descriptionUsable(desc)) {
      const filled = await fillReactTextarea(descBox, desc, "資料情報の説明");
      if (!filled) warn("Edu Share: 説明欄に入力できませんでした");
      else state.tldr = desc;
    } else {
      const current = ((await descBox.inputValue().catch(() => "")) || "").trim();
      if (current && !descriptionUsable(current)) {
        log("Edu Share: 説明欄の画面文言を消します");
        await fillReactTextarea(descBox, "", "資料情報の説明");
        state.tldr = "";
      }
    }
    await info.getByRole("button", { name: "変更を保存" }).click();
    const start = Date.now();
    while (Date.now() - start < 20_000) {
      if (await info.getByRole("button", { name: "編集する" }).isVisible().catch(() => false)) break;
      const err = ((await page.getByRole("alert").first().innerText().catch(() => "")) || "").trim();
      if (err) throw new Error(`資料情報の保存失敗: ${err}`);
      await page.waitForTimeout(400);
    }
    log(`Edu Share: 資料情報（説明・業界）を保存${descriptionUsable(state.tldr) ? "" : "（説明は空）"}`);
    const testId = (state.eduShareTestId || "").trim();
    if (testId) {
      const want = descriptionUsable(state.tldr) ? state.tldr.slice(0, 2000) : null;
      if (await patchEduShareDescription(page, testId, want)) {
        log(want ? "Edu Share: 説明を API で確定しました" : "Edu Share: 説明を API で空にしました");
      }
      const title = usableEduShareTitle(state);
      const venue = usableEduShareVenue(state);
      const year = usableEduShareYear(state);
      const meta: Record<string, unknown> = {};
      if (title) meta.title = title;
      if (state.doi.trim()) meta.paper_doi = state.doi.trim();
      if (venue) meta.paper_venue = venue;
      if (Object.keys(meta).length > 0) {
        if (await patchEduShareJson(page, testId, meta)) {
          log(
            `Edu Share: タイトル・掲載を API で確定しました ${[title.slice(0, 60), venue].filter(Boolean).join(" / ")}`,
          );
        }
      }
      if (year && (await ensureYearPicklist(page, year))) {
        if (await patchEduShareJson(page, testId, { publication_year: year })) {
          log(`Edu Share: 発表年を API で確定しました ${year}`);
        } else {
          warn(`Edu Share: 発表年 ${year} を API で保存できませんでした`);
        }
      }
    }
  } catch (e) {
    if (isServiceStopError(e)) throw e;
    await saveFailureShot(page, paperDir, "edushare-scispace-meta");
    throw e;
  }
}

const QUIZ_CSV_HEADING = "クイズ（選択肢）";
const VOCAB_CSV_HEADING = "単語帳（Flashcard）";

export async function notebookLmCsvCardText(page: Page, heading: string): Promise<string> {
  const title = page.getByText(heading, { exact: true }).first();
  return title.evaluate(notebookLmCsvStatusLine, undefined, { timeout: 1_000 }).catch(() => "");
}

export async function importNotebookLmCsv(
  page: Page,
  destPath: string,
  inputIndex: number,
  buttonName: string,
  successText: string,
  heading: string,
): Promise<void> {
  await expandSection(page, "NotebookLM");
  if (notebookLmCsvPoolImported(await notebookLmCsvCardText(page, heading))) {
    log(`Edu Share: ${successText}（既に取り込み済み）`);
    return;
  }
  const csvInputs = page.locator('input[type="file"][accept*="csv"]');
  await csvInputs.nth(inputIndex).setInputFiles(destPath);
  await page.waitForTimeout(800);
  await page.getByRole("button", { name: buttonName }).click({ timeout: 8_000 });
  const success = page.getByText(successText);
  const alert = page.getByRole("alert");
  const start = Date.now();
  while (Date.now() - start < 90_000) {
    if (await success.isVisible({ timeout: 0 }).catch(() => false)) {
      log(`Edu Share: ${successText}`);
      return;
    }
    if (notebookLmCsvPoolImported(await notebookLmCsvCardText(page, heading))) {
      log(`Edu Share: ${successText}`);
      return;
    }
    const err = ((await alert.first().innerText().catch(() => "")) || "").trim();
    if (err && !/取り込みました/.test(err)) throw new Error(`${buttonName} 失敗: ${err}`);
    await page.waitForTimeout(400);
  }
  throw new Error(`${buttonName} の完了表示が出ませんでした`);
}

function exactHeading(heading: string): RegExp {
  return new RegExp(`^${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
}

async function paperHasViewerMaterialPane(
  page: Page,
  heading: typeof SLIDE_MATERIAL_HEADING | typeof VIDEO_MATERIAL_HEADING,
): Promise<boolean> {
  const showBtn = page.getByRole("button", { name: materialCarouselShowLabel(heading), exact: true });
  if (await showBtn.count()) return true;
  if (heading === SLIDE_MATERIAL_HEADING) {
    if (await page.locator('iframe[title$="（スライド PDF）"]').count()) return true;
  } else if (await page.locator('video[title$="（動画）"]').count()) {
    return true;
  }
  // カルーセル見出しは span。編集フォームの見出しは p。
  return (await page.locator("span").filter({ hasText: exactHeading(heading) }).count()) > 0;
}

async function paperHasRegisteredMaterial(
  page: Page,
  heading: typeof SLIDE_MATERIAL_HEADING | typeof VIDEO_MATERIAL_HEADING,
): Promise<boolean> {
  const hasViewerPane = await paperHasViewerMaterialPane(page, heading);
  const formBlock = page.locator("p").filter({ hasText: exactHeading(heading) }).locator("xpath=..");
  const formText = (await formBlock.first().innerText({ timeout: 8_000 }).catch(() => "")).trim();
  return paperMaterialIsRegistered({ formBlockText: formText, hasViewerPane });
}

async function paperHasRegisteredSlide(page: Page): Promise<boolean> {
  return paperHasRegisteredMaterial(page, SLIDE_MATERIAL_HEADING);
}

async function paperHasRegisteredVideo(page: Page): Promise<boolean> {
  return paperHasRegisteredMaterial(page, VIDEO_MATERIAL_HEADING);
}

async function ingestStatusText(page: Page): Promise<string> {
  return (
    await page
      .locator("span.rounded-full")
      .filter({ hasText: /^(pending|processing|ready|failed)$/i })
      .first()
      .innerText({ timeout: 4_000 })
      .catch(() => "")
  ).trim();
}

async function postEduShareSlideApi(page: Page, testId: string, dest: string): Promise<void> {
  const origin = new URL(page.url()).origin;
  const buf = readFileSync(dest);
  log(`Edu Share: スライド API で登録します（${buf.length} bytes）`);
  const res = await page.request.post(`${origin}/api/tests/${testId}/material/slide`, {
    multipart: {
      file: {
        name: dest.split("/").pop() || "slides.pdf",
        mimeType: "application/pdf",
        buffer: buf,
      },
    },
    timeout: 120_000,
  });
  if (!res.ok()) {
    const text = (await res.text().catch(() => "")).slice(0, 400);
    throw new Error(`Edu Share スライド API ${res.status()}: ${text || "(空)"}`);
  }
}

async function postEduShareVideoApi(page: Page, testId: string, dest: string): Promise<void> {
  const origin = new URL(page.url()).origin;
  const buf = readFileSync(dest);
  log(`Edu Share: 動画 API で登録します（${buf.length} bytes）`);
  const res = await page.request.post(`${origin}/api/tests/${testId}/material/video`, {
    multipart: {
      file: {
        name: dest.split("/").pop() || "video.mp4",
        mimeType: "video/mp4",
        buffer: buf,
      },
    },
    timeout: 120_000,
  });
  if (!res.ok()) {
    const text = (await res.text().catch(() => "")).slice(0, 400);
    throw new Error(`Edu Share 動画 API ${res.status()}: ${text || "(空)"}`);
  }
}

export async function attachEduShareSlide(page: Page, state: PaperState): Promise<boolean> {
  if (!state.eduShareTestUrl || !state.slidePdfPath || !existsSync(state.slidePdfPath)) return false;
  const dest = state.slidePdfPath;
  await ensurePaperPageLoggedIn(page, state.eduShareTestUrl, state.eduShareTestId);
  await expandSection(page, "NotebookLM");
  if (await paperHasRegisteredSlide(page)) {
    log("Edu Share: スライド PDF は登録済み");
    return true;
  }

  if (state.eduShareTestId) {
    try {
      await postEduShareSlideApi(page, state.eduShareTestId, dest);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expandSection(page, "NotebookLM");
      if (await paperHasRegisteredSlide(page)) {
        log(`Edu Share: スライド PDF を登録しました（${statSync(dest).size} bytes）`);
        return true;
      }
      warn("Edu Share: スライド API は成功したが枠が見えません。ファイル入力で再試行します");
    } catch (e) {
      warn(`Edu Share スライド API: ${e instanceof Error ? e.message : e}`);
    }
  }

  const input = page.locator("p").filter({ hasText: exactHeading(SLIDE_MATERIAL_HEADING) }).locator("xpath=..").locator(
    'input[type="file"]',
  );
  if (!(await input.count())) {
    throw new Error("Edu Share のスライド file input がありません");
  }
  log(`Edu Share: スライドファイル入力で登録します（${statSync(dest).size} bytes）`);
  await input.setInputFiles(dest);
  const ok = await page.getByText("スライド用 PDF を登録しました。").waitFor({ timeout: 120_000 }).then(() => true).catch(
    () => false,
  );
  if (!ok) {
    const msg = (await page.getByRole("alert").innerText().catch(() => "")).trim();
    throw new Error(`Edu Share のスライド登録が完了しませんでした${msg ? `: ${msg}` : "（完了表示なし）"}`);
  }
  log(`Edu Share: スライド PDF を登録しました（${statSync(dest).size} bytes）`);
  return true;
}

export async function attachEduShareVideo(page: Page, state: PaperState): Promise<boolean> {
  if (!state.eduShareTestUrl) return false;
  let dest = videoArtifactPath(state.paperDir, state.videoMp4Path);
  if (!videoFileReady(state.paperDir, dest)) {
    if (state.completed.includes("nlm-video")) {
      warn("解説動画はあるが MP4 が無いので、Edu Share への動画登録はしません");
    }
    return false;
  }
  if (statSync(dest).size > VIDEO_UPLOAD_MAX_BYTES) {
    log(`Edu Share: 動画 ${statSync(dest).size} bytes はストレージ上限超なので縮小します`);
  }
  const uploadPath = ensureUploadableVideo(dest);
  if (uploadPath !== dest) {
    log(`Edu Share: 動画を ${statSync(dest).size} → ${statSync(uploadPath).size} bytes に縮小しました`);
  }
  dest = uploadPath;
  state.videoMp4Path = dest;
  await ensurePaperPageLoggedIn(page, state.eduShareTestUrl, state.eduShareTestId);
  await expandSection(page, "NotebookLM");
  if (await paperHasRegisteredVideo(page)) {
    log("Edu Share: 動画 MP4 は登録済み");
    return true;
  }

  if (state.eduShareTestId) {
    try {
      await postEduShareVideoApi(page, state.eduShareTestId, dest);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expandSection(page, "NotebookLM");
      if (await paperHasRegisteredVideo(page)) {
        log(`Edu Share: 動画 MP4 を登録しました（${statSync(dest).size} bytes）`);
        return true;
      }
      warn("Edu Share: 動画 API は成功したが枠が見えません。ファイル入力で再試行します");
    } catch (e) {
      warn(`Edu Share 動画 API: ${e instanceof Error ? e.message : e}`);
    }
  }

  let input = page.locator('input[type="file"][accept*="mp4"]').first();
  if (!(await input.count())) {
    const edit = page.getByRole("heading", { name: "NotebookLM", exact: true }).locator("..").getByRole(
      "button",
      { name: "編集する" },
    );
    if (await edit.first().isVisible({ timeout: 0 }).catch(() => false)) {
      await edit.first().click({ timeout: 5_000 }).catch(() => undefined);
      await page.waitForTimeout(400);
    }
    input = page.locator('input[type="file"][accept*="mp4"]').first();
  }
  if (!(await input.count())) {
    throw new Error("Edu Share の動画 file input がありません");
  }
  await input.evaluate((el) => {
    (el as HTMLInputElement).disabled = false;
  }).catch(() => undefined);
  log(`Edu Share: 動画ファイル入力で登録します（${statSync(dest).size} bytes）`);
  await input.setInputFiles(dest);
  const success = page.getByText("動画 MP4 を登録しました。");
  const ok = await success.waitFor({ timeout: 60_000 }).then(() => true).catch(() => false);
  if (!ok) {
    const msg = (await page.getByRole("alert").innerText().catch(() => "")).trim();
    throw new Error(`Edu Share の動画登録が完了しませんでした${msg ? `: ${msg}` : "（完了表示なし）"}`);
  }
  log(`Edu Share: 動画 MP4 を登録しました（${statSync(dest).size} bytes）`);
  return true;
}

export async function runEduShareMaterials(
  page: Page,
  opts: {
    paperDir: string;
    state: PaperState;
    selected?: readonly StudioStageId[];
  },
): Promise<void> {
  const { paperDir, state } = opts;
  const selected = opts.selected ?? [];
  const uploaded = new Set(state.eduUploaded ?? []);
  const quizReady = Boolean(state.quizCsvPath && existsSync(state.quizCsvPath));
  const vocabReady = Boolean(state.vocabCsvPath && existsSync(state.vocabCsvPath));
  const slidesReady = Boolean(state.slidePdfPath && existsSync(state.slidePdfPath));
  const needQuiz = quizReady && !uploaded.has("nlm-quiz");
  const needVocab = vocabReady && !uploaded.has("nlm-flashcards");
  const needSlides = slidesReady && !uploaded.has("nlm-slides");
  const needVideo =
    videoFileReady(state.paperDir, state.videoMp4Path) && !uploaded.has("nlm-video");
  if (isCompleted(state, "edu-materials") && !needQuiz && !needVocab && !needSlides && !needVideo) {
    return;
  }
  if (!state.eduShareTestUrl) throw new Error("Edu Share の論文 URL がありません");

  try {
    await gotoLoggedIn(page, state.eduShareTestUrl, {
      baseUrl: new URL(state.eduShareTestUrl).origin,
      email: "",
      password: "",
    });
    await expandSection(page, "NotebookLM");

    if (needQuiz && state.quizCsvPath) {
      await importNotebookLmCsv(
        page,
        state.quizCsvPath,
        0,
        "クイズ CSV を取り込む",
        "クイズ CSV を取り込みました。",
        QUIZ_CSV_HEADING,
      );
      markEduUploaded(state, "nlm-quiz");
    }
    if (needVocab && state.vocabCsvPath) {
      await importNotebookLmCsv(
        page,
        state.vocabCsvPath,
        1,
        "単語帳 CSV を取り込む",
        "単語帳（Flashcard）CSV を取り込みました。",
        VOCAB_CSV_HEADING,
      );
      markEduUploaded(state, "nlm-flashcards");
    }

    if (needSlides && (await attachEduShareSlide(page, state))) {
      markEduUploaded(state, "nlm-slides");
    }
    if (needVideo && (await attachEduShareVideo(page, state))) {
      markEduUploaded(state, "nlm-video");
    }

    if (state.notebooklmUrl) {
      await saveExternalUrlOnEduShare(page, state, {
        heading: "NotebookLM",
        url: state.notebooklmUrl,
        dataField: "notebooklm-notebook-url",
        logLabel: "NotebookLM リンク",
      });
    }

    await applySciSpaceMetaToPaperPage(page, { paperDir, state });

    await expandSection(page, "SciSpace");
    if (state.scispaceUrl) {
      await saveSciSpaceUrlOnEduShare(page, state);
    }

    const remaining = selected.length
      ? selected.filter((s) => {
          const uploadedNow = new Set(state.eduUploaded ?? []);
          return !uploadedNow.has(s);
        })
      : [];
    if (remaining.length === 0) markCompleted(state, "edu-materials");
  } catch (e) {
    if (isServiceStopError(e)) throw e;
    await saveFailureShot(page, paperDir, "edushare-materials");
    throw e;
  }
}

export async function verifyEduSharePaper(
  page: Page,
  opts: {
    paperDir: string;
    state: PaperState;
    skipSlidesVideo?: boolean;
    studioSkip?: readonly StudioStageId[];
  },
): Promise<void> {
  const { paperDir, state, skipSlidesVideo = false } = opts;
  const skipVideo = opts.studioSkip?.includes("nlm-video") ?? skipSlidesVideo;
  const skipQuiz = opts.studioSkip?.includes("nlm-quiz") ?? false;
  const skipFlash = opts.studioSkip?.includes("nlm-flashcards") ?? false;
  if (isCompleted(state, "verify")) return;
  if (!state.eduShareTestUrl) throw new Error("Edu Share の論文 URL がありません");

  try {
    await gotoLoggedIn(page, state.eduShareTestUrl, {
      baseUrl: new URL(state.eduShareTestUrl).origin,
      email: "",
      password: "",
    });
    await expandSection(page, "NotebookLM");
    const quizStart = page.locator('a[href*="csvPool=quiz"]');
    const ingestStatus = await ingestStatusText(page);
    if (/^(pending|processing)$/i.test(ingestStatus)) {
      const deadline = Date.now() + 180_000;
      log(`確認: PDF 取り込み待ち（${ingestStatus}）`);
      while (Date.now() < deadline) {
        await page.waitForTimeout(4_000);
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => undefined);
        const st = await ingestStatusText(page);
        if (/^ready$/i.test(st)) break;
      }
      await expandSection(page, "NotebookLM");
    }
    await page.getByRole("heading", { name: "資料", exact: true }).waitFor({ state: "visible", timeout: 8_000 }).catch(
      () => undefined,
    );
    await page.locator("span").filter({ hasText: /^元PDF$/ }).first().waitFor({ timeout: 5_000 }).catch(
      () => undefined,
    );

    const hasPdf =
      (await page.getByRole("button", { name: "元PDFを表示", exact: true }).count()) > 0 ||
      (await page.locator("span").filter({ hasText: /^元PDF$/ }).count()) > 0 ||
      /元PDF|新しいタブで開く/.test(await pageBodyText(page));
    if (!hasPdf) throw new Error("元 PDF の表示が見つかりません");

    const skipSlides = opts.studioSkip?.includes("nlm-slides") ?? skipSlidesVideo;
    const hasSlide = await paperHasRegisteredSlide(page);
    const hasVideo = await paperHasRegisteredVideo(page);
    const slidesLocal = Boolean(state.slidePdfPath && existsSync(state.slidePdfPath));
    const videoLocal = videoFileReady(state.paperDir, state.videoMp4Path);
    if (!hasSlide && slidesLocal && !skipSlides) {
      unmarkEduUploaded(state, "nlm-slides");
      throw new Error("Edu Share にスライド（PDF）がありません");
    }
    if (!hasVideo && videoLocal && !skipVideo) {
      unmarkEduUploaded(state, "nlm-video");
      throw new Error("Edu Share に動画（MP4）がありません");
    }
    if (!hasSlide) warn("スライドは未登録です");
    if (!hasVideo) warn("動画は未登録です");

    // CSV タブではアップロード欄が隠れるため、切り替える前に種類別の状態を読む。
    // 見出しの状態行は描画が遅れる。開始リンクを待ったあと、CSV タブで欄が隠れる前にもう一度読む。
    let quizImported = notebookLmCsvPoolImported(await notebookLmCsvCardText(page, QUIZ_CSV_HEADING));
    let vocabImported = notebookLmCsvPoolImported(await notebookLmCsvCardText(page, VOCAB_CSV_HEADING));
    const csvTab = page.getByRole("tab", { name: "NotebookLM CSV" });
    if (!skipQuiz) {
      await quizStart.first().waitFor({ state: "visible", timeout: 8_000 }).catch(() => undefined);
    }
    if (!quizImported) {
      quizImported = notebookLmCsvPoolImported(await notebookLmCsvCardText(page, QUIZ_CSV_HEADING));
    }
    if (!vocabImported) {
      vocabImported = notebookLmCsvPoolImported(await notebookLmCsvCardText(page, VOCAB_CSV_HEADING));
    }
    if (await csvTab.isVisible({ timeout: 0 }).catch(() => false)) {
      await csvTab.click({ timeout: 5_000 }).catch(() => undefined);
      await page.waitForTimeout(400);
    }
    const quizReady = Boolean(state.quizCsvPath && existsSync(state.quizCsvPath));
    const vocabReady = Boolean(state.vocabCsvPath && existsSync(state.vocabCsvPath));

    if (!skipQuiz) {
      if (await quizStart.first().isVisible({ timeout: 0 }).catch(() => false)) {
        await quizStart.first().click({ timeout: 8_000 });
        await page.waitForURL(/\/tests\/.+\/take/, { timeout: 20_000 });
        await gotoEduShare(page, state.eduShareTestUrl);
      } else if (quizImported) {
        log("確認: クイズは取り込み済みです。開始リンクは出ていないので飛ばします");
      } else {
        const take = state.eduShareTestUrl.replace(/\/$/, "") + "/take?csvPool=quiz";
        log("確認: クイズ開始ボタンが無いので CSV プール URL を開きます");
        try {
          await page.goto(take, { waitUntil: "domcontentloaded" });
          await page.waitForURL(/\/tests\/.+\/take/, { timeout: 20_000 });
          await gotoEduShare(page, state.eduShareTestUrl);
        } catch (err) {
          if (quizReady) {
            unmarkEduUploaded(state, "nlm-quiz");
            throw new Error("Edu Share にクイズ CSV がありません");
          }
          throw err;
        }
      }
    }
    if (await csvTab.isVisible({ timeout: 0 }).catch(() => false)) {
      await csvTab.click({ timeout: 5_000 }).catch(() => undefined);
    }
    if (!skipFlash) {
      const vocabAgain = page.locator('a[href*="csvPool=vocab"]');
      if (await vocabAgain.first().isVisible({ timeout: 0 }).catch(() => false)) {
        await vocabAgain.first().click({ timeout: 8_000 });
        await page.waitForURL(/\/tests\/.+\/take/, { timeout: 20_000 });
      } else if (vocabImported) {
        log("確認: 単語帳は取り込み済みです。開始リンクは出ていないので飛ばします");
      } else {
        const take = state.eduShareTestUrl.replace(/\/$/, "") + "/take?csvPool=vocab";
        log("確認: 単語帳開始ボタンが無いので CSV プール URL を開きます");
        try {
          await page.goto(take, { waitUntil: "domcontentloaded" });
          await page.waitForURL(/\/tests\/.+\/take/, { timeout: 20_000 });
        } catch (err) {
          if (vocabReady) {
            unmarkEduUploaded(state, "nlm-flashcards");
            throw new Error("Edu Share に単語帳 CSV がありません");
          }
          throw err;
        }
      }
    }

    log("確認: PDF/スライド/動画と CSV テスト開始まで到達");
    markCompleted(state, "verify");
  } catch (e) {
    if (isServiceStopError(e)) throw e;
    await saveFailureShot(page, paperDir, "verify");
    throw e;
  }
}
