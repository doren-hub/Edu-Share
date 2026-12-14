import { isInvalidAuthorValue } from "./bibliography.ts";

export type AuditRuleSeverity = "issue" | "reference";

export type AuditRuleDefinition = {
  name: string;
  label: string;
  severity: AuditRuleSeverity;
};

export const AUDIT_RULES: readonly AuditRuleDefinition[] = [
  { name: "author_empty", label: "著者: 空", severity: "issue" },
  { name: "author_prose_fragment", label: "著者: 本文の断片・非人名", severity: "issue" },
  { name: "author_too_many", label: "著者: 人数過多", severity: "issue" },
  { name: "title_empty", label: "題名: 空", severity: "issue" },
  { name: "title_arxiv_id", label: "題名: arXiv 番号のみ", severity: "issue" },
  { name: "title_filename", label: "題名: ファイル名らしい", severity: "issue" },
  { name: "title_too_short", label: "題名: 1〜2文字", severity: "issue" },
  { name: "title_artifact_text", label: "題名: ヘッダ・定型文・バックスラッシュ混入", severity: "issue" },
  { name: "title_all_caps_long", label: "題名: 全部大文字で長い", severity: "issue" },
  { name: "title_concatenated_words", label: "題名: 単語がつながっている", severity: "issue" },
  { name: "title_too_long", label: "題名: 長すぎる", severity: "issue" },
  { name: "industry_empty", label: "業界: 空", severity: "issue" },
  { name: "industry_unknown", label: "業界: 選択肢に無い値", severity: "issue" },
  { name: "year_empty", label: "出版年: 空", severity: "issue" },
  { name: "year_out_of_range", label: "出版年: 範囲外", severity: "issue" },
  { name: "doi_empty", label: "DOI: 空", severity: "issue" },
  { name: "doi_invalid_format", label: "DOI: 形式不正", severity: "issue" },
  { name: "doi_duplicate", label: "DOI: 複数論文で重複", severity: "issue" },
  { name: "venue_empty", label: "掲載誌: 空", severity: "issue" },
  { name: "description_empty", label: "説明文: 空", severity: "issue" },
  { name: "industry_title_mismatch", label: "業界と題名のずれ（参考）", severity: "reference" },
] as const;

export type AuditRuleName = (typeof AUDIT_RULES)[number]["name"];

const NAME_PARTICLES = new Set([
  "van", "von", "de", "der", "den", "da", "di", "del", "la", "le",
  "bin", "ibn", "al", "dos", "du", "ter", "ten", "y",
]);

const INSTITUTION_RE =
  /\b(?:University|Institute|Laboratory|Laboratories|Department|Faculty|School|College|Academy|Corporation|Corp\.|Inc\.|Ltd\.|GmbH|Center|Centre|Research)\b|(?:大学|研究所|研究院|学部|学科|株式会社|機構|センター)$/i;

const DATE_ONLY_RE =
  /^(?:(?:\d{2,4})?年\d{1,2}月(?:\d{1,2}日)?|\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4})$/i;

const AUTHOR_PLACEHOLDER_RE =
  /^(?:未設定|著者未設定|不明|unknown|n\/a|none|なし|無|-)$/i;

/** DB / PostgREST の paper_authors 生値を文字列配列に正規化する */
export function normalizeRawPaperAuthors(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter((s) => s.length > 0);
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x).trim()).filter((s) => s.length > 0);
      }
    } catch {
      return raw
        .split(/[,，、]/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }
  }
  return [];
}

/** 1 件の著者値が本文断片や非人名らしいか判定する */
export function isSuspiciousAuthorEntry(value: string): boolean {
  const t = value.trim();
  if (!t) return false;

  if (isInvalidAuthorValue(t)) return true;

  const words = t.split(/\s+/).filter(Boolean);
  // 6 語以上
  if (words.length >= 6) return true;

  // 先頭語が ASCII 小文字始まり（van / de 等の人名前置詞を除く）
  if (words.length > 0 && /^[a-z]/.test(words[0]!) && !NAME_PARTICLES.has(words[0]!)) {
    return true;
  }

  // 数字・コロン・Figure・et al・Author・URL を含む
  if (/\d/.test(t)) return true;
  if (/[:：]/.test(t)) return true;
  if (/\bFigure\b|\bFig\.\s*\d/i.test(t)) return true;
  if (/\bet\s+al\b/i.test(t)) return true;
  if (/\bAuthors?\b/i.test(t)) return true;
  if (/https?:\/\/|www\./i.test(t)) return true;

  // 文末がピリオド（ただし "John A." や "Jr." / "Sr." は許容）
  if (/\.\s*$/.test(t) && !/(?:^|\s)(?:[A-Z]|Jr|Sr)\.\s*$/i.test(t)) {
    return true;
  }

  // 日付のみ
  if (DATE_ONLY_RE.test(t)) return true;

  // 機関名・所属のみ
  if (INSTITUTION_RE.test(t)) return true;

  return false;
}

