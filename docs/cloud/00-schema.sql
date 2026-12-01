-- 云端文章库:建表 + 只读策略(在 Supabase SQL Editor 里执行一次)
create table if not exists public.cloud_articles (
  id          text primary key,
  title       text not null,
  summary     text not null,
  level       text not null,
  vocab       integer not null,
  topics      text[] not null default '{}',
  paragraphs  jsonb not null,
  credit      text,
  word_count  integer,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists cloud_articles_vocab_idx on public.cloud_articles (vocab);
create index if not exists cloud_articles_level_idx on public.cloud_articles (level);

alter table public.cloud_articles enable row level security;

-- 任何登录/匿名用户都能读;写只能通过控制台/服务端,客户端不能写
drop policy if exists "cloud_articles_read_all" on public.cloud_articles;
create policy "cloud_articles_read_all" on public.cloud_articles
  for select using (true);
