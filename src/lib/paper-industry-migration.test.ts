import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const expected = [
  "AI・データ", "IT・通信", "半導体・電子デバイス", "エネルギー・資源", "宇宙・天文",
  "基礎科学（物理・数学）", "医療・ライフサイエンス", "農業・食品", "ロボティクス",
  "建設・インフラ", "経済・金融", "言語・教育", "その他",
];

test("036: 13業界の表記・順序・再実行と既存論文の保護", async () => {
  // In-memory PostgreSQL fixtures only; no connection to any local/remote service.
  const db = new PGlite();
  const read = (name: string) => readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), "utf8");
  try {
    const table = read("006_picklist_options.sql").match(/create table if not exists public\.picklist_options \([\s\S]*?\n\);/)![0];
    const index = read("011_exam_subject_period_department_scope.sql").match(/create unique index picklist_options_global_cat_value[\s\S]*?;/)![0];
    await db.exec(`${table}
      alter table public.picklist_options drop constraint picklist_options_category_value_unique;
      alter table public.picklist_options add column scope_school_name text;
      alter table public.picklist_options add column scope_department_value text;
      ${index}
      insert into public.picklist_options (category, value, sort_order) values
        ('paper_industry', 'IT・通信', -100), ('paper_industry', 'その他', 0),
        ('paper_industry', '農業・食品', -200), ('paper_industry', '教育・研究', 1),
        ('paper_industry', 'AI', 2), ('paper_industry', '電子ペーパー', 3),
        ('school_name', 'fixture school', 7);
      create table public.tests (paper_industry text, industries text[]);
      insert into public.tests values ('教育・研究', array['教育・研究', 'AI']);
    `);
    const migration = read("036_paper_industry_options_13.sql");
    for (let i = 0; i < 2; i++) {
      await db.exec(migration);
      const rows = await db.query<{ value: string }>("select value from public.picklist_options where category = 'paper_industry' order by sort_order, value");
      assert.deepEqual(rows.rows.map(row => row.value), expected);
      assert.deepEqual((await db.query("select value, sort_order from public.picklist_options where category = 'school_name'")).rows,
        [{ value: "fixture school", sort_order: 7 }]);
      assert.deepEqual((await db.query("select * from public.tests")).rows,
        [{ paper_industry: "教育・研究", industries: ["教育・研究", "AI"] }]);
    }
  } finally {
    await db.close();
  }
});

const expected25 = [
  "AI・データ",
  "IT・通信",
  "半導体・電子デバイス",
  "ロボティクス",
  "モビリティ・交通",
  "宇宙・天文",
  "エネルギー・資源",
  "環境・地球科学",
  "建設・インフラ",
  "医療・健康",
  "生命科学",
  "農業・食品",
  "物理",
  "数学",
  "化学・素材",
  "経済・金融",
  "経営・マーケティング",
  "心理・人間科学",
  "社会・政策・法",
  "防衛・安全保障",
  "言語・教育",
  "音楽",
  "メディア・エンタメ",
  "スポーツ",
  "その他",
];