export function isAuthorListEmpty(authors: string[]): boolean {
  const valid = authors
    .map((a) => a.trim())
    .filter((a) => a.length > 0 && !AUTHOR_PLACEHOLDER_RE.test(a));
  return valid.length === 0;
}

export type AuthorCheckHit = {
  rule: "author_empty" | "author_prose_fragment" | "author_too_many";
  value: string;
};

export function checkAuthorList(
  authors: string[],
  maxAuthors = 30,
): AuthorCheckHit[] {
  const hits: AuthorCheckHit[] = [];
  if (isAuthorListEmpty(authors)) {
    hits.push({ rule: "author_empty", value: "(空)" });
    return hits;
  }
  if (authors.length > maxAuthors) {
    hits.push({
      rule: "author_too_many",
      value: `${authors.length} 人 (上限 ${maxAuthors})`,
    });
  }
  const bad = authors.find((a) => isSuspiciousAuthorEntry(a));
  if (bad !== undefined) {
    hits.push({ rule: "author_prose_fragment", value: bad });
  }
  return hits;
}

// --- Title rules (exported for reuse by #324) ---

const ARXIV_ID_ONLY_RE =
  /^(?:arXiv:\s*)?(?:\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/i;

const FILENAME_LIKE_RE =
  /(?:\.(?:pdf|docx?|pptx?|xlsx?|txt|csv|zip|html?|xml|json)$|^(?:paper|document|file|scan|img)[_-]?\d+)/i;

const TITLE_ARTIFACT_RE =
  /(?:\bIP:\s*\d|\bIP:\s|\bCopyright\b|©|\bDownloaded\s+(?:from|by|on)\b|^Downloaded\b|\be-?ISSN\b|\bVolume\s+\d+\b|\bPages?:\s*|\\|Open camera or QR reader)/i;

export function isArxivIdOnlyTitle(title: string): boolean {
  return ARXIV_ID_ONLY_RE.test(title.trim());
}

export function isFilenameLikeTitle(title: string): boolean {
  const t = title.trim();
  if (!t || /\s{2,}/.test(t)) return false;
  // スペースを含む通常の題名末尾がたまたま .pdf で終わることはほぼない
  return FILENAME_LIKE_RE.test(t);
}

export function isTooShortTitle(title: string): boolean {
  const t = title.trim();
  return t.length >= 1 && t.length <= 2;
}

export function hasTitleArtifactText(title: string): boolean {
  return TITLE_ARTIFACT_RE.test(title);
}

export function isAllCapsLongTitle(title: string): boolean {
  const t = title.trim();
  if (t.length < 20) return false;
  if (/[a-z]/.test(t)) return false;
  const upperCount = (t.match(/[A-Z]/g) ?? []).length;
  return upperCount >= 10;
}

export function hasConcatenatedWordsTitle(title: string): boolean {
  const tokens = title.trim().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    // URL は除外
    if (/^https?:\/\//i.test(token)) continue;
    // 1 トークン内に [a-z][A-Z] の境界が 3 回以上ある長い CamelCase 結合
    const camelTransitions = (token.match(/[a-z][A-Z]/g) ?? []).length;
    if (token.length >= 15 && camelTransitions >= 3) {
      return true;
    }
    // 25 文字以上すべて英小文字のみの連続トークン
    if (/^[a-z]{25,}$/.test(token)) {
      return true;
    }
  }
  return false;
}

export function checkTitleRules(
  title: string,
  maxTitleLength = 200,
): Array<{ rule: AuditRuleName; value: string }> {
  const t = title.trim();
  if (!t) {
    return [{ rule: "title_empty", value: "(空)" }];
  }
  const hits: Array<{ rule: AuditRuleName; value: string }> = [];
  if (isArxivIdOnlyTitle(t)) hits.push({ rule: "title_arxiv_id", value: t });
  if (isFilenameLikeTitle(t)) hits.push({ rule: "title_filename", value: t });
  if (isTooShortTitle(t)) hits.push({ rule: "title_too_short", value: t });
  if (hasTitleArtifactText(t)) hits.push({ rule: "title_artifact_text", value: t });
  if (isAllCapsLongTitle(t)) hits.push({ rule: "title_all_caps_long", value: t });
  if (hasConcatenatedWordsTitle(t)) hits.push({ rule: "title_concatenated_words", value: t });
  if (t.length > maxTitleLength) {
    hits.push({
      rule: "title_too_long",
      value: `${t.length} 文字 (上限 ${maxTitleLength})`,
    });
  }
  return hits;
}

// --- Industry rules ---

export function isOtherBracketIndustry(value: string): boolean {
  return value.startsWith("その他（") && value.endsWith("）");
}

export function checkIndustryRules(
  normalizedIndustries: string[],
  industryOptions: string[],
): Array<{ rule: "industry_empty" | "industry_unknown"; value: string }> {
  const cleaned = normalizedIndustries.map((s) => s.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return [{ rule: "industry_empty", value: "(空)" }];
  }
  const optionSet = new Set(industryOptions.map((s) => s.trim()).filter(Boolean));
  if (optionSet.size === 0) {
    return [];
  }
  const allowOther = optionSet.has("その他");
  const unknown = cleaned.filter(
    (ind) => !optionSet.has(ind) && !(allowOther && isOtherBracketIndustry(ind)),
  );
  if (unknown.length > 0) {
    return [{ rule: "industry_unknown", value: unknown.join(", ") }];
  }
  return [];
}

// --- Publication year rules ---

export function checkYearRules(
  year: number | string | null | undefined,
  currentYear = new Date().getFullYear(),
): Array<{ rule: "year_empty" | "year_out_of_range"; value: string }> {
  if (year === null || year === undefined) {
    return [{ rule: "year_empty", value: "(空)" }];
  }
  const raw = String(year).trim();
  if (!raw) {
    return [{ rule: "year_empty", value: "(空)" }];
  }
  if (!/^-?\d+$/.test(raw)) {
    return [{ rule: "year_out_of_range", value: raw }];
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1800 || n > currentYear + 1) {
    return [{ rule: "year_out_of_range", value: raw }];
  }
  return [];
}

// --- DOI rules ---

export function normalizeDoiForAudit(doi: string | null | undefined): string {
  return (doi ?? "")
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "")
    .trim()
    .toLowerCase();
}

