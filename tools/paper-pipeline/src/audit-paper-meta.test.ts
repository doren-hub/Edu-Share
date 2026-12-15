import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkAuthorList,
  checkIndustryRules,
  checkIndustryTitleMismatch,
  checkTitleRules,
  checkYearRules,
  isSuspiciousAuthorEntry,
} from "./audit-paper-meta-rules.ts";
import {
  auditPaperMetaData,
  fetchPapersMeta,
  type RemotePaperMetaItem,
  type RemotePapersMetaPayload,
} from "./audit-paper-meta.ts";
import { runCli } from "./audit-paper-meta-cli.ts";

function makePaper(overrides: Partial<RemotePaperMetaItem> = {}): RemotePaperMetaItem {
  const base: RemotePaperMetaItem = {
    id: "11111111-1111-4111-8111-111111111111",
    title: "A Reliable Study of Neural Networks",
    source_name: "Taro Yamada",
    industry: "AI・データ",
    industries: ["AI・データ"],
    normalized_industries: ["AI・データ"],
    publication_year: 2024,
    paper_doi: "10.1000/valid-doi-1",
    paper_venue: "NeurIPS",
    paper_authors: ["Taro Yamada"],
    display_authors: ["Taro Yamada"],
    has_description: true,
    description_length: 120,
    processing_status: "ready",
    created_at: "2026-01-01T00:00:00Z",
  };
  return { ...base, ...overrides } as RemotePaperMetaItem;
}

test("著者規則: 本文断片・非人名を検出し、正当な人名（反例）は誤検出しない", () => {
  // 当たる例
  for (const bad of [
    "the launch",
    "Authors & acknowledgements",
    "年6月",
    "2024年6月",
    "SpaceX. Figure12shows a comparison between the",
    "This paper presents a novel approach.",
    "One two three four five six",
    "Department of Computer Science",
    "東京大学",
    "Smith et al",
    "https://example.com/author",
    "Author: John",
  ]) {
    assert.equal(isSuspiciousAuthorEntry(bad), true, `Expected suspicious: ${bad}`);
  }

  // 当たらない例（反例）
  for (const good of [
    "Taro Yamada",
    "山田 太郎",
    "Johannes van der Waals",
    "Charles de Gaulle",
    "John A. Smith",
    "Robert Downey Jr.",
    "Smith, J.",
    "Marie-Claire Dupont",
  ]) {
    assert.equal(isSuspiciousAuthorEntry(good), false, `Expected valid author: ${good}`);
  }

  // 人数過多 (30超) と 空
  assert.equal(checkAuthorList([], 30)[0]?.rule, "author_empty");
  assert.equal(checkAuthorList(["未設定"], 30)[0]?.rule, "author_empty");
  const thirtyOne = Array.from({ length: 31 }, (_, i) => `Taro Yamada-${i}`);
  assert.equal(checkAuthorList(thirtyOne, 30).some((h) => h.rule === "author_too_many"), true);
});

test("題名規則: 壊れた題名を検出し、正当な題名（反例）は誤検出しない", () => {
  assert.equal(checkTitleRules("")[0]?.rule, "title_empty");
  assert.equal(checkTitleRules("2410.15842v1")[0]?.rule, "title_arxiv_id");
  assert.equal(checkTitleRules("paper_final_v2.pdf")[0]?.rule, "title_filename");
  assert.equal(checkTitleRules("I")[0]?.rule, "title_too_short");
  assert.equal(
    checkTitleRules("IP: 31.20.17.123 On: Wed, 19 Oct 2022")[0]?.rule,
    "title_artifact_text",
  );
  assert.equal(checkTitleRules("Copyright 2024 Elsevier")[0]?.rule, "title_artifact_text");
  assert.equal(checkTitleRules("Downloaded from IEEE Xplore")[0]?.rule, "title_artifact_text");
  assert.equal(checkTitleRules("e-ISSN 1234-5678")[0]?.rule, "title_artifact_text");
  assert.equal(checkTitleRules("Volume 12 Issue 3")[0]?.rule, "title_artifact_text");
  assert.equal(checkTitleRules("Pages: 10-20")[0]?.rule, "title_artifact_text");
  assert.equal(checkTitleRules("C:\\Users\\test\\paper")[0]?.rule, "title_artifact_text");
  assert.equal(
    checkTitleRules("A STUDY OF MACHINE LEARNING METHODS")[0]?.rule,
    "title_all_caps_long",
  );
  assert.equal(
    checkTitleRules("ALargeLanguageModelSurveyForEducation")[0]?.rule,
    "title_concatenated_words",
  );
  assert.equal(checkTitleRules("word ".repeat(45))[0]?.rule, "title_too_long");

  // 正当な題名の反例
  for (const valid of [
    "Attention Is All You Need",
    "人工知能に関する研究",
    "AI/ML Survey",
    "COVID-19: A Global Perspective on Public Health",
    "https://example.com/resource を参照した教育支援",
  ]) {
    assert.deepEqual(checkTitleRules(valid), [], `Expected valid title: ${valid}`);
  }
});

