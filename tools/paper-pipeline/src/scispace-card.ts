import { authorsLookInvalid, isBibliographyLabel, titleLooksTruncated, venueMatchesAuthors } from "./bibliography.ts";
import { filenameWithoutWhitespace } from "./scispace-files-view.ts";

/**
 * SciSpace Files カードからメタ情報と TL;DR を別々に取り出す。
 * メタ = タイトル・著者・年・掲載・DOI。TL;DR = 説明本文。混ぜない。
 */

export {
  MIN_PDF_TEXT_CHARS,
  PDF_TITLE_CHECK_PREFIX_CHARS,
  MIN_TITLE_WORD_MATCH_RATIO,
  MIN_DESCRIPTION_WORD_MATCH_RATIO,
  MIN_DESCRIPTION_MATCHED_WORDS,
  STOP_WORDS,
  extractSignificantWords,
  isScannedPdfText,
  isTitleGroundedInPdfText,
  isDescriptionGroundedInPdfText,
  isDoiGroundedInPdfText,
  findReferencesSectionIndex,
  REFERENCE_SECTION_HEADING_RE,
} from "./pdf-grounding.ts";

import { EDU_TITLE_MAX, limitAuthorNames, limitVenue } from "./edushare-limits.ts";

const MIDDLE_DOT = String.raw`[\u00B7\u2022\u2027\u2219\u22C5\u30FB\uFF65]`;
export const YEAR_AUTHOR = new RegExp(`^((?:19|20)\\d{2})\\s*${MIDDLE_DOT}\\s*(.+)$`, "u");

const NAV =
  /^(home|agent gallery|templates|files(\s*\(\d+\))?|notebooks(\s*\(\d+\))?|chats(\s*\(\d+\))?|sort|export|share|upload pdfs|pdf upload|column settings|untitled folder|tools|lite|standard quality|en|tl;dr)$/i;

