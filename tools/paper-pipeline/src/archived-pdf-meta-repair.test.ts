import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import type { AppConfig } from "./config.ts";
import { validArchive } from "./artifact-record.ts";
import { repairSciSpaceCardMeta } from "./pipeline.ts";
import { emptyState, loadState, saveState } from "./state.ts";
import { captureSciSpaceCardMeta, readArchivedPdfBuffer } from "./steps/scispace.ts";

function buildMinimalPdf(lines: string[]): Buffer {
  const escaped = lines
    .map((line, i) => {
      const safe = line.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
      const y = 740 - i * 18;
      return `BT /F1 12 Tf 50 ${y} Td (${safe}) Tj ET`;
    })
    .join("\n");
  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(escaped, "utf8")} >>\nstream\n${escaped}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

function buildMockFolderHtml(rows: Array<{
  rowId: string;
  filename: string;
  title: string;
  doiHref?: string;
  tldr: string;
}>): string {
  const rowsHtml = rows
    .map(
      (r) => `<tr data-slot="table-row" data-row-id="${r.rowId}" data-index="0" data-item-index="0">
        <td data-slot="table-cell"><button role="checkbox" aria-label="Select row" data-test-id="folder-table-row-checkbox-${r.rowId}"></button></td>
        <td data-slot="table-cell"><div>
          <a target="_blank" data-test-id="folder-record-title-${r.rowId}" href="https://scispace.com/records/offline-${r.rowId}">${r.filename}</a>
          <div><small data-design-system="small">${r.title}</small>
            <div><div><span data-design-system="small">2026</span><span>⋅</span><span data-design-system="small">Alice Smith, Bob Lee</span></div>
            <small data-design-system="small">Journal of Testing</small>
            ${r.doiHref ? `<a href="${r.doiHref}">${r.doiHref}</a>` : ""}</div>
            <div><span data-test-id="folder-record-type-${r.rowId}">PDF UPLOAD</span><span data-design-system="tiny">Uploaded on 13 Nov 2026</span></div>
          </div></div></td>
        <td data-slot="table-cell"><div><div><div><div data-markdown-renderer-content="true"><div><p>${r.tldr}</p></div></div></div></div></td>
      </tr>`,
    )
    .join("\n");

  return `
    <div style="margin-left:250px"><button>Upload PDFs</button><button>Sort</button>
      <button aria-label="Search files" data-test-id="folder-toolbar-search-trigger"
        onclick="document.querySelector('input').hidden=false">Search</button>
      <input hidden data-test-id="folder-toolbar-search-input" placeholder="Search by file name">
    </div><div>Files (${rows.length})</div>
    <table><thead><tr><th></th><th>Name</th><th>TL;DR</th></tr></thead><tbody id="rows">
      ${rowsHtml}
    </tbody></table>`;
}

test("validArchive は保管先ファイルを開かずにメタデータだけで検証する", () => {
  const archive = {
    provider: "google-drive",
    archivedAt: "2026-12-01T00:00:00.000Z",
    files: {
      pdf: {
        localPath: "/nonexistent/local/paper.pdf",
        path: "/nonexistent/archive/paper.pdf",
        bytes: 1234,
      },
    },
  };
  assert.equal(validArchive(archive), true);
});