test("業界・出版年・参考規則の判定", () => {
  const options = ["AI・データ", "医療・ライフサイエンス", "経済・金融", "その他"];
  assert.equal(checkIndustryRules([], options)[0]?.rule, "industry_empty");
  assert.equal(checkIndustryRules(["宇宙"], options)[0]?.rule, "industry_unknown");
  assert.deepEqual(checkIndustryRules(["AI・データ"], options), []);
  assert.deepEqual(checkIndustryRules(["その他（量子計算）"], options), []);

  assert.equal(checkYearRules(null, 2026)[0]?.rule, "year_empty");
  assert.equal(checkYearRules("  ", 2026)[0]?.rule, "year_empty");
  assert.equal(checkYearRules(1799, 2026)[0]?.rule, "year_out_of_range");
  assert.equal(checkYearRules(2028, 2026)[0]?.rule, "year_out_of_range");
  assert.deepEqual(checkYearRules(2026, 2026), []);
  assert.deepEqual(checkYearRules(2027, 2026), []);

  const mismatch = checkIndustryTitleMismatch(
    "職場におけるメンタルヘルス対策の指針",
    ["経済・金融"],
  );
  assert.ok(mismatch);
  assert.deepEqual(mismatch.expected, ["医療・ライフサイエンス"]);
  assert.equal(
    checkIndustryTitleMismatch("職場におけるメンタルヘルス対策の指針", ["医療・ライフサイエンス"]),
    null,
  );
});

test("著者の生値と表示値の両方を点検し、DOI 重複を正規化して検出する", () => {
  const payload: RemotePapersMetaPayload = {
    industry_options: ["AI・データ"],
    papers: [
      makePaper({
        id: "p1",
        paper_authors: null, // raw は空
        display_authors: ["Taro Yamada"], // display は正常
        paper_doi: "https://doi.org/10.1000/DUP-1",
      }),
      makePaper({
        id: "p2",
        paper_authors: ["the launch"], // raw が不正
        display_authors: ["the launch"], // display も不正
        paper_doi: "10.1000/dup-1",
        paper_venue: "   ",
        has_description: false,
        description_length: 0,
      }),
    ],
  };

  const result = auditPaperMetaData(payload, { baseUrl: "http://localhost:3000" });
  const p1Empty = result.findings.find(
    (f) => f.id === "p1" && f.rule === "author_empty",
  );
  assert.ok(p1Empty);
  assert.equal(p1Empty.authorSource, "raw");

  const p2Prose = result.findings.find(
    (f) => f.id === "p2" && f.rule === "author_prose_fragment",
  );
  assert.ok(p2Prose);
  assert.equal(p2Prose.authorSource, "both");

  const dupFindings = result.findings.filter((f) => f.rule === "doi_duplicate");
  assert.equal(dupFindings.length, 2);
  assert.ok(result.findings.some((f) => f.id === "p2" && f.rule === "venue_empty"));
  assert.ok(result.findings.some((f) => f.id === "p2" && f.rule === "description_empty"));
});