test("046: 25分野の選択肢・順序・再実行・既存論文の正規化と確認クエリ", async () => {
  // In-memory PostgreSQL fixtures only; no connection to any local/remote service.
  const db = new PGlite();
  const readMigration = (name: string) =>
    readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), "utf8");
  const verifySql = readFileSync(
    new URL("../../supabase/sql_editor_paper_industry_25_verify.sql", import.meta.url),
    "utf8",
  );
  const verifyQueries = verifySql
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.split("\n").every((line) => line.trim() === "" || line.trim().startsWith("--")));
  assert.equal(verifyQueries.length, 2);

  try {
    const table = readMigration("006_picklist_options.sql").match(
      /create table if not exists public\.picklist_options \([\s\S]*?\n\);/,
    )![0];
    const index = readMigration("011_exam_subject_period_department_scope.sql").match(
      /create unique index picklist_options_global_cat_value[\s\S]*?;/,
    )![0];
    await db.exec(`${table}
      alter table public.picklist_options drop constraint picklist_options_category_value_unique;
      alter table public.picklist_options add column scope_school_name text;
      alter table public.picklist_options add column scope_department_value text;
      ${index}
      insert into public.picklist_options (category, value, sort_order) values
        ('paper_industry', 'AI・データ', 10),
        ('paper_industry', '基礎科学（物理・数学）', 60),
        ('paper_industry', '医療・ライフサイエンス', 70),
        ('paper_industry', 'その他', 9999),
        ('paper_industry', '古い選択肢', 5),
        ('school_name', 'fixture school', 7);

      create table public.tests (
        id int primary key,
        document_type text not null,
        industry text,
        industries text[]
      );
      insert into public.tests (id, document_type, industry, industries) values
        (1, 'paper', '医療・ライフサイエンス', array['医療・ライフサイエンス', '基礎科学（物理・数学）']),
        (2, 'paper', 'AI', array['AI', 'AI・データ', '宇宙']),
        (3, 'paper', '宇宙', array['宇宙・天文', '宇宙']),
        (4, 'paper', 'その他（心理学）', array['その他（心理学）', 'その他（地球科学）', 'その他（独自）']),
        (5, 'paper', '医療・ライフサイエンス', null),
        (6, 'paper', null, array[]::text[]),
        (7, 'exam', '医療・ライフサイエンス', array['医療・ライフサイエンス', 'AI']);
    `);

    const beforeUnexpected = await db.query<{ unexpected_value: string }>(verifyQueries[1]);
    assert.ok(beforeUnexpected.rows.length > 0, "before migration should detect old values");

    const migration = readMigration("046_paper_industry_options_25.sql");
    for (let i = 0; i < 2; i++) {
      await db.exec(migration);
      const rows = await db.query<{ value: string }>(
        "select value from public.picklist_options where category = 'paper_industry' order by sort_order, value",
      );
      assert.deepEqual(
        rows.rows.map((row) => row.value),
        expected25,
      );
      assert.deepEqual(
        (await db.query("select value, sort_order from public.picklist_options where category = 'school_name'")).rows,
        [{ value: "fixture school", sort_order: 7 }],
      );

      const tests = (
        await db.query<{ id: number; document_type: string; industry: string | null; industries: string[] | null }>(
          "select id, document_type, industry, industries from public.tests order by id",
        )
      ).rows;
      assert.deepEqual(tests, [
        { id: 1, document_type: "paper", industry: "医療・健康", industries: ["医療・健康", "物理"] },
        { id: 2, document_type: "paper", industry: "AI・データ", industries: ["AI・データ", "宇宙・天文"] },
        { id: 3, document_type: "paper", industry: "宇宙・天文", industries: ["宇宙・天文"] },
        {
          id: 4,
          document_type: "paper",
          industry: "心理・人間科学",
          industries: ["心理・人間科学", "環境・地球科学", "その他（独自）"],
        },
        { id: 5, document_type: "paper", industry: "医療・健康", industries: ["医療・健康"] },
        { id: 6, document_type: "paper", industry: null, industries: [] },
        { id: 7, document_type: "exam", industry: "医療・ライフサイエンス", industries: ["医療・ライフサイエンス", "AI"] },
      ]);
    }

    const afterCounts = await db.query<{ value: string; paper_rows: number }>(verifyQueries[0]);
    assert.ok(afterCounts.rows.some((r) => r.value === "医療・健康" && Number(r.paper_rows) === 2));
    assert.ok(!afterCounts.rows.some((r) => r.value === "医療・ライフサイエンス"));

    const afterUnexpected = await db.query<{ unexpected_value: string }>(verifyQueries[1]);
    assert.deepEqual(afterUnexpected.rows, []);
  } finally {
    await db.close();
  }
});
