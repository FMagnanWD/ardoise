-- Mode associatif : à exécuter une fois, en plus de schema.sql, sur un projet DÉJÀ créé
-- (ardoise prod notamment). Sur une installation neuve, schema.sql suffit : il contient déjà
-- les nouveaux kinds dans sa contrainte. Rien ici ne touche aux lignes de la caisse (products,
-- clients, entries, payments, services) : la table, la RLS et les droits restent ceux de schema.sql.

alter table public.ardoise_records drop constraint if exists ardoise_records_kind_check;
alter table public.ardoise_records add constraint ardoise_records_kind_check check (kind in
  ('products', 'clients', 'entries', 'payments', 'services',
   'asso_wallets', 'asso_moves', 'asso_products', 'asso_settings'));
