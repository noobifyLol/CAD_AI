-- Usage counts for CAD AI: visits, parts made (signed in or not), failed attempts, copies and
-- "Add to this Part Studio" clicks, on the website and in the Onshape panel.
-- No prompts, IP addresses or account details are stored: "visitor" is a one-way hash that
-- changes every day, so it only tells how many different visitors came that day.
-- Run this once in Supabase: SQL Editor -> New query -> paste -> Run.

create table if not exists public.usage_events (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  kind text not null check (kind in ('visit', 'generate', 'generate_failed', 'copy', 'add_to_onshape')),
  page text not null check (page in ('site', 'onshape')),
  signed_in boolean not null default false,
  visitor text
);
create index if not exists usage_events_created_at_idx on public.usage_events (created_at);

-- The server may add rows; nobody can read single rows through the API.
alter table public.usage_events enable row level security;
drop policy if exists usage_events_insert on public.usage_events;
create policy usage_events_insert on public.usage_events for insert to anon, authenticated with check (true);

-- Totals only, by day, page, kind and signed-in or not.
create or replace function public.usage_summary(days integer default 30)
returns table (day date, page text, kind text, signed_in boolean, events bigint, visitors bigint)
language sql
security definer
set search_path = public
as $$
  select (created_at at time zone 'utc')::date, page, kind, signed_in, count(*), count(distinct visitor)
  from usage_events
  where created_at >= now() - make_interval(days => greatest(1, least(days, 366)))
  group by 1, 2, 3, 4
  order by 1 desc;
$$;

-- Different visitors over the whole period (a visitor's hash changes daily, so this counts
-- visitor-days; it is the sum a person would expect from "visitors per day").
create or replace function public.usage_visitor_days(days integer default 30)
returns bigint
language sql
security definer
set search_path = public
as $$
  select count(distinct (visitor, (created_at at time zone 'utc')::date))
  from usage_events
  where visitor is not null and created_at >= now() - make_interval(days => greatest(1, least(days, 366)));
$$;

grant execute on function public.usage_summary(integer) to anon, authenticated;
grant execute on function public.usage_visitor_days(integer) to anon, authenticated;
