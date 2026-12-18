-- ちゃのまの部屋の保存先（Supabase の Postgres）。Supabase の SQL Editor に貼って、1回だけ実行する。
-- 何回実行しても壊れないように書いてある（すでにあるものは作り直さない）。
-- 表には、サーバーだけが秘密の鍵（sb_secret_...）で読み書きする。ブラウザ用の公開鍵（publishable / anon）からは読めないようにする。

create table if not exists public.rooms (
  code text primary key,
  meta jsonb not null
);

create table if not exists public.programs (
  code text not null,
  date text not null,
  data jsonb not null,
  primary key (code, date)
);

create table if not exists public.moves (
  old text primary key,
  code text not null,
  at bigint not null
);
create index if not exists moves_code on public.moves (code);

-- 行の読み書きの決まり（RLS）を有効にして、決まりは1つも作らない = 公開鍵では1行も読み書きできない。
-- 秘密の鍵（service_role の権限）は RLS を通らずに読み書きできる。
alter table public.rooms enable row level security;
alter table public.programs enable row level security;
alter table public.moves enable row level security;
revoke all on table public.rooms, public.programs, public.moves from anon, authenticated;
grant select, insert, update, delete on table public.rooms, public.programs, public.moves to service_role;

-- 部屋を消す（番組と、この部屋への移り先もまとめて）。1回の取引なので、途中で止まっても半分だけ消えることはない
create or replace function public.chanoma_delete_room(p_code text)
returns void
language sql
security invoker
set search_path = ''
as $$
  delete from public.programs where code = p_code;
  delete from public.rooms where code = p_code;
  delete from public.moves where code = p_code;
$$;

-- 部屋のコードを作り直す。番組も新しいコードへ移し、古いコードから新しいコードへの移り先を残す
create or replace function public.chanoma_rename_room(p_old text, p_new text, p_at bigint)
returns void
language sql
security invoker
set search_path = ''
as $$
  update public.rooms set code = p_new where code = p_old;
  update public.programs set code = p_new where code = p_old;
  update public.moves set code = p_new where code = p_old;
  insert into public.moves (old, code, at) values (p_old, p_new, p_at)
    on conflict (old) do update set code = excluded.code, at = excluded.at;
$$;

revoke all on function public.chanoma_delete_room(text) from public, anon, authenticated;
revoke all on function public.chanoma_rename_room(text, text, bigint) from public, anon, authenticated;
grant execute on function public.chanoma_delete_room(text) to service_role;
grant execute on function public.chanoma_rename_room(text, text, bigint) to service_role;