export function isValidDoiFormat(normalizedDoi: string): boolean {
  return /^10\.\d{4,9}\/\S+$/.test(normalizedDoi);
}

// --- Industry-Title mismatch (reference) ---

const TITLE_INDUSTRY_HINTS: Array<{
  pattern: RegExp;
  expected: string[];
}> = [
  {
    pattern: /メンタルヘルス|うつ病|精神保健|臨床試験|患者|医療|病院|clinical\s+trial|mental\s+health|patients?\b/i,
    expected: ["医療・ライフサイエンス"],
  },
  {
    pattern: /半導体|トランジスタ|semiconductor|cmos|mosfet/i,
    expected: ["半導体・電子デバイス"],
  },
  {
    pattern: /人工衛星|宇宙機|軌道|satellite|spacecraft|orbital/i,
    expected: ["宇宙・天文"],
  },
  {
    pattern: /ロボット|マニピュレータ|robot(?:ics)?|manipulator/i,
    expected: ["ロボティクス"],
  },
  {
    pattern: /大規模言語モデル|自然言語処理|large\s+language\s+model|llm\b|transformer\b/i,
    expected: ["AI・データ", "IT・通信"],
  },
];

export function checkIndustryTitleMismatch(
  title: string,
  normalizedIndustries: string[],
): { expected: string[]; actual: string[] } | null {
  const actual = normalizedIndustries.map((s) => s.trim()).filter(Boolean);
  if (!title.trim() || actual.length === 0) return null;

  for (const hint of TITLE_INDUSTRY_HINTS) {
    if (hint.pattern.test(title)) {
      const matches = actual.some((a) => hint.expected.includes(a));
      if (!matches) {
        return { expected: hint.expected, actual };
      }
    }
  }
  return null;
}
