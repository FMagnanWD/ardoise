-- Page « Ma carte » : le participant voit son solde sans compte ni mot de passe.
-- Il ne connaît que le jeton secret de son QR (128 bits, impossible à deviner) : la fonction rend
-- le solde et les derniers mouvements de CETTE carte, et le nom et le logo de l'association, rien d'autre. security definer = elle lit la
-- table malgré les règles RLS, mais seulement par ce chemin.
-- À exécuter une fois dans Supabase → SQL Editor (déjà inclus dans schema.sql pour une nouvelle installation).

create index if not exists ardoise_asso_token on public.ardoise_records ((data->>'token')) where kind = 'asso_wallets';
create index if not exists ardoise_asso_wallet_moves on public.ardoise_records (user_id, (data->>'walletId')) where kind = 'asso_moves';

-- Même calcul que walletBalance() dans asso.js : recharges − achats − remboursements, annulés exclus.
create or replace function public.asso_card(p_token text) returns jsonb
language sql stable security definer set search_path = public as $$
  with w as (
    select id, user_id, data from ardoise_records
    where kind = 'asso_wallets' and not deleted
      and p_token ~ '^[A-Za-z0-9_-]{16,}$' and data->>'token' = p_token
    limit 1
  ),
  mv as (
    select r.data from ardoise_records r join w on r.user_id = w.user_id
    where r.kind = 'asso_moves' and not r.deleted and r.data->>'walletId' = w.id
  ),
  m as (
    select (data->>'at')::bigint as at, data->>'type' as type,
      case data->>'type'
        when 'topup' then (data->>'amount')::bigint
        when 'refund' then -(data->>'amount')::bigint
        else -(select coalesce(sum((l->>'price')::bigint * (l->>'qty')::bigint), 0) from jsonb_array_elements(data->'lines') l)
      end as amount,
      (select string_agg(case when (l->>'qty')::int > 1 then (l->>'qty') || '× ' else '' end || (l->>'label'), ', ')
         from jsonb_array_elements(data->'lines') l) as items
    from mv
    where data->>'type' in ('topup', 'spend', 'refund')
      and not exists (select 1 from mv v where v.data->>'type' = 'void' and v.data->>'target' = mv.data->>'id')
  )
  select jsonb_build_object(
    'name', w.data->>'name',
    'code', w.data->>'code',
    'blocked', coalesce((w.data->>'blocked')::boolean, false) or coalesce((w.data->>'removed')::boolean, false),
    'org', (select jsonb_build_object('name', st.data->'brand'->>'name', 'logo', st.data->'brand'->>'logo')
            from ardoise_records st where st.kind = 'asso_settings' and st.user_id = w.user_id and not st.deleted limit 1),
    'balance', coalesce((select sum(amount) from m), 0),
    'recent', coalesce((select jsonb_agg(jsonb_build_object('type', type, 'amount', amount, 'at', at, 'items', items) order by at desc)
                        from (select * from m order by at desc limit 5) r), '[]'::jsonb)
  ) from w;
$$;

revoke execute on function public.asso_card(text) from public;
grant execute on function public.asso_card(text) to anon, authenticated;
