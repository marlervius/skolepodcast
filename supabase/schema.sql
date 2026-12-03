-- Lytterom: PostgreSQL-skjema for Supabase.
-- Lim inn hele filen i Supabase → SQL Editor og trykk Run. Kan kjøres flere ganger.
--
-- Appen snakker med databasen bare fra serveren, med service role-nøkkelen, og sjekker
-- selv hvem som er logget inn. Row Level Security er derfor slått på uten regler:
-- da kan ingen lese eller endre noe med den offentlige anon-nøkkelen.

create table if not exists public.teachers (
  id text primary key,
  name text not null,
  email text not null unique,
  password_hash text not null,
  token_version int not null default 1,
  created_at timestamptz not null default now()
);

alter table public.teachers add column if not exists token_version int not null default 1;

create table if not exists public.courses (
  id text primary key,
  teacher_id text not null references public.teachers(id) on delete cascade,
  title text not null,
  subject text not null default '',
  class_label text not null default '',
  description text not null default '',
  code text not null unique,
  accent_color text not null default '#C0563B',
  notebook_url text not null default '',
  allow_live_voice boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.topics (
  id text primary key,
  course_id text not null references public.courses(id) on delete cascade,
  title text not null,
  description text not null default '',
  notebook_url text not null default '',
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

alter table public.courses add column if not exists notebook_url text not null default '';
alter table public.courses add column if not exists allow_live_voice boolean not null default true;
alter table public.topics add column if not exists notebook_url text not null default '';

create table if not exists public.episodes (
  id text primary key,
  topic_id text not null references public.topics(id) on delete cascade,
  course_id text not null references public.courses(id) on delete cascade,
  title text not null,
  description text not null default '',
  study_notes text not null default '',
  transcript jsonb not null default '[]'::jsonb,
  source_context text not null default '',
  media_type text not null check (media_type in ('audio', 'video', 'embed')),
  media_url text not null default '',
  embed_url text not null default '',
  duration_seconds int not null default 0,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

alter table public.episodes add column if not exists transcript jsonb not null default '[]'::jsonb;
alter table public.episodes add column if not exists source_context text not null default '';

-- Cachede språk- og nivåtilpasninger per episode (genereres on-demand første gang en elev ber om varianten).
create table if not exists public.episode_variants (
  id text primary key,
  episode_id text not null references public.episodes(id) on delete cascade,
  variant_key text not null,
  language text not null default 'nb',
  mode text not null default 'standard',
  title text not null default '',
  description text not null default '',
  study_notes text not null default '',
  transcript jsonb not null default '[]'::jsonb,
  audio_url text not null default '',
  created_at timestamptz not null default now(),
  unique (episode_id, variant_key)
);

alter table public.episode_variants add column if not exists audio_url text not null default '';

-- Anonym klasseromsinnsikt (lyttetall, fullføringer, tilbakespolings-heatmap og anonyme spørsmålstidspunkter).
-- Lagrer ALDRI elev-ID, IP-adresse, cookies eller personopplysninger.
create table if not exists public.episode_events (
  id bigint generated always as identity primary key,
  course_id text not null references public.courses(id) on delete cascade,
  episode_id text not null references public.episodes(id) on delete cascade,
  event_type text not null check (event_type in ('play', 'complete', 'rewind', 'question')),
  bucket_sec int not null default 0 check (bucket_sec >= 0 and bucket_sec <= 86400),
  created_at timestamptz not null default now()
);

-- Persistent rate-limiting på tvers av serverless-instanser på Vercel.
create table if not exists public.rate_limits (
  key text primary key,
  count int not null default 1,
  reset_at timestamptz not null
);

create index if not exists idx_courses_teacher on public.courses(teacher_id);
create index if not exists idx_topics_course on public.topics(course_id, sort_order);
create index if not exists idx_episodes_topic on public.episodes(topic_id, sort_order);
create index if not exists idx_episodes_course on public.episodes(course_id);
create index if not exists idx_episode_events_course_episode on public.episode_events(course_id, episode_id);
create index if not exists idx_episode_events_created on public.episode_events(created_at);
create index if not exists idx_rate_limits_reset on public.rate_limits(reset_at);

alter table public.teachers enable row level security;
alter table public.courses enable row level security;
alter table public.topics enable row level security;
alter table public.episodes enable row level security;
alter table public.episode_variants enable row level security;
alter table public.episode_events enable row level security;
alter table public.rate_limits enable row level security;

-- Atomisk rate-limit-sjekk (kalles fra serveren med service role-nøkkelen).
create or replace function public.check_rate_limit(p_key text, p_max int, p_window_ms int)
returns table (allowed boolean, retry_after_ms int)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_count int;
  v_reset timestamptz;
begin
  insert into public.rate_limits (key, count, reset_at)
  values (p_key, 1, v_now + (p_window_ms || ' milliseconds')::interval)
  on conflict (key) do update
    set count = case
          when public.rate_limits.reset_at <= v_now then 1
          else public.rate_limits.count + 1
        end,
        reset_at = case
          when public.rate_limits.reset_at <= v_now then v_now + (p_window_ms || ' milliseconds')::interval
          else public.rate_limits.reset_at
        end
  returning public.rate_limits.count, public.rate_limits.reset_at
  into v_count, v_reset;

  if v_count > p_max then
    allowed := false;
    retry_after_ms := greatest(1000, floor(extract(epoch from (v_reset - v_now)) * 1000)::int);
  else
    allowed := true;
    retry_after_ms := 0;
  end if;
  return next;
end;
$$;

revoke all on function public.check_rate_limit(text, int, int) from public, anon, authenticated;

-- Fagrom med lærerens navn og antall kapitler og episoder. Viser ikke lærerens e-post.
-- security_invoker gjør at visningen følger tabellenes tilgangsregler.
create or replace view public.course_summaries with (security_invoker = true) as
select c.id, c.teacher_id, t.name as teacher_name, c.title, c.subject, c.class_label, c.description,
       c.code, c.accent_color, c.created_at,
       (select count(*) from public.episodes e where e.course_id = c.id)::int as episode_count,
       (select count(*) from public.topics tp where tp.course_id = c.id)::int as topic_count,
       c.notebook_url,
       c.allow_live_voice
from public.courses c join public.teachers t on t.id = c.teacher_id;

-- Lyd og video. Bucketen er offentlig for lesing, så elevene kan strømme filene.
-- Opplasting skjer bare med tidsbegrensede lenker fra serveren. Maks 50 MB per fil (gratisplanen).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('episode-media', 'episode-media', true, 52428800,
        array['audio/mpeg','audio/mp4','audio/wav','audio/ogg','audio/aac','audio/flac',
              'video/mp4','video/webm','video/quicktime'])
on conflict (id) do update set public = excluded.public,
  file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
