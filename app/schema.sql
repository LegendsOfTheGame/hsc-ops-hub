-- HSC Ops Hub v2.0 — Supabase Schema
-- Run this in: Supabase → SQL Editor → New query → Run

-- ── Enable UUID extension ─────────────────────────────────────────────────────
create extension if not exists "uuid-ossp";

-- ── graffiti_log ──────────────────────────────────────────────────────────────
create table if not exists graffiti_log (
  id              bigserial primary key,
  timestamp       text,
  location        text,
  gps             text,
  surface_type    text,
  graffiti_type   text,
  image_link      text,
  status          text default 'Pending',
  owner           text default 'Unknown',
  difficulty      text,
  reported_to_city_date text,
  date_cleaned    text,
  notes           text,
  converted_to_lead_id bigint,
  date_discovered text,
  owner_contacted boolean default false,
  city_submission_date text,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now()
);

-- ── incoming_reports ──────────────────────────────────────────────────────────
create table if not exists incoming_reports (
  id              bigserial primary key,
  date            text,
  location        text,
  description     text,
  image_url       text,
  source          text,
  status          text default 'pending',
  sync_timestamp  timestamptz default now(),
  source_id       text,
  created_at      timestamptz default now()
);

-- ── client_sites ──────────────────────────────────────────────────────────────
create table if not exists client_sites (
  id              bigserial primary key,
  name            text,
  address         text,
  contact_name    text,
  contact_phone   text,
  contact_email   text,
  status          text default 'Lead',
  priority        text default 'Medium',
  issue_summary   text,
  notes           text,
  next_action     text,
  quote_amount    numeric(10,2),
  lead_source     text,
  converted_to_lead_id bigint,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now()
);

-- ── site_contact_log ──────────────────────────────────────────────────────────
create table if not exists site_contact_log (
  id              bigserial primary key,
  site_id         bigint references client_sites(id) on delete cascade,
  date            text,
  method          text,
  contact_name    text,
  notes           text,
  follow_up_date  text,
  created_at      timestamptz default now()
);

-- ── site_visits ───────────────────────────────────────────────────────────────
create table if not exists site_visits (
  id              bigserial primary key,
  site_id         bigint references client_sites(id) on delete cascade,
  date            text,
  notes           text,
  cost_estimate   numeric(10,2),
  created_at      timestamptz default now()
);

-- ── site_visit_supplies ───────────────────────────────────────────────────────
create table if not exists site_visit_supplies (
  id              bigserial primary key,
  visit_id        bigint references site_visits(id) on delete cascade,
  item_name       text,
  quantity        numeric(10,3),
  unit_cost       numeric(10,2),
  created_at      timestamptz default now()
);

-- ── inventory_items ───────────────────────────────────────────────────────────
create table if not exists inventory_items (
  id              bigserial primary key,
  name            text not null,
  quantity        numeric(10,3) default 0,
  unit_cost       numeric(10,2) default 0,
  weighted_avg_cost numeric(10,4) default 0,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now()
);

-- ── inventory_log ─────────────────────────────────────────────────────────────
create table if not exists inventory_log (
  id              bigserial primary key,
  item_id         bigint references inventory_items(id) on delete cascade,
  date            text,
  qty_change      numeric(10,3),
  reason          text,
  cost_change     numeric(10,2),
  created_at      timestamptz default now(),
  purchased_at    date,
  cost_per_unit   numeric,
  item_name       text
);

-- ── shifts ────────────────────────────────────────────────────────────────────
create table if not exists shifts (
  id              bigserial primary key,
  date            text,
  hours           numeric(5,2),
  notes           text,
  location        text,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now()
);

-- ── weather_entries ───────────────────────────────────────────────────────────
create table if not exists weather_entries (
  id              bigserial primary key,
  date            text unique,
  temp            numeric(5,1),
  conditions      text,
  alert_state     text,
  created_at      timestamptz default now()
);

-- ── personal_expenses ─────────────────────────────────────────────────────────
create table if not exists personal_expenses (
  id              bigserial primary key,
  date            text,
  category        text,
  amount          numeric(10,2),
  notes           text,
  created_at      timestamptz default now()
);