test("CLI: --json / --tsv / --rule / --limit / --status / --base-url が動作し、問題があっても終了コード 0、外部通信は Edu Share のみ", async () => {
  const requestedUrls: string[] = [];
  const payload: RemotePapersMetaPayload = {
    industry_options: ["AI・データ"],
    papers: [
      makePaper({
        id: "r1",
        title: "2410.15842v1",
        processing_status: "ready",
      }),
      makePaper({
        id: "r2",
        title: "I",
        processing_status: "ready",
      }),
      makePaper({
        id: "p1",
        title: "2410.99999v1",
        processing_status: "processing",
      }),
    ],
  };

  const fakeFetch: typeof fetch = async (input) => {
    requestedUrls.push(String(input));
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  // --base-url & --status & --json
  const jsonRes = await runCli(
    ["--base-url", "https://edu.example.test/", "--status", "ready", "--json"],
    { fetchImpl: fakeFetch },
  );
  assert.equal(jsonRes.exitCode, 0);
  assert.deepEqual(requestedUrls, ["https://edu.example.test/api/papers/meta"]);
  const parsed = JSON.parse(jsonRes.stdout) as {
    auditedCount: number;
    findings: Array<{ id: string; rule: string }>;
  };
  assert.equal(parsed.auditedCount, 2);
  assert.ok(parsed.findings.every((f) => f.id !== "p1"));

  // --rule & --limit & --tsv
  const tsvRes = await runCli(
    ["--base-url", "https://edu.example.test", "--rule", "title_arxiv_id", "--limit", "1", "--tsv"],
    { fetchImpl: fakeFetch },
  );
  assert.equal(tsvRes.exitCode, 0);
  const lines = tsvRes.stdout.split("\n");
  assert.equal(lines[0], "rule\tseverity\tid\turl\ttitle\tvalue\tdetail");
  assert.equal(lines.length, 2);
  assert.ok(lines[1]!.includes("title_arxiv_id"));
  assert.ok(lines[1]!.includes("https://edu.example.test/tests/r1"));
});

test("globalThis.fetch 差し替えで AI・外部 API を呼ばないことを確かめる", async () => {
  const originalFetch = globalThis.fetch;
  const originalBaseUrl = process.env.EDU_SHARE_BASE_URL;
  delete process.env.EDU_SHARE_BASE_URL;
  const calledUrls: string[] = [];
  const payload: RemotePapersMetaPayload = {
    industry_options: ["AI・データ"],
    papers: [makePaper()],
  };

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calledUrls.push(url);
    if (url !== "http://localhost:3000/api/papers/meta") {
      throw new Error(`Unexpected external request: ${url}`);
    }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const res = await runCli([]);
    assert.equal(res.exitCode, 0);
    assert.deepEqual(calledUrls, ["http://localhost:3000/api/papers/meta"]);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalBaseUrl !== undefined) {
      process.env.EDU_SHARE_BASE_URL = originalBaseUrl;
    } else {
      delete process.env.EDU_SHARE_BASE_URL;
    }
  }
});

test("エラー時（接続失敗・200 以外・JSON 形不正・業界選択肢空・時間切れ）は exitCode 1 で終わる", async () => {
  const connErr = await runCli(["--base-url", "http://localhost:3000"], {
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(connErr.exitCode, 1);
  assert.match(connErr.stderr, /接続に失敗/);

  const httpErr = await runCli(["--base-url", "http://localhost:3000"], {
    fetchImpl: async () => new Response("Internal Error", { status: 500 }),
  });
  assert.equal(httpErr.exitCode, 1);
  assert.match(httpErr.stderr, /HTTP 500/);

  const shapeErr = await runCli(["--base-url", "http://localhost:3000"], {
    fetchImpl: async () =>
      new Response(JSON.stringify({ unexpected: true }), { status: 200 }),
  });
  assert.equal(shapeErr.exitCode, 1);
  assert.match(shapeErr.stderr, /形式が想定と異なります/);

  const emptyIndErr = await runCli(["--base-url", "http://localhost:3000"], {
    fetchImpl: async () =>
      new Response(JSON.stringify({ industry_options: [], papers: [] }), { status: 200 }),
  });
  assert.equal(emptyIndErr.exitCode, 1);
  assert.match(emptyIndErr.stderr, /形式が想定と異なります/);

  const keepAlive = setTimeout(() => {}, 5000);
  try {
    const timeoutErr = await runCli(["--base-url", "http://localhost:3000"], {
      timeoutMs: 10,
      fetchImpl: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("Aborted"));
          });
        }),
    });
    assert.equal(timeoutErr.exitCode, 1);
    assert.match(timeoutErr.stderr, /接続に失敗/);
  } finally {
    clearTimeout(keepAlive);
  }

  await assert.rejects(
    () =>
      fetchPapersMeta({
        baseUrl: "http://localhost:3000",
        fetchImpl: async () => new Response("bad", { status: 502 }),
      }),
    /HTTP 502/,
  );
});
