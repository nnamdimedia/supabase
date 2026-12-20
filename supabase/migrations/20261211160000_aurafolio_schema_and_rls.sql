-- AuraFolio: Curatorial Viewing Rooms, Proofing Plates, Commercial Licensing & Provenance
-- Attaches to public.platform_contacts, public.companies, and public.bookings

-- 1. Folios (Curated Viewing Rooms / Monographs / Production Handoffs)
CREATE TABLE IF NOT EXISTS public.folios (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text UNIQUE NOT NULL,
  brand text NOT NULL CHECK (brand IN ('nmc', 'nfinity')),
  title text NOT NULL,
  subtitle text,
  curatorial_note text,
  contact_id uuid REFERENCES public.platform_contacts(id) ON DELETE SET NULL,
  company_id uuid REFERENCES public.companies(id) ON DELETE SET NULL,
  booking_id uuid REFERENCES public.bookings(id) ON DELETE SET NULL,
  delivery_mode text NOT NULL DEFAULT 'included_commission'
    CHECK (delivery_mode IN ('included_commission', 'licensed_checkout', 'proofing_only')),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'proofing', 'published', 'archived')),
  cover_r2_key text,
  watermark_enabled boolean NOT NULL DEFAULT true,
  downloads_unlocked boolean NOT NULL DEFAULT false,
  release_accepted_at timestamptz,
  release_accepted_ip text,
  release_accepted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  expires_at timestamptz,
  delivery_audit_log jsonb NOT NULL DEFAULT '[]'::jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_folios_brand_status ON public.folios (brand, status);
CREATE INDEX IF NOT EXISTS idx_folios_contact_id ON public.folios (contact_id);
CREATE INDEX IF NOT EXISTS idx_folios_booking_id ON public.folios (booking_id);

-- 2. Folio Plates (Proofs + Archival R2 Master Keys)
CREATE TABLE IF NOT EXISTS public.folio_plates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  folio_id uuid NOT NULL REFERENCES public.folios(id) ON DELETE CASCADE,
  plate_number integer NOT NULL,
  title text,
  caption text,
  media_type text NOT NULL DEFAULT 'still'
    CHECK (media_type IN ('still', 'motion_4k', 'contact_sheet')),
  proof_r2_key text NOT NULL,
  master_r2_key text NOT NULL,
  width_px integer,
  height_px integer,
  file_size_bytes bigint,
  mime_type text,
  is_selected boolean NOT NULL DEFAULT false,
  selected_at timestamptz,
  selected_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  client_note text,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (folio_id, plate_number)
);

CREATE INDEX IF NOT EXISTS idx_folio_plates_folio_sort ON public.folio_plates (folio_id, sort_order, plate_number);

-- 3. Folio License Tiers (AuraStore Commercial Usage & Archival Print Tiers)
CREATE TABLE IF NOT EXISTS public.folio_license_tiers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  folio_id uuid NOT NULL REFERENCES public.folios(id) ON DELETE CASCADE,
  tier_code text NOT NULL,
  label text NOT NULL,
  usage_terms text NOT NULL,
  price_cents integer NOT NULL CHECK (price_cents >= 0),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 4. Folio Orders (Commercial License & Edition Settlements)
CREATE TABLE IF NOT EXISTS public.folio_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  folio_id uuid NOT NULL REFERENCES public.folios(id) ON DELETE RESTRICT,
  tier_id uuid REFERENCES public.folio_license_tiers(id) ON DELETE RESTRICT,
  contact_id uuid REFERENCES public.platform_contacts(id) ON DELETE SET NULL,
  company_id uuid REFERENCES public.companies(id) ON DELETE SET NULL,
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paid', 'failed', 'disputed', 'refunded')),
  stripe_payment_intent_id text UNIQUE,
  license_certificate_number text UNIQUE,
  terms_accepted_at timestamptz,
  terms_accepted_ip text,
  issued_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 5. Strict Privacy RLS Lockdown (Zero anon access; mirrors 20261202210000 policy pattern)
ALTER TABLE public.folios ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.folio_plates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.folio_license_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.folio_orders ENABLE ROW LEVEL SECURITY;

-- Folios: Staff full access; clients read non-draft folios assigned to their contact_id or company_id
DROP POLICY IF EXISTS "aurafolio_folios_access" ON public.folios;
CREATE POLICY "aurafolio_folios_access" ON public.folios
  FOR ALL TO authenticated
  USING (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
    OR (
      status <> 'draft'
      AND (
        contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
        OR company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
      )
    )
  )
  WITH CHECK (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
  );

-- Folio Plates: Staff full access; clients read plates on their assigned folios and toggle proofing selects
DROP POLICY IF EXISTS "aurafolio_plates_select" ON public.folio_plates;
CREATE POLICY "aurafolio_plates_select" ON public.folio_plates
  FOR SELECT TO authenticated
  USING (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
    OR EXISTS (
      SELECT 1 FROM public.folios f
      WHERE f.id = folio_plates.folio_id
        AND f.status <> 'draft'
        AND (
          f.contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
          OR f.company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
        )
    )
  );

DROP POLICY IF EXISTS "aurafolio_plates_client_select_update" ON public.folio_plates;
CREATE POLICY "aurafolio_plates_client_select_update" ON public.folio_plates
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.folios f
      WHERE f.id = folio_plates.folio_id
        AND f.status IN ('proofing', 'published')
        AND (
          f.contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
          OR f.company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.folios f
      WHERE f.id = folio_plates.folio_id
        AND f.status IN ('proofing', 'published')
        AND (
          f.contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
          OR f.company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
        )
    )
  );

DROP POLICY IF EXISTS "aurafolio_plates_staff_write" ON public.folio_plates;
CREATE POLICY "aurafolio_plates_staff_write" ON public.folio_plates
  FOR ALL TO authenticated
  USING (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
  )
  WITH CHECK (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
  );

-- License Tiers & Orders: Staff full access; clients read tiers/orders on their assigned folios
DROP POLICY IF EXISTS "aurafolio_tiers_access" ON public.folio_license_tiers;
CREATE POLICY "aurafolio_tiers_access" ON public.folio_license_tiers
  FOR ALL TO authenticated
  USING (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
    OR EXISTS (
      SELECT 1 FROM public.folios f
      WHERE f.id = folio_license_tiers.folio_id
        AND f.status <> 'draft'
        AND (
          f.contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
          OR f.company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
        )
    )
  )
  WITH CHECK (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
  );

DROP POLICY IF EXISTS "aurafolio_orders_access" ON public.folio_orders;
CREATE POLICY "aurafolio_orders_access" ON public.folio_orders
  FOR ALL TO authenticated
  USING (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
    OR contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
    OR company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
  )
  WITH CHECK (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
  );