-- ── graffiti_outreach ─────────────────────────────────────────────────────────
create table if not exists graffiti_outreach (
  id              bigserial primary key,
  date            text,
  method          text,
  contact_name    text,
  notes           text,
  quote_amount    numeric(10,2),
  quote_status    text,
  follow_up_date  text,
  converted_to_lead_id bigint,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now()
);

-- ── bia_jobs ──────────────────────────────────────────────────────────────────
create table if not exists bia_jobs (
  id              bigserial primary key,
  description     text,
  location        text,
  status          text default 'Open',
  due_date        text,
  notes           text,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now()
);

-- ── properties (83 Barton St properties) ─────────────────────────────────────
create table if not exists properties (
  id              bigserial primary key,
  address         text not null,
  name            text,
  side            text,
  block_segment   text,
  facade_material text,
  vandalism_state text default 'Clean',
  status          text default 'Active',
  notes           text,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now()
);

-- ── property_history ──────────────────────────────────────────────────────────
create table if not exists property_history (
  id              bigserial primary key,
  property_id     bigint references properties(id) on delete cascade,
  field_changed   text,
  old_value       text,
  new_value       text,
  changed_at      timestamptz default now(),
  note            text
);

-- ── field_logs (iPhone field logging: bag drops + graffiti spots) ─────────────
create table if not exists field_logs (
  id              bigserial primary key,
  type            text not null,  -- 'bag_drop' | 'bin_full' | 'graffiti' | 'supply_use'
  logged_at       timestamptz not null,
  date            text,
  location        text,
  property_id     bigint references properties(id) on delete set null,
  property_name   text,
  surface_type    text,
  severity        text,
  bag_color       text,   -- 'Orange' | 'Yellow' | 'Clear' (bag_drop only); orange-equivalent factor derived at read time (see bagFactor in pages/field.js)
  bag_weight_kg   numeric(6,2),  -- bag_drop: luggage-scale weight, always stored in kg
  bag_minutes     numeric(6,1),  -- bag_drop: minutes spent filling this bag
  item_counts     jsonb,         -- bag_drop: item tally, e.g. {"coffee_cups":3,"food_packaging":2,"clothing":1,"brands":{"coffee_cups":{"Tim Hortons":2,"Other":1},...}}
  fill_level      text,          -- bin_full: 'Full' | 'Overflowing'
  container_type  text,          -- bin_full: 'City litter bin' | 'Recycling bin' | 'Business bin' | 'Other'
  image_url       text,          -- bag_drop: required photo of the full bag; graffiti: optional photo
  notes           text,
  status          text default 'Pending',
  created_at      timestamptz default now()
);

-- ── events ────────────────────────────────────────────────────────────────────
create table if not exists events (
  id              bigserial primary key,
  date            text not null,
  title           text not null,
  description     text,
  event_type      text,
  created_at      timestamptz default now()
);

-- ─────────────────────────────────────────────────────────────────────────────
-- Row Level Security — only authenticated users can access any data
-- ─────────────────────────────────────────────────────────────────────────────

alter table graffiti_log       enable row level security;
alter table incoming_reports   enable row level security;
alter table client_sites       enable row level security;
alter table site_contact_log   enable row level security;
alter table site_visits        enable row level security;
alter table site_visit_supplies enable row level security;
alter table inventory_items    enable row level security;
alter table inventory_log      enable row level security;
alter table shifts             enable row level security;
alter table weather_entries    enable row level security;
alter table personal_expenses  enable row level security;
alter table graffiti_outreach  enable row level security;
alter table bia_jobs           enable row level security;
alter table properties         enable row level security;
alter table property_history   enable row level security;
alter table field_logs         enable row level security;
alter table events             enable row level security;

-- Single policy per table: authenticated users get full access
do $$
declare
  t text;
begin
  foreach t in array array[
    'graffiti_log','incoming_reports','client_sites','site_contact_log',
    'site_visits','site_visit_supplies','inventory_items','inventory_log',
    'shifts','weather_entries','personal_expenses','graffiti_outreach',
    'bia_jobs','properties','property_history','field_logs','events'
  ]
  loop
    execute format(
      'create policy "Authenticated users only" on %I
       for all to authenticated
       using (true) with check (true);', t
    );
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 2026-10 — BIA waste tracking (bag weight, time per bag, item
-- tally incl. clothing, full bins). Safe to re-run on an existing database.
-- ─────────────────────────────────────────────────────────────────────────────

