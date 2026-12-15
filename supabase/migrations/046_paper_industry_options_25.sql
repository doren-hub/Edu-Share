-- 論文の分野選択肢を 25 個に分け直し、既存論文の値を正規化する

begin;

-- 1. 新しい 25 個以外の旧選択肢・自由入力値を picklist_options から削除
delete from public.picklist_options
where category = 'paper_industry'
  and value not in (
    'AI・データ',
    'IT・通信',
    '半導体・電子デバイス',
    'ロボティクス',
    'モビリティ・交通',
    '宇宙・天文',
    'エネルギー・資源',
    '環境・地球科学',
    '建設・インフラ',
    '医療・健康',
    '生命科学',
    '農業・食品',
    '物理',
    '数学',
    '化学・素材',
    '経済・金融',
    '経営・マーケティング',
    '心理・人間科学',
    '社会・政策・法',
    '防衛・安全保障',
    '言語・教育',
    '音楽',
    'メディア・エンタメ',
    'スポーツ',
    'その他'
  );

-- 2. 新しい 25 個を追加し、並び順を揃える
insert into public.picklist_options (category, value, sort_order) values
  ('paper_industry', 'AI・データ', 10),
  ('paper_industry', 'IT・通信', 20),
  ('paper_industry', '半導体・電子デバイス', 30),
  ('paper_industry', 'ロボティクス', 40),
  ('paper_industry', 'モビリティ・交通', 50),
  ('paper_industry', '宇宙・天文', 60),
  ('paper_industry', 'エネルギー・資源', 70),
  ('paper_industry', '環境・地球科学', 80),
  ('paper_industry', '建設・インフラ', 90),
  ('paper_industry', '医療・健康', 100),
  ('paper_industry', '生命科学', 110),
  ('paper_industry', '農業・食品', 120),
  ('paper_industry', '物理', 130),
  ('paper_industry', '数学', 140),
  ('paper_industry', '化学・素材', 150),
  ('paper_industry', '経済・金融', 160),
  ('paper_industry', '経営・マーケティング', 170),
  ('paper_industry', '心理・人間科学', 180),
  ('paper_industry', '社会・政策・法', 190),
  ('paper_industry', '防衛・安全保障', 200),
  ('paper_industry', '言語・教育', 210),
  ('paper_industry', '音楽', 220),
  ('paper_industry', 'メディア・エンタメ', 230),
  ('paper_industry', 'スポーツ', 240),
  ('paper_industry', 'その他', 9999)
on conflict (category, value) where (
  scope_school_name is null
  and (scope_department_value is null or btrim(scope_department_value) = '')
) do update set sort_order = excluded.sort_order;

-- 3. 論文（document_type = 'paper'）で industries が空かつ industry に値がある行を industries へ寄せる
update public.tests
set
  industries = array[btrim(industry)]
where
  document_type = 'paper'
  and (industries is null or cardinality(industries) = 0)
  and coalesce(btrim(industry), '') <> '';

-- 4. 論文（document_type = 'paper'）の industries を並び順を保ったまま置き換え・重複除去し、industry を industries[1] に揃える
with mapped as (
  select
    t.id,
    u.ord,
    case btrim(u.val)
      when '医療・ライフサイエンス' then '医療・健康'
      when '基礎科学（物理・数学）' then '物理'
      when '宇宙' then '宇宙・天文'
      when 'AI' then 'AI・データ'
      when 'その他（心理学）' then '心理・人間科学'
      when 'その他（地球科学）' then '環境・地球科学'
      else btrim(u.val)
    end as new_val
  from public.tests t
  cross join lateral unnest(t.industries) with ordinality as u(val, ord)
  where t.document_type = 'paper'
    and t.industries is not null
    and cardinality(t.industries) > 0
    and btrim(u.val) <> ''
),
deduped as (
  select
    id,
    new_val,
    min(ord) as first_ord
  from mapped
  group by id, new_val
),
aggregated as (
  select
    id,
    array_agg(new_val order by first_ord) as new_industries
  from deduped
  group by id
)
update public.tests t
set
  industries = a.new_industries,
  industry = a.new_industries[1]
from aggregated a
where t.id = a.id
  and (
    t.industries is distinct from a.new_industries
    or t.industry is distinct from a.new_industries[1]
  );

notify pgrst, 'reload schema';

commit;
