import { parseArgs } from "node:util";
import {
  formatSuggestionsTsv,
  runSuggestPaperFields,
} from "./suggest-paper-fields.ts";

function help(): string {
  return `Edu Share の論文メタ（/api/papers/meta?include=description）を読み取り専用で取得し、分野の付け直し提案を出すコマンド

使い方:
  npm run suggest-paper-fields
  npm run suggest-paper-fields -- --base-url http://localhost:3000 --limit 20
  npm run suggest-paper-fields -- --json

オプション:
  --base-url <url>  Edu Share のベース URL（既定: EDU_SHARE_BASE_URL または http://localhost:3000）
  --limit <n>       出力件数上限（0 以上の整数）
  --json            JSON 形式で出力する（既定は TSV）
  -h, --help        このヘルプを表示する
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
        limit: { type: "string" },
        json: { type: "boolean", default: false },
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

    const result = await runSuggestPaperFields({
      baseUrl: values["base-url"],
      limit,
      timeoutMs: deps?.timeoutMs,
      fetchImpl: deps?.fetchImpl,
    });

    if (values.json) {
      return { stdout: JSON.stringify(result, null, 2), stderr: "", exitCode: 0 };
    }

    return {
      stdout: formatSuggestionsTsv(result),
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
  process.argv[1]?.endsWith("suggest-paper-fields-cli.js");

if (isDirectExecution) {
  runCli(process.argv.slice(2)).then(({ stdout, stderr, exitCode }) => {
    if (stdout) console.log(stdout);
    if (stderr) console.error(stderr);
    process.exitCode = exitCode;
  });
}