test("readArchivedPdfBuffer: 正常・missing・unreadable・size_mismatch・sha256_mismatch を判別する", () => {
  const root = mkdtempSync(join(tmpdir(), "archived-pdf-read-"));
  try {
    const pdfBuf = buildMinimalPdf(["Test Title", "DOI: 10.1234/test.1"]);
    const sha256 = createHash("sha256").update(pdfBuf).digest("hex");
    const validPath = join(root, "valid.pdf");
    writeFileSync(validPath, pdfBuf);

    const okRes = readArchivedPdfBuffer({
      path: validPath,
      bytes: pdfBuf.length,
      sha256: sha256.toUpperCase(),
    });
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.bytesRead, pdfBuf.length);
      assert.ok(okRes.buffer.equals(pdfBuf));
    }

    const missingRes = readArchivedPdfBuffer({
      path: join(root, "missing.pdf"),
      bytes: pdfBuf.length,
      sha256,
    });
    assert.deepEqual(missingRes, { ok: false, reason: "missing", bytesRead: 0 });

    const dirPath = join(root, "subdir");
    mkdirSync(dirPath);
    const dirRes = readArchivedPdfBuffer({
      path: dirPath,
      bytes: pdfBuf.length,
      sha256,
    });
    assert.deepEqual(dirRes, { ok: false, reason: "unreadable", bytesRead: 0 });

    const sizeRes = readArchivedPdfBuffer({
      path: validPath,
      bytes: pdfBuf.length + 10,
      sha256,
    });
    assert.deepEqual(sizeRes, { ok: false, reason: "size_mismatch", bytesRead: pdfBuf.length });

    const shaRes = readArchivedPdfBuffer({
      path: validPath,
      bytes: pdfBuf.length,
      sha256: "0".repeat(64),
    });
    assert.deepEqual(shaRes, { ok: false, reason: "sha256_mismatch", bytesRead: pdfBuf.length });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("issue 389: 保管先 PDF を使ったメタ補修（DOI 採用/除外・題名照合・共有 DOI 除外・読み取り専用・skip クリア・通常処理は開かない）", async () => {
  const root = mkdtempSync(join(tmpdir(), "archived-meta-repair-"));
  const workDir = join(root, "work");
  const archiveDir = join(root, "archive");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });

  const folderUrl = "https://example.test/folders/archive-test";
  const groundedTitle = "Quantum Error Correction for Scalable Systems";
  const groundedDoi = "10.1234/grounded.2026";
  const sharedBadDoi = "10.9999/shared.bad";
  const ungroundedDoi = "10.9999/not.in.pdf";
  const wrongTitle = "Completely Unrelated Topic About Cooking";
  const tldr =
    "This paper presents a comprehensive evaluation of scalable quantum error correction methods and demonstrates fault-tolerant thresholds.";

  const pdfA = buildMinimalPdf([
    groundedTitle,
    `DOI: ${groundedDoi}`,
    "Abstract: " + "Scalable quantum error correction improves fault tolerance in distributed architectures. ".repeat(5),
  ]);
  const pdfASha = createHash("sha256").update(pdfA).digest("hex").toUpperCase();
  const archivePdfAPath = join(archiveDir, "paper-a.pdf");
  writeFileSync(archivePdfAPath, pdfA);
  const fixedTime = new Date("2026-11-01T00:00:00.000Z");
  utimesSync(archivePdfAPath, fixedTime, fixedTime);
  const beforeStat = statSync(archivePdfAPath);

  const paperADir = join(workDir, "paper-a");
  mkdirSync(paperADir, { recursive: true });
  const paperBDir = join(workDir, "paper-b");
  mkdirSync(paperBDir, { recursive: true });
  const paperCDir = join(workDir, "paper-c");
  mkdirSync(paperCDir, { recursive: true });

  // paper-b holds the same sharedBadDoi so dropUngroundedSharedDoi treats it as shared
  const stateB = emptyState({ filename: "paper-b.pdf", inboxPdfPath: "", paperDir: paperBDir });
  stateB.doi = sharedBadDoi;
  saveState(stateB);

  const browser = await chromium.launch();
  try {
    const html = buildMockFolderHtml([
      {
        rowId: "RA",
        filename: "paper-a.pdf",
        title: groundedTitle,
        doiHref: `https://doi.org/${groundedDoi}`,
        tldr,
      },
      {
        rowId: "RC",
        filename: "paper-c.pdf",
        title: wrongTitle,
        doiHref: `https://doi.org/${ungroundedDoi}`,
        tldr,
      },
    ]);
    const context = await browser.newContext();
    await context.route("**/*", async (route) => {
      if (route.request().url() === folderUrl) {
        await route.fulfill({ contentType: "text/html; charset=utf-8", body: html });
        return;
      }
      await route.abort();
    });
    const page = await context.newPage();

    // 1. allowArchivedPdf: true で保管先 PDF を読み、共有誤 DOI を外して正しい DOI と題名を採用し、archivedPdfSkip を消す
    const stateA = emptyState({ filename: "paper-a.pdf", inboxPdfPath: join(root, "deleted-inbox", "paper-a.pdf"), paperDir: paperADir });
    stateA.doi = sharedBadDoi;
    stateA.artifactArchive = {
      provider: "google-drive",
      archivedAt: "2026-11-01T00:00:00.000Z",
      files: {
        pdf: {
          localPath: join(paperADir, "paper-a.pdf"),
          path: archivePdfAPath,
          bytes: pdfA.length,
          sha256: pdfASha,
        },
      },
    };
    stateA.archivedPdfSkip = { reason: "missing", at: "2026-11-10T00:00:00.000Z" };
    const archiveBefore = JSON.stringify(stateA.artifactArchive);

    const bytesReadA = await captureSciSpaceCardMeta(page, {
      folderUrl,
      filename: "paper-a.pdf",
      paperDir: paperADir,
      state: stateA,
      pdfPath: undefined,
      allowArchivedPdf: true,
    });
    assert.equal(bytesReadA, pdfA.length);
    assert.equal(stateA.doi, groundedDoi, "共有誤 DOI が外れ、本文にある DOI が採用される");
    assert.equal(stateA.title, groundedTitle, "本文と照合して題名が採用される");
    assert.equal(stateA.archivedPdfSkip, undefined, "正しく読めたら archivedPdfSkip が消える");
    assert.equal(JSON.stringify(stateA.artifactArchive), archiveBefore, "保管記録は変わらない");
    assert.ok(readFileSync(archivePdfAPath).equals(pdfA), "保管先 PDF の内容は変わらない");
    assert.equal(statSync(archivePdfAPath).mtimeMs, beforeStat.mtimeMs, "保管先 PDF の更新時刻は変わらない");
    assert.equal(
      readdirSync(paperADir).some((f) => f.endsWith(".pdf")),
      false,
      "作業フォルダに PDF が作られない",
    );

    // 2. 本文に無い DOI は採用されず、本文と合わない題名も採用されない
    const stateC = emptyState({ filename: "paper-c.pdf", inboxPdfPath: "", paperDir: paperCDir });
    stateC.artifactArchive = {
      provider: "google-drive",
      archivedAt: "2026-11-01T00:00:00.000Z",
      files: {
        pdf: {
          localPath: join(paperCDir, "paper-c.pdf"),
          path: archivePdfAPath,
          bytes: pdfA.length,
          sha256: pdfASha,
        },
      },
    };
    const bytesReadC = await captureSciSpaceCardMeta(page, {
      folderUrl,
      filename: "paper-c.pdf",
      paperDir: paperCDir,
      state: stateC,
      pdfPath: undefined,
      allowArchivedPdf: true,
    });
    assert.equal(bytesReadC, pdfA.length);
    assert.equal(stateC.doi, "", "本文に無い DOI は採用されない");
    assert.equal(stateC.title, "paper-c", "本文と合わない題名は採用されずファイル名にフォールバックする");

    // 3. 通常処理 (allowArchivedPdf なし) では保管先を開かない
    const stateNormal = emptyState({ filename: "paper-a.pdf", inboxPdfPath: "", paperDir: paperADir });
    stateNormal.artifactArchive = {
      provider: "google-drive",
      archivedAt: "2026-11-01T00:00:00.000Z",
      files: {
        pdf: {
          localPath: join(paperADir, "paper-a.pdf"),
          path: archivePdfAPath,
          bytes: pdfA.length,
          sha256: pdfASha,
        },
      },
    };
    const bytesReadNormal = await captureSciSpaceCardMeta(page, {
      folderUrl,
      filename: "paper-a.pdf",
      paperDir: paperADir,
      state: stateNormal,
      pdfPath: undefined,
    });
    assert.equal(bytesReadNormal, 0);
    assert.equal(stateNormal.doi, "", "allowArchivedPdf 無しでは保管先 PDF を開かず DOI 照合も行わない");
    assert.equal(stateNormal.archivedPdfSkip, undefined);

    await context.close();
  } finally {
    await browser.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("issue 389: repairSciSpaceCardMeta はスキップ理由を記録しパスをログに出さず継続し、最後に件数と合計サイズをログに出す", async () => {
  const root = mkdtempSync(join(tmpdir(), "repair-archive-summary-"));
  const workDir = join(root, "work");
  const archiveDir = join(root, "secret-archive-root");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });

  const pdfOk = buildMinimalPdf([
    "Archived Paper One",
    "DOI: 10.1234/ok.1",
    "Abstract: " + "Detailed study of archived papers and metadata repair workflows. ".repeat(5),
  ]);
  const shaOk = createHash("sha256").update(pdfOk).digest("hex");
  const okArchivePath = join(archiveDir, "p1-ok.pdf");
  writeFileSync(okArchivePath, pdfOk);

  const dirAsPdf = join(archiveDir, "p3-dir");
  mkdirSync(dirAsPdf);

  const sizeMismatchPath = join(archiveDir, "p4-size.pdf");
  writeFileSync(sizeMismatchPath, pdfOk);

  const shaMismatchPath = join(archiveDir, "p5-sha.pdf");
  writeFileSync(shaMismatchPath, pdfOk);

  const cases = [
    {
      name: "p1-ok",
      archive: {
        provider: "google-drive",
        archivedAt: "2026-11-01T00:00:00.000Z",
        files: { pdf: { localPath: "/work/p1.pdf", path: okArchivePath, bytes: pdfOk.length, sha256: shaOk } },
      },
      expectedReason: undefined,
    },
    {
      name: "p2-missing",
      archive: {
        provider: "google-drive",
        archivedAt: "2026-11-01T00:00:00.000Z",
        files: { pdf: { localPath: "/work/p2.pdf", path: join(archiveDir, "nonexistent.pdf"), bytes: 100 } },
      },
      expectedReason: "missing",
    },
    {
      name: "p3-unreadable",
      archive: {
        provider: "google-drive",
        archivedAt: "2026-11-01T00:00:00.000Z",
        files: { pdf: { localPath: "/work/p3.pdf", path: dirAsPdf, bytes: 100 } },
      },
      expectedReason: "unreadable",
    },
    {
      name: "p4-size",
      archive: {
        provider: "google-drive",
        archivedAt: "2026-11-01T00:00:00.000Z",
        files: { pdf: { localPath: "/work/p4.pdf", path: sizeMismatchPath, bytes: pdfOk.length + 5 } },
      },
      expectedReason: "size_mismatch",
    },
    {
      name: "p5-sha",
      archive: {
        provider: "google-drive",
        archivedAt: "2026-11-01T00:00:00.000Z",
        files: {
          pdf: {
            localPath: "/work/p5.pdf",
            path: shaMismatchPath,
            bytes: pdfOk.length,
            sha256: "f".repeat(64),
          },
        },
      },
      expectedReason: "sha256_mismatch",
    },
    {
      name: "p6-norecord",
      archive: undefined,
      expectedReason: "no_record",
    },
  ] as const;

  for (const c of cases) {
    const dir = join(workDir, c.name);
    mkdirSync(dir, { recursive: true });
    const st = emptyState({ filename: `${c.name}.pdf`, inboxPdfPath: "", paperDir: dir });
    st.eduShareTestId = `id-${c.name}`;
    st.eduShareTestUrl = `https://example.test/tests/id-${c.name}`;
    st.artifactArchive = c.archive;
    saveState(st);
  }

  const folderUrl = "https://example.test/folders/summary";
  const html = buildMockFolderHtml(
    cases.map((c, idx) => ({
      rowId: `R${idx}`,
      filename: `${c.name}.pdf`,
      title: c.name === "p1-ok" ? "Archived Paper One" : `Title for ${c.name}`,
      doiHref: c.name === "p1-ok" ? "https://doi.org/10.1234/ok.1" : "https://doi.org/10.9999/skip",
      tldr: "This paper studies automated metadata repair pipelines in detail and reports reliable results.",
    })),
  );

  const logs: string[] = [];
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown, ...args: unknown[]) => {
    logs.push(String(chunk));
    return (origStdoutWrite as (...a: unknown[]) => boolean)(chunk, ...args);
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown, ...args: unknown[]) => {
    logs.push(String(chunk));
    return (origStderrWrite as (...a: unknown[]) => boolean)(chunk, ...args);
  }) as typeof process.stderr.write;

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    await context.route("**/*", async (route) => {
      if (route.request().url() === folderUrl) {
        await route.fulfill({ contentType: "text/html; charset=utf-8", body: html });
        return;
      }
      await route.abort();
    });
    const page = await context.newPage();
    const cfg = { workDir, scispaceFolderUrl: folderUrl } as AppConfig;

    const result = await repairSciSpaceCardMeta(page, cfg, [], {
      recoverStuckPage: async () => true,
      captureSciSpaceCardMeta,
      applySciSpaceMetaToPaperPage: async () => {},
    });

    assert.equal(result.failed.length, 0, "全件失敗せず次の論文へ進む");
    assert.equal(result.updated.length, cases.length);

    for (const c of cases) {
      const saved = loadState(
        join(workDir, c.name),
        emptyState({ filename: `${c.name}.pdf`, inboxPdfPath: "", paperDir: join(workDir, c.name) }),
      );
      if (c.expectedReason) {
        assert.equal(saved.archivedPdfSkip?.reason, c.expectedReason);
      } else {
        assert.equal(saved.archivedPdfSkip, undefined);
        assert.equal(saved.doi, "10.1234/ok.1");
      }
    }

    const joinedLogs = logs.join("\n");
    assert.equal(joinedLogs.includes("secret-archive-root"), false, "保管先のパスがログに出ない");
    for (const reason of ["missing", "unreadable", "size_mismatch", "sha256_mismatch", "no_record"]) {
      assert.ok(joinedLogs.includes(reason), `ログに理由 ${reason} が出る`);
    }
    // p1-ok (pdfOk.length) + p4-size (pdfOk.length) + p5-sha (pdfOk.length) = 3 files read from archive
    const expectedTotalBytes = pdfOk.length * 3;
    assert.ok(
      joinedLogs.includes(`保管先から読んだ PDF 3 件（合計 ${expectedTotalBytes} バイト）`),
      `最後に保管先から読んだ件数と合計の大きさが出ること: ${joinedLogs}`,
    );

    await context.close();
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    await browser.close();
    rmSync(root, { recursive: true, force: true });
  }
});
