-- Corrections partagées par les utilisateurs de GenreScope (avec leur accord).
-- À exécuter une fois dans Supabase : SQL Editor → New query → coller → Run.
--
-- Sécurité : l'appli publique utilise la clé « anon » (publique par nature). Elle peut seulement
-- AJOUTER des lignes, jamais les lire, les modifier ni les supprimer. Pour lire les données
-- (entraînement), utilise le tableau de bord ou la clé « service_role », qui ne doit jamais
-- se retrouver dans l'appli.
--
-- Une correction modifiée par l'utilisateur est renvoyée avec le même correction_id :
-- chaque version est une nouvelle ligne, on garde la plus récente (vue latest_corrections).

create table if not exists public.corrections (
  row_id          bigint generated always as identity primary key,
  correction_id   uuid        not null,
  received_at     timestamptz not null default now(),
  created_at      timestamptz not null,               -- moment de la correction sur l'appareil
  payload_version smallint    not null,
  consent_version smallint    not null,
  model           text        not null,
  tags            text[]      not null,
  predicted       jsonb       not null,               -- top 5 du modèle : [{ style, genre, score }]
  seconds         integer     not null,
  embedding_q     text,                               -- 1280 octets signés en base64
  embedding_scale real,                               -- valeur = octet × scale

  -- Garde-fous : la clé anon étant publique, on borne ce qu'on peut insérer.
  constraint tags_count     check (cardinality(tags) between 1 and 5),
  constraint tags_length    check (length(array_to_string(tags, '')) <= 5 * 40),
  constraint model_length   check (length(model) <= 40),
  constraint predicted_size check (jsonb_typeof(predicted) = 'array' and jsonb_array_length(predicted) <= 10
                                   and length(predicted::text) <= 2000),
  constraint seconds_range  check (seconds between 0 and 86400),
  constraint embedding_size check (embedding_q is null or length(embedding_q) <= 2000),
  constraint created_range  check (created_at between '2026-01-01' and now() + interval '1 day')
);

create index if not exists corrections_correction_id on public.corrections (correction_id, received_at desc);

alter table public.corrections enable row level security;

-- Ajout seul pour l'appli ; aucune politique select/update/delete : refusés par défaut.
drop policy if exists "app can insert" on public.corrections;
create policy "app can insert" on public.corrections
  for insert to anon with check (true);

revoke all on public.corrections from anon, authenticated;
grant insert on public.corrections to anon;

-- Dernière version de chaque correction (pour l'entraînement ; non accessible à la clé anon).
create or replace view public.latest_corrections
  with (security_invoker = true) as
  select distinct on (correction_id) *
  from public.corrections
  order by correction_id, received_at desc;

revoke all on public.latest_corrections from anon, authenticated;