export function looksLikeCitationTitle(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  if (/\d+,\s*\d+\s*[—\-–]\s*\d+\s*\(\d{4}\)/.test(t)) return true;
  if (/^commun\.\s/i.test(t)) return true;
  if (/^[\s,]*\d+[—–-]\d+\s*\(\d{4}\)\s*$/.test(t)) return true;
  // 「, 9681-9702; doi:10.3390/...」のような書誌の断片
  if (/^[,;:.]/.test(t)) return true;
  if (/\bdoi:\s*10\.\d{4,}\//i.test(t)) return true;
  if (
    /^(january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2},?\s+\d{4}$/i.test(
      t,
    )
  ) {
    return true;
  }
  if (/read pdf in full screen/i.test(t)) return true;
  if (/©/.test(t) || /springer-verlag/i.test(t)) return true;
  return false;
}

const VENUE_HINT =
  /\barxiv\b|\bworkshop\b|\bjournal\b|\btransactions\b|\bproceedings\b|\bconference\b|\bvol\.?\s*\d|\bissue\s*\d|\biclr\b|\bicml\b|\bneurips\b|\bnips\b|\bcvpr\b|\baaai\b|\bacl\b|\bemnlp\b/i;

export function looksLikeVenueLine(s: string): boolean {
  const t = s.trim();
  if (!t || t.length > 90 || isBibliographyLabel(t)) return false;
  if (/^publications of the /i.test(t)) return true;
  if (/^journal of /i.test(t)) return true;
  if (/^proceedings of the /i.test(t)) return true;
  if (/^american journal of /i.test(t)) return true;
  if (/astronomical society of /i.test(t)) return true;
  if (VENUE_HINT.test(t) && !/[.!?。]$/.test(t)) return true;
  return false;
}

const SCISPACE_PROMPTS = [
  /explain math/i,
  /generate summary of this paper/i,
  /find related papers/i,
  /literature survey of this paper/i,
  /explain the practical implications of this paper/i,
  /explain abstract of this paper/i,
  /results of the paper/i,
  /conclusions from the paper/i,
  /what are the contributions of this paper/i,
  /summarise introduction of this paper/i,
  /methods used in this paper/i,
  /what data has been used in this paper/i,
  /limitations of this paper/i,
  /future works suggested in this paper/i,
  /^chat with pdf$/i,
  /read pdf in full screen/i,
];

/** SciSpace Files のデモ行（実論文ではない） */
export function isDummySciSpacePaste(paste: string): boolean {
  return /\ba\.\s*k\.\s*dewdney\b|first law of robotics revisited/i.test(paste);
}

const UNANSWERED_PATTERNS = [
  /^not addressed(\s+in(\s+the)?\s+paper)?$/i,
  /^not mentioned(\s+in(\s+the)?\s+paper)?$/i,
  /^not specified(\s+in(\s+the)?\s+paper)?$/i,
  /^not stated(\s+in(\s+the)?\s+paper)?$/i,
  /^not provided(\s+in(\s+the)?\s+paper)?$/i,
  /^not found(\s+in(\s+the)?\s+paper)?$/i,
  /^not discussed(\s+in(\s+the)?\s+paper)?$/i,
  /^not available(\s+in(\s+the)?\s+paper)?$/i,
  /^no information(\s+(is\s+)?provided|\s+(is\s+)?available)?(\s+in(\s+the)?\s+paper)?$/i,
  /^(information|details)(\s+is|\s+are)?\s+not (provided|available|found)(\s+in(\s+the)?\s+paper)?$/i,
  /^(it is |it's )?not (addressed|mentioned|specified|stated|provided|found|discussed|available)(\s+in(\s+the)?\s+paper)?$/i,
  /^(the|this)\s+paper does not (mention|address|specify|state|provide|discuss|contain)\b/i,
  /^there is no (mention|information|data|statement) (of|about|provided|available)\b/i,
  /^(n\/a|none|null|undefined|-)$/i,
  /^(該当なし|記載なし|言及なし)$/,
  /^(論文|本文)?(内|中)?(に)?(は)?(記載|言及|記述|情報)が?(ありません|ない|なし)/,
  /^(記載|言及|記述)されてい?ません/,
];

/**
 * SciSpace が論文から答えが取れなかったことを表す短い返事かどうか。
 * 題名・著者・説明のいずれにも採用しない。
 */
export function looksLikeUnansweredSciSpaceResponse(s: string): boolean {
  const t = s.trim().replace(/^["'`“]+|["'`”]+$/g, "").replace(/[.!?。！？]+$/g, "").trim();
  if (!t) return false;
  return UNANSWERED_PATTERNS.some((re) => re.test(t));
}

export function looksLikeSciSpaceNav(s: string): boolean {
  const t = s.trim();
  if (!t) return true;
  if (NAV.test(t)) return true;
  if (looksLikeUnansweredSciSpaceResponse(t)) return true;
  if (/^files\s*\(/i.test(t)) return true;
  // 出版社サイトの PDF に入っているページ先頭の案内。題名として拾わない
  if (/^skip to (main )?content$/i.test(t)) return true;
  if (/^uploaded on\b/i.test(t)) return true;
  if (/^pdf upload$/i.test(t)) return true;
  if (/\bpdf upload\b/i.test(t) && /\buploaded on\b/i.test(t)) return true;
  if (/^column settings$/i.test(t)) return true;
  if (/^add custom column$/i.test(t)) return true;
  if (/^create your own custom column/i.test(t)) return true;
  const promptHits = SCISPACE_PROMPTS.filter((re) => re.test(t)).length;
  if (promptHits >= 2) return true;
  if (t.length > 240) return false;
  return promptHits >= 1;
}

export function sciSpaceTitleLooksLikeChrome(title: string): boolean {
  return Boolean(title.trim() && (looksLikeSciSpaceNav(title) || looksLikeUnansweredSciSpaceResponse(title)));
}

export function sciSpaceTldrLooksLikeChrome(tldr: string): boolean {
  return Boolean(tldr.trim() && (looksLikeSciSpaceNav(tldr) || looksLikeUnansweredSciSpaceResponse(tldr)));
}

/** 空の TL;DR は未取得であり、画面の文言ではない。タイトルと TL;DR は別判定 */
export function sciSpaceExtractionLooksLikeChrome(title: string, tldr: string): boolean {
  return sciSpaceTitleLooksLikeChrome(title) || sciSpaceTldrLooksLikeChrome(tldr);
}

/** タイトル・著者・年・掲載・DOI。TL;DR は含めない */
export type SciSpaceCardMeta = {
  title: string;
  yearAuthorLine: string;
  authors: string;
  publicationYear: string;
  venue: string;
  doi: string;
  paste: string;
  /** 説明用。メタの paste には入れない */
  tldr: string;
};

function linesOf(text: string): string[] {
  return text
    .split(/\n/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function isPdfFilenameLine(s: string): boolean {
  return /\.pdf$/i.test(s.trim());
}

function lineNamesThisFile(s: string, filename: string): boolean {
  const t = filenameWithoutWhitespace(s);
  const name = filenameWithoutWhitespace(filename);
  const stem = name.replace(/\.pdf$/i, "");
  if (!t) return false;
  if (t === name || t === stem) return true;
  if (t.endsWith(name) || t.endsWith(`${stem}.pdf`)) return true;
  return false;
}

/** 検索欄の stem だけでは切らない。カード先頭は `.pdf` 行にする */
function lineIsThisPdfFilename(s: string, filename: string): boolean {
  const t = filenameWithoutWhitespace(s);
  const name = filenameWithoutWhitespace(filename);
  const stem = name.replace(/\.pdf$/i, "");
  if (!t) return false;
  if (t === name) return true;
  if (t.endsWith(name) || t.endsWith(`${stem}.pdf`)) return true;
  return false;
}

/** 語中で折り返された名前を一行に戻してから、カードの境界を探す。 */
function joinWrappedPdfFilename(raw: string, filename: string): string {
  const name = filenameWithoutWhitespace(filename);
  if (!name) return raw;
  const escaped = [...name].map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return raw.replace(new RegExp(escaped.join("\\s*"), "g"), filename.replace(/\s+/g, " "));
}

/** Files 行が1行に潰れていても、タイトル・年著者・TL;DR を分けられるようにする */
export function normalizeFilesRowText(raw: string): string {
  let t = raw.replace(/\r\n/g, "\n").replace(/\u00a0/g, " ");
  t = t.replace(/[^\S\n]+/g, " ");
  t = t.replace(/(\.pdf)\s+/gi, "$1\n");
  t = t.replace(/\s+((?:19|20)\d{2}\s*[\u00B7\u2022\u2027\u2219\u22C5\u30FB\uFF65])/u, "\n$1");
  t = t.replace(/\s+\b(arXiv|PDF UPLOAD|Uploaded on)\b/g, "\n$1");
  t = t.replace(/\s+\b(The paper|This paper|The study|This study|本研究|本論文)\b/g, "\n$1");
  t = t.replace(/\n{3,}/g, "\n\n");
  return t.trim();
}

/** Files 一覧のコピーから、指定 PDF のカードだけを残す（次の .pdf 行で切る） */
export function isolateSciSpaceCardText(raw: string, filename: string): string {
  const lines = linesOf(normalizeFilesRowText(joinWrappedPdfFilename(raw, filename)));
  const start = lines.findIndex((l) => lineIsThisPdfFilename(l, filename));
  if (start < 0) {
    if (lines.some(isPdfFilenameLine)) return "";
    return lines.join("\n");
  }
  const out = [lines[start]!];
  for (let i = start + 1; i < lines.length; i++) {
    const s = lines[i]!;
    if (isPdfFilenameLine(s) && !lineNamesThisFile(s, filename)) break;
    out.push(s);
    if (/^(The paper|This paper|The study|This study|本研究|本論文)\b/i.test(s) && s.length > 80) break;
  }
  return out.join("\n");
}

/** Files 行を改行のまま切り出す（タイトル・著者への整形はしない） */
export function isolateSciSpaceCardTextKeepLines(raw: string, filename: string): string {
  const lines = joinWrappedPdfFilename(raw, filename).replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => lineIsThisPdfFilename(l.trim(), filename));
  if (start < 0) {
    const t = raw.trim();
    const stem = filename.replace(/\.pdf$/i, "");
    const page = filenameWithoutWhitespace(t);
    if (page.includes(filenameWithoutWhitespace(filename)) || page.includes(filenameWithoutWhitespace(stem))) return t.slice(0, 4000);
    return "";
  }
  const out = [lines[start]!];
  for (let i = start + 1; i < lines.length; i++) {
    const s = lines[i]!.trim();
    if (isPdfFilenameLine(s) && !lineNamesThisFile(s, filename)) break;
    out.push(lines[i]!);
  }
  return out.join("\n").replace(/^\n+|\n+$/g, "").slice(0, 4000);
}

/** SciSpace Files の原文（判定・再取得用）。Edu Share のメタ欄へはそのまま入れない */
export function rawFilesCardPaste(raw: string, filename: string): string {
  const isolated = isolateSciSpaceCardTextKeepLines(raw, filename);
  if (!isolated.trim()) return "";
  const stem = filename.replace(/\.pdf$/i, "").toLowerCase();
  const compact = isolated.replace(/\s+/g, " ").trim().toLowerCase();
  if (compact === stem || compact === filename.toLowerCase()) return "";
  if (looksLikeSciSpaceNav(isolated) && isolated.length < 80) return "";
  if (isDummySciSpacePaste(isolated)) return "";
  return preferExpandedAuthorPaste(isolated.slice(0, 4000));
}

/** Edu Share 済みなのに Files 行が無い／タイトル・著者だけに加工されている */
export function needsRawFilesPaste(state: {
  filename: string;
  filesPaste?: string;
  eduShareTestUrl?: string;
}): boolean {
  if (!state.filename || !state.eduShareTestUrl?.trim()) return false;
  return !rawFilesCardPaste(state.filesPaste ?? "", state.filename);
}

/** Files 行が空・年著者行無し、または保存済みタイトル・掲載が画面文言なら取り直す。
 * 著者の +N More だけでは取り直さない（展開に失敗しても同じ論文を繰り返さない）。
 */
export function needsSciSpaceCardRecapture(state: {
  filename: string;
  filesPaste?: string;
  eduShareTestUrl?: string;
  title?: string;
  venue?: string;
}): boolean {
  if (!state.filename || !state.eduShareTestUrl?.trim()) return false;
  const savedTitle = (state.title ?? "").trim();
  if (savedTitle && titleLooksLikeBadSciSpaceCapture(savedTitle)) return true;
  if (looksLikePublisherOrPaywall(state.venue ?? "")) return true;
  if (needsRawFilesPaste(state)) return true;
  const paste = state.filesPaste ?? "";
  if (isDummySciSpacePaste(paste)) return true;
  const card = extractSciSpaceCardMeta(paste, state.filename);
  if (isJunkVenueLine(card.venue)) return true;
  if (state.venue && venueLooksLikeBadSciSpaceCapture(state.venue, card.authors)) return true;
  if (!card.yearAuthorLine) return true;
  return false;
}

/** 著者行から "Show Less"（および前置ハイフン・中点・空白）を取り除く */
export function stripShowLess(text: string): string {
  return text
    .replace(/(?:[\s\-–—·•]+)?Show\s*Less\b/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** 著者行から "...+N More" 等の省略表記を取り除く */
export function stripTruncatedMore(text: string): string {
  return text
    .replace(/(?:(?:\.{2,3}|\u2026)\s*)?\+\s*\d+\s*More\b/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[\s,;]+$/g, "")
    .trim();
}

/** SciSpace カードの "...+N More" は著者が省略されている */
export function filesRowHasTruncatedAuthors(paste: string): boolean {
  const lines = linesOf(normalizeFilesRowText(paste));
  const authorParts = lines
    .map((line, index) => {
      const part = line.split(/\bTL;?DR\s*:?/i)[0]!.trim().match(YEAR_AUTHOR)?.[2];
      if (!part) return undefined;
      // innerText may put a separate author chip on the next line. Do not
      // cross a TL;DR boundary or skip intervening venue/body text.
      const next = lines[index + 1] ?? "";
      return !/\bTL;?DR\s*:?/i.test(line) && isFilesAuthorMoreLabel(next)
        ? `${part} ${next}`
        : part;
    })
    .filter((part): part is string => Boolean(part));
  if (authorParts.some((part) => /Show\s*Less/i.test(part))) return false;
  return authorParts.some((part) => /(?:\.{2,3}|\u2026)?\s*\+\s*\d+\s*More\b/i.test(part));
}

/** Files の "+N More" チップそのもの。年著者セル全体ではない */
export function isFilesAuthorMoreLabel(text: string): boolean {
  return /^(?:\.{2,3}|\u2026)?\s*\+\s*\d+\s*More\s*$/i.test(text.replace(/\s+/g, " ").trim());
}

/** 展開後の DOM に残った "...+N More" と "Show Less" を取り除く */
export function preferExpandedAuthorPaste(paste: string): string {
  const lines = paste.replace(/\r\n/g, "\n").split("\n");
  const hasShowLess = lines.some((l) => /Show\s*Less/i.test(l));
  if (!hasShowLess) return paste;
  return lines
    .map((l) =>
      stripShowLess(
        l
          .replace(/(?:\.{2,3}|\u2026)?\s*\+\s*\d+\s*More\b/gi, "")
          .replace(/[ \t]{2,}/g, " "),
      ).trimEnd(),
    )
    .filter(
      (l) =>
        !/^\s*(?:(?:\.{2,3}|\u2026)?\s*\+\s*\d+\s*More|[-–—·•]?\s*Show\s*Less)\s*$/i.test(l.trim()),
    )
    .join("\n");
}

export function containsForeignPdf(raw: string, filename: string): boolean {
  const name = filename.replace(/\.pdf$/i, "").toLowerCase();
  return linesOf(raw).some((l) => {
    if (!isPdfFilenameLine(l)) return false;
    const stem = l.replace(/\.pdf$/i, "").trim().toLowerCase();
    return stem !== name && !lineNamesThisFile(l, filename);
  });
}

export function replaceYearAuthorLine(paste: string, yearAuthorLine: string): string {
  const line = yearAuthorLine.trim();
  if (!line) return paste;
  const lines = paste.replace(/\r\n/g, "\n").split("\n");
  const idx = lines.findIndex((l) => Boolean(parseYearAuthor(l)) || filesRowHasTruncatedAuthors(l));
  if (idx >= 0) {
    // The replacement contains the complete author list; discard only the
    // immediately adjacent old author chip, preserving unrelated body chips.
    let next = idx + 1;
    while (next < lines.length && !lines[next]!.trim()) next++;
    if (!/\bTL;?DR\s*:?/i.test(lines[idx]!) && isFilesAuthorMoreLabel(lines[next] ?? "")) {
      lines.splice(next, 1);
    }
    lines[idx] = line;
    return lines.join("\n");
  }
  const fileIdx = lines.findIndex((l) => /\.pdf$/i.test(l.trim()));
  lines.splice((fileIdx >= 0 ? fileIdx : 0) + 2, 0, line);
  return lines.join("\n");
}

export function parseYearAuthor(line: string): { year: string; authors: string } | null {
  const m = line.trim().match(YEAR_AUTHOR);
  if (!m) return null;
  let authors = m[2]!
    .replace(/^DOI\s*[:：]?\s*(?:https?:\/\/(?:dx\.)?doi\.org\/|10\.\d{4,}\/[^\s\u00B7\u2022\u2027\u2219\u22C5\u30FB\uFF65\-–—]+)?\s*[\u00B7\u2022\u2027\u2219\u22C5\u30FB\uFF65\-–—]?\s*/iu, "")
    .trim();
  authors = stripShowLess(authors);
  if (authorsLookInvalid(authors)) return null;
  return { year: m[1]!, authors };
}

function pickTitle(lines: string[], filename: string): string {
  const i = lines.findIndex((l) => l.includes(filename));
  const after = i >= 0 ? lines.slice(i + 1) : lines;
  return (
    after.find(
      (s) =>
        s.length > 12 &&
        !/\.pdf$/i.test(s) &&
        !looksLikeSciSpaceNav(s) &&
        !looksLikeCitationTitle(s) &&
        !looksLikeVenueLine(s) &&
        !looksLikeNonTitleFragment(s) &&
        !YEAR_AUTHOR.test(s) &&
        !isBibliographyLabel(s) &&
        !looksLikePageRange(s) &&
        !looksLikeEditorField(s) &&
        !looksLikeAuthorOrPaperId(s) &&
        !looksLikeUrlOrDomain(s) &&
        !/^arxiv:/i.test(s) &&
        !/^(this paper|the paper|本研究|本論文)\b/i.test(s),
    ) ?? ""
  );
}

function isJunkVenueLine(s: string): boolean {
  return /^(null|undefined|none|n\/a|-)$/i.test(s.trim()) || looksLikeUnansweredSciSpaceResponse(s);
}

/** 年だけ（4桁西暦、(2023), [2023], 2023., 2023年, 2021-2022 等） */
export function looksLikeYearOnly(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  if (/^[([{\s]*(?:18|19|20)\d{2}[)\]}\s.]*$/.test(t)) return true;
  if (/^[([{\s]*(?:18|19|20)\d{2}\s*[-–—/]\s*(?:(?:18|19|20)?\d{2})[)\]}\s.]*$/.test(t)) return true;
  if (/^(?:18|19|20)\d{2}年$/.test(t)) return true;
  if (/^\d{4}$/.test(t)) return true;
  return false;
}

const KNOWN_WEB_TLDS =
  /\.(?:co\.jp|com|org|net|edu|gov|io|ai|jp|de|uk|ch|fr|cn|nl|int|info|biz)(?::\d+)?(?:\/|$)/i;

/** 記事 URL・ドメイン名（例: journal.ntt.co.jp, http://www.mdpi.com/journal/sensors） */
export function looksLikeUrlOrDomain(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  if (/^https?:\/\//i.test(t)) return true;
  if (/\b(?:https?:\/\/|www\.)\S+/i.test(t)) return true;
  if (/:\/\//.test(t)) return true;
  // 空白を含まず、既知の TLD を持つドメインまたは URL パス
  if (!/\s/.test(t) && KNOWN_WEB_TLDS.test(t)) return true;
  return false;
}

/** サイト文言（Open access to the Proceedings of the, Available online at 等） */
export function looksLikeSiteBoilerplate(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  if (/^open\s+access\b/i.test(t)) return true;
  if (/^proceedings\s+of\s+the\s*$/i.test(t)) return true;
  if (/^available\s+(online|at)\b/i.test(t)) return true;
  if (/^read\s+pdf\s+in\s+full\s+screen$/i.test(t)) return true;
  if (/^download\s+pdf$/i.test(t)) return true;
  return false;
}

/** 汎用語 Journal / journal 単体（大文字小文字問わず、The Journal 等も含む） */
export function isGenericJournalAlone(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  return /^(?:the\s+)?journal\.?$/i.test(t);
}

/** 著者名・citekey・原稿/論文ID（例: 35_18C5-01, kan17yamagiwa, et al., +N More） */
export function looksLikeAuthorOrPaperId(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  // BibTeX citekey (例: kan17yamagiwa)
  if (/^[a-z]{2,}\d{2}[a-z0-9]+$/i.test(t)) return true;
  // 論文/原稿番号・管理コード (例: 35_18C5-01, 18C5-01)
  if (/^\d{1,4}[_-][0-9A-Za-z]+(?:[-_][0-9A-Za-z]+)*$/.test(t)) return true;
  // 会議・論文識別コード (例: sec18-zhang_0, sec-18-zhang_0)
  if (/^[0-9A-Za-z]+[-_]\d{2,4}[-_][0-9A-Za-z_-]+$/i.test(t)) return true;
  if (/^[a-z]+\d{2,4}[-_][0-9A-Za-z_-]+$/i.test(t)) return true;
  // 著者省略・著者リスト表記
  if (/\bet\s+al\.?\b/i.test(t)) return true;
  if (/(?:\.{2,3}|\u2026)?\s*\+\s*\d+\s*More\b/i.test(t)) return true;
  if (isFilesAuthorMoreLabel(t)) return true;
  return false;
}

/** ページ範囲（例: , pages 11095–11111, pages 10-25, pp. 100-110） */
export function looksLikePageRange(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  if (/^,?\s*(?:pages?|pp\.|p\.)\s*\d+(?:\s*[-–—]\s*\d+)?\s*[.,]?\s*$/i.test(t)) return true;
  if (/^,?\s*\d+\s*[-–—]\s*\d+\s*[.,]?\s*$/.test(t)) return true;
  return false;
}

/** 編集者欄（例: Academic Editors: …, Guest Editor: ..., Edited by ...） */
export function looksLikeEditorField(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  if (/^(?:academic\s+|guest\s+|section\s+)?editors?\s*[:：]/i.test(t)) return true;
  if (/^edited\s+by\s*[:：]?/i.test(t)) return true;
  if (/^(?:編集者|編集担当|編集委員)\s*[：:]/i.test(t)) return true;
  return false;
}

/** candidate が fullTitle の先頭部分（途中切れ）かを判定する */
export function isTitlePrefixOf(candidate: string, fullTitle: string): boolean {
  const c = candidate.replace(/[\s.…-]+$/, "").trim().toLowerCase().replace(/\s+/g, " ");
  const f = fullTitle.trim().toLowerCase().replace(/\s+/g, " ");
  if (!c || !f || c === f) return false;
  return f.startsWith(c) && c.length < f.length;
}

/** 候補タイトルが掲載誌・会議名・識別コードに該当するか */
export function titleLooksLikeVenueOrConference(
  title: string,
  cardVenue = "",
  stateVenue = "",
): boolean {
  const t = title.trim();
  if (!t) return false;
  if (looksLikeAuthorOrPaperId(t)) return true;
  if (looksLikeVenueLine(t)) return true;
  if (isGenericJournalAlone(t)) return true;
  if (looksLikeSiteBoilerplate(t)) return true;
  const lower = t.toLowerCase();
  if (cardVenue && lower === cardVenue.trim().toLowerCase()) return true;
  if (stateVenue && lower === stateVenue.trim().toLowerCase()) return true;
  return false;
}

/** 掲載誌として採用できない候補（年だけ・URL/ドメイン・著者・サイト文言・Journal単体など） */
export function isRejectedVenueCandidate(s: string): boolean {
  const t = s.trim();
  if (!t) return true;
  return (
    isJunkVenueLine(t) ||
    looksLikeYearOnly(t) ||
    looksLikeUrlOrDomain(t) ||
    looksLikeSiteBoilerplate(t) ||
    isGenericJournalAlone(t) ||
    looksLikeAuthorOrPaperId(t)
  );
}

function looksLikeNonTitleFragment(t: string): boolean {
  if (/^(?:e\.g\.|cf\.)\s*[,;:]?/i.test(t)) return true;
  // Citation tails and journal running headers are not paper titles.
  if (/[,、]\s*$/.test(t)) return true;
  // 「Performance Max and」のように接続詞・前置詞・冠詞で終わるのは、途中で切れた題名
  // 大文字の「Vitamin A」「Part A」は正しい題名なので、小文字の機能語だけを対象にする
  if (/\s(?:and|or|of|the|for|to|in|on|with|by|from|an?)\s*$/.test(t) || /\s&\s*$/.test(t)) return true;
  if (/\b\d+\s*\(\s*\d+\s*\)\s*[:：,]\s*(?:19|20)\d{2}\b/.test(t)) return true;
  if (/^(?:本稿[はでに]|本研究[はでに]|本論文[はでに]|この(?:論文|研究)[はでに])/.test(t)) return true;
  if (/^(?:this|the)\s+(?:paper|study)\s+(?:presents?|examines?|reviews?|investigates?|aims?|discusses?|shows?)\b/i.test(t)) return true;
  return false;
}

/**
 * PDF の頭にある配信元の印字（IP・ダウンロード日時・Copyright）、雑誌名・巻号・ISSN、
 * 著者一覧・所属、引用文、掲載予定の決まり文句。題名ではない。
 */
export function looksLikePdfHeaderJunk(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  if (/\bIP:\s*\d{1,3}(?:\.\d{1,3}){3}/.test(t)) return true;
  if (/\bcopyright\s*[:©]|\bDelivered by\b|\bDownloaded from\b/i.test(t)) return true;
  if (/\be-?ISSN\b|\bISSN\s*:?\s*\d{4}-\d{3}[\dXx]/i.test(t)) return true;
  if (/\bSuggested Citation\b/i.test(t)) return true;
  if (/\bThis article has been accepted for inclusion\b/i.test(t)) return true;
  if (/\bvol\.?\s*\d+,?\s*n[úu]m\.?\s*\d/i.test(t)) return true;
  // 「Rudolph, Thomas; Eggenschwiler, Matthias; …」のような著者一覧
  if (/^(?:\p{Lu}[\p{L}'’-]+,\s*\p{Lu}[\p{L}.'’ -]*;\s*){2,}/u.test(t)) return true;
  // 長い文字列に大学・学部の所属が混ざっているもの
  if (t.length > 120 && /\b(?:Universidad|Universit(?:y|é|à|ät)|Department of|Institute of)\b/i.test(t)) return true;
  return false;
}

/** SciSpace 個別ページなどから誤って取れたタイトル */
export function titleLooksLikeBadSciSpaceCapture(title: string): boolean {
  const t = title.trim();
  // Edu Share は題名を 200 字までしか保存できない。これを超えるのは題名でなく PDF の頭の文字
  if (t.length > EDU_TITLE_MAX || looksLikePdfHeaderJunk(t)) return true;
  if (!t || isBibliographyLabel(t) || titleLooksTruncated(t)) return true;
  if (looksLikeUnansweredSciSpaceResponse(t)) return true;
  if (looksLikeNonTitleFragment(t)) return true;
  if (/\.pdf$/i.test(t)) return true;
  if (/^ISSN\s/i.test(t)) return true;
  if (/^vol\.?\s*\d/i.test(t)) return true;
  if (/^This journal is/i.test(t)) return true;
  if (looksLikePublisherOrPaywall(t)) return true;
  if (/[-–—]\s*$/.test(t) && t.length < 120) return true;
  if (looksLikeCitationTitle(t)) return true;
  if (looksLikeVenueLine(t) && t.length < 90) return true;
  if (looksLikePageRange(t)) return true;
  if (looksLikeEditorField(t)) return true;
  if (looksLikeAuthorOrPaperId(t)) return true;
  if (looksLikeUrlOrDomain(t)) return true;
  return false;
}

/**
 * 題名として採用しない候補か。新しい題名を弾く条件と、すでに入っている state.title を
 * ファイル名に戻す条件の両方でこの 1 つの関数を使い、判定がずれないようにする。
 */
export function titleRejectedAsNonTitle(title: string): boolean {
  return titleLooksLikeBadSciSpaceCapture(title) || looksLikeCitationTitle(title) || looksLikeVenueLine(title);
}

/** SciSpace 個別ページなどから誤って取れた掲載誌 */
export function venueLooksLikeBadSciSpaceCapture(venue: string, authors = ""): boolean {
  const v = venue.trim();
  if (!v || isBibliographyLabel(v) || venueMatchesAuthors(v, authors)) return true;
  if (isJunkVenueLine(v)) return true;
  if (/^vol\.?\s*\d/i.test(v)) return true;
  if (/^This journal is/i.test(v)) return true;
  if (/^ISSN\s/i.test(v)) return true;
  if (looksLikeCitationTitle(v)) return true;
  if (looksLikePublisherOrPaywall(v)) return true;
  if (isRejectedVenueCandidate(v)) return true;
  return false;
}

/** 個別ページの出版社名や料金画面。論文タイトル・掲載誌ではない */
export function looksLikePublisherOrPaywall(s: string): boolean {
  const t = s.trim();
  if (!t || t.length > 80) return false;
  if (/^pricing$/i.test(t)) return true;
  if (/^subscribe$/i.test(t)) return true;
  if (/publishing group$/i.test(t)) return true;
  if (/content maybe subject to copyright/i.test(t)) return true;
  return false;
}

export function hasBadPaperMeta(state: {
  title?: string;
  venue?: string;
  filename: string;
}): boolean {
  const title = (state.title ?? "").trim();
  const venue = (state.venue ?? "").trim();
  if (title && titleLooksLikeBadSciSpaceCapture(title)) return true;
  if (venue && venueLooksLikeBadSciSpaceCapture(venue)) return true;
  return false;
}

/** Files 行の方が正しいとき、state のタイトル・掲載・DOI を戻す */
export function reconcileMetaFromFilesPaste(
  state: {
    title: string;
    venue: string;
    doi: string;
    filesPaste: string;
    filename: string;
    sciTitleRejected?: boolean;
    sciTitleFallback?: string;
  },
): boolean {
  const card = extractSciSpaceCardMeta(state.filesPaste, state.filename);
  let changed = false;
  const filesTitle = card.title.trim();
  const filesTitleUsable =
    Boolean(filesTitle) &&
    !isDummySciSpacePaste(filesTitle) &&
    !titleLooksLikeFilename(filesTitle, state.filename) &&
    !looksLikeUnansweredSciSpaceResponse(filesTitle) &&
    !titleLooksLikeBadSciSpaceCapture(filesTitle);

  if (
    !state.sciTitleRejected &&
    state.title !== state.sciTitleFallback &&
    filesTitleUsable &&
    (titleLooksLikeBadSciSpaceCapture(state.title) ||
      looksLikeUnansweredSciSpaceResponse(state.title) ||
      !state.title.trim() ||
      titleLooksLikeVenueOrConference(state.title, card.venue, state.venue) ||
      isTitlePrefixOf(state.title, filesTitle))
  ) {
    if (state.title !== filesTitle) {
      state.title = filesTitle;
      changed = true;
    }
  }
  if (card.venue && (venueLooksLikeBadSciSpaceCapture(state.venue, card.authors) || !state.venue.trim())) {
    state.venue = card.venue;
    changed = true;
  }
  if (card.doi && !state.doi.trim()) {
    state.doi = card.doi;
    changed = true;
  }
  return changed;
}

function pickVenue(
  lines: string[],
  filename: string,
  title: string,
  authors?: string,
  yearAuthorLine?: string,
): string {
  const authorLine = lines.find((line) => parseYearAuthor(line));
  const effectiveAuthors = authors ?? (authorLine ? parseYearAuthor(authorLine)?.authors ?? "" : "");
  const skip = new Set([filename, title].filter(Boolean));
  const stem = filename.replace(/\.pdf$/i, "").trim();
  if (stem) skip.add(stem);
  if (effectiveAuthors.trim()) skip.add(effectiveAuthors.trim());
  if (yearAuthorLine?.trim()) skip.add(yearAuthorLine.trim());

  const leftover: string[] = [];
  for (const s of lines) {
    if (skip.has(s) || lineNamesThisFile(s, filename) || titleLooksLikeFilename(s, filename)) continue;
    if (looksLikeSciSpaceNav(s) || parseYearAuthor(s) || YEAR_AUTHOR.test(s)) continue;
    if (isBibliographyLabel(s) || venueMatchesAuthors(s, effectiveAuthors) || /^(?:19|20)\d{2}$/.test(s)) continue;
    if (/\.pdf$/i.test(s)) continue;
    if (/^(this paper|the paper|本研究|本論文)\b/i.test(s)) continue;
    if (isRejectedVenueCandidate(s)) continue;
    if (effectiveAuthors && (effectiveAuthors === s || effectiveAuthors.includes(s) || s.includes(effectiveAuthors))) continue;
    if (s.length > 80) continue;
    if (isTldrBodyLine(s)) continue;
    if (VENUE_HINT.test(s) || looksLikeVenueLine(s)) return s;
    if (looksLikeCitationTitle(s) && s.length > 60) continue;
    if (authorLine) leftover.push(s);
  }
  const picked = leftover[0] ?? "";
  if (isRejectedVenueCandidate(picked)) return "";
  return picked;
}

const TLDR_OPENER =
  /\b(?:this paper|the paper|本研究|本論文|examines|presents|addresses|explores|discusses|investigates|proposes|we (?:present|study|show|investigate))\b/i;

/** Files 右列の TL;DR 本文。メタ情報（タイトル・著者・年・掲載・DOI）ではない */
export function isTldrBodyLine(s: string): boolean {
  const t = s.replace(/\s+/g, " ").trim();
  if (!t || t.length < 80) return false;
  if (/\.pdf$/i.test(t)) return false;
  if (looksLikeSciSpaceNav(t)) return false;
  if (parseYearAuthor(t)) return false;
  if (looksLikeVenueLine(t)) return false;
  if (looksLikeCitationTitle(t)) return false;
  if (TLDR_OPENER.test(t)) return true;
  const words = t.split(/\s+/).filter(Boolean);
  return words.length >= 18 && /[.!?。]$/.test(t);
}

/** Edu Share メタ欄用。検証済みの題名・年著者・掲載だけを反映する。DOI と TL;DR は入れない */
export function metadataPasteFromCard(
  card: Pick<SciSpaceCardMeta, "title" | "yearAuthorLine" | "venue">,
  filename: string,
  options?: { currentTitle?: string; currentVenue?: string; sciTitleRejected?: boolean },
): string {
  let title =
    card.title && !titleLooksLikeFilename(card.title, filename) && !titleLooksLikeBadSciSpaceCapture(card.title) ? card.title.trim() : "";
  if (options?.sciTitleRejected) {
    title = "";
  } else if (
    options?.currentTitle &&
    titleLooksLikeFilename(options.currentTitle, filename) &&
    card.title.trim() !== options.currentTitle.trim()
  ) {
    title = "";
  }
  if (options?.currentTitle && !options.sciTitleRejected &&
      !titleLooksLikeFilename(options.currentTitle, filename) &&
      !titleLooksLikeBadSciSpaceCapture(options.currentTitle)) {
    title = options.currentTitle.trim();
  }
  const ya = parseYearAuthor(card.yearAuthorLine);
  const prefix = card.yearAuthorLine.match(/^((?:19|20)\d{2}\s*[·•‧∙⋅・･]\s*)/u)?.[1];
  const limitedAuthors = ya ? limitAuthorNames(stripShowLess(ya.authors)) : "";
  const authorLine = ya && limitedAuthors ? `${prefix ?? `${ya.year}⋅`}${limitedAuthors}` : "";
  const currentVenue = options?.currentVenue ?? "";
  const venue = limitVenue(!venueLooksLikeBadSciSpaceCapture(currentVenue, ya?.authors) ? currentVenue :
    venueLooksLikeBadSciSpaceCapture(card.venue, ya?.authors) ? "" : card.venue);
  // Without a title the app would promote an unlabelled venue to title; without authors it
  // could infer a comma/"and" venue as authors. Preserve those app fields instead.
  const venueLine = !ya ? "" : !title && venue ? `${ya.year}-${venue}` : venue;
  return [title, authorLine, venueLine]
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

/** Edu Share のメタ貼り付け欄。Files 原文や TL;DR 本文は入れない */
export function eduShareSciSpaceMetadataPaste(
  paste: string,
  filename: string,
  options?: { currentTitle?: string; currentVenue?: string; sciTitleRejected?: boolean },
): string {
  if (isDummySciSpacePaste(paste)) return "";
  const card = extractSciSpaceCardMeta(paste, filename);
  const out = metadataPasteFromCard(card, filename, options);
  if (!out) return "";
  if (isDummySciSpacePaste(out) || isDummySciSpacePaste(card.title) || isDummySciSpacePaste(card.authors)) return "";
  if (!card.yearAuthorLine && titleLooksLikeFilename(card.title, filename)) return "";
  if (isTldrBodyLine(out) && !card.yearAuthorLine && !card.venue) return "";
  return out;
}

function pickTldr(text: string, lines: string[], title: string): string {
  const fromLine = lines.find(
    (p) =>
      p.length > 80 &&
      TLDR_OPENER.test(p) &&
      !looksLikeSciSpaceNav(p) &&
      !looksLikeUnansweredSciSpaceResponse(p) &&
      !parseYearAuthor(p) &&
      !/^home\b/i.test(p),
  );
  if (fromLine && !/agent gallery/i.test(fromLine) && !looksLikeSciSpaceNav(fromLine)) {
    return stripTldrSnippetNumbers(fromLine.slice(0, 1500));
  }

  const m = text.match(
    /(?:^|\n|[.!?。！？]\s+)((?:This paper|The paper|本研究[はが]|本論文[はが])\b[\s\S]{40,1200}?)(?:\n\s*\n|Column Settings|$)/i,
  );
  if (m?.[1]) {
    const t = m[1].replace(/\s+/g, " ").trim();
    if (t.length > 80 && !/agent gallery/i.test(t) && !looksLikeUnansweredSciSpaceResponse(t)) {
      return stripTldrSnippetNumbers(t.slice(0, 1500));
    }
  }

  const fallback = lines
    .filter(
      (p) =>
        p.length > 100 &&
        p !== title &&
        !isPdfFilenameLine(p) &&
        !looksLikeSciSpaceNav(p) &&
        !looksLikeUnansweredSciSpaceResponse(p) &&
        !looksLikeCitationTitle(p) &&
        !parseYearAuthor(p) &&
        !/^[a-z]/.test(p) &&
        !/^uploaded on\b/i.test(p) &&
        !/^pdf upload$/i.test(p),
    )
    .sort((a, b) => b.length - a.length)[0];
  if (fallback && !/agent gallery/i.test(fallback) && !looksLikeSciSpaceNav(fallback)) {
    return stripTldrSnippetNumbers(fallback.slice(0, 1500));
  }
  return "";
}

export const DOI_TOKEN = /\b(10\.\d{4,}\/[^\s<>"']+)/i;

export function cleanDoi(rawDoi: string): string {
  let doi = rawDoi.trim();
  while (doi) {
    const prev = doi;
    doi = doi.replace(/[.,;:\s]+$/, "");
    if (doi.endsWith(")")) {
      const openCount = (doi.match(/\(/g) || []).length;
      const closeCount = (doi.match(/\)/g) || []).length;
      if (closeCount > openCount) {
        doi = doi.slice(0, -1);
      }
    }
    if (doi.endsWith("]")) {
      const openCount = (doi.match(/\[/g) || []).length;
      const closeCount = (doi.match(/\]/g) || []).length;
      if (closeCount > openCount) {
        doi = doi.slice(0, -1);
      }
    }
    if (doi === prev) break;
  }
  if (/^10\.\d{4,}\/?$/i.test(doi)) return "";
  // 閉じていないかっこで終わる、または開閉の数が合わない途中で切れた DOI は保存しない
  const openParen = (doi.match(/\(/g) || []).length;
  const closeParen = (doi.match(/\)/g) || []).length;
  if (openParen !== closeParen) return "";
  const openBracket = (doi.match(/\[/g) || []).length;
  const closeBracket = (doi.match(/\]/g) || []).length;
  if (openBracket !== closeBracket) return "";
  return doi;
}

export function doiFromHrefOrText(raw: string): string {
  const href = raw.match(/https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,}\/[^\s<>"'?#]+)/i);
  if (href?.[1]) {
    const cleaned = cleanDoi(href[1]);
    if (cleaned) return cleaned;
  }
  const tokenRegex = /\b(10\.\d{4,}\/[^\s<>"']+)/gi;
  for (const m of raw.matchAll(tokenRegex)) {
    if (m[1]) {
      const cleaned = cleanDoi(m[1]);
      if (cleaned) return cleaned;
    }
  }
  return "";
}

/** SciSpace TL;DR 末尾の出典 snippet 番号（" 1" / " [1]" / 連続番号）を除く */
export function stripTldrSnippetNumbers(raw: string): string {
  let t = raw.replace(/\s+/g, " ").trim();
  t = t.replace(/[\s\u00a0]*\[\d+(?:\s*,\s*\d+)*\]\.?$/u, "");
  t = t.replace(/[\s\u00a0\u00b9\u00b2\u00b3\u2070-\u2079]+$/u, "");
  t = t.replace(/[\s\u00a0]+\d+(?:\s*,\s*\d+|\s+\d+)*\s*\.?$/u, "");
  t = t.replace(/\s+([.!?])$/u, "$1");
  if (t && !/[.!?。！？]$/.test(t) && !/[-–—,;:]$/.test(t)) t = `${t}.`;
  return t.trim();
}

/** 途中切れや画面文言は SciSpace 完了判定に使わない */
export function tldrUsable(s: string): boolean {
  const t = stripTldrSnippetNumbers(s);
  if (t.length < 120) return false;
  if (looksLikeSciSpaceNav(t)) return false;
  if (looksLikeCitationTitle(t)) return false;
  if (/^[a-z]/.test(t)) return false;
  if (/[-–—,;:]\.?$/.test(t)) return false;
  if (/\([eE]\.g\.[^)]*$/.test(t)) return false;
  return true;
}

/** Edu Share PDF 要約 API が生成した説明（SciSpace TL;DR より優先度低） */
export function looksLikePdfApiSummary(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  if (/以下に資料本文の要約を記載します/.test(t)) return true;
  if (
    /^###?\s*主な研究手法/m.test(t) &&
    !/^(The paper|This paper|This study|The study)\b/i.test(t) &&
    !/主要な発見|推奨事項|結論/.test(t)
  ) {
    return true;
  }
  return false;
}

export function sciSpaceDescriptionUsable(s: string): boolean {
  const t = s.trim();
  if (!t || looksLikePdfApiSummary(t)) return false;
  return descriptionUsable(t) || tldrUsable(t);
}

/** 説明欄に入れる本文が途中切れかどうか */
export function descriptionLooksIncomplete(s: string): boolean {
  const t = s.replace(/\r\n/g, "\n").trim();
  const flat = t.replace(/\s+/g, " ").trim();
  if (!flat) return true;

  if (/[をがはにでとのへ、,]$/.test(flat)) return true;
  if (flat.length < 100 && !/[。．.!?！？]/.test(flat)) return true;
  if (!/[。．.!?！？]$/.test(flat) && flat.length < 600) return true;

  const tail = flat.slice(-80);
  if (flat.length < 450 && !/[。．.!?！？]/.test(tail)) return true;

  if (/###?\s*主な研究手法/.test(t) && flat.length < 120 && !/[。．.!?！？]/.test(flat)) return true;
  if (/以下に資料本文の要約を記載します/.test(t) && flat.length < 350) return true;

  if (/[-–—]$/.test(flat) && flat.length < 200) return true;
  if (/[a-z]-$/.test(flat)) return true;

  return false;
}

/** Edu Share の説明欄に入れてよい本文（短い途中切れは除外） */
export function descriptionUsable(s: string): boolean {
  const t = s.replace(/\s+/g, " ").trim();
  if (t.length < 80) return false;
  if (looksLikeSciSpaceNav(t)) return false;
  if (descriptionLooksIncomplete(s)) return false;
  if (t.length < 120) {
    if (looksLikeCitationTitle(t)) return false;
    if (/[-–—,;:]\.?$/.test(t)) return false;
    if (/\([eE]\.g\.[^)]*$/.test(t)) return false;
  }
  return true;
}

export function pickAbstractSection(text: string): string {
  const m = text.match(
    /(?:^|\n)\s*(?:Abstract|TL;DR|TLDR|要旨)\s*[:.\n]+\s*([\s\S]{80,2500}?)(?=\n\s*(?:References|Introduction|Keywords|Key words|Column Settings|1\.\s)|$)/i,
  );
  const t = (m?.[1] ?? "").replace(/\s+/g, " ").trim();
  return tldrUsable(t) ? t : "";
}

export function extractSciSpaceCardMeta(raw: string, filename: string): SciSpaceCardMeta {
  const isolated = isolateSciSpaceCardText(raw, filename);
  const lines = linesOf(isolated);
  const rawTitle = pickTitle(lines, filename);
  const title = looksLikeUnansweredSciSpaceResponse(rawTitle) ? "" : rawTitle;
  const yaLineRaw = lines.find((l) => parseYearAuthor(l)) ?? "";
  const ya = yaLineRaw ? parseYearAuthor(yaLineRaw) : null;
  const rawAuthors = ya?.authors ?? "";
  const cleanedAuthors = stripTruncatedMore(stripShowLess(rawAuthors));
  const authors = looksLikeUnansweredSciSpaceResponse(cleanedAuthors) ? "" : cleanedAuthors;
  const yaLine = ya ? stripShowLess(yaLineRaw) : "";
  const venue = pickVenue(lines, filename, title, authors, yaLine);
  const rawTldr = pickAbstractSection(isolated) || pickTldr(isolated, lines, title);
  const tldr = looksLikeUnansweredSciSpaceResponse(rawTldr) ? "" : rawTldr;
  const doi = doiFromHrefOrText(isolated);
  const meta = {
    title,
    yearAuthorLine: authors ? yaLine : "",
    authors,
    publicationYear: ya?.year ?? "",
    venue,
    doi,
  };
  return {
    ...meta,
    tldr,
    paste: metadataPasteFromCard(meta, filename),
  };
}

export function titleLooksLikeFilename(title: string, filename: string): boolean {
  const stem = filename.replace(/\.pdf$/i, "").toLowerCase();
  const titleKey = title.replace(/\.pdf$/i, "").trim().toLowerCase();
  if (!titleKey || titleKey === stem || titleKey === filename.toLowerCase()) return true;
  if (stem && titleKey.includes(stem) && /^arxiv:/i.test(titleKey)) return true;
  return false;
}

/** Files 行候補から、右列 TL;DR 付きのカードを優先して選ぶ */
export function scoreSciSpaceCardCandidate(raw: string, filename: string): number {
  const isolated = isolateSciSpaceCardText(raw, filename);
  if (!isolated.trim()) return Number.NEGATIVE_INFINITY;
  if (isDummySciSpacePaste(raw) || isDummySciSpacePaste(isolated)) return Number.NEGATIVE_INFINITY;
  const card = extractSciSpaceCardMeta(raw, filename);
  if (
    isDummySciSpacePaste(card.title) ||
    isDummySciSpacePaste(card.authors) ||
    looksLikeUnansweredSciSpaceResponse(card.title) ||
    looksLikeUnansweredSciSpaceResponse(card.authors)
  ) {
    return Number.NEGATIVE_INFINITY;
  }
  let s = 0;
  if (card.title && !titleLooksLikeFilename(card.title, filename)) s += 40;
  if (card.authors) s += 25;
  if (card.publicationYear) s += 15;
  if (card.venue) s += 15;
  if (card.tldr.length > 80) s += 80;
  if (card.doi) s += 20;
  if (containsForeignPdf(isolated, filename)) s -= 80;
  if (raw.length < 80) s -= 30;
  if (raw.length > 3500) s -= 20;
  return s;
}

export function pickBestSciSpaceCardText(candidates: string[], filename: string): string {
  let best = "";
  let bestScore = Number.NEGATIVE_INFINITY;
  const seen = new Set<string>();
  for (const raw of candidates) {
    const t = raw.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    const s = scoreSciSpaceCardCandidate(t, filename);
    if (s > bestScore) {
      bestScore = s;
      best = t;
    }
  }
  return Number.isFinite(bestScore) ? best : "";
}
