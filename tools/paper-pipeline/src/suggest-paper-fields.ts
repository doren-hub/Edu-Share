import {
  fetchPapersMeta,
  normalizeBaseUrl,
  sanitizeTsvCell,
  type RemotePaperMetaItem,
  type RemotePapersMetaPayload,
} from "./audit-paper-meta.ts";
import { matchPaperIndustries } from "./match.ts";

const REASSIGN_TARGET_BY_CURRENT: Record<string, string> = {
  "医療・健康": "生命科学",
  "物理": "数学",
};

export type PaperFieldSuggestion = {
  id: string;
  title: string;
  currentField: string;
  suggestedField: string;
  matchedKeywords: string[];
  score: number;
};

export type PaperFieldSuggestionResult = {
  baseUrl: string;
  totalFetched: number;
  suggestedCount: number;
  suggestions: PaperFieldSuggestion[];
};

function buildHaystack(paper: RemotePaperMetaItem): string {
  return [paper.title, paper.paper_venue ?? "", paper.description ?? ""]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join("\n");
}

/** 1件の論文に対して分野の付け直し提案を返す。提案がなければ null を返す。 */
export function suggestPaperField(
  paper: RemotePaperMetaItem,
  industryOptions: string[],
): PaperFieldSuggestion | null {
  const currentFields = Array.isArray(paper.normalized_industries)
    ? paper.normalized_industries.map((s) => s.trim()).filter((s) => s.length > 0)
    : [];
  const haystack = buildHaystack(paper);
  if (!haystack) {
    return null;
  }

  if (currentFields.length === 0) {
    const top = matchPaperIndustries(industryOptions, haystack)[0];
    if (!top) {
      return null;
    }
    return {
      id: paper.id,
      title: paper.title,
      currentField: "",
      suggestedField: top.industry,
      matchedKeywords: top.matchedKeywords,
      score: top.score,
    };
  }

  const targetCandidates = new Set<string>();
  for (const current of currentFields) {
    const target = REASSIGN_TARGET_BY_CURRENT[current];
    if (target && !currentFields.includes(target)) {
      targetCandidates.add(target);
    }
  }
  if (targetCandidates.size === 0) {
    return null;
  }

  const matches = matchPaperIndustries(industryOptions, haystack);
  const hit = matches.find((m) => targetCandidates.has(m.industry));
  if (!hit) {
    return null;
  }

  return {
    id: paper.id,
    title: paper.title,
    currentField: currentFields.join(", "),
    suggestedField: hit.industry,
    matchedKeywords: hit.matchedKeywords,
    score: hit.score,
  };
}

export function suggestPaperFieldsFromPayload(
  payload: RemotePapersMetaPayload,
  baseUrl: string,
  opts: { limit?: number } = {},
): PaperFieldSuggestionResult {
  const allSuggestions: PaperFieldSuggestion[] = [];
  for (const paper of payload.papers) {
    const suggestion = suggestPaperField(paper, payload.industry_options);
    if (suggestion) {
      allSuggestions.push(suggestion);
    }
  }
  const suggestions =
    typeof opts.limit === "number"
      ? allSuggestions.slice(0, Math.max(0, opts.limit))
      : allSuggestions;

  return {
    baseUrl,
    totalFetched: payload.papers.length,
    suggestedCount: suggestions.length,
    suggestions,
  };
}

export async function runSuggestPaperFields(opts: {
  baseUrl?: string;
  limit?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<PaperFieldSuggestionResult> {
  const baseUrl = normalizeBaseUrl(opts.baseUrl);
  const payload = await fetchPapersMeta({
    baseUrl,
    includeDescription: true,
    timeoutMs: opts.timeoutMs,
    fetchImpl: opts.fetchImpl,
  });
  return suggestPaperFieldsFromPayload(payload, baseUrl, { limit: opts.limit });
}

export function formatSuggestionsTsv(result: PaperFieldSuggestionResult): string {
  const lines = ["id\ttitle\tcurrent_field\tsuggested_field\tmatched_keywords\tscore"];
  for (const s of result.suggestions) {
    lines.push(
      [
        s.id,
        s.title,
        s.currentField,
        s.suggestedField,
        s.matchedKeywords.join(", "),
        String(s.score),
      ]
        .map(sanitizeTsvCell)
        .join("\t"),
    );
  }
  return lines.join("\n");
}
