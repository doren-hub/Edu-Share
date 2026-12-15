-- 046_paper_industry_options_25.sql 適用前後の確認クエリ（読み取り専用）

-- 1. 置き換え対象の値ごとの件数（適用前後の確認用）
select
  v.val as value,
  count(*) as paper_rows
from public.tests t
cross join lateral unnest(
  case
    when t.industries is not null and cardinality(t.industries) > 0 then t.industries
    when coalesce(btrim(t.industry), '') <> '' then array[btrim(t.industry)]
    else array[]::text[]
  end
) as v(val)
where t.document_type = 'paper'
  and v.val in (
    '医療・ライフサイエンス',
    '医療・健康',
    '基礎科学（物理・数学）',
    '物理',
    '宇宙',
    '宇宙・天文',
    'AI',
    'AI・データ',
    'その他（心理学）',
    '心理・人間科学',
    'その他（地球科学）',
    '環境・地球科学'
  )
group by v.val
order by paper_rows desc, v.val;

-- 2. 新しい 25 個にも「その他（…）」にも当たらない値の一覧（適用後は 0 件になること）
with allowed(val) as (
  values
    ('AI・データ'),
    ('IT・通信'),
    ('半導体・電子デバイス'),
    ('ロボティクス'),
    ('モビリティ・交通'),
    ('宇宙・天文'),
    ('エネルギー・資源'),
    ('環境・地球科学'),
    ('建設・インフラ'),
    ('医療・健康'),
    ('生命科学'),
    ('農業・食品'),
    ('物理'),
    ('数学'),
    ('化学・素材'),
    ('経済・金融'),
    ('経営・マーケティング'),
    ('心理・人間科学'),
    ('社会・政策・法'),
    ('防衛・安全保障'),
    ('言語・教育'),
    ('音楽'),
    ('メディア・エンタメ'),
    ('スポーツ'),
    ('その他')
),
paper_values as (
  select distinct
    t.id,
    btrim(v.val) as val
  from public.tests t
  cross join lateral unnest(
    case
      when t.industries is not null and cardinality(t.industries) > 0 then t.industries
      when coalesce(btrim(t.industry), '') <> '' then array[btrim(t.industry)]
      else array[]::text[]
    end
  ) as v(val)
  where t.document_type = 'paper'
    and btrim(v.val) <> ''
  union
  select distinct
    t.id,
    btrim(t.industry) as val
  from public.tests t
  where t.document_type = 'paper'
    and coalesce(btrim(t.industry), '') <> ''
)
select
  pv.val as unexpected_value,
  count(*) as paper_rows
from paper_values pv
where not exists (select 1 from allowed a where a.val = pv.val)
  and pv.val not like 'その他（%'
  and pv.val not like 'その他(%'
group by pv.val
order by paper_rows desc, pv.val;
