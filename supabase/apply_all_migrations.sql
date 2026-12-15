-- =============================================================================
-- Edu Share: 全マイグレーションを一度に適用するファイル
--
-- このファイルは supabase/migrations/*.sql から自動生成されます。
-- 手作業で編集せず、npm run db:build-apply-all で再生成してください。
--
-- Supabase ダッシュボード → SQL Editor → New query → 本ファイルを貼り付け → Run
--
-- アップロードで「tests テーブルがありません」と出るときは、まだこのスクリプトを
-- 当てていない可能性が高いです。手順:
--   1) Database → Extensions で「vector」を有効化（推奨。スクリプト内でも create します）
--   2) 本ファイルをすべて Run（tests / document_chunks / profiles 等が作成される）
--   3) 完了後、ダッシュボードで PostgREST のスキーマ再読み込みを待つか、数十秒後にアプリを再読み込み
--
-- 補足: 「exam_period が schema cache に無い」だけ直したい場合は、次の2つを順に Run してもよいです。
--   supabase/sql_editor_tests_app_columns.sql
--   supabase/sql_editor_reload_postgrest_schema.sql
-- =============================================================================

-- ----- 001_edu_share.sql -----

-- Edu Share: profiles, tests, RAG chunks, quiz sessions, storage policies
-- Run in Supabase SQL Editor or via CLI migrations.

create extension if not exists "uuid-ossp";
create extension if not exists vector;

do $$ begin
  create type public.user_role as enum (
    'school_student',
    'expert',
    'certification',
    'general'
  );
exception
  when duplicate_object then null;
end $$;

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text,
  display_name text,
  role public.user_role not null default 'general',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace function public.set_updated_at()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at
before update on public.profiles
for each row execute function public.set_updated_at();

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.user_role := 'general';
  role_text text := coalesce(new.raw_user_meta_data->>'role', '');
begin
  if role_text in ('school_student', 'expert', 'certification', 'general') then
    r := role_text::public.user_role;
  end if;

  insert into public.profiles (id, email, display_name, role)
  values (
    new.id,
    new.email,
    coalesce(nullif(trim(new.raw_user_meta_data->>'display_name'), ''), split_part(coalesce(new.email, ''), '@', 1)),
    r
  )
  on conflict (id) do nothing;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_user();

create table if not exists public.tests (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text,
  pdf_storage_path text not null,
  source_type text not null check (source_type in ('school', 'expert')),
  source_name text not null,
  uploaded_by uuid references public.profiles (id) on delete set null,
  processing_status text not null default 'pending' check (processing_status in ('pending', 'ready', 'failed')),
  processing_error text,
  created_at timestamptz not null default now()
);

create table if not exists public.document_chunks (
  id uuid primary key default gen_random_uuid(),
  test_id uuid not null references public.tests (id) on delete cascade,
  chunk_index int not null,
  content text not null,
  embedding vector(1536)
);

create index if not exists document_chunks_test_id_idx on public.document_chunks (test_id);

-- HNSW index (Supabase pgvector). Safe to create even with few rows.
create index if not exists document_chunks_embedding_hnsw
  on public.document_chunks
  using hnsw (embedding vector_cosine_ops);

create table if not exists public.quiz_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles (id) on delete set null,
  test_id uuid not null references public.tests (id) on delete cascade,
  questions_json jsonb not null,
  answers_json jsonb,
  score_mc int,
  score_essay int,
  score_total numeric,
  feedback_json jsonb,
  created_at timestamptz not null default now()
);

create index if not exists quiz_sessions_user_id_idx on public.quiz_sessions (user_id);
create index if not exists quiz_sessions_test_id_idx on public.quiz_sessions (test_id);

alter table public.profiles enable row level security;
alter table public.tests enable row level security;
alter table public.document_chunks enable row level security;
alter table public.quiz_sessions enable row level security;

drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own"
  on public.profiles for select
  using (auth.uid() = id);

drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own"
  on public.profiles for update
  using (auth.uid() = id);

drop policy if exists "tests_select_authenticated" on public.tests;
create policy "tests_select_authenticated"
  on public.tests for select
  to authenticated
  using (true);

drop policy if exists "tests_insert_authenticated" on public.tests;
create policy "tests_insert_authenticated"
  on public.tests for insert
  to authenticated
  with check (auth.uid() = uploaded_by);

drop policy if exists "chunks_select_authenticated_ready" on public.document_chunks;
create policy "chunks_select_authenticated_ready"
  on public.document_chunks for select
  to authenticated
  using (
    exists (
      select 1 from public.tests t
      where t.id = document_chunks.test_id
        and t.processing_status = 'ready'
    )
  );

drop policy if exists "quiz_select_own" on public.quiz_sessions;
create policy "quiz_select_own"
  on public.quiz_sessions for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "quiz_insert_own" on public.quiz_sessions;
create policy "quiz_insert_own"
  on public.quiz_sessions for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "quiz_update_own" on public.quiz_sessions;
create policy "quiz_update_own"
  on public.quiz_sessions for update
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "quiz_delete_own" on public.quiz_sessions;
create policy "quiz_delete_own"
  on public.quiz_sessions for delete
  to authenticated
  using (auth.uid() = user_id);

-- Storage bucket (create in Dashboard if insert fails)
insert into storage.buckets (id, name, public)
values ('pdfs', 'pdfs', false)
on conflict (id) do nothing;

drop policy if exists "pdfs_insert_own_prefix" on storage.objects;
create policy "pdfs_insert_own_prefix"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'pdfs'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "pdfs_select_own_prefix" on storage.objects;
create policy "pdfs_select_own_prefix"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'pdfs'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "pdfs_update_own_prefix" on storage.objects;
create policy "pdfs_update_own_prefix"
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'pdfs'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "pdfs_delete_own_prefix" on storage.objects;
create policy "pdfs_delete_own_prefix"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'pdfs'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- Service role bypasses RLS for server-side ingestion (use service key in Next.js API routes).

-- ----- 002_rag_and_public_read.sql -----

-- 公開テスト一覧（ready のみ）、ベクトル検索RPC、HNSWをNULL除外に

drop policy if exists "tests_select_authenticated" on public.tests;
create policy "tests_select_authenticated"
  on public.tests for select
  to authenticated
  using (processing_status = 'ready');

drop policy if exists "tests_select_anon" on public.tests;
create policy "tests_select_anon"
  on public.tests for select
  to anon
  using (processing_status = 'ready');

drop index if exists public.document_chunks_embedding_hnsw;
create index document_chunks_embedding_hnsw
  on public.document_chunks
  using hnsw (embedding vector_cosine_ops)
  where (embedding is not null);

alter table public.tests
  add column if not exists document_type text
  default 'past_exam'
  check (document_type in ('past_exam', 'paper'));

create or replace function public.match_document_chunks (
  p_test_id uuid,
  p_query_embedding vector(1536),
  p_match_count int default 8
)
returns table (content text, similarity double precision)
language sql
stable
as $$
  select
    dc.content,
    (1 - (dc.embedding <=> p_query_embedding))::double precision as similarity
  from public.document_chunks dc
  where dc.test_id = p_test_id
    and dc.embedding is not null
  order by dc.embedding <=> p_query_embedding
  limit greatest(1, least(p_match_count, 32));
$$;

revoke all on function public.match_document_chunks (uuid, vector, int) from public;
grant execute on function public.match_document_chunks (uuid, vector, int) to service_role;

-- ----- 003_lockdown_chunk_reads.sql -----

-- チャンク本文はサーバー（service role）経由のみ参照させる（クライアント直読み防止）
drop policy if exists "chunks_select_authenticated_ready" on public.document_chunks;

-- ----- 004_past_exam_subject_period.sql -----

-- 過去問: 科目・テスト時期（アップロード時に選択）

alter table public.tests
  add column if not exists exam_subject text,
  add column if not exists exam_period text;

comment on column public.tests.exam_subject is '過去問の科目（論文では未使用）';
comment on column public.tests.exam_period is '過去問のテスト時期（論文では未使用）';

-- ----- 005_paper_industry_year.sql -----

-- 論文: 業界・発表年（専門家名は既存 source_name を使用）

alter table public.tests
  add column if not exists industry text,
  add column if not exists publication_year text;

comment on column public.tests.industry is '論文の業界（過去問では未使用）';
comment on column public.tests.publication_year is '論文の発表年（過去問では未使用）';

-- ----- 006_picklist_options.sql -----

-- プルダウン候補（学校名・科目・業界など）。認証ユーザーが追加・削除可能。

create table if not exists public.picklist_options (
  id uuid primary key default gen_random_uuid(),
  category text not null,
  value text not null,
  sort_order int not null default 0,
  created_at timestamptz not null default now(),
  constraint picklist_options_category_check check (
    category in (
      'school_name',
      'expert_name',
      'exam_subject',
      'exam_period',
      'paper_industry',
      'publication_year'
    )
  ),
  constraint picklist_options_category_value_unique unique (category, value)
);

create index if not exists picklist_options_category_sort_idx
  on public.picklist_options (category, sort_order, value);

alter table public.picklist_options enable row level security;

drop policy if exists "picklist_options_select_all" on public.picklist_options;
create policy "picklist_options_select_all"
  on public.picklist_options for select
  using (true);

drop policy if exists "picklist_options_insert_authenticated" on public.picklist_options;
create policy "picklist_options_insert_authenticated"
  on public.picklist_options for insert
  to authenticated
  with check (true);

drop policy if exists "picklist_options_delete_authenticated" on public.picklist_options;
create policy "picklist_options_delete_authenticated"
  on public.picklist_options for delete
  to authenticated
  using (true);

-- ----- 初期データ -----

insert into public.picklist_options (category, value, sort_order) values
  ('school_name', '○○高等学校', 10),
  ('school_name', '△△中学校', 20),
  ('school_name', '□□高等学校', 30),
  ('school_name', 'サンプル高等学校', 40),
  ('school_name', 'デモ中学校', 50),
  ('school_name', 'その他', 9999)
on conflict (category, value) do nothing;

insert into public.picklist_options (category, value, sort_order) values
  ('exam_subject', '数学', 10),
  ('exam_subject', '国語', 20),
  ('exam_subject', '英語', 30),
  ('exam_subject', '理科', 40),
  ('exam_subject', '社会', 50),
  ('exam_subject', '物理', 60),
  ('exam_subject', '化学', 70),
  ('exam_subject', '生物', 80),
  ('exam_subject', '地学', 90),
  ('exam_subject', '地理総合', 100),
  ('exam_subject', '歴史総合', 110),
  ('exam_subject', '公民', 120),
  ('exam_subject', '情報', 130),
  ('exam_subject', '美術', 140),
  ('exam_subject', '音楽', 150),
  ('exam_subject', '保健体育', 160),
  ('exam_subject', 'その他', 9999)
on conflict (category, value) do nothing;

insert into public.picklist_options (category, value, sort_order) values
  ('exam_period', '前期中間', 10),
  ('exam_period', '前期期末', 20),
  ('exam_period', '後期中間', 30),
  ('exam_period', '後期期末', 40),
  ('exam_period', '学年末', 50),
  ('exam_period', '実力テスト・模試', 60),
  ('exam_period', 'その他', 9999)
on conflict (category, value) do nothing;

insert into public.picklist_options (category, value, sort_order) values
  ('paper_industry', 'IT・通信', 10),
  ('paper_industry', '医療・ヘルスケア', 20),
  ('paper_industry', '金融・保険', 30),
  ('paper_industry', '教育・研究', 40),
  ('paper_industry', '製造業', 50),
  ('paper_industry', 'エネルギー・インフラ', 60),
  ('paper_industry', '小売・流通', 70),
  ('paper_industry', 'メディア・エンタメ', 80),
  ('paper_industry', '公共・非営利', 90),
  ('paper_industry', 'その他', 9999)
on conflict (category, value) do nothing;

insert into public.picklist_options (category, value, sort_order)
select
  'publication_year',
  y::text,
  3000 - y
from generate_series(1980, extract(year from now())::int + 1) as y
on conflict (category, value) do nothing;

insert into public.picklist_options (category, value, sort_order) values
  ('expert_name', '山田 太郎', 10),
  ('expert_name', 'Smith John', 20),
  ('expert_name', '佐藤 花子', 30),
  ('expert_name', 'その他', 9999)
on conflict (category, value) do nothing;

grant select on table public.picklist_options to anon, authenticated;
grant insert, delete on table public.picklist_options to authenticated;

notify pgrst, 'reload schema';

-- ----- 007_picklist_options_grants.sql -----

-- picklist_options へ API ロールからの参照・更新が通るよう明示 GRANT
-- （006 実行後も「permission denied」になるプロジェクト向け）

grant select on table public.picklist_options to anon, authenticated;
grant insert, delete on table public.picklist_options to authenticated;

-- ----- 008_picklist_scope_school.sql -----

-- 科目・テストの時期を「学校名」でスコープできるようにする

alter table public.picklist_options
  add column if not exists scope_school_name text null;

comment on column public.picklist_options.scope_school_name is
  'exam_subject / exam_period のとき、当該学校（tests.source_name と同一の表記）専用。NULL は全校共通。';

alter table public.picklist_options
  drop constraint if exists picklist_options_category_value_unique;

create unique index if not exists picklist_options_global_cat_value
  on public.picklist_options (category, value)
  where scope_school_name is null;

create unique index if not exists picklist_options_scoped_cat_value_school
  on public.picklist_options (category, value, scope_school_name)
  where scope_school_name is not null;

create index if not exists picklist_options_cat_scope_sort_idx
  on public.picklist_options (category, scope_school_name, sort_order);

alter table public.picklist_options
  drop constraint if exists picklist_options_scope_allowed_chk;

alter table public.picklist_options
  add constraint picklist_options_scope_allowed_chk check (
    scope_school_name is null
    or category in ('exam_subject', 'exam_period')
  );

notify pgrst, 'reload schema';

-- ----- 009_exam_department_picklist.sql -----

-- 過去問: tests.exam_department（学科名）と picklist category department_name

alter table public.tests add column if not exists exam_department text;

comment on column public.tests.exam_department is
  '過去問の学科名（論文では未使用）。picklist_options.category = department_name と対応。';

alter table public.picklist_options drop constraint if exists picklist_options_category_check;

alter table public.picklist_options add constraint picklist_options_category_check check (
  category in (
    'school_name',
    'department_name',
    'expert_name',
    'exam_subject',
    'exam_period',
    'paper_industry',
    'publication_year'
  )
);

alter table public.picklist_options drop constraint if exists picklist_options_scope_allowed_chk;

alter table public.picklist_options add constraint picklist_options_scope_allowed_chk check (
  scope_school_name is null
  or category in ('exam_subject', 'exam_period', 'department_name')
);

-- 学科名の初期シードは 011（scope_department_value 列と一意インデックス作成後）で投入する

notify pgrst, 'reload schema';

-- ----- 010_picklist_department_scope_repair.sql -----

-- 008 のみ適用済みで 009 を未実行の環境向け修復:
--   department_name に scope_school_name を付けた行を許可し、category に department_name を含める。
-- 009 適用済みでも冪等（制約を同内容で差し替えるだけ）。

alter table public.tests add column if not exists exam_department text;

alter table public.picklist_options drop constraint if exists picklist_options_category_check;

alter table public.picklist_options add constraint picklist_options_category_check check (
  category in (
    'school_name',
    'department_name',
    'expert_name',
    'exam_subject',
    'exam_period',
    'paper_industry',
    'publication_year'
  )
);

alter table public.picklist_options drop constraint if exists picklist_options_scope_allowed_chk;

alter table public.picklist_options add constraint picklist_options_scope_allowed_chk check (
  scope_school_name is null
  or category in ('exam_subject', 'exam_period', 'department_name')
);

insert into public.picklist_options (category, value, sort_order)
select v.category, v.value, v.sort_order
from (
  values
    ('department_name', '普通科', 10),
    ('department_name', '理数科', 20),
    ('department_name', '総合学科', 30),
    ('department_name', '体育・芸術科', 40),
    ('department_name', '国際科', 50),
    ('department_name', '探求科', 60),
    ('department_name', 'その他', 9999)
) as v(category, value, sort_order)
where not exists (
  select 1
  from public.picklist_options p
  where p.category = v.category
    and p.value = v.value
    and p.scope_school_name is null
);

notify pgrst, 'reload schema';

-- ----- 011_exam_subject_period_department_scope.sql -----

-- 科目・テストの時期を「学校＋学科」でスコープ（学科ごとに追加・削除した候補を分離）

alter table public.picklist_options
  add column if not exists scope_department_value text null;

comment on column public.picklist_options.scope_department_value is
  'exam_subject / exam_period のみ。学校内の学科（tests.exam_department と同一の表記）専用。NULL は全校共通またはその学校の全学科共通。';

alter table public.picklist_options
  drop constraint if exists picklist_options_dept_scope_chk;

alter table public.picklist_options
  add constraint picklist_options_dept_scope_chk check (
    scope_department_value is null
    or (
      category in ('exam_subject', 'exam_period')
      and scope_school_name is not null
      and btrim(scope_department_value) <> ''
    )
  );

drop index if exists picklist_options_global_cat_value;
drop index if exists picklist_options_scoped_cat_value_school;
drop index if exists picklist_options_scoped_school_only_cat_value;
drop index if exists picklist_options_scoped_school_dept_cat_value;

create unique index picklist_options_global_cat_value
  on public.picklist_options (category, value)
  where scope_school_name is null
    and (scope_department_value is null or btrim(scope_department_value) = '');

create unique index picklist_options_scoped_school_only_cat_value
  on public.picklist_options (category, value, scope_school_name)
  where scope_school_name is not null
    and (scope_department_value is null or btrim(scope_department_value) = '');

create unique index picklist_options_scoped_school_dept_cat_value
  on public.picklist_options (category, value, scope_school_name, scope_department_value)
  where scope_school_name is not null
    and scope_department_value is not null
    and btrim(scope_department_value) <> '';

-- 部分一意インデックスの WHERE と ON CONFLICT の WHERE を一致させる（42P10 防止）
insert into public.picklist_options (category, value, sort_order) values
  ('department_name', '普通科', 10),
  ('department_name', '理数科', 20),
  ('department_name', '総合学科', 30),
  ('department_name', '体育・芸術科', 40),
  ('department_name', '国際科', 50),
  ('department_name', '探求科', 60),
  ('department_name', 'その他', 9999)
on conflict (category, value) where (
  scope_school_name is null
  and (scope_department_value is null or btrim(scope_department_value) = '')
) do nothing;

notify pgrst, 'reload schema';

-- ----- 012_quiz_sessions_delete_own.sql -----

drop policy if exists "quiz_delete_own" on public.quiz_sessions;
create policy "quiz_delete_own"
  on public.quiz_sessions for delete
  to authenticated
  using (auth.uid() = user_id);

-- ----- 013_question_performance.sql -----

-- 設問ごとの正答率（ユーザー×テスト×設問キー）

create table if not exists public.question_performance (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  test_id uuid not null references public.tests (id) on delete cascade,
  question_key text not null,
  prompt_excerpt text not null,
  question_type text not null check (question_type in ('multiple_choice', 'essay')),
  attempts int not null default 0 check (attempts >= 0),
  correct_count int not null default 0 check (correct_count >= 0 and correct_count <= attempts),
  updated_at timestamptz not null default now(),
  unique (user_id, test_id, question_key)
);

create index if not exists question_performance_user_test_idx
  on public.question_performance (user_id, test_id);

alter table public.question_performance enable row level security;

drop policy if exists "question_performance_select_own" on public.question_performance;
create policy "question_performance_select_own"
  on public.question_performance for select
  to authenticated
  using (auth.uid() = user_id);

grant select on table public.question_performance to authenticated;

-- クライアントからの直接書き込みは想定しない（API の service role が RPC 経由で更新）

create or replace function public.record_question_attempt(
  p_user_id uuid,
  p_test_id uuid,
  p_question_key text,
  p_prompt_excerpt text,
  p_question_type text,
  p_correct boolean
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.question_performance (
    user_id,
    test_id,
    question_key,
    prompt_excerpt,
    question_type,
    attempts,
    correct_count
  )
  values (
    p_user_id,
    p_test_id,
    p_question_key,
    left(btrim(coalesce(p_prompt_excerpt, '')), 200),
    p_question_type,
    1,
    case when p_correct then 1 else 0 end
  )
  on conflict (user_id, test_id, question_key) do update set
    attempts = public.question_performance.attempts + 1,
    correct_count = public.question_performance.correct_count
      + (case when p_correct then 1 else 0 end),
    prompt_excerpt = excluded.prompt_excerpt,
    updated_at = now();
end;
$$;

revoke all on function public.record_question_attempt (uuid, uuid, text, text, text, boolean) from public;
grant execute on function public.record_question_attempt (uuid, uuid, text, text, text, boolean) to service_role;

-- ----- 014_question_performance_grants.sql -----

-- 前提: 013_question_performance.sql 適用済み（public.question_performance が存在すること）
-- 013 を未実行のまま本ファイルだけ実行すると ERROR 42P01 になります。
-- テーブル未作成なら migrations/013 を先に実行するか、sql_editor_question_performance.sql を実行してください。
--
-- RLS のみでは読めず、GRANT 不足で 42501 になる環境向けの追補です。
grant select on table public.question_performance to authenticated;

notify pgrst, 'reload schema';

-- ----- 015_document_chunks_pdf_page.sql -----

-- チャンクが主に該当する PDF ページ（1 始まり）。出題根拠ページの推定に使用。
alter table public.document_chunks
  add column if not exists pdf_page int;

comment on column public.document_chunks.pdf_page is '1-based PDF page index for this chunk (best effort)';

-- ----- 016_notebooklm_slide_video.sql -----

-- NotebookLM 等で作成したスライド・動画の表示用（資料ページの横スクロール用）
alter table public.tests
  add column if not exists notebooklm_slide_url text,
  add column if not exists notebooklm_video_url text;

comment on column public.tests.notebooklm_slide_url is 'NotebookLM 等のスライド共有 URL（Google スライドの共有リンク推奨）';
comment on column public.tests.notebooklm_video_url is 'NotebookLM 等の動画 URL（YouTube 共有リンク推奨）';

notify pgrst, 'reload schema';

-- ----- 017_notebooklm_material_files.sql -----

-- NotebookLM 用スライド（PDF）・動画（MP4）を Storage に保存するためのパス
alter table public.tests
  add column if not exists notebooklm_slide_pdf_storage_path text,
  add column if not exists notebooklm_video_mp4_storage_path text;

comment on column public.tests.notebooklm_slide_pdf_storage_path is 'R2 に保存したスライド PDF のオブジェクトキー';
comment on column public.tests.notebooklm_video_mp4_storage_path is 'R2 に保存した動画 MP4 のオブジェクトキー';

-- 旧 URL 列はファイルアップロードに置き換え
alter table public.tests drop column if exists notebooklm_slide_url;
alter table public.tests drop column if exists notebooklm_video_url;

notify pgrst, 'reload schema';

-- ----- 018_notebooklm_notebook_url.sql -----

alter table public.tests
  add column if not exists notebooklm_notebook_url text;

comment on column public.tests.notebooklm_notebook_url is 'NotebookLM のノートブック URL（ブラウザのアドレスバーからコピー）';

notify pgrst, 'reload schema';

-- ----- 019_notebooklm_csv_questions.sql -----

alter table public.tests
  add column if not exists quiz_source text not null default 'pdf',
  add column if not exists notebooklm_questions_json jsonb;

comment on column public.tests.quiz_source is 'テスト出題のソース種別（pdf / notebooklm_csv）';
comment on column public.tests.notebooklm_questions_json is 'NotebookLM CSV 由来の設問プール（multiple_choice / essay）';

notify pgrst, 'reload schema';

-- ----- 020_notebooklm_vocab_questions.sql -----

alter table public.tests
  add column if not exists notebooklm_vocab_questions_json jsonb;

comment on column public.tests.notebooklm_questions_json is 'NotebookLM クイズ CSV（選択式）設問プール';
comment on column public.tests.notebooklm_vocab_questions_json is 'NotebookLM 単語帳 CSV（記述式）設問プール';

-- 旧データ: 単語帳のみ（essay のみ）だった行を専用列へ移す
update public.tests
set
  notebooklm_vocab_questions_json = notebooklm_questions_json,
  notebooklm_questions_json = null
where
  notebooklm_questions_json is not null
  and jsonb_array_length(notebooklm_questions_json) >= 3
  and not exists (
    select 1
    from jsonb_array_elements(notebooklm_questions_json) as elem
    where coalesce(elem->>'type', '') <> 'essay'
  );

notify pgrst, 'reload schema';

-- ----- 021_quiz_sessions_notebook_lm_csv_pool.sql -----

alter table public.quiz_sessions
  add column if not exists notebook_lm_csv_pool text;

alter table public.quiz_sessions
  drop constraint if exists quiz_sessions_notebook_lm_csv_pool_check;

alter table public.quiz_sessions
  add constraint quiz_sessions_notebook_lm_csv_pool_check
  check (notebook_lm_csv_pool is null or notebook_lm_csv_pool in ('quiz', 'vocab'));

comment on column public.quiz_sessions.notebook_lm_csv_pool is
  'NotebookLM CSV 出題時のプール種別（quiz=クイズCSV / vocab=単語帳CSV）。PDF・過去プール等は null。';

notify pgrst, 'reload schema';

-- ----- 022_paper_authors_venue_doi.sql -----

-- 論文: 著者（複数）・掲載・DOI（source_name は一覧用に著者名を連結して同期）

alter table public.tests
  add column if not exists paper_doi text,
  add column if not exists paper_venue text,
  add column if not exists paper_authors text[];

comment on column public.tests.paper_doi is '論文の DOI（過去問では未使用）';
comment on column public.tests.paper_venue is '論文の掲載誌・会議名など（過去問では未使用）';
comment on column public.tests.paper_authors is '論文の著者（保存値の配列。過去問では未使用）';

update public.tests
set
  paper_authors = array[trim(source_name)]
where
  document_type = 'paper'
  and (paper_authors is null or cardinality(paper_authors) = 0)
  and coalesce(trim(source_name), '') <> '';

notify pgrst, 'reload schema';

-- ----- 023_scispace_project_url.sql -----

alter table public.tests
  add column if not exists scispace_project_url text;

comment on column public.tests.scispace_project_url is
  'SciSpace のワークスペース・チャット等の URL（任意。NotebookLM のノート URL に相当）';

notify pgrst, 'reload schema';

-- ----- 024_pdf_filename.sql -----

-- 論文の元 PDF ファイル名（同一名の再アップロード判定用）
alter table public.tests
  add column if not exists pdf_filename text;

comment on column public.tests.pdf_filename is
  'アップロード時の PDF ファイル名（論文の同一判定に使う。過去問では任意）';

create unique index if not exists tests_paper_pdf_filename_lower_uidx
  on public.tests (lower(pdf_filename))
  where document_type = 'paper'
    and pdf_filename is not null
    and length(trim(pdf_filename)) > 0;

notify pgrst, 'reload schema';

-- ----- 025_bookmark_lists.sql -----

-- ログインユーザーごとのブックマークリスト（複数）。教材本体にはフラグを持たない。

create table if not exists public.bookmark_lists (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint bookmark_lists_name_len_chk check (
    name = btrim(name)
    and char_length(name) >= 1
    and char_length(name) <= 80
  )
);

create unique index if not exists bookmark_lists_user_name_uidx
  on public.bookmark_lists (user_id, name);

create index if not exists bookmark_lists_user_updated_idx
  on public.bookmark_lists (user_id, updated_at desc);

drop trigger if exists bookmark_lists_set_updated_at on public.bookmark_lists;
create trigger bookmark_lists_set_updated_at
before update on public.bookmark_lists
for each row execute function public.set_updated_at();

create table if not exists public.bookmark_list_items (
  list_id uuid not null references public.bookmark_lists (id) on delete cascade,
  test_id uuid not null references public.tests (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (list_id, test_id)
);

create index if not exists bookmark_list_items_test_id_idx
  on public.bookmark_list_items (test_id);

alter table public.bookmark_lists enable row level security;
alter table public.bookmark_list_items enable row level security;

drop policy if exists "bookmark_lists_select_own" on public.bookmark_lists;
create policy "bookmark_lists_select_own"
  on public.bookmark_lists for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "bookmark_lists_insert_own" on public.bookmark_lists;
create policy "bookmark_lists_insert_own"
  on public.bookmark_lists for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "bookmark_lists_update_own" on public.bookmark_lists;
create policy "bookmark_lists_update_own"
  on public.bookmark_lists for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "bookmark_lists_delete_own" on public.bookmark_lists;
create policy "bookmark_lists_delete_own"
  on public.bookmark_lists for delete
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "bookmark_items_select_own" on public.bookmark_list_items;
create policy "bookmark_items_select_own"
  on public.bookmark_list_items for select
  to authenticated
  using (
    exists (
      select 1 from public.bookmark_lists l
      where l.id = bookmark_list_items.list_id
        and l.user_id = auth.uid()
    )
  );

drop policy if exists "bookmark_items_insert_own" on public.bookmark_list_items;
create policy "bookmark_items_insert_own"
  on public.bookmark_list_items for insert
  to authenticated
  with check (
    exists (
      select 1 from public.bookmark_lists l
      where l.id = bookmark_list_items.list_id
        and l.user_id = auth.uid()
    )
  );

drop policy if exists "bookmark_items_delete_own" on public.bookmark_list_items;
create policy "bookmark_items_delete_own"
  on public.bookmark_list_items for delete
  to authenticated
  using (
    exists (
      select 1 from public.bookmark_lists l
      where l.id = bookmark_list_items.list_id
        and l.user_id = auth.uid()
    )
  );

grant select, insert, update, delete on table public.bookmark_lists to authenticated;
grant select, insert, delete on table public.bookmark_list_items to authenticated;

notify pgrst, 'reload schema';

-- ----- 026_paper_study_status.sql -----

-- ログインユーザーごとの論文学習ステータス。教材本体には持たない。
-- 行が無いときは「未確認」。保存するのは内容確認・学習中・学習完了だけ。

create table if not exists public.paper_study_statuses (
  user_id uuid not null references public.profiles (id) on delete cascade,
  test_id uuid not null references public.tests (id) on delete cascade,
  status text not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, test_id),
  constraint paper_study_statuses_status_chk check (
    status in ('content_confirmed', 'learning', 'completed')
  )
);

comment on table public.paper_study_statuses is
  'ログインユーザーごとの論文学習ステータス。行が無いときは未確認。';

create index if not exists paper_study_statuses_test_id_idx
  on public.paper_study_statuses (test_id);

create or replace function public.enforce_paper_study_status_target()
returns trigger
language plpgsql
as $$
declare
  kind text;
begin
  select t.document_type into kind
  from public.tests t
  where t.id = new.test_id;
  if kind is distinct from 'paper' then
    raise exception 'paper_study_status_not_paper'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists paper_study_statuses_paper_only on public.paper_study_statuses;
create trigger paper_study_statuses_paper_only
before insert or update on public.paper_study_statuses
for each row execute function public.enforce_paper_study_status_target();

drop trigger if exists paper_study_statuses_set_updated_at on public.paper_study_statuses;
create trigger paper_study_statuses_set_updated_at
before update on public.paper_study_statuses
for each row execute function public.set_updated_at();

alter table public.paper_study_statuses enable row level security;

drop policy if exists "paper_study_statuses_select_own" on public.paper_study_statuses;
create policy "paper_study_statuses_select_own"
  on public.paper_study_statuses for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "paper_study_statuses_insert_own" on public.paper_study_statuses;
create policy "paper_study_statuses_insert_own"
  on public.paper_study_statuses for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "paper_study_statuses_update_own" on public.paper_study_statuses;
create policy "paper_study_statuses_update_own"
  on public.paper_study_statuses for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "paper_study_statuses_delete_own" on public.paper_study_statuses;
create policy "paper_study_statuses_delete_own"
  on public.paper_study_statuses for delete
  to authenticated
  using (auth.uid() = user_id);

grant select, insert, update, delete on table public.paper_study_statuses to authenticated;

notify pgrst, 'reload schema';

-- ----- 027_paper_study_status_five.sql -----

-- 論文学習ステータスを5段階（未確認/確認中/確認済み/学習中/学習済み）にする。
-- 旧「内容確認」(content_confirmed) は「確認済み」(confirmed) に移す。
-- 未確認は引き続き行が無い状態。

alter table public.paper_study_statuses
  drop constraint if exists paper_study_statuses_status_chk;

update public.paper_study_statuses
  set status = 'confirmed'
  where status = 'content_confirmed';

alter table public.paper_study_statuses
  add constraint paper_study_statuses_status_chk check (
    status in ('checking', 'confirmed', 'learning', 'completed')
  );

notify pgrst, 'reload schema';

-- ----- 028_pdfs_bucket_size_limit.sql -----

-- pdfs バケットのファイルサイズ上限を 200MB にする（動画 MP4 の直接アップロード用）。
-- ※ プロジェクト全体の上限（Dashboard > Storage > Settings > Upload file size limit）が
--   これより小さいと、そちらが優先される。50MB を超えるには Pro プラン以上が必要。
update storage.buckets
set file_size_limit = 200 * 1024 * 1024
where id = 'pdfs';

-- ----- 029_paper_industries.sql -----

-- 論文: 業界を複数選択可能にする（industries は保存値の配列。industry は先頭値の互換用に残す）

alter table public.tests
  add column if not exists industries text[];

comment on column public.tests.industries is '論文の業界（保存値の配列。過去問では未使用）';

update public.tests
set
  industries = array[trim(industry)]
where
  document_type = 'paper'
  and (industries is null or cardinality(industries) = 0)
  and coalesce(trim(industry), '') <> '';

notify pgrst, 'reload schema';

-- ----- 030_r2_object_key_comments.sql -----

-- ファイル本体は R2 へ移し、Supabase には参照用のオブジェクトキーだけを残す。
comment on column public.tests.pdf_storage_path is 'R2 に保存した元 PDF のオブジェクトキー';
comment on column public.tests.notebooklm_slide_pdf_storage_path is 'R2 に保存したスライド PDF のオブジェクトキー';
comment on column public.tests.notebooklm_video_mp4_storage_path is 'R2 に保存した動画 MP4 のオブジェクトキー';

-- ----- 031_expose_failed_tests.sql -----

-- failed の行も anon / authenticated が読めるようにする（一覧表示・PDF閲覧のため）
-- processing_error 列の非公開化は Next.js サーバー側で行う（一覧ページのマスク処理、テスト詳細での未認証マスク）

drop policy if exists "tests_select_authenticated" on public.tests;
create policy "tests_select_authenticated"
  on public.tests for select
  to authenticated
  using (processing_status in ('ready', 'failed'));

drop policy if exists "tests_select_anon" on public.tests;
create policy "tests_select_anon"
  on public.tests for select
  to anon
  using (processing_status in ('ready', 'failed'));

-- 既存の failed 行に含まれる生エラーメッセージ（内部キーや生例外）を安全な文言にクリーンアップ
update public.tests
set processing_error = 'PDF本文に含まれるUnicode文字の処理に失敗しました。'
where processing_status = 'failed' and processing_error like '%unsupported Unicode escape sequence%';

update public.tests
set processing_error = '埋め込みAPIの認証に失敗しました。管理者へお問い合わせください。'
where processing_status = 'failed' and processing_error like '%Incorrect API key%';

-- 上記以外の未知・生例外が残っている場合は安全な定型文で上書き
update public.tests
set processing_error = 'PDFの取り込みに失敗しました。時間をおいて再試行するか、別のPDFをお試しください。'
where processing_status = 'failed'
  and processing_error is not null
  and processing_error not in (
    'PDF本文に含まれるUnicode文字の処理に失敗しました。',
    '埋め込みAPIの認証に失敗しました。管理者へお問い合わせください。',
    'ファイルストレージへの保存に失敗しました。時間をおいて再試行してください。',
    'PDFの解析に失敗しました（暗号化PDFや破損ファイルの可能性があります）。',
    'PDFから本文テキストを自動抽出できませんでした（画像のみ・スキャンなどの可能性）。テキストがコピーできるPDFへの差し替えを推奨します。',
    'API呼び出しの上限に達しました。時間をおいて再試行してください。',
    'PDFの取り込みに失敗しました。時間をおいて再試行するか、別のPDFをお試しください。'
  );

notify pgrst, 'reload schema';

-- ----- 032_drop_pdfs_bucket.sql -----

-- R2 移行に伴い、不要になった Supabase Storage の pdfs バケット用ポリシーを削除する
-- （ファイル本体は Cloudflare R2 に移管済み。DB にはオブジェクトキーのみ保持）
-- バケット自体の削除は、Supabase Storage の内部保護トリガーや外部キー制約との競合を避けるため、
-- 空であることを確認したうえで Supabase Dashboard（Storage > pdfs > Delete bucket）にて行います。

drop policy if exists "pdfs_insert_own_prefix" on storage.objects;
drop policy if exists "pdfs_select_own_prefix" on storage.objects;
drop policy if exists "pdfs_update_own_prefix" on storage.objects;
drop policy if exists "pdfs_delete_own_prefix" on storage.objects;

-- ----- 033_match_related_papers.sql -----

-- 論文の代表ベクトル（document_chunks.embedding の平均）を求め、cosine 類似度が高い論文を k 件返す RPC
-- match_document_chunks と同様、service_role のみ実行可とする

create or replace function public.match_related_papers (
  p_test_id uuid,
  p_match_count int default 5
)
returns table (
  id uuid,
  similarity double precision
)
language sql
stable
as $$
  with target as (
    select avg(embedding) as rep_vector
    from public.document_chunks
    where test_id = p_test_id
      and embedding is not null
    having avg(embedding) is not null
  ),
  candidates as (
    select
      t.id,
      avg(dc.embedding) as rep_vector
    from public.tests t
    join public.document_chunks dc on dc.test_id = t.id
    where t.id <> p_test_id
      and t.document_type = 'paper'
      and t.processing_status = 'ready'
      and dc.embedding is not null
    group by t.id
    having avg(dc.embedding) is not null
  )
  select
    c.id,
    (1 - (c.rep_vector <=> target.rep_vector))::double precision as similarity
  from candidates c
  cross join target
  order by c.rep_vector <=> target.rep_vector
  limit greatest(1, least(coalesce(p_match_count, 5), 50));
$$;

revoke all on function public.match_related_papers (uuid, int) from public;
grant execute on function public.match_related_papers (uuid, int) to service_role;

-- ----- 034_match_related_papers_candidates.sql -----

-- match_related_papers を拡張し、絞り込み対象の論文 ID 配列（p_candidate_ids）が指定された場合に
-- その集合内に限定してコサイン類似度が高い論文を探索できるようにする。
-- match_document_chunks と同様、service_role のみ実行可とする。

-- 033 の (uuid, int) シグネチャを削除し、引数オーバーロードによる PostgREST PGRST203（曖昧さ解決エラー）を防止する
drop function if exists public.match_related_papers (uuid, int);

create or replace function public.match_related_papers (
  p_test_id uuid,
  p_match_count int default 5,
  p_candidate_ids uuid[] default null
)
returns table (
  id uuid,
  similarity double precision
)
language sql
stable
as $$
  with target as (
    select avg(embedding) as rep_vector
    from public.document_chunks
    where test_id = p_test_id
      and embedding is not null
    having avg(embedding) is not null
  ),
  candidates as (
    select
      t.id,
      avg(dc.embedding) as rep_vector
    from public.tests t
    join public.document_chunks dc on dc.test_id = t.id
    where t.id <> p_test_id
      and t.document_type = 'paper'
      and t.processing_status = 'ready'
      and (p_candidate_ids is null or t.id = any(p_candidate_ids))
      and dc.embedding is not null
    group by t.id
    having avg(dc.embedding) is not null
  )
  select
    c.id,
    (1 - (c.rep_vector <=> target.rep_vector))::double precision as similarity
  from candidates c
  cross join target
  order by c.rep_vector <=> target.rep_vector
  limit greatest(1, least(coalesce(p_match_count, 5), 200));
$$;

revoke all on function public.match_related_papers (uuid, int, uuid[]) from public;
grant execute on function public.match_related_papers (uuid, int, uuid[]) to service_role;

-- ----- 035_protect_processing_error.sql -----

-- #75: RLS continues to expose ready/failed rows, but anon cannot read errors.
-- Table-level SELECT overrides column ACLs, including grants inherited from PUBLIC.
-- Keep this explicit allowlist up to date when adding public tests columns.
begin;

revoke select on table public.tests from anon, public;
revoke select (processing_error) on table public.tests from anon, public;

grant select (
  id, title, description, pdf_storage_path, source_type, source_name, uploaded_by,
  processing_status, created_at, document_type, exam_subject, exam_period,
  industry, publication_year, exam_department, notebooklm_slide_pdf_storage_path,
  notebooklm_video_mp4_storage_path, notebooklm_notebook_url, quiz_source,
  notebooklm_questions_json, notebooklm_vocab_questions_json, paper_doi,
  paper_venue, paper_authors, scispace_project_url, pdf_filename, industries
) on table public.tests to anon;

-- Preserve authenticated detail pages, including ready-state extraction notices.
grant select on table public.tests to authenticated;

notify pgrst, 'reload schema';
commit;

-- ----- 036_paper_industry_options_13.sql -----

-- 論文の業界選択肢を13個に見直す

-- 1. 新しい13個以外の旧選択肢・自由入力値を削除
delete from public.picklist_options
where category = 'paper_industry'
  and value not in (
    'AI・データ',
    'IT・通信',
    '半導体・電子デバイス',
    'エネルギー・資源',
    '宇宙・天文',
    '基礎科学（物理・数学）',
    '医療・ライフサイエンス',
    '農業・食品',
    'ロボティクス',
    '建設・インフラ',
    '経済・金融',
    '言語・教育',
    'その他'
  );

-- 2. 新しい選択肢を追加
insert into public.picklist_options (category, value, sort_order) values
  ('paper_industry', 'AI・データ', 10),
  ('paper_industry', 'IT・通信', 20),
  ('paper_industry', '半導体・電子デバイス', 30),
  ('paper_industry', 'エネルギー・資源', 40),
  ('paper_industry', '宇宙・天文', 50),
  ('paper_industry', '基礎科学（物理・数学）', 60),
  ('paper_industry', '医療・ライフサイエンス', 70),
  ('paper_industry', '農業・食品', 80),
  ('paper_industry', 'ロボティクス', 90),
  ('paper_industry', '建設・インフラ', 100),
  ('paper_industry', '経済・金融', 110),
  ('paper_industry', '言語・教育', 120),
  ('paper_industry', 'その他', 9999)
on conflict (category, value) where (
  scope_school_name is null
  and (scope_department_value is null or btrim(scope_department_value) = '')
) do nothing;

-- 3. 既存の IT・通信 や その他 を含め、並び順を指定順に揃える
update public.picklist_options
set sort_order = case value
  when 'AI・データ' then 10
  when 'IT・通信' then 20
  when '半導体・電子デバイス' then 30
  when 'エネルギー・資源' then 40
  when '宇宙・天文' then 50
  when '基礎科学（物理・数学）' then 60
  when '医療・ライフサイエンス' then 70
  when '農業・食品' then 80
  when 'ロボティクス' then 90
  when '建設・インフラ' then 100
  when '経済・金融' then 110
  when '言語・教育' then 120
  when 'その他' then 9999
  else sort_order
end
where category = 'paper_industry';

notify pgrst, 'reload schema';

-- ----- 037_atomic_pdf_chunks.sql -----

-- Service-role only. A failed DELETE, INSERT or final update rolls back everything.
-- No production changes are made until this migration is applied by the owner.
create or replace function public.replace_test_pdf_chunks(
  p_test_id uuid,
  p_storage_path text,
  p_chunks jsonb,
  p_processing_error text default null
) returns void
language plpgsql
security invoker
set search_path = public, extensions
as $$
begin
  perform 1 from public.tests
    where id = p_test_id and processing_status = 'pending'
    for update;
  if not found then
    raise exception 'Test is missing or not pending';
  end if;

  delete from public.document_chunks where test_id = p_test_id;
  -- Do not catch errors: PostgreSQL rolls back the deletion if any row fails.
  insert into public.document_chunks (test_id, chunk_index, content, pdf_page, embedding)
    select p_test_id, c.chunk_index, c.content, c.pdf_page, c.embedding::vector
    from jsonb_to_recordset(p_chunks) as c(
      chunk_index integer, content text, pdf_page integer, embedding text
    );

  update public.tests set
    pdf_storage_path = p_storage_path,
    processing_status = 'ready',
    processing_error = p_processing_error
    where id = p_test_id;
end;
$$;
revoke all on function public.replace_test_pdf_chunks(uuid, text, jsonb, text)
  from public, anon, authenticated;
grant execute on function public.replace_test_pdf_chunks(uuid, text, jsonb, text)
  to service_role;

-- ----- 038_shared_llm_rate_limit.sql -----

-- Apply only via the owner's normal migration process. No external services required.
create table public.llm_rate_limit_buckets (
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('ask', 'quizStart', 'quizSubmit', 'summarize')),
  timestamps timestamptz[] not null default '{}',
  primary key (user_id, kind)
);
alter table public.llm_rate_limit_buckets enable row level security;
revoke all on public.llm_rate_limit_buckets from public, anon, authenticated;
grant select, insert, update on public.llm_rate_limit_buckets to service_role;

create function public.consume_llm_rate_limit(
  p_user_id uuid, p_kind text, p_window_ms integer, p_max_requests integer
) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz;
  v_fresh timestamptz[];
  v_retry integer;
begin
  if p_user_id is null or p_kind is null or p_kind not in ('ask', 'quizStart', 'quizSubmit', 'summarize')
    or p_window_ms is null or p_window_ms < 1 or p_window_ms > 60000
    or p_max_requests is null or p_max_requests < 1 or p_max_requests > 10 then
    raise exception 'Invalid rate limit parameters';
  end if;
  -- A unique key handles simultaneous first use; the row lock serializes every
  -- subsequent read/prune/admit across app instances in one transaction.
  insert into public.llm_rate_limit_buckets(user_id, kind) values (p_user_id, p_kind)
    on conflict do nothing;
  select timestamps into v_fresh from public.llm_rate_limit_buckets
    where user_id = p_user_id and kind = p_kind for update;
  -- Read the database clock AFTER acquiring the lock, not transaction start time.
  v_now := clock_timestamp();
  select coalesce(array_agg(t order by t), '{}'::timestamptz[]) into v_fresh
    from unnest(v_fresh) t where t > v_now - p_window_ms * interval '1 millisecond';
  if cardinality(v_fresh) >= p_max_requests then
    v_retry := greatest(1, ceil(extract(epoch from
      (v_fresh[1] + p_window_ms * interval '1 millisecond' - v_now)))::integer);
    return jsonb_build_object('allowed', false, 'retry_after_seconds', v_retry);
  end if;
  update public.llm_rate_limit_buckets set timestamps = array_append(v_fresh, v_now)
    where user_id = p_user_id and kind = p_kind;
  return jsonb_build_object('allowed', true, 'retry_after_seconds', 0);
end;
$$;
revoke all on function public.consume_llm_rate_limit(uuid, text, integer, integer) from public, anon, authenticated;
grant execute on function public.consume_llm_rate_limit(uuid, text, integer, integer) to service_role;

-- ----- 039_atomic_quiz_submit.sql -----

-- API (service role) 専用。結果保存と設問別統計を一括コミットする。
-- 既存の提出結果・統計は変更しない。途中例外は結果保存も含めロールバックされる。
create or replace function public.submit_quiz_with_performance(
  p_session_id uuid,
  p_user_id uuid,
  p_answers jsonb,
  p_score_mc int,
  p_score_essay int,
  p_score_total int,
  p_feedback jsonb,
  p_attempts jsonb
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_test_id uuid;
  v_attempt jsonb;
begin
  if p_answers is null or p_answers = 'null'::jsonb then
    raise exception 'answers must not be null';
  end if;

  -- 行ロックと未提出条件を同時に評価する。競合した提出は先行確定後に false となる。
  update public.quiz_sessions set
    answers_json = p_answers,
    score_mc = p_score_mc,
    score_essay = p_score_essay,
    score_total = p_score_total,
    feedback_json = p_feedback
  where id = p_session_id and user_id = p_user_id and answers_json is null
  returning test_id into v_test_id;
  if not found then
    return false;
  end if;

  if v_test_id is not null then
    if p_attempts is null or jsonb_typeof(p_attempts) <> 'array' then
      raise exception 'attempts must be an array';
    end if;
    for v_attempt in select value from jsonb_array_elements(p_attempts) loop
      perform public.record_question_attempt(
        p_user_id, v_test_id,
        v_attempt->>'question_key', v_attempt->>'prompt_excerpt',
        v_attempt->>'question_type', (v_attempt->>'correct')::boolean
      );
    end loop;
  end if;
  return true;
end;
$$;

revoke all on function public.submit_quiz_with_performance(uuid, uuid, jsonb, int, int, int, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.submit_quiz_with_performance(uuid, uuid, jsonb, int, int, int, jsonb, jsonb) to service_role;
notify pgrst, 'reload schema';

-- ----- 040_quiz_grading_claim.sql -----

-- 採点前の排他制御。DB時刻による3分のleaseと、取得ごとのfencing tokenを使う。
-- ブラウザから処理権や提出結果を書き換えて排他制御を迂回させない。
-- セッション更新はservice role APIのみ（SELECT/INSERT/DELETEの既存ポリシーは維持）。
drop policy if exists "quiz_update_own" on public.quiz_sessions;

alter table public.quiz_sessions add column if not exists grading_token uuid;
alter table public.quiz_sessions add column if not exists grading_expires_at timestamptz;

create or replace function public.claim_quiz_grading(p_session_id uuid, p_user_id uuid, p_token uuid)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  if p_token is null then raise exception 'token must not be null'; end if;
  update public.quiz_sessions set grading_token = p_token,
    grading_expires_at = clock_timestamp() + interval '3 minutes'
  where id = p_session_id and user_id = p_user_id and answers_json is null
    and (grading_token is null or grading_expires_at <= clock_timestamp());
  return found;
end;
$$;

create or replace function public.release_quiz_grading(p_session_id uuid, p_user_id uuid, p_token uuid)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update public.quiz_sessions set grading_token = null, grading_expires_at = null
  where id = p_session_id and user_id = p_user_id and grading_token = p_token
    and answers_json is null;
  return found;
end;
$$;

-- トークンなしの旧保存RPCを残さない。既存の結果・統計は変更しない。
drop function if exists public.submit_quiz_with_performance(uuid, uuid, jsonb, int, int, int, jsonb, jsonb);
create or replace function public.submit_quiz_with_performance(
  p_session_id uuid,
  p_user_id uuid,
  p_answers jsonb,
  p_score_mc int,
  p_score_essay int,
  p_score_total int,
  p_feedback jsonb,
  p_attempts jsonb,
  p_grading_token uuid
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_test_id uuid;
  v_attempt jsonb;
begin
  if p_answers is null or p_answers = 'null'::jsonb then
    raise exception 'answers must not be null';
  end if;

  -- 行ロックと未提出条件を同時に評価する。競合した提出は先行確定後に false となる。
  update public.quiz_sessions set
    grading_token = null,
    grading_expires_at = null,
    answers_json = p_answers,
    score_mc = p_score_mc,
    score_essay = p_score_essay,
    score_total = p_score_total,
    feedback_json = p_feedback
  where id = p_session_id and user_id = p_user_id and answers_json is null
    and grading_token = p_grading_token and grading_expires_at > clock_timestamp()
  returning test_id into v_test_id;
  if not found then
    return false;
  end if;

  if v_test_id is not null then
    if p_attempts is null or jsonb_typeof(p_attempts) <> 'array' then
      raise exception 'attempts must be an array';
    end if;
    for v_attempt in select value from jsonb_array_elements(p_attempts) loop
      perform public.record_question_attempt(
        p_user_id, v_test_id,
        v_attempt->>'question_key', v_attempt->>'prompt_excerpt',
        v_attempt->>'question_type', (v_attempt->>'correct')::boolean
      );
    end loop;
  end if;
  return true;
end;
$$;

revoke all on function public.submit_quiz_with_performance(uuid, uuid, jsonb, int, int, int, jsonb, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.submit_quiz_with_performance(uuid, uuid, jsonb, int, int, int, jsonb, jsonb, uuid) to service_role;
notify pgrst, 'reload schema';

revoke all on function public.claim_quiz_grading(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_quiz_grading(uuid, uuid, uuid) to service_role;
revoke all on function public.release_quiz_grading(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.release_quiz_grading(uuid, uuid, uuid) to service_role;
notify pgrst, 'reload schema';

-- ----- 041_pdf_processing_recovery.sql -----

-- Deploy only with old workers stopped: the old unfenced RPC is removed.
begin;
alter table public.tests
  add column pdf_processing_token uuid,
  add column pdf_processing_started_at timestamptz;

create table public.pdf_processing_recoveries (
  id bigint generated always as identity primary key,
  test_id uuid not null,
  processing_token uuid,
  processing_started_at timestamptz,
  recovered_at timestamptz not null default clock_timestamp(),
  operator_name text not null,
  reason text not null
);
alter table public.pdf_processing_recoveries enable row level security;
revoke all on public.pdf_processing_recoveries from public, anon, authenticated;
grant select, insert on public.pdf_processing_recoveries to service_role;
grant usage, select on sequence public.pdf_processing_recoveries_id_seq to service_role;

-- No unfenced overload may remain callable by delayed workers.
drop function public.replace_test_pdf_chunks(uuid, text, jsonb, text);
create or replace function public.replace_test_pdf_chunks(
  p_test_id uuid,
  p_storage_path text,
  p_processing_token uuid,
  p_chunks jsonb,
  p_processing_error text default null
) returns void
language plpgsql
security invoker
set search_path = public, extensions
as $$
begin
  perform 1 from public.tests
    where id = p_test_id and processing_status = 'pending'
      and pdf_processing_token = p_processing_token
    for update;
  if not found then
    raise exception 'Test is missing or not pending';
  end if;

  delete from public.document_chunks where test_id = p_test_id;
  -- Do not catch errors: PostgreSQL rolls back the deletion if any row fails.
  insert into public.document_chunks (test_id, chunk_index, content, pdf_page, embedding)
    select p_test_id, c.chunk_index, c.content, c.pdf_page, c.embedding::vector
    from jsonb_to_recordset(p_chunks) as c(
      chunk_index integer, content text, pdf_page integer, embedding text
    );

  update public.tests set
    pdf_storage_path = p_storage_path,
    processing_status = 'ready',
    processing_error = p_processing_error,
    pdf_processing_token = null,
    pdf_processing_started_at = null
    where id = p_test_id;
end;
$$;
revoke all on function public.replace_test_pdf_chunks(uuid, text, uuid, jsonb, text)
  from public, anon, authenticated;
grant execute on function public.replace_test_pdf_chunks(uuid, text, uuid, jsonb, text)
  to service_role;

-- Explicit operator recovery, never an age-based lease expiry. The observed
-- generation (including NULL for legacy rows) must still match under row lock.
create function public.recover_test_pdf_processing(
  p_test_id uuid,
  p_expected_token uuid,
  p_expected_started_at timestamptz,
  p_operator_name text,
  p_reason text,
  p_stopped_confirmed boolean
) returns void
language plpgsql security invoker set search_path = public
as $$
begin
  if p_stopped_confirmed is distinct from true
    or nullif(btrim(p_operator_name), '') is null
    or nullif(btrim(p_reason), '') is null then
    raise exception 'Stopped-worker confirmation, operator and reason are required';
  end if;
  perform 1 from public.tests
    where id = p_test_id and processing_status = 'pending'
      and pdf_processing_token is not distinct from p_expected_token
      and pdf_processing_started_at is not distinct from p_expected_started_at
    for update;
  if not found then
    raise exception 'Pending generation changed; inspect again';
  end if;
  insert into public.pdf_processing_recoveries
    (test_id, processing_token, processing_started_at, operator_name, reason)
    values (p_test_id, p_expected_token, p_expected_started_at, p_operator_name, p_reason);
  update public.tests set processing_status = 'failed',
    processing_error = '停止したPDF取り込みを管理者が復旧しました。PDFを再アップロードしてください。',
    pdf_processing_token = null, pdf_processing_started_at = null
    where id = p_test_id;
end;
$$;
revoke all on function public.recover_test_pdf_processing(uuid, uuid, timestamptz, text, text, boolean)
  from public, anon, authenticated;
grant execute on function public.recover_test_pdf_processing(uuid, uuid, timestamptz, text, text, boolean)
  to service_role;
notify pgrst, 'reload schema';
commit;

-- ----- 042_pdf_object_gc.sql -----

begin;

-- Offline maintenance fence. No TTL: a crashed collector must be stopped and
-- explicitly released by the owner, never concurrently replaced.
create table if not exists public.pdf_gc_guard (
  id boolean primary key default true check (id),
  active_run uuid
);
insert into public.pdf_gc_guard(id) values (true) on conflict do nothing;
create table if not exists public.pdf_gc_runs (
  id uuid primary key,
  operator text not null,
  approval text not null,
  started_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz
);
create table if not exists public.pdf_gc_objects (
  storage_path text primary key,
  run_id uuid not null references public.pdf_gc_runs,
  last_modified timestamptz not null,
  etag text not null,
  status text not null check (status in ('reserved', 'deleted', 'failed')),
  updated_at timestamptz not null default clock_timestamp()
);
alter table public.pdf_gc_guard enable row level security;
alter table public.pdf_gc_runs enable row level security;
alter table public.pdf_gc_objects enable row level security;
revoke all on public.pdf_gc_guard, public.pdf_gc_runs, public.pdf_gc_objects from public, anon, authenticated, service_role;
grant select on public.pdf_gc_guard, public.pdf_gc_runs, public.pdf_gc_objects to service_role;

-- Every tests mutation acquires the same row lock as begin/reserve/end. This
-- also fences old app versions and service-role writes; RLS alone cannot do so.
create or replace function public.fence_pdf_gc_writes() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_run uuid;
begin
  select active_run into v_run from public.pdf_gc_guard where id for update;
  if not found then raise exception 'PDF GC guard missing'; end if;
  if v_run is not null then raise exception 'PDF GC maintenance active'; end if;
  if TG_OP <> 'DELETE' and exists (
    select 1 from public.pdf_gc_objects where storage_path in (
      btrim(new.pdf_storage_path), btrim(new.notebooklm_slide_pdf_storage_path),
      btrim(new.notebooklm_video_mp4_storage_path)
    )
  ) then raise exception 'PDF key retired by GC'; end if;
  if TG_OP = 'DELETE' then return old; end if;
  return new;
end; $$;
revoke all on function public.fence_pdf_gc_writes() from public, anon, authenticated, service_role;
drop trigger if exists fence_pdf_gc_writes on public.tests;
create trigger fence_pdf_gc_writes before insert or update or delete on public.tests
for each row execute function public.fence_pdf_gc_writes();

create or replace function public.begin_pdf_gc(p_run uuid, p_operator text, p_approval text)
returns void language plpgsql security definer set search_path = public as $$
declare v_run uuid;
begin
  if p_run is null or nullif(btrim(p_operator),'') is null or nullif(btrim(p_approval),'') is null then
    raise exception 'Run, operator and explicit owner approval required';
  end if;
  select active_run into v_run from public.pdf_gc_guard where id for update;
  if not found or v_run is not null then raise exception 'PDF GC guard unavailable'; end if;
  if exists (select 1 from public.tests where processing_status = 'pending' or pdf_processing_token is not null) then
    raise exception 'PDF ingestion still active; stop and drain writers first';
  end if;
  insert into public.pdf_gc_runs(id,operator,approval) values(p_run,p_operator,p_approval);
  update public.pdf_gc_guard set active_run = p_run where id;
end; $$;

-- Read-only preview is provisional: execute always rechecks under the fence.
create or replace function public.pdf_gc_reason(p_key text, p_modified timestamptz)
returns text language plpgsql security definer set search_path = public as $$
begin
  if p_key is null or p_key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.pdf$' then
    return 'outside-source-pdf-namespace';
  end if;
  if p_modified is null or p_modified > clock_timestamp() - interval '7 days' then return 'within-seven-day-grace'; end if;
  if exists (select 1 from public.tests where p_key in (
    btrim(pdf_storage_path), btrim(notebooklm_slide_pdf_storage_path), btrim(notebooklm_video_mp4_storage_path)
  )) then return 'referenced'; end if;
  if exists (select 1 from public.tests where processing_status = 'pending' or pdf_processing_token is not null) then
    return 'ingestion-active';
  end if;
  return 'unreferenced-source-pdf-older-than-seven-days';
end; $$;

create or replace function public.reserve_pdf_gc_object(p_run uuid, p_key text, p_modified timestamptz, p_etag text)
returns void language plpgsql security definer set search_path = public as $$
declare v_run uuid; v_reason text;
begin
  select active_run into v_run from public.pdf_gc_guard where id for update;
  if not found or v_run is distinct from p_run or p_run is null then raise exception 'PDF GC run mismatch'; end if;
  v_reason := public.pdf_gc_reason(p_key,p_modified);
  if v_reason <> 'unreferenced-source-pdf-older-than-seven-days' then raise exception 'PDF GC unsafe: %', v_reason; end if;
  if nullif(btrim(p_etag),'') is null then raise exception 'ETag required'; end if;
  insert into public.pdf_gc_objects(storage_path,run_id,last_modified,etag,status)
    values(p_key,p_run,p_modified,p_etag,'reserved')
    on conflict(storage_path) do update set run_id=excluded.run_id,
      last_modified=excluded.last_modified,etag=excluded.etag,status='reserved',updated_at=clock_timestamp();
end; $$;
create or replace function public.finish_pdf_gc_object(p_run uuid, p_key text, p_deleted boolean)
returns void language plpgsql security definer set search_path = public as $$
declare v_run uuid;
begin
  select active_run into v_run from public.pdf_gc_guard where id for update;
  if not found or v_run is distinct from p_run or p_run is null or p_deleted is null then raise exception 'PDF GC run mismatch'; end if;
  update public.pdf_gc_objects set status=case when p_deleted then 'deleted' else 'failed' end,
    updated_at=clock_timestamp() where storage_path=p_key and run_id=p_run;
  if not found then raise exception 'PDF GC reservation missing'; end if;
end; $$;
create or replace function public.end_pdf_gc(p_run uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_run uuid;
begin
  select active_run into v_run from public.pdf_gc_guard where id for update;
  if not found or v_run is distinct from p_run or p_run is null then raise exception 'PDF GC run mismatch'; end if;
  update public.pdf_gc_runs set finished_at=clock_timestamp() where id=p_run;
  update public.pdf_gc_guard set active_run=null where id;
end; $$;
revoke all on function public.begin_pdf_gc(uuid,text,text), public.pdf_gc_reason(text,timestamptz),
  public.reserve_pdf_gc_object(uuid,text,timestamptz,text), public.finish_pdf_gc_object(uuid,text,boolean),
  public.end_pdf_gc(uuid) from public, anon, authenticated;
grant execute on function public.begin_pdf_gc(uuid,text,text), public.pdf_gc_reason(text,timestamptz),
  public.reserve_pdf_gc_object(uuid,text,timestamptz,text), public.finish_pdf_gc_object(uuid,text,boolean),
  public.end_pdf_gc(uuid) to service_role;

notify pgrst, 'reload schema';
commit;

-- ----- 043_pdf_gc_shared_guard.sql -----

begin;

-- Shared row locks allow unrelated tests writes to overlap. GC begin still
-- takes FOR UPDATE, waits for all writers, then checks pending ingestion.
-- Keep the lock until transaction end; FOR KEY SHARE would not conflict
-- with active_run updates and is not sufficient.
create or replace function public.fence_pdf_gc_writes() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_run uuid;
begin
  select active_run into v_run from public.pdf_gc_guard where id for share;
  if not found then raise exception 'PDF GC guard missing'; end if;
  if v_run is not null then raise exception 'PDF GC maintenance active'; end if;
  if TG_OP <> 'DELETE' and exists (
    select 1 from public.pdf_gc_objects where storage_path in (
      btrim(new.pdf_storage_path), btrim(new.notebooklm_slide_pdf_storage_path),
      btrim(new.notebooklm_video_mp4_storage_path)
    )
  ) then raise exception 'PDF key retired by GC'; end if;
  if TG_OP = 'DELETE' then return old; end if;
  return new;
end; $$;

commit;

-- ----- 044_pdf_recovery_audit_acl.sql -----

-- Restrict existing audit objects even when Supabase default privileges granted
-- ALL to service_role at creation. BYPASSRLS does not bypass these object ACLs.
begin;
revoke all on table public.pdf_processing_recoveries
  from public, anon, authenticated, service_role;
grant select, insert on table public.pdf_processing_recoveries to service_role;

revoke all on sequence public.pdf_processing_recoveries_id_seq
  from public, anon, authenticated, service_role;
grant usage, select on sequence public.pdf_processing_recoveries_id_seq to service_role;
notify pgrst, 'reload schema';
commit;

-- ----- 045_quiz_attempt_integrity.sql -----

-- Validate statistics against the locked session snapshot; no existing data changes.
create or replace function public.submit_quiz_with_performance(
  p_session_id uuid,
  p_user_id uuid,
  p_answers jsonb,
  p_score_mc int,
  p_score_essay int,
  p_score_total int,
  p_feedback jsonb,
  p_attempts jsonb,
  p_grading_token uuid
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_test_id uuid;
  v_attempt jsonb;
  v_questions jsonb;
  v_question jsonb;
  v_parts text[];
  v_key text;
  v_index int := 0;
  -- ECMAScript String.trim whitespace, matching makeQuestionPerformanceKey.
  v_space text := chr(9)||chr(10)||chr(11)||chr(12)||chr(13)||chr(32)||chr(160)||chr(5760)
    ||chr(8192)||chr(8193)||chr(8194)||chr(8195)||chr(8196)||chr(8197)||chr(8198)
    ||chr(8199)||chr(8200)||chr(8201)||chr(8202)||chr(8232)||chr(8233)||chr(8239)
    ||chr(8287)||chr(12288)||chr(65279);
begin
  if p_answers is null or p_answers = 'null'::jsonb then
    raise exception 'answers must not be null';
  end if;

  -- 行ロックと未提出条件を同時に評価する。競合した提出は先行確定後に false となる。
  update public.quiz_sessions set
    grading_token = null,
    grading_expires_at = null,
    answers_json = p_answers,
    score_mc = p_score_mc,
    score_essay = p_score_essay,
    score_total = p_score_total,
    feedback_json = p_feedback
  where id = p_session_id and user_id = p_user_id and answers_json is null
    and grading_token = p_grading_token and grading_expires_at > clock_timestamp()
  returning test_id, questions_json into v_test_id, v_questions;
  if not found then
    return false;
  end if;

  if v_test_id is not null then
    if p_attempts is null or jsonb_typeof(p_attempts) <> 'array' then
      raise exception 'attempts must be an array';
    end if;
    if jsonb_typeof(v_questions) is distinct from 'array' then
      raise exception 'session questions must be an array';
    end if;
    if jsonb_array_length(p_attempts) <> jsonb_array_length(v_questions) then
      raise exception 'attempts must cover every session question';
    end if;
    -- Ordered occurrence matching preserves duplicate-key counts without permitting
    -- missing, extra, reordered or foreign-test/question statistics.
    for v_attempt in select value from jsonb_array_elements(p_attempts) loop
      v_question := v_questions->v_index;
      v_index := v_index + 1;
      v_parts := array[v_test_id::text, v_question->>'type', btrim(v_question->>'prompt', v_space)];
      if v_question->>'type' = 'multiple_choice' then
        v_parts := v_parts || array(select btrim(value, v_space)
          from jsonb_array_elements_text(v_question->'options'));
        v_parts := array_append(v_parts, v_question->>'correctIndex');
      elsif v_question->>'type' = 'essay' then
        v_parts := array_append(v_parts, btrim(coalesce(v_question->>'referenceAnswer', ''), v_space));
      else
        raise exception 'unsupported session question type';
      end if;
      v_key := left(encode(sha256(convert_to(array_to_string(v_parts, chr(30)), 'UTF8')), 'hex'), 48);
      if jsonb_typeof(v_attempt) is distinct from 'object'
        or (v_attempt->>'question_key') is distinct from v_key
        or (v_attempt->>'question_type') is distinct from (v_question->>'type')
        or jsonb_typeof(v_attempt->'correct') is distinct from 'boolean'
        or jsonb_typeof(v_attempt->'prompt_excerpt') is distinct from 'string' then
        raise exception 'attempt does not match session question';
      end if;
      perform public.record_question_attempt(
        p_user_id, v_test_id,
        v_attempt->>'question_key', v_attempt->>'prompt_excerpt',
        v_attempt->>'question_type', (v_attempt->>'correct')::boolean
      );
    end loop;
  end if;
  return true;
end;
$$;

revoke all on function public.submit_quiz_with_performance(uuid, uuid, jsonb, int, int, int, jsonb, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.submit_quiz_with_performance(uuid, uuid, jsonb, int, int, int, jsonb, jsonb, uuid) to service_role;
notify pgrst, 'reload schema';

-- ----- 046_paper_industry_options_25.sql -----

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
