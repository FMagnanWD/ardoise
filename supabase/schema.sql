-- Ardoise : une table unique, une ligne par enregistrement (produit, client, saisie, règlement, caisse).
-- À exécuter une fois dans Supabase → SQL Editor.

create table if not exists public.ardoise_records (
  id text primary key,
  kind text not null check (kind in ('products', 'clients', 'entries', 'payments', 'services',
    'asso_wallets', 'asso_moves', 'asso_products', 'asso_settings')),
  data jsonb,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade
);

create index if not exists ardoise_records_updated_at on public.ardoise_records (updated_at);

-- L'horodatage vient du serveur : c'est lui qui sert de curseur de synchronisation.
create or replace function public.ardoise_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists ardoise_touch on public.ardoise_records;
create trigger ardoise_touch before insert or update on public.ardoise_records
  for each row execute function public.ardoise_touch();

-- Chaque compte ne voit et ne modifie que ses propres lignes.
alter table public.ardoise_records enable row level security;

drop policy if exists ardoise_owner on public.ardoise_records;
create policy ardoise_owner on public.ardoise_records for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

grant select, insert, update on public.ardoise_records to authenticated;
