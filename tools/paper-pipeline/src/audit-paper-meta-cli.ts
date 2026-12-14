import { parseArgs } from "node:util";
import {
  filterFindings,
  formatAuditText,
  formatAuditTsv,
  runAuditPaperMeta,
} from "./audit-paper-meta.ts";
import { AUDIT_RULES } from "./audit-paper-meta-rules.ts";

function help(): string {
  const ruleNames = AUDIT_RULES.map((r) => `    ${r.name}: ${r.label}`).join("\n");
  return `Edu Share の論文メタ（/api/papers/meta）を読み取り専用で取得し、AI を使わずに規則で点検するコマンド

使い方:
  npm run audit-paper-meta
  npm run audit-paper-meta -- --base-url http://localhost:3000
  npm run audit-paper-meta -- --status ready --rule author_prose_fragment --limit 20
  npm run audit-paper-meta -- --json
  npm run audit-paper-meta -- --tsv

オプション:
  --base-url <url>  Edu Share のベース URL（既定: EDU_SHARE_BASE_URL または http://localhost:3000）
  --status <value>  processing_status で絞り込む（例: ready）
  --rule <name>     指定した規則の結果だけ表示する
  --limit <n>       規則ごとの表示件数上限
  --json            JSON 形式で出力する
  --tsv             TSV 形式で出力する
  -h, --help        このヘルプを表示する

規則一覧:
${ruleNames}
`;
}

export async function runCli(
  argv: string[],
  deps?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        "base-url": { type: "string" },
        status: { type: "string" },
        rule: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean", default: false },
        tsv: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
    });

    if (values.help) {
      return { stdout: help(), stderr: "", exitCode: 0 };
    }

    let limit: number | undefined;
    if (values.limit !== undefined) {
      if (!/^\d+$/.test(values.limit)) {
        throw new Error(`--limit は 0 以上の整数で指定してください: ${values.limit}`);
      }
      limit = Number.parseInt(values.limit, 10);
    }

    if (values.rule !== undefined) {
      const valid = AUDIT_RULES.some((r) => r.name === values.rule);
      if (!valid) {
        throw new Error(`未知の規則名です: ${values.rule}`);
      }
    }

    const result = await runAuditPaperMeta({
      baseUrl: values["base-url"],
      statusFilter: values.status,
      timeoutMs: deps?.timeoutMs,
      fetchImpl: deps?.fetchImpl,
    });

    if (values.json) {
      const filtered = filterFindings(result, { rule: values.rule, limit });
      const out = {
        ...result,
        findings: filtered,
      };
      return { stdout: JSON.stringify(out, null, 2), stderr: "", exitCode: 0 };
    }

    if (values.tsv) {
      return {
        stdout: formatAuditTsv(result, { rule: values.rule, limit }),
        stderr: "",
        exitCode: 0,
      };
    }

    return {
      stdout: formatAuditText(result, { rule: values.rule, limit }),
      stderr: "",
      exitCode: 0,
    };
  } catch (err) {
    return {
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: 1,
    };
  }
}

const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith("audit-paper-meta-cli.js");

if (isDirectExecution) {
  runCli(process.argv.slice(2)).then(({ stdout, stderr, exitCode }) => {
    if (stdout) console.log(stdout);
    if (stderr) console.error(stderr);
    process.exitCode = exitCode;
  });
}
