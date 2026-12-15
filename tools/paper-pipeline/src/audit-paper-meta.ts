import {
  AUDIT_RULES,
  checkAuthorList,
  checkIndustryRules,
  checkIndustryTitleMismatch,
  checkTitleRules,
  checkYearRules,
  isValidDoiFormat,
  normalizeDoiForAudit,
  normalizeRawPaperAuthors,
  type AuditRuleName,
  type AuditRuleSeverity,
} from "./audit-paper-meta-rules.ts";

export type RemotePaperMetaItem = {
  id: string;
  title: string;
  source_name: string;
  industry: string | null;
  industries: unknown;
  normalized_industries: string[];
  publication_year: number | string | null;
  paper_doi: string | null;
  paper_venue: string | null;
  paper_authors: unknown;
  display_authors: string[];
  has_description: boolean;
  description_length: number;
  description?: string;
  processing_status: string | null;
  created_at: string | null;
};

export type RemotePapersMetaPayload = {
  industry_options: string[];
  papers: RemotePaperMetaItem[];
  total?: number;
};

export type AuthorHitSource = "raw" | "display" | "both";

export type PaperMetaFinding = {
  rule: AuditRuleName;
  severity: AuditRuleSeverity;
  id: string;
  url: string;
  titleHead: string;
  valueHead: string;
  detail?: string;
  authorSource?: AuthorHitSource;
};

export type RuleSummary = {
  rule: AuditRuleName;
  label: string;
  severity: AuditRuleSeverity;
  count: number;
};

export type PaperMetaAuditResult = {
  baseUrl: string;
  statusFilter: string | null;
  totalFetched: number;
  auditedCount: number;
  industryOptions: string[];
  summary: RuleSummary[];
  findings: PaperMetaFinding[];
};

const DEFAULT_TIMEOUT_MS = 30_000;

function trimHead(text: string, max = 60): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

export function normalizeBaseUrl(raw?: string): string {
  const base = (raw ?? process.env.EDU_SHARE_BASE_URL ?? "http://localhost:3000").trim();
  return base.replace(/\/+$/, "");
}

function isValidPayload(data: unknown): data is RemotePapersMetaPayload {
  if (!data || typeof data !== "object") return false;
  const obj = data as Record<string, unknown>;
  if (!Array.isArray(obj.industry_options) || !Array.isArray(obj.papers)) {
    return false;
  }
  if (obj.industry_options.length === 0) {
    return false;
  }
  return obj.papers.every(
    (p) => p && typeof p === "object" && typeof (p as Record<string, unknown>).id === "string",
  );
}

