import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDoiGroundedInPdfText } from "./pdf-grounding.ts";
import { extractPdfText } from "./pdf-text.ts";
import { type PaperState } from "./state.ts";

export type DoiAuditEntry = {
  paper: string;
  title: string;
  /** その論文の PDF 本文で DOI を確かめられたか。PDF が読めない場合は null */
  groundedInPdf: boolean | null;
};

export type DoiAuditGroup = { doi: string; papers: DoiAuditEntry[] };

export type DoiAuditResult = {
  total: number;
  duplicateGroups: DoiAuditGroup[];
  /** 重複している DOI のうち、PDF 本文で確かめられない（外して取り直す）論文の数 */
  suspectCount: number;
};

export function normalizeDoiKey(doi: string): string {
  return doi.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").replace(/^doi:\s*/i, "").toLowerCase();
}

/** state.json を持つ論文の DOI を集め、同じ DOI が複数の論文に付いているものを返す（純粋関数）。 */
export function groupDuplicateDois(
  papers: { paper: string; title: string; doi: string }[],
): Map<string, { paper: string; title: string }[]> {
  const byDoi = new Map<string, { paper: string; title: string }[]>();
  for (const p of papers) {
    const key = normalizeDoiKey(p.doi);
    if (!key) continue;
    const list = byDoi.get(key) ?? [];
    list.push({ paper: p.paper, title: p.title });
    byDoi.set(key, list);
  }
  for (const [k, v] of byDoi) if (v.length < 2) byDoi.delete(k);
  return byDoi;
}

function readStates(workDir: string): { paper: string; dir: string; state: PaperState }[] {
  if (!existsSync(workDir)) return [];
  const out: { paper: string; dir: string; state: PaperState }[] = [];
  const dirs = readdirSync(workDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();
  for (const name of dirs) {
    const file = join(workDir, name, "state.json");
    if (!existsSync(file)) continue;
    try {
      out.push({ paper: name, dir: join(workDir, name), state: JSON.parse(readFileSync(file, "utf8")) as PaperState });
    } catch {
      /* 壊れた state.json は著者の点検と同じく読み飛ばす */
    }
  }
  return out;
}

/** work 内で、ほかの論文と同じ DOI が付いている論文があるか（補修中の確認用）。 */
export function doiSharedWithOtherPapers(workDir: string, ownPaper: string, doi: string): boolean {
  const key = normalizeDoiKey(doi);
  if (!key) return false;
  return readStates(workDir).some((p) => p.paper !== ownPaper && normalizeDoiKey(p.state.doi ?? "") === key);
}

export async function auditDois(opts: {
  workDir: string;
  deps?: { extractPdfText?: (path: string) => Promise<string | undefined> };
}): Promise<DoiAuditResult> {
  const extract = opts.deps?.extractPdfText ?? extractPdfText;
  const states = readStates(opts.workDir);
  const groups = groupDuplicateDois(
    states.map((s) => ({ paper: s.paper, title: s.state.title ?? "", doi: s.state.doi ?? "" })),
  );
  const result: DoiAuditResult = { total: states.length, duplicateGroups: [], suspectCount: 0 };
  for (const [doi, members] of groups) {
    const papers: DoiAuditEntry[] = [];
    for (const m of members) {
      const s = states.find((x) => x.paper === m.paper)!;
      let grounded: boolean | null = null;
      const pdf = s.state.filename && existsSync(join(s.dir, s.state.filename))
        ? join(s.dir, s.state.filename)
        : s.state.inboxPdfPath && existsSync(s.state.inboxPdfPath)
          ? s.state.inboxPdfPath
          : "";
      if (pdf) {
        const text = await extract(pdf).catch(() => undefined);
        if (text) grounded = isDoiGroundedInPdfText(s.state.doi, text);
      }
      if (grounded === false) result.suspectCount += 1;
      papers.push({ paper: m.paper, title: m.title, groundedInPdf: grounded });
    }
    result.duplicateGroups.push({ doi, papers });
  }
  return result;
}
