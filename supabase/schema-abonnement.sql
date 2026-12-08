-- Inscription et abonnement. À exécuter une fois dans Supabase → SQL Editor, après schema.sql.
--
-- Une ligne par compte dans ardoise_access : jusqu'à quand il peut enregistrer (paid_until), ou
-- « offert » sans limite. Seul le serveur l'écrit (ce trigger à l'inscription, puis la fonction qui
-- reçoit les paiements Stripe) : la personne connectée peut la lire, jamais la modifier.
--
-- Sans accès, on ne bloque que l'écriture : les données restent lisibles et téléchargeables, et la
-- page « Ma carte » des participants (asso_card) reste ouverte.

create table if not exists public.ardoise_access (
  user_id uuid primary key references auth.users on delete cascade,
  plan text not null check (plan in ('essai', 'abonnement', 'pass', 'offert')),
  paid_until timestamptz,
  stripe_customer text,
  updated_at timestamptz not null default now()
);

alter table public.ardoise_access enable row level security;
drop policy if exists ardoise_access_read on public.ardoise_access;
create policy ardoise_access_read on public.ardoise_access for select to authenticated using (user_id = auth.uid());
grant select on public.ardoise_access to authenticated;

-- Comptes existants (créés à la main avant l'inscription en ligne) : offerts.
insert into public.ardoise_access (user_id, plan)
select id, 'offert' from auth.users
on conflict (user_id) do nothing;

-- 3 jours de grâce après la fin : une soirée vendue hors ligne juste avant l'échéance se synchronise
-- encore le lendemain. L'app, elle, arrête d'enregistrer dès l'échéance connue.
create or replace function public.ardoise_can_write() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from ardoise_access
    where user_id = auth.uid() and (plan = 'offert' or paid_until + interval '3 days' > now())
  );
$$;
revoke execute on function public.ardoise_can_write() from public;
grant execute on function public.ardoise_can_write() to authenticated;

-- Lecture toujours permise ; écriture seulement avec un accès valide.
drop policy if exists ardoise_owner on public.ardoise_records;
drop policy if exists ardoise_read on public.ardoise_records;
drop policy if exists ardoise_insert on public.ardoise_records;
drop policy if exists ardoise_update on public.ardoise_records;
create policy ardoise_read on public.ardoise_records for select to authenticated
  using (user_id = auth.uid());
create policy ardoise_insert on public.ardoise_records for insert to authenticated
  with check (user_id = auth.uid() and public.ardoise_can_write());
create policy ardoise_update on public.ardoise_records for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid() and public.ardoise_can_write());

-- Nouveau compte. L'inscription en ligne ne crée que des comptes Jetonnette (asso), quoi que dise la
-- demande : un logiciel de caisse vendu à un commerce soumis à la TVA doit être certifié, les comptes
-- caisse se créent donc à la main. Le mode va dans app_metadata, que la personne ne peut pas toucher.
-- Un compte créé par l'API admin (scripts/creer-compte.sh) a déjà son mode : il est offert ; une
-- inscription en ligne démarre un essai de 30 jours.
create or replace function public.ardoise_new_user_mode() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not coalesce(new.raw_app_meta_data, '{}'::jsonb) ? 'ardoise_mode' then
    new.raw_app_meta_data := coalesce(new.raw_app_meta_data, '{}'::jsonb) || jsonb_build_object(
      'ardoise_mode', 'asso',
      'ardoise_signup', true);
  end if;
  return new;
end $$;

create or replace function public.ardoise_new_user_access() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if coalesce((new.raw_app_meta_data->>'ardoise_signup')::boolean, false) then
    insert into ardoise_access (user_id, plan, paid_until) values (new.id, 'essai', now() + interval '30 days')
      on conflict (user_id) do nothing;
  else
    insert into ardoise_access (user_id, plan) values (new.id, 'offert') on conflict (user_id) do nothing;
  end if;
  return null;
end $$;

drop trigger if exists ardoise_new_user_mode on auth.users;
create trigger ardoise_new_user_mode before insert on auth.users
  for each row execute function public.ardoise_new_user_mode();
drop trigger if exists ardoise_new_user_access on auth.users;
create trigger ardoise_new_user_access after insert on auth.users
  for each row execute function public.ardoise_new_user_access();

-- Paiements Stripe (fonctions supabase/functions/, clé service_role). Un paiement = une ligne, son id
-- est celui de l'objet Stripe (session de paiement ou facture) : Stripe renvoie parfois deux fois le même
-- événement, la deuxième fois ne prolonge rien. Personne d'autre ne lit ni n'écrit cette table.
create table if not exists public.ardoise_payments (
  id text primary key,
  user_id uuid not null references auth.users on delete cascade,
  kind text not null check (kind in ('pass', 'saison')),
  amount integer not null,
  created_at timestamptz not null default now(),
  credited_by text  -- pass déduit d'une saison : id du paiement de la saison
);
alter table public.ardoise_payments enable row level security;

-- Enregistre un paiement et prolonge l'accès, en une seule fois. false si déjà enregistré.
--   pass   : 7 jours à partir de maintenant, ou de la fin de l'accès en cours s'il dure encore.
--   saison : jusqu'à la fin de la période payée (p_until), et les pass déduits sont marqués.
-- Un compte offert le reste.
create or replace function public.ardoise_record_payment(p_id text, p_user uuid, p_kind text, p_amount integer,
  p_until timestamptz default null, p_customer text default null, p_credit text[] default '{}')
returns boolean language plpgsql security definer set search_path = public as $$
begin
  insert into ardoise_payments (id, user_id, kind, amount) values (p_id, p_user, p_kind, p_amount)
    on conflict (id) do nothing;
  if not found then return false; end if;
  insert into ardoise_access (user_id, plan) values (p_user, 'essai') on conflict (user_id) do nothing;
  update ardoise_access set
    plan = case when plan = 'offert' then 'offert'
                when p_kind = 'saison' then 'abonnement'
                when plan = 'abonnement' and paid_until > now() then 'abonnement'
                else 'pass' end,
    paid_until = case when p_kind = 'pass' then greatest(coalesce(paid_until, now()), now()) + interval '7 days'
                      else greatest(coalesce(paid_until, now()), p_until) end,
    stripe_customer = coalesce(p_customer, stripe_customer),
    updated_at = now()
  where user_id = p_user;
  if p_kind = 'saison' and cardinality(p_credit) > 0 then
    update ardoise_payments set credited_by = p_id
    where id = any(p_credit) and user_id = p_user and kind = 'pass' and credited_by is null;
  end if;
  return true;
end $$;
revoke execute on function public.ardoise_record_payment(text, uuid, text, integer, timestamptz, text, text[]) from public, anon, authenticated;
grant execute on function public.ardoise_record_payment(text, uuid, text, integer, timestamptz, text, text[]) to service_role;
