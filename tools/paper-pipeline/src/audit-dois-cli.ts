import { parseArgs } from "node:util";
import { auditDois } from "./audit-dois.ts";

function help(): string {
  return `手元の状態ファイル（work/<論文>/state.json）を読み、同じ DOI が複数の論文に付いているものを一覧で出す読み取り専用コマンド。
PDF 本文で DOI を確かめられない論文（誤って付いた疑い）には印を付ける。直すのは SciSpace メタの補修処理。

使い方:
  npm run audit-dois
  npm run audit-dois -- --work work
  npm run audit-dois -- --json
`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      work: { type: "string", default: "work" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(help());
    return;
  }
  const result = await auditDois({ workDir: values.work ?? "work" });
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log("=== DOI 重複の洗い出し結果 ===");
  console.log(`対象論文数: ${result.total} 件`);
  console.log(`重複している DOI: ${result.duplicateGroups.length} 種類`);
  console.log(`PDF 本文で確かめられない（疑い）: ${result.suspectCount} 件`);
  for (const g of result.duplicateGroups) {
    console.log(`\nDOI ${g.doi}`);
    for (const p of g.papers) {
      const mark = p.groundedInPdf === true ? "PDF で確認" : p.groundedInPdf === false ? "【疑い】PDF に無い" : "PDF 未確認";
      console.log(`  ${mark}  ${p.paper}  ${p.title.slice(0, 60)}`);
    }
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
