import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import ts from "typescript";
import * as paperIndustries from "../../../../lib/paper-industries.ts";

const require = createRequire(import.meta.url);
const { NextResponse } = require("next/server.js");

const WRITE_OPS = new Set(["insert", "update", "upsert", "delete"]);

type QueryLog = {
  table: string;
  selectCols?: string;
  eqs: Array<[string, unknown]>;
  ranges: Array<[number, number]>;
};

function makeFakeSupabase(opts: {
  picklistRows?: Array<{ value: string }>;
  picklistError?: { message: string } | null;
  paperPages?: Array<Array<Record<string, unknown>>>;
  paperError?: { message: string } | null;
  writes: string[];
  queries: QueryLog[];
}) {
  let paperPageIndex = 0;
  return {
    rpc: async (name: string) => {
      opts.writes.push(`rpc:${name}`);
      return { data: null, error: null };
    },
    from: (table: string) => {
      const log: QueryLog = { table, eqs: [], ranges: [] };
      opts.queries.push(log);

      const execute = () => {
        if (table === "picklist_options") {
          if (opts.picklistError) {
            return { data: null, error: opts.picklistError };
          }
          return { data: opts.picklistRows ?? [], error: null };
        }
        if (table === "tests") {
          if (opts.paperError) {
            return { data: null, error: opts.paperError };
          }
          const pages = opts.paperPages ?? [[]];
          const page = pages[paperPageIndex] ?? [];
          paperPageIndex += 1;
          return { data: page, error: null };
        }
        return { data: [], error: null };
      };

      const builder: Record<string, unknown> = new Proxy(
        {},
        {
          get: (_t, prop) => {
            if (prop === "then") {
              return (
                ok: (v: unknown) => unknown,
                ng: (e: unknown) => unknown,
              ) => Promise.resolve(execute()).then(ok, ng);
            }
            return (...args: unknown[]) => {
              const name = String(prop);
              if (WRITE_OPS.has(name)) {
                opts.writes.push(`${name}:${table}`);
              } else if (name === "select") {
                log.selectCols = String(args[0] ?? "");
              } else if (name === "eq") {
                log.eqs.push([String(args[0]), args[1]]);
              } else if (name === "range") {
                log.ranges.push([Number(args[0]), Number(args[1])]);
              }
              return builder;
            };
          },
        },
      );
      return builder;
    },
  };
}

