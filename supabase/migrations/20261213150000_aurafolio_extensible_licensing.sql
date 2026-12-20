ALTER TABLE public.folio_license_tiers
  ADD COLUMN IF NOT EXISTS license_scope jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.folio_orders
  ADD COLUMN IF NOT EXISTS stripe_checkout_session_id text UNIQUE,
  ADD COLUMN IF NOT EXISTS license_scope jsonb NOT NULL DEFAULT '{}'::jsonb;
