import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);

function transpileAndLoadComponent<T = Record<string, unknown>>(
  relPath: string,
  mocks: Record<string, unknown>,
): T {
  const absPath = path.resolve(process.cwd(), relPath);
  const source = readFileSync(absPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });

  const mod = { exports: {} as T };
  const localRequire = (specifier: string) => {
    if (specifier in mocks) return mocks[specifier];
    return require(specifier);
  };
  const fn = new vm.Script(
    `(function(exports, require, module, __filename, __dirname) {\n${outputText}\n})`,
  ).runInThisContext();
  fn(mod.exports, localRequire, mod, absPath, path.dirname(absPath));
  return mod.exports;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

test("finalizeIndustryPick: エラー文言に「分野」を使い「業界」を含まない", () => {
  const picklistParse = transpileAndLoadComponent("src/lib/picklist-parse.ts", {});
  const { finalizeIndustryPick } = transpileAndLoadComponent<{
    finalizeIndustryPick: (
      choice: string,
      other: string,
    ) => { ok: true; value: string } | { ok: false; message: string };
  }>("src/lib/paper-metadata.ts", {
    "./picklist-parse": picklistParse,
  });

  const res = finalizeIndustryPick("その他", "");
  assert.equal(res.ok, false);
  assert.match(res.message, /分野/);
  assert.doesNotMatch(res.message, /業界/);
});

test("PaperIndustriesPicklistList: 描画されるラベル・ボタンが「分野」になり #paper-industry を維持する", () => {
  const { PaperIndustriesPicklistList } = transpileAndLoadComponent<{
    PaperIndustriesPicklistList: React.ComponentType<{
      values: string[];
      onChange: (next: string[]) => void;
    }>;
  }>("src/components/PaperIndustriesPicklistList.tsx", {
    "@/components/PicklistField": {
      PicklistField: ({
        id,
        label,
        category,
      }: {
        id?: string;
        label: string;
        category: string;
      }) =>
        React.createElement(
          "div",
          { "data-category": category },
          React.createElement("label", { htmlFor: id }, label),
          React.createElement("select", { id }),
        ),
    },
    "@/lib/paper-industries": { MAX_INDUSTRIES: 5 },
  });

  const html = renderToStaticMarkup(
    React.createElement(PaperIndustriesPicklistList, {
      values: [""],
      onChange: () => {},
    }),
  );

  assert.match(html, /分野（任意・複数可）/);
  assert.match(html, /＋分野を追加/);
  assert.match(html, /分野 1/);
  assert.match(html, /id="paper-industry"/);
  assert.doesNotMatch(html, /業界/);
});

test("TestsMaterialHub: 論文カードの説明文に「分野」が使われる", () => {
  const { TestsMaterialHub } = transpileAndLoadComponent<{
    TestsMaterialHub: React.ComponentType<{
      pastExamCount: number;
      paperCount: number;
    }>;
  }>("src/components/TestsMaterialHub.tsx", {
    "next/link": {
      __esModule: true,
      default: ({
        href,
        children,
        className,
      }: {
        href: string;
        children: React.ReactNode;
        className?: string;
      }) => React.createElement("a", { href, className }, children),
    },
    "@/lib/tests-list-paths": {
      TESTS_LIST_PATHS: {
        pastExam: "/tests/past-exam",
        paper: "/tests/paper",
      },
    },
  });

  const html = renderToStaticMarkup(
    React.createElement(TestsMaterialHub, {
      pastExamCount: 3,
      paperCount: 5,
    }),
  );

  assert.match(html, /著者・分野・発表年/);
  assert.doesNotMatch(html, /業界/);
});

test("画面・API の利用者向け文言に「業界」が残っていない", () => {
  const targetFiles = [
    "src/app/upload/page.tsx",
    "src/app/tests/paper/page.tsx",
    "src/app/tests/[id]/page.tsx",
    "src/app/tests/paper/graph/page.tsx",
    "src/components/PaperGraphSvg.tsx",
    "src/components/PaperGlobalGraphClient.tsx",
    "src/components/SciSpacePaperMetadataPaste.tsx",
    "src/components/PaperIndustriesPicklistList.tsx",
    "src/components/TestMetadataEditor.tsx",
    "src/components/TestList.tsx",
    "src/components/TestsMaterialHub.tsx",
    "src/components/TestsBrowseClient.tsx",
    "src/lib/paper-metadata.ts",
    "src/app/api/tests/upload/route.ts",
    "src/app/api/tests/[id]/route.ts",
    "src/app/api/papers/meta/route.ts",
  ];

  for (const relPath of targetFiles) {
    const raw = readFileSync(path.resolve(process.cwd(), relPath), "utf8");
    const withoutComments = stripComments(raw);
    assert.doesNotMatch(
      withoutComments,
      /業界/,
      `${relPath} のコメント以外の箇所に「業界」が残っています`,
    );
  }
});