export async function fetchPapersMeta(opts: {
  baseUrl: string;
  includeDescription?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<RemotePapersMetaPayload> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const query = opts.includeDescription ? "?include=description" : "";
  const endpoint = `${normalizeBaseUrl(opts.baseUrl)}/api/papers/meta${query}`;

  let res: Response;
  try {
    res = await fetchFn(endpoint, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Edu Share への接続に失敗しました (${endpoint}): ${msg}`);
  }

  if (!res.ok) {
    throw new Error(
      `Edu Share が HTTP ${res.status} を返しました (${endpoint})`,
    );
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Edu Share の応答 JSON の解析に失敗しました: ${msg}`);
  }

  if (!isValidPayload(json)) {
    throw new Error(
      "Edu Share の応答 JSON の形式が想定と異なります（industry_options / papers 配列が必要です）",
    );
  }

  return json;
}

export function auditPaperMetaData(
  payload: RemotePapersMetaPayload,
  opts: {
    baseUrl: string;
    statusFilter?: string;
    maxAuthors?: number;
    maxTitleLength?: number;
    currentYear?: number;
  },
): PaperMetaAuditResult {
  const baseUrl = normalizeBaseUrl(opts.baseUrl);
  const statusFilter = opts.statusFilter?.trim() || null;
  const papers = statusFilter
    ? payload.papers.filter((p) => (p.processing_status ?? "") === statusFilter)
    : payload.papers;

  const findings: PaperMetaFinding[] = [];
  const doiGroups = new Map<string, RemotePaperMetaItem[]>();

  for (const paper of papers) {
    const normDoi = normalizeDoiForAudit(paper.paper_doi);
    if (normDoi && isValidDoiFormat(normDoi)) {
      const list = doiGroups.get(normDoi) ?? [];
      list.push(paper);
      doiGroups.set(normDoi, list);
    }
  }

  const duplicateDois = new Set<string>();
  for (const [doi, list] of doiGroups) {
    if (list.length >= 2) duplicateDois.add(doi);
  }

  for (const paper of papers) {
    const paperUrl = `${baseUrl}/tests/${encodeURIComponent(paper.id)}`;
    const title = typeof paper.title === "string" ? paper.title : "";
    const titleHead = title.trim() ? trimHead(title, 50) : "(題名なし)";

    // 1. 著者（元の paper_authors と表示用 display_authors の両方）
    const rawAuthors = normalizeRawPaperAuthors(paper.paper_authors);
    const displayAuthors = Array.isArray(paper.display_authors)
      ? paper.display_authors.map((a) => String(a).trim()).filter(Boolean)
      : [];

    const rawHits = checkAuthorList(rawAuthors, opts.maxAuthors ?? 30);
    const displayHits = checkAuthorList(displayAuthors, opts.maxAuthors ?? 30);

    const authorRuleMap = new Map<
      AuditRuleName,
      { rawValue?: string; displayValue?: string }
    >();
    for (const h of rawHits) {
      authorRuleMap.set(h.rule, { rawValue: h.value });
    }
    for (const h of displayHits) {
      const existing = authorRuleMap.get(h.rule) ?? {};
      existing.displayValue = h.value;
      authorRuleMap.set(h.rule, existing);
    }

    for (const [rule, sources] of authorRuleMap) {
      const authorSource: AuthorHitSource =
        sources.rawValue !== undefined && sources.displayValue !== undefined
          ? "both"
          : sources.rawValue !== undefined
            ? "raw"
            : "display";
      const sampleVal = sources.displayValue ?? sources.rawValue ?? "";
      findings.push({
        rule,
        severity: "issue",
        id: paper.id,
        url: paperUrl,
        titleHead,
        valueHead: trimHead(sampleVal, 60),
        detail: `authorSource=${authorSource}`,
        authorSource,
      });
    }

    // 2. 題名
    for (const h of checkTitleRules(title, opts.maxTitleLength ?? 200)) {
      findings.push({
        rule: h.rule,
        severity: "issue",
        id: paper.id,
        url: paperUrl,
        titleHead,
        valueHead: trimHead(h.value, 60),
      });
    }

    // 3. 業界
    const normIndustries = Array.isArray(paper.normalized_industries)
      ? paper.normalized_industries
      : [];
    for (const h of checkIndustryRules(normIndustries, payload.industry_options)) {
      findings.push({
        rule: h.rule,
        severity: "issue",
        id: paper.id,
        url: paperUrl,
        titleHead,
        valueHead: trimHead(h.value, 60),
      });
    }

    // 4. 出版年
    for (const h of checkYearRules(paper.publication_year, opts.currentYear)) {
      findings.push({
        rule: h.rule,
        severity: "issue",
        id: paper.id,
        url: paperUrl,
        titleHead,
        valueHead: trimHead(h.value, 60),
      });
    }

    // 5. DOI
    const rawDoi = (paper.paper_doi ?? "").trim();
    if (!rawDoi) {
      findings.push({
        rule: "doi_empty",
        severity: "issue",
        id: paper.id,
        url: paperUrl,
        titleHead,
        valueHead: "(空)",
      });
    } else {
      const normDoi = normalizeDoiForAudit(rawDoi);
      if (!isValidDoiFormat(normDoi)) {
        findings.push({
          rule: "doi_invalid_format",
          severity: "issue",
          id: paper.id,
          url: paperUrl,
          titleHead,
          valueHead: trimHead(rawDoi, 60),
        });
      } else if (duplicateDois.has(normDoi)) {
        const count = doiGroups.get(normDoi)?.length ?? 2;
        findings.push({
          rule: "doi_duplicate",
          severity: "issue",
          id: paper.id,
          url: paperUrl,
          titleHead,
          valueHead: trimHead(normDoi, 60),
          detail: `${count}件重複`,
        });
      }
    }

    // 6. 掲載誌
    const venue = (paper.paper_venue ?? "").trim();
    if (!venue) {
      findings.push({
        rule: "venue_empty",
        severity: "issue",
        id: paper.id,
        url: paperUrl,
        titleHead,
        valueHead: "(空)",
      });
    }

    // 7. 説明文
    if (!paper.has_description || paper.description_length <= 0) {
      findings.push({
        rule: "description_empty",
        severity: "issue",
        id: paper.id,
        url: paperUrl,
        titleHead,
        valueHead: "(空)",
      });
    }

    // 8. 参考: 業界と題名のずれ
    const mismatch = checkIndustryTitleMismatch(title, normIndustries);
    if (mismatch) {
      findings.push({
        rule: "industry_title_mismatch",
        severity: "reference",
        id: paper.id,
        url: paperUrl,
        titleHead,
        valueHead: `実際: ${mismatch.actual.join("、")} / 推定: ${mismatch.expected.join("・")}`,
      });
    }
  }

  const countByRule = new Map<AuditRuleName, number>();
  for (const f of findings) {
    countByRule.set(f.rule, (countByRule.get(f.rule) ?? 0) + 1);
  }

  const summary: RuleSummary[] = AUDIT_RULES.map((r) => ({
    rule: r.name,
    label: r.label,
    severity: r.severity,
    count: countByRule.get(r.name) ?? 0,
  }));

  return {
    baseUrl,
    statusFilter,
    totalFetched: payload.papers.length,
    auditedCount: papers.length,
    industryOptions: payload.industry_options,
    summary,
    findings,
  };
}

export async function runAuditPaperMeta(opts: {
  baseUrl?: string;
  statusFilter?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<PaperMetaAuditResult> {
  const baseUrl = normalizeBaseUrl(opts.baseUrl);
  const payload = await fetchPapersMeta({
    baseUrl,
    timeoutMs: opts.timeoutMs,
    fetchImpl: opts.fetchImpl,
  });
  return auditPaperMetaData(payload, {
    baseUrl,
    statusFilter: opts.statusFilter,
  });
}

export function filterFindings(
  result: PaperMetaAuditResult,
  opts: { rule?: string; limit?: number },
): PaperMetaFinding[] {
  let list = result.findings;
  if (opts.rule) {
    list = list.filter((f) => f.rule === opts.rule);
  }
  if (opts.limit !== undefined && opts.limit >= 0) {
    const perRule = new Map<string, number>();
    const limited: PaperMetaFinding[] = [];
    for (const f of list) {
      const c = perRule.get(f.rule) ?? 0;
      if (c >= opts.limit) continue;
      perRule.set(f.rule, c + 1);
      limited.push(f);
    }
    return limited;
  }
  return list;
}

export function sanitizeTsvCell(v: string): string {
  return v.replace(/[\t\r\n]+/g, " ");
}

export function formatAuditTsv(
  result: PaperMetaAuditResult,
  opts: { rule?: string; limit?: number } = {},
): string {
  const rows = filterFindings(result, opts);
  const lines = ["rule\tseverity\tid\turl\ttitle\tvalue\tdetail"];
  for (const r of rows) {
    lines.push(
      [
        r.rule,
        r.severity,
        r.id,
        r.url,
        r.titleHead,
        r.valueHead,
        r.detail ?? "",
      ]
        .map(sanitizeTsvCell)
        .join("\t"),
    );
  }
  return lines.join("\n");
}

export function formatAuditText(
  result: PaperMetaAuditResult,
  opts: { rule?: string; limit?: number } = {},
): string {
  const lines: string[] = [];
  lines.push("=== Edu Share 論文メタ点検結果 ===");
  lines.push(`接続先: ${result.baseUrl}`);
  lines.push(
    `取得論文数: ${result.totalFetched} 件` +
      (result.statusFilter
        ? ` (絞り込み status=${result.statusFilter}: ${result.auditedCount} 件)`
        : ""),
  );
  lines.push("");

  const ruleFilter = opts.rule?.trim() || undefined;
  const issueSummaries = result.summary.filter(
    (s) => s.severity === "issue" && (!ruleFilter || s.rule === ruleFilter),
  );
  const refSummaries = result.summary.filter(
    (s) => s.severity === "reference" && (!ruleFilter || s.rule === ruleFilter),
  );

  lines.push("--- 要約（規則ごとの件数） ---");
  for (const s of issueSummaries) {
    lines.push(`  ${s.rule} (${s.label}): ${s.count} 件`);
  }
  if (refSummaries.length > 0) {
    lines.push("--- 参考（誤検出を含みうる目安） ---");
    for (const s of refSummaries) {
      lines.push(`  ${s.rule} (${s.label}): ${s.count} 件`);
    }
  }

  const filtered = filterFindings(result, opts);
  const byRule = new Map<AuditRuleName, PaperMetaFinding[]>();
  for (const f of filtered) {
    const arr = byRule.get(f.rule) ?? [];
    arr.push(f);
    byRule.set(f.rule, arr);
  }

  const renderSection = (summaries: RuleSummary[], heading: string) => {
    const nonEmpty = summaries.filter((s) => (byRule.get(s.rule)?.length ?? 0) > 0);
    if (nonEmpty.length === 0) return;
    lines.push("");
    lines.push(heading);
    for (const s of nonEmpty) {
      const items = byRule.get(s.rule) ?? [];
      lines.push(`\n[${s.rule}] ${s.label} (${s.count} 件)`);
      for (const item of items) {
        const extra = item.detail ? ` [${item.detail}]` : "";
        lines.push(`  - ${item.titleHead} | ${item.url} | ${item.valueHead}${extra}`);
      }
    }
  };

  renderSection(issueSummaries, "=== 問題一覧 ===");
  renderSection(refSummaries, "=== 参考（業界と題名のずれ） ===");

  return lines.join("\n");
}
