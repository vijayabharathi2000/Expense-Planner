-- Run once in Supabase: SQL Editor -> New query -> paste -> Run.
-- Every table is per-user (Row Level Security), uses soft deletes (deleted_at) so other devices
-- learn about deletions, and gets updated_at from the SERVER clock (trigger) so device clocks don't matter.

create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

create table if not exists public.chit_funds (
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id          text not null,
  name        text not null,
  start_month text not null,                 -- 'YYYY-MM'
  amounts     jsonb not null default '[]',   -- installment per month, in order
  stop_month  text not null default '',
  position    int  not null default 0,       -- drag-to-reorder order
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  primary key (user_id, id)
);

create table if not exists public.fixed_spends (
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id          text not null,
  name        text not null,
  start_month text not null default '',
  end_month   text not null default '',
  history     jsonb not null default '[]',   -- [{from:'YYYY-MM', amount:n}, ...]
  position    int  not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  primary key (user_id, id)
);

create table if not exists public.salary_history (
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  from_month text not null,                  -- '0000-01' = since the beginning
  amount     numeric not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (user_id, from_month)
);

-- the "Add spending" entries of the monthly view (daily tracking + categories will extend this table later)
create table if not exists public.expenses (
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id          text not null,
  month       text not null,                 -- 'YYYY-MM'
  description text not null default '',
  amount      numeric not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz,
  primary key (user_id, id)
);

create index if not exists expenses_user_month on public.expenses (user_id, month);

do $$
declare t text;
begin
  foreach t in array array['chit_funds', 'fixed_spends', 'salary_history', 'expenses'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "own rows" on public.%I', t);
    execute format('create policy "own rows" on public.%I for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid())', t);
    execute format('drop trigger if exists touch on public.%I', t);
    execute format('create trigger touch before insert or update on public.%I for each row execute function public.touch_updated_at()', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;

-- live updates between devices (safe to re-run: ignores tables already added)
do $$
declare t text;
begin
  foreach t in array array['chit_funds', 'fixed_spends', 'salary_history', 'expenses'] loop
    begin
      execute format('alter publication supabase_realtime add table public.%I', t);
    exception when duplicate_object then null;
    end;
  end loop;
end $$;
