import { parseArgs } from "node:util";
import { buildQualitySamples, DEFAULT_PAPERS, DEFAULT_VOCAB, writeQualitySamples } from "./quality-sample.ts";

// ブラウザの設定と dotenv は読まない。作業フォルダと出力先は引数で受ける。出力に作業フォルダのパスは出さない。
try {
  const { values } = parseArgs({
    options: {
      work: { type: "string" }, out: { type: "string" }, seed: { type: "string" },
      papers: { type: "string" }, vocab: { type: "string" },
    },
  });
  if (!values.work || !values.out || !values.seed) {
    throw new Error("使い方: export-quality-sample --work <作業フォルダ> --out <出力フォルダ> --seed <種> [--papers N] [--vocab M]");
  }
  const results = buildQualitySamples({
    workDir: values.work, seed: values.seed,
    papers: values.papers === undefined ? DEFAULT_PAPERS : Number(values.papers),
    vocab: values.vocab === undefined ? DEFAULT_VOCAB : Number(values.vocab),
    now: new Date().toISOString(),
  });
  console.log(JSON.stringify(writeQualitySamples(values.out, results), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
