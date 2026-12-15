import assert from "node:assert/strict";
import { test } from "node:test";
import type { RemotePaperMetaItem, RemotePapersMetaPayload } from "./audit-paper-meta.ts";
import { runCli } from "./suggest-paper-fields-cli.ts";
import {
  formatSuggestionsTsv,
  runSuggestPaperFields,
  suggestPaperFieldsFromPayload,
} from "./suggest-paper-fields.ts";

const INDUSTRY_OPTIONS = [
  "AI・データ",
  "IT・通信",
  "医療・健康",
  "生命科学",
  "物理",
  "数学",
];

function makePaper(overrides: Partial<RemotePaperMetaItem>): RemotePaperMetaItem {
  return {
    id: "paper-1",
    title: "Untitled",
    source_name: "Author",
    industry: null,
    industries: null,
    normalized_industries: [],
    publication_year: 2025,
    paper_doi: null,
    paper_venue: null,
    paper_authors: ["Author"],
    display_authors: ["Author"],
    has_description: false,
    description_length: 0,
    description: "",
    processing_status: "ready",
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

test("suggestPaperFieldsFromPayload: 空分野・医療→生命科学・物理→数学のみ提案し、該当なしは出さない", () => {
  const payload: RemotePapersMetaPayload = {
    industry_options: INDUSTRY_OPTIONS,
    papers: [
      makePaper({
        id: "empty-matched",
        title: "Study on deep learning",
        description: "Machine learning and neural network methods.",
        normalized_industries: [],
      }),
      makePaper({
        id: "empty-unmatched",
        title: "Unrelated essay",
        description: "Nothing specific here.",
        normalized_industries: [],
      }),
      makePaper({
        id: "med-to-bio",
        title: "Clinical observation",
        description: "Molecular biology and cell biology pathways.",
        normalized_industries: ["医療・健康"],
      }),
      makePaper({
        id: "med-stay",
        title: "Hospital care study",
        description: "Patient care in clinics.",
        normalized_industries: ["医療・健康"],
      }),
      makePaper({
        id: "phys-to-math",
        title: "Foundational paper",
        description: "Algebraic topology and manifold geometry.",
        normalized_industries: ["物理"],
      }),
      makePaper({
        id: "phys-stay",
        title: "Quantum optics experiment",
        description: "Photon interference in cavity.",
        normalized_industries: ["物理"],
      }),
      makePaper({
        id: "other-field",
        title: "Biology in IT",
        description: "Molecular biology and genetic analysis.",
        normalized_industries: ["IT・通信"],
      }),
      makePaper({
        id: "already-bio",
        title: "Already life science",
        description: "Molecular biology and cell biology.",
        normalized_industries: ["医療・健康", "生命科学"],
      }),
    ],
  };

  const result = suggestPaperFieldsFromPayload(payload, "http://localhost:3000");
  assert.equal(result.totalFetched, 8);
  assert.equal(result.suggestedCount, 3);
  assert.deepEqual(
    result.suggestions.map((s) => ({
      id: s.id,
      currentField: s.currentField,
      suggestedField: s.suggestedField,
    })),
    [
      { id: "empty-matched", currentField: "", suggestedField: "AI・データ" },
      { id: "med-to-bio", currentField: "医療・健康", suggestedField: "生命科学" },
      { id: "phys-to-math", currentField: "物理", suggestedField: "数学" },
    ],
  );
  for (const s of result.suggestions) {
    assert.ok(s.matchedKeywords.length > 0);
    assert.ok(s.score > 0);
  }
});

test("runSuggestPaperFields と CLI: GET のみ呼び ?include=description を使い TSV / JSON / --limit を返す", async () => {
  const requests: Array<{ url: string; method: string }> = [];
  const payload: RemotePapersMetaPayload = {
    industry_options: INDUSTRY_OPTIONS,
    papers: [
      makePaper({
        id: "p1",
        title: "Deep\tLearning\nPaper",
        description: "Machine learning and neural network.",
        normalized_industries: [],
      }),
      makePaper({
        id: "p2",
        title: "Topology Paper",
        description: "Algebra, geometry, and topology.",
        normalized_industries: ["物理"],
      }),
    ],
  };

  const fakeFetch: typeof fetch = async (input, init) => {
    requests.push({
      url: String(input),
      method: init?.method ?? "GET",
    });
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const tsvRes = await runCli(["--base-url", "http://example.test:3000/"], {
    fetchImpl: fakeFetch,
  });
  assert.equal(tsvRes.exitCode, 0);
  assert.equal(tsvRes.stderr, "");
  assert.deepEqual(requests, [
    {
      url: "http://example.test:3000/api/papers/meta?include=description",
      method: "GET",
    },
  ]);

  const lines = tsvRes.stdout.split("\n");
  assert.equal(lines[0], "id\ttitle\tcurrent_field\tsuggested_field\tmatched_keywords\tscore");
  assert.equal(lines.length, 3);
  assert.ok(lines[1]?.startsWith("p1\tDeep Learning Paper\t\tAI・データ\t"));

  const jsonRes = await runCli(
    ["--base-url", "http://example.test:3000", "--json", "--limit", "1"],
    { fetchImpl: fakeFetch },
  );
  assert.equal(jsonRes.exitCode, 0);
  const parsed = JSON.parse(jsonRes.stdout) as {
    suggestedCount: number;
    suggestions: Array<{ id: string }>;
  };
  assert.equal(parsed.suggestedCount, 1);
  assert.equal(parsed.suggestions.length, 1);
  assert.equal(parsed.suggestions[0]?.id, "p1");
  assert.ok(requests.every((r) => r.method === "GET"));

  const direct = await runSuggestPaperFields({
    baseUrl: "http://example.test:3000",
    fetchImpl: fakeFetch,
  });
  assert.ok(formatSuggestionsTsv(direct).includes("p2\tTopology Paper\t物理\t数学\t"));
});

test("CLI: EDU_SHARE_BASE_URL の既定値と不正な --limit のエラー", async () => {
  const seenUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    seenUrls.push(String(input));
    return new Response(
      JSON.stringify({ industry_options: INDUSTRY_OPTIONS, papers: [] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const prev = process.env.EDU_SHARE_BASE_URL;
  process.env.EDU_SHARE_BASE_URL = "http://env.example.test:4000/";
  try {
    const res = await runCli([], { fetchImpl: fakeFetch });
    assert.equal(res.exitCode, 0);
    assert.deepEqual(seenUrls, [
      "http://env.example.test:4000/api/papers/meta?include=description",
    ]);
  } finally {
    if (prev === undefined) {
      delete process.env.EDU_SHARE_BASE_URL;
    } else {
      process.env.EDU_SHARE_BASE_URL = prev;
    }
  }

  const badLimit = await runCli(["--limit", "-1"], { fetchImpl: fakeFetch });
  assert.equal(badLimit.exitCode, 1);
  assert.match(badLimit.stderr, /--limit/);
});
