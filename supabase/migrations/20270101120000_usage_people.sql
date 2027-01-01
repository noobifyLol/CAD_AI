-- Usage counts people can trust: unique people instead of page loads, my own use and bots left out.
-- Run this once in Supabase after 20261231120000_usage_events.sql:
-- SQL Editor -> New query -> paste -> Run.
--
-- New columns (all one-way hashes made on the server with a secret, so nothing here leads back
-- to a person):
--   person   a random id the browser keeps, so a reload or a visit the next day is the same person
--   network  the visitor's network (the IP address with its last part dropped), as a cross-check
--   account  the signed-in account, so accounts can be counted
--   excluded why a row is not counted: 'owner' (the site owner's browser), 'bot', 'no_browser'
--            (a call that did not come from the site or the Onshape panel)

alter table public.usage_events add column if not exists person text;
alter table public.usage_events add column if not exists network text;
alter table public.usage_events add column if not exists account text;
alter table public.usage_events add column if not exists excluded text;
alter table public.usage_events drop constraint if exists usage_events_excluded_check;
alter table public.usage_events add constraint usage_events_excluded_check
  check (excluded is null or excluded in ('owner', 'bot', 'no_browser'));
create index if not exists usage_events_person_idx on public.usage_events (person);

-- Totals for the stats page. A row counts when it came from a real browser, was not marked as
-- the owner's, and its network was never used by the owner in the period (my home network is
-- left out entirely, so anyone else there is not counted either: when in doubt, leave it out).
create or replace function public.usage_people(days integer default 30)
returns json
language sql
security definer
set search_path = public
as $$
  with recent as (
    select *, (created_at at time zone 'utc')::date as day
    from usage_events
    where created_at >= now() - make_interval(days => greatest(1, least(days, 366)))
      and (person is not null or excluded is not null) -- rows from before this migration have neither
  ),
  owner_nets as (
    select distinct network from recent where excluded = 'owner' and network is not null
  ),
  counted as (
    select r.* from recent r
    where r.excluded is null and r.person is not null
      and not exists (select 1 from owner_nets o where o.network = r.network)
  ),
  per_day as (
    select day,
      count(distinct person) as people,
      count(distinct person) filter (where kind = 'generate') as people_made_part,
      count(*) filter (where kind = 'generate') as parts,
      count(*) filter (where kind = 'generate' and page = 'onshape') as parts_from_panel,
      count(*) filter (where kind = 'generate_failed') as failed,
      count(*) filter (where kind = 'copy') as copies,
      count(*) filter (where kind = 'add_to_onshape') as added
    from counted group by day
  )
  select json_build_object(
    'first_day', (select min(day) from recent),
    'people', (select count(distinct person) from counted),
    'networks', (select count(distinct network) from counted),
    'people_made_part', (select count(distinct person) from counted where kind = 'generate'),
    'returning_people', (select count(*) from (select person from counted group by person having count(distinct day) >= 2) x),
    'people_days', (select count(distinct (person, day)) from counted),
    'accounts', (select count(distinct account) from counted where account is not null),
    'accounts_made_part', (select count(distinct account) from counted where account is not null and kind = 'generate'),
    'parts_made', (select count(*) from counted where kind = 'generate'),
    'parts_from_panel', (select count(*) from counted where kind = 'generate' and page = 'onshape'),
    'failed', (select count(*) from counted where kind = 'generate_failed'),
    'copies', (select count(*) from counted where kind = 'copy'),
    'added_to_onshape', (select count(*) from counted where kind = 'add_to_onshape'),
    'excluded_owner', (select count(*) from recent r where r.excluded = 'owner'
      or (r.excluded is null and exists (select 1 from owner_nets o where o.network = r.network))),
    'excluded_bots', (select count(*) from recent where excluded in ('bot', 'no_browser')),
    'by_day', coalesce((select json_agg(p order by p.day desc) from per_day p), '[]'::json)
  );
$$;

grant execute on function public.usage_people(integer) to anon, authenticated;