alter table field_logs add column if not exists bag_weight_kg  numeric(6,2);
alter table field_logs add column if not exists bag_minutes    numeric(6,1);
alter table field_logs add column if not exists item_counts    jsonb;
alter table field_logs add column if not exists fill_level     text;
alter table field_logs add column if not exists container_type text;
alter table field_logs add column if not exists image_url      text;  -- bag photo (required) / graffiti photo

-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 2026-10 — Street Survey page (pages/survey.js). One row per address
-- per survey round. Safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

create table if not exists street_survey (
  id              bigserial primary key,
  round           text not null,          -- e.g. '2026-10'
  address_key     text not null,          -- '340 Barton St E', '200B Sanford Ave N'
  civic           integer not null,
  unit            text,                   -- single letter, null when none
  street          text not null,          -- 'Barton St E' or a cross street, Ferguson → Sherman
  category        text,                   -- Business | Vacant storefront | Business + homes | Residential | Non-profit | Church | City-owned | Vacant lot / parking | Other | Outside BIA
  business_name   text,                   -- name on the sign
  contact_phone   text,                   -- phone posted at the property
  contact_email   text,                   -- e.g. property manager
  notes           text,
  lat             double precision,       -- GPS at the door when saved (for OSM updates)
  lng             double precision,
  gps_acc         integer,                -- metres; ≤15 counts as a good map point
  logged_at       timestamptz,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now(),
  unique (round, address_key)
);

alter table street_survey add column if not exists business_name text;
alter table street_survey add column if not exists contact_phone text;
alter table street_survey add column if not exists contact_email text;
alter table street_survey add column if not exists notes         text;
alter table street_survey add column if not exists lat           double precision;
alter table street_survey add column if not exists lng           double precision;

-- Map points with no address (Street Survey page, "Map a point"): bins and
-- HSR stops, for the HSC map and OpenStreetMap updates.
create table if not exists street_points (
  id              bigserial primary key,
  round           text not null,          -- e.g. '2026-10'
  kind            text not null,          -- City litter bin | Business bin | HSR stop
  business        text,                   -- Business bin: whose bin
  stop_ref        text,                   -- HSR stop: number on the stop sign
  shelter         boolean,                -- HSR stop
  bench           boolean,                -- HSR stop
  notes           text,
  lat             double precision not null,
  lng             double precision not null,
  gps_acc         integer,
  logged_at       timestamptz,
  created_at      timestamptz default now()
);

-- Migration 2026-10-18 — after the first survey walk (v2.21.0). Safe to re-run.
alter table street_survey add column if not exists outside_bia boolean default false; -- replaces the 'Outside BIA' type
alter table street_survey add column if not exists half        boolean default false; -- 695½
alter table street_survey add column if not exists website     text;
alter table street_points add column if not exists bin_type    text;                  -- Business bin: Trash | Cardboard
alter table street_points add column if not exists no_stop_number boolean;            -- HSR stop with no number on the sign
-- Migration 2026-12-15 (v2.36.0): bin names and who takes a full-bin report.
alter table street_points add column if not exists name      text;                    -- "Street / Business", e.g. Emerald / Eldercamp
alter table street_points add column if not exists report_to text check (report_to in ('311', 'HSR')); -- City bin: 311 | bus stop bin: HSR 905-528-4200
-- kind now also takes: Canada Post mailbox | Sharps box

alter table street_points enable row level security;
do $$ begin
  create policy "Authenticated users only" on street_points
    for all to authenticated using (true) with check (true);
exception when duplicate_object then null; end $$;

alter table street_survey enable row level security;
do $$ begin
  create policy "Authenticated users only" on street_survey
    for all to authenticated using (true) with check (true);
exception when duplicate_object then null; end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Branded Post library ("live on location" shots). Safe to re-run.
-- image_url: finished branded JPG in the public R2 bucket (posts/).
-- originals: raw phone photos in the PRIVATE hsc-originals bucket, EXIF intact,
--   read back only through hsc-post-upload GET /original/<key>. One object per
--   slot: { slot, key, size, type, width, height,
--           exif_lat, exif_lng, exif_taken,          -- from the photo itself
--           device_lat, device_lng, device_acc, device_at }  -- phone GPS when the
--                                                    -- photo had none (in-page camera)
-- ─────────────────────────────────────────────────────────────────────────────