function loadTsFile(url: URL, extraRequire: (specifier: string) => unknown) {
  const source = readFileSync(url, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", outputText);
  fn(extraRequire, mod, mod.exports);
  return mod.exports;
}

const picklistParse = loadTsFile(
  new URL("../../../../lib/picklist-parse.ts", import.meta.url),
  () => {
    throw new Error("unexpected import");
  },
);

const paperAuthors = loadTsFile(
  new URL("../../../../lib/paper-authors.ts", import.meta.url),
  (specifier: string) => {
    if (specifier === "@/lib/picklist-parse") return picklistParse;
    throw new Error(`Unexpected import in paper-authors: ${specifier}`);
  },
);

function loadRouteModule(fakeClient: ReturnType<typeof makeFakeSupabase>, calls: string[]) {
  return loadTsFile(new URL("./route.ts", import.meta.url), (specifier: string) => {
    if (specifier === "next/server") return { NextResponse };
    if (specifier === "@/lib/supabase/server") {
      return {
        createClient: async () => fakeClient,
      };
    }
    if (specifier === "@/lib/supabase/admin") {
      calls.push("admin-client-imported");
      throw new Error("管理者クライアントは使わないこと");
    }
    if (specifier === "@/lib/paper-industries") return paperIndustries;
    if (specifier === "@/lib/paper-authors") return paperAuthors;
    throw new Error(`Unexpected import: ${specifier}`);
  }) as {
    GET: (request?: Request) => Promise<Response>;
    dynamic: string;
    runtime: string;
  };
}

test("GET /api/papers/meta は読み取り専用で公開列のみ返し、no-store を設定する", async () => {
  const writes: string[] = [];
  const queries: QueryLog[] = [];
  const calls: string[] = [];

  const fakeClient = makeFakeSupabase({
    picklistRows: [{ value: "AI・データ" }, { value: "IT・通信" }],
    paperPages: [
      [
        {
          id: "paper-1",
          title: "Test Paper",
          source_name: "Alice, Bob",
          industry: "AI・データ",
          industries: ["AI・データ"],
          publication_year: 2024,
          paper_doi: "10.1000/xyz",
          paper_venue: "NeurIPS",
          paper_authors: ["Alice", "Bob"],
          description: "  Abstract text here.  ",
          processing_status: "ready",
          created_at: "2026-01-01T00:00:00Z",
        },
        {
          id: "paper-2",
          title: "Processing Paper",
          source_name: "Carol",
          industry: null,
          industries: null,
          publication_year: null,
          paper_doi: null,
          paper_venue: null,
          paper_authors: null,
          description: "   ",
          processing_status: "processing",
          created_at: "2026-01-02T00:00:00Z",
        },
      ],
    ],
    writes,
    queries,
  });

  const route = loadRouteModule(fakeClient, calls);
  assert.equal(route.dynamic, "force-dynamic");

  const res = await route.GET(new Request("http://localhost:3000/api/papers/meta"));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(writes, []);
  assert.deepEqual(calls, []);

  const body = (await res.json()) as {
    industry_options: string[];
    papers: Array<Record<string, unknown>>;
    total: number;
  };

  assert.deepEqual(body.industry_options, ["AI・データ", "IT・通信"]);
  assert.equal(body.total, 2);
  assert.equal(body.papers.length, 2);

  // 非公開列（description 生テキスト、user_id、file_path 等）が含まれないこと
  const testsQuery = queries.find((q) => q.table === "tests");
  assert.ok(testsQuery);
  assert.deepEqual(testsQuery.eqs, [["document_type", "paper"]]);
  for (const privateCol of ["user_id", "file_path", "storage_key", "extracted_text", "email"]) {
    assert.ok(!testsQuery.selectCols?.includes(privateCol), `${privateCol} should not be selected`);
  }

  const p1 = body.papers[0]!;
  assert.equal("description" in p1, false);
  assert.equal(p1.has_description, true);
  assert.equal(p1.description_length, "Abstract text here.".length);
  assert.deepEqual(p1.normalized_industries, ["AI・データ"]);
  assert.deepEqual(p1.display_authors, ["Alice", "Bob"]);

  const p2 = body.papers[1]!;
  assert.equal(p2.has_description, false);
  assert.equal(p2.description_length, 0);
  assert.deepEqual(p2.display_authors, ["Carol"]);
  assert.equal(p2.processing_status, "processing");
});

test("GET /api/papers/meta は 1,000 件を超えても .range() で全件を取得する", async () => {
  const writes: string[] = [];
  const queries: QueryLog[] = [];
  const calls: string[] = [];

  const makeRow = (i: number) => ({
    id: `paper-${i}`,
    title: `Paper ${i}`,
    source_name: `Author ${i}`,
    industry: "IT・通信",
    industries: ["IT・通信"],
    publication_year: 2025,
    paper_doi: null,
    paper_venue: null,
    paper_authors: [`Author ${i}`],
    description: "desc",
    processing_status: "ready",
    created_at: "2026-01-01T00:00:00Z",
  });

  const page1 = Array.from({ length: 1000 }, (_, i) => makeRow(i));
  const page2 = Array.from({ length: 250 }, (_, i) => makeRow(1000 + i));

  const fakeClient = makeFakeSupabase({
    picklistRows: [{ value: "IT・通信" }],
    paperPages: [page1, page2],
    writes,
    queries,
  });

  const route = loadRouteModule(fakeClient, calls);
  const res = await route.GET(new Request("http://localhost:3000/api/papers/meta"));
  assert.equal(res.status, 200);

  const body = (await res.json()) as { papers: Array<{ id: string }>; total: number };
  assert.equal(body.total, 1250);
  assert.equal(body.papers.length, 1250);
  assert.equal(body.papers[0]?.id, "paper-0");
  assert.equal(body.papers[1249]?.id, "paper-1249");

  const testsQueries = queries.filter((q) => q.table === "tests");
  assert.equal(testsQueries.length, 2);
  assert.deepEqual(testsQueries[0]?.ranges, [[0, 999]]);
  assert.deepEqual(testsQueries[1]?.ranges, [[1000, 1999]]);
});

test("GET /api/papers/meta は業界選択肢が空のとき 500 を返す", async () => {
  const writes: string[] = [];
  const queries: QueryLog[] = [];
  const calls: string[] = [];

  const fakeClient = makeFakeSupabase({
    picklistRows: [],
    paperPages: [[]],
    writes,
    queries,
  });

  const route = loadRouteModule(fakeClient, calls);
  const res = await route.GET(new Request("http://localhost:3000/api/papers/meta"));
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.error, "分野選択肢が取得できませんでした");
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(writes, []);
});

test("GET /api/papers/meta?include=description は説明文本文を返し、非公開列や書き込みを行わない", async () => {
  const writes: string[] = [];
  const queries: QueryLog[] = [];
  const calls: string[] = [];

  const fakeClient = makeFakeSupabase({
    picklistRows: [{ value: "生命科学" }, { value: "数学" }],
    paperPages: [
      [
        {
          id: "paper-desc-1",
          title: "Cell Biology Study",
          source_name: "Alice",
          industry: "医療・健康",
          industries: ["医療・健康"],
          publication_year: 2025,
          paper_doi: null,
          paper_venue: null,
          paper_authors: ["Alice"],
          description: "  Gene expression and cellular signaling.  ",
          processing_status: "ready",
          created_at: "2026-01-01T00:00:00Z",
        },
        {
          id: "paper-desc-2",
          title: "Empty Desc",
          source_name: "Bob",
          industry: null,
          industries: null,
          publication_year: 2025,
          paper_doi: null,
          paper_venue: null,
          paper_authors: ["Bob"],
          description: "   ",
          processing_status: "ready",
          created_at: "2026-01-02T00:00:00Z",
        },
      ],
    ],
    writes,
    queries,
  });

  const route = loadRouteModule(fakeClient, calls);
  const res = await route.GET(
    new Request("http://localhost:3000/api/papers/meta?include=description"),
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(writes, []);
  assert.deepEqual(calls, []);

  const testsQuery = queries.find((q) => q.table === "tests");
  assert.ok(testsQuery);
  for (const privateCol of ["user_id", "file_path", "storage_key", "extracted_text", "email"]) {
    assert.ok(!testsQuery.selectCols?.includes(privateCol), `${privateCol} should not be selected`);
  }

  const body = (await res.json()) as {
    papers: Array<Record<string, unknown>>;
  };
  assert.equal(body.papers[0]?.description, "Gene expression and cellular signaling.");
  assert.equal(body.papers[1]?.description, "");
  assert.equal("user_id" in (body.papers[0] ?? {}), false);

  const resOther = await route.GET(
    new Request("http://localhost:3000/api/papers/meta?include=other"),
  );
  const bodyOther = (await resOther.json()) as {
    papers: Array<Record<string, unknown>>;
  };
  assert.equal("description" in (bodyOther.papers[0] ?? {}), false);
});
