import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { normalizePaperIndustriesFromDb } from "@/lib/paper-industries";
import { paperAuthorNamesForDisplay } from "@/lib/paper-authors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PAGE_SIZE = 1000;

const PUBLIC_PAPER_META_SELECT = [
  "id",
  "title",
  "source_name",
  "industry",
  "industries",
  "publication_year",
  "paper_doi",
  "paper_venue",
  "paper_authors",
  "description",
  "processing_status",
  "created_at",
].join(", ");

export type PaperMetaRow = {
  id: string;
  title: string | null;
  source_name: string | null;
  industry: string | null;
  industries: unknown;
  publication_year: number | string | null;
  paper_doi: string | null;
  paper_venue: string | null;
  paper_authors: unknown;
  description: string | null;
  processing_status: string | null;
  created_at: string | null;
};

export type PaperMetaItem = {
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

export type PapersMetaResponse = {
  industry_options: string[];
  papers: PaperMetaItem[];
  total: number;
};

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
};

function shouldIncludeDescription(request?: Request): boolean {
  if (!request?.url) return false;
  try {
    const url = new URL(request.url);
    return url.searchParams
      .getAll("include")
      .some((value) =>
        value
          .split(",")
          .map((part) => part.trim())
          .includes("description"),
      );
  } catch {
    return false;
  }
}

export async function GET(request?: Request) {
  const includeDescription = shouldIncludeDescription(request);
  // 読み取り専用・RLS 準拠クライアントのみ使用（管理者キーは使わない）
  const supabase = await createClient();

  const { data: picklistRows, error: picklistError } = await supabase
    .from("picklist_options")
    .select("value")
    .eq("category", "paper_industry")
    .order("sort_order", { ascending: true });

  if (picklistError) {
    return NextResponse.json(
      { error: "分野選択肢の取得に失敗しました" },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }

  const industryOptions = Array.from(
    new Set(
      (picklistRows ?? [])
        .map((r: { value?: unknown }) => String(r.value ?? "").trim())
        .filter((v: string) => v.length > 0),
    ),
  );

  if (industryOptions.length === 0) {
    return NextResponse.json(
      { error: "分野選択肢が取得できませんでした" },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }

  const allRows: PaperMetaRow[] = [];
  let offset = 0;

  while (true) {
    const { data: page, error } = await supabase
      .from("tests")
      .select(PUBLIC_PAPER_META_SELECT)
      .eq("document_type", "paper")
      .order("created_at", { ascending: false })
      .order("id", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);

    if (error || !page) {
      return NextResponse.json(
        { error: "論文データの取得に失敗しました" },
        { status: 500, headers: NO_STORE_HEADERS },
      );
    }

    const typedPage = page as unknown as PaperMetaRow[];
    allRows.push(...typedPage);

    if (typedPage.length < PAGE_SIZE) {
      break;
    }
    offset += PAGE_SIZE;
  }

  const papers: PaperMetaItem[] = allRows.map((row) => {
    const desc = typeof row.description === "string" ? row.description.trim() : "";
    const sourceName = typeof row.source_name === "string" ? row.source_name : "";
    return {
      id: row.id,
      title: typeof row.title === "string" ? row.title : "",
      source_name: sourceName,
      industry: row.industry ?? null,
      industries: row.industries ?? null,
      normalized_industries: normalizePaperIndustriesFromDb(
        row.industries,
        row.industry,
      ),
      publication_year: row.publication_year ?? null,
      paper_doi: row.paper_doi ?? null,
      paper_venue: row.paper_venue ?? null,
      paper_authors: row.paper_authors ?? null,
      display_authors: paperAuthorNamesForDisplay(row.paper_authors, sourceName),
      has_description: desc.length > 0,
      description_length: desc.length,
      ...(includeDescription ? { description: desc } : {}),
      processing_status: row.processing_status ?? null,
      created_at: row.created_at ?? null,
    };
  });

  const payload: PapersMetaResponse = {
    industry_options: industryOptions,
    papers,
    total: papers.length,
  };

  return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
}