create table if not exists branded_posts (
  id              bigserial primary key,
  layout          text not null,          -- beforeafter | single | text | full
  tag             text,                   -- header tag, top right
  headline        text,
  subline         text,
  caption_title   text,
  caption_line    text,
  body            text,                   -- text card
  label           text,                   -- full photo + label
  image_url       text not null,
  image_key       text not null,
  short_url       text,                   -- Linkly link to image_url, made on upload
  originals       jsonb not null default '[]'::jsonb,
  created_by      uuid default auth.uid(),
  created_at      timestamptz default now()
);

alter table branded_posts add column if not exists short_url text;

-- Migration 2026-11-03 — Alectra graffiti reports (v2.24.0). Applied by Haven's
-- approval as field_logs_alectra_reports. Safe to re-run.
alter table field_logs add column if not exists owner        text;        -- graffiti: same values as graffiti_log.owner
alter table field_logs add column if not exists asset_number text;        -- Alectra pole / transformer number, e.g. P12229
alter table field_logs add column if not exists image_urls   jsonb;       -- graffiti: up to 4 photo URLs (image_url = the first)
alter table field_logs add column if not exists reported_at  timestamptz; -- when it was emailed to Alectra

-- Migration 2026-11-03 — keep both GPS sources on field graffiti (v2.24.1).
-- Applied by Haven's approval as field_logs_both_locations. location stays the
-- one used (photo GPS when there is one).
alter table field_logs add column if not exists device_location text;  -- phone fix, '43.26139, -79.85502 (±9 m)'
alter table field_logs add column if not exists photo_location  jsonb; -- per photo, same order as image_urls: { lat, lng, taken } or null

-- Migration 2026-12-10 — several after photos per removal (v2.35.0). Applied by
-- Haven's approval as graffiti_removals_after_photos. after_photo stays the
-- first one, because the daily_post_facts view reads it.
alter table if exists graffiti_removals add column if not exists after_photos jsonb; -- up to 4 photo URLs, in the order picked

alter table branded_posts enable row level security;
do $$ begin
  create policy "Authenticated users only" on branded_posts
    for all to authenticated using (true) with check (true);
exception when duplicate_object then null; end $$;

-- ── data_checks view (v2.38.0, applied 15 Dec 2026 as migration data_checks_view) ──
-- Records from 15 Dec 2026 on that need a fix, shown on the admin Home page.
-- Full SQL: change8_data_checks.sql. Admin only; security_invoker.
create or replace view public.data_checks with (security_invoker = true) as
with s as (select '2026-12-15'::date as d)
select * from (
  select 'no_bin' as check_key, 'field_logs' as source, f.id as record_id, f.date::date as on_date, f.type as detail
    from public.field_logs f, s
   where f.type in ('bag_drop', 'bin_full') and f.date::date >= s.d
     and f.drop_point_id is null and coalesce(f.drop_spot, '') = ''
  union all
  select 'typed_spot', 'field_logs', f.id, f.date::date, f.drop_spot
    from public.field_logs f, s
   where f.type = 'bag_drop' and f.date::date >= s.d
     and f.drop_point_id is null and coalesce(f.drop_spot, '') not in ('', 'Home bin')
  union all
  select 'estimate_no_pile', 'field_logs', f.id, f.date::date, null
    from public.field_logs f, s
   where f.type = 'bag_drop' and f.date::date >= s.d
     and (f.item_counts ->> 'estimate') = 'true'
     and coalesce(jsonb_array_length(case when jsonb_typeof(f.image_urls) = 'array' then f.image_urls end), 0) < 2
  union all
  select 'removal_no_spot', 'graffiti_removals', r.id, r.date_cleaned, r.property
    from public.graffiti_removals r, s
   where r.date_cleaned >= s.d and r.graffiti_id is null
  union all
  select 'graffiti_pending_14d', 'graffiti_log', g.id, (g.created_at at time zone 'America/Toronto')::date, g.location
    from public.graffiti_log g, s
   where g.status = 'Pending'
     and (g.created_at at time zone 'America/Toronto')::date >= s.d
     and (g.created_at at time zone 'America/Toronto')::date < current_date - 14
) x
where (auth.jwt() -> 'app_metadata' ->> 'role') = 'admin';

revoke all on public.data_checks from anon, authenticated;
grant select on public.data_checks to authenticated;
