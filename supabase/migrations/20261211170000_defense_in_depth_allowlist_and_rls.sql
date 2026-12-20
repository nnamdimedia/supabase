-- Defense-in-Depth Allowlist, Explicit Staff Check & Folio Collaborators

-- 1. Ensure existing internal staff accounts have explicit staff/admin role in portal_accounts
DO $$
DECLARE
  v_staff_role text;
BEGIN
  SELECT e.enumlabel INTO v_staff_role
  FROM pg_attribute a
  JOIN pg_type t ON a.atttypid = t.oid
  JOIN pg_enum e ON t.oid = e.enumtypid
  WHERE a.attrelid = 'public.portal_accounts'::regclass
    AND a.attname = 'role'
    AND e.enumlabel IN ('admin', 'staff', 'owner')
  ORDER BY CASE e.enumlabel WHEN 'admin' THEN 1 WHEN 'owner' THEN 2 ELSE 3 END
  LIMIT 1;

  IF v_staff_role IS NULL THEN
    v_staff_role := 'admin';
  END IF;

  EXECUTE format(
    $q$
      INSERT INTO public.portal_accounts (auth_user_id, role)
      SELECT u.id, %L::public.portal_role
      FROM auth.users u
      WHERE (lower(u.email) LIKE '%%@charlesnnamdi.com' OR lower(u.email) LIKE '%%@nfinitystudios.com')
        AND NOT EXISTS (
          SELECT 1 FROM public.portal_accounts pa WHERE pa.auth_user_id = u.id
        )
    $q$,
    v_staff_role
  );
EXCEPTION WHEN OTHERS THEN
  BEGIN
    INSERT INTO public.portal_accounts (auth_user_id, role)
    SELECT u.id, v_staff_role
    FROM auth.users u
    WHERE (lower(u.email) LIKE '%@charlesnnamdi.com' OR lower(u.email) LIKE '%@nfinitystudios.com')
      AND NOT EXISTS (
        SELECT 1 FROM public.portal_accounts pa WHERE pa.auth_user_id = u.id
      );
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Skipped auto-seed of portal_accounts: %', SQLERRM;
  END;
END $$;

-- 2. Explicit Staff Check Function (eliminates privilege-by-omission)
CREATE OR REPLACE FUNCTION public.is_aura_staff()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.portal_accounts pa
    WHERE pa.auth_user_id = (SELECT auth.uid())
      AND pa.role::text IN ('admin', 'staff', 'owner')
  );
$$;

GRANT EXECUTE ON FUNCTION public.is_aura_staff() TO authenticated;

-- 3. Fail-Safe Trigger: Any newly created auth.users row defaults to 'client' & links platform_contacts
CREATE OR REPLACE FUNCTION public.handle_new_auth_user_allowlist()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_contact_id uuid;
  v_company_id uuid;
BEGIN
  IF NEW.email IS NOT NULL THEN
    SELECT id, company_id INTO v_contact_id, v_company_id
    FROM public.platform_contacts
    WHERE lower(email) = lower(NEW.email)
    ORDER BY updated_at DESC NULLS LAST
    LIMIT 1;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.portal_accounts WHERE auth_user_id = NEW.id) THEN
    BEGIN
      INSERT INTO public.portal_accounts (auth_user_id, role, contact_id, company_id)
      VALUES (NEW.id, 'client'::public.portal_role, v_contact_id, v_company_id);
    EXCEPTION WHEN OTHERS THEN
      INSERT INTO public.portal_accounts (auth_user_id, role, contact_id, company_id)
      VALUES (NEW.id, 'client', v_contact_id, v_company_id);
    END;
  END IF;

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'handle_new_auth_user_allowlist warning: %', SQLERRM;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_auth_user_allowlist_default ON auth.users;
CREATE TRIGGER trg_auth_user_allowlist_default
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_auth_user_allowlist();

-- 4. Folio Collaborators Table (agency art directors, retouchers, secondary client viewers)
CREATE TABLE IF NOT EXISTS public.folio_collaborators (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  folio_id uuid NOT NULL REFERENCES public.folios(id) ON DELETE CASCADE,
  email text NOT NULL,
  contact_id uuid REFERENCES public.platform_contacts(id) ON DELETE SET NULL,
  auth_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  invited_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (folio_id, email)
);

CREATE INDEX IF NOT EXISTS idx_folio_collaborators_user ON public.folio_collaborators (auth_user_id);
CREATE INDEX IF NOT EXISTS idx_folio_collaborators_email ON public.folio_collaborators (lower(email));

ALTER TABLE public.folio_collaborators ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "aurafolio_collaborators_access" ON public.folio_collaborators;
CREATE POLICY "aurafolio_collaborators_access" ON public.folio_collaborators
  FOR ALL TO authenticated
  USING (
    public.is_aura_staff()
    OR auth_user_id = (SELECT auth.uid())
    OR lower(email) = lower(COALESCE((SELECT auth.jwt() ->> 'email'), ''))
    OR EXISTS (
      SELECT 1 FROM public.folios f
      WHERE f.id = folio_collaborators.folio_id
        AND (
          f.contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
          OR f.company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
        )
    )
  )
  WITH CHECK (
    public.is_aura_staff()
    OR EXISTS (
      SELECT 1 FROM public.folios f
      WHERE f.id = folio_collaborators.folio_id
        AND (
          f.contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
          OR f.company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
        )
    )
  );

-- 5. Tighten Core CRM & Stage RLS Policies to Require Explicit is_aura_staff()
DROP POLICY IF EXISTS "crm_staff_all_bookings" ON public.bookings;
CREATE POLICY "crm_staff_all_bookings" ON public.bookings
  FOR ALL TO authenticated
  USING (
    public.is_aura_staff()
    OR contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
    OR company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
  )
  WITH CHECK (public.is_aura_staff());

DROP POLICY IF EXISTS "crm_staff_all_contacts" ON public.platform_contacts;
CREATE POLICY "crm_staff_all_contacts" ON public.platform_contacts
  FOR ALL TO authenticated
  USING (
    public.is_aura_staff()
    OR id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
  )
  WITH CHECK (public.is_aura_staff());

DROP POLICY IF EXISTS "crm_staff_all_companies" ON public.companies;
CREATE POLICY "crm_staff_all_companies" ON public.companies
  FOR ALL TO authenticated
  USING (
    public.is_aura_staff()
    OR id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
  )
  WITH CHECK (public.is_aura_staff());

DROP POLICY IF EXISTS "crm_staff_all_resource_blocks" ON public.resource_blocks;
CREATE POLICY "crm_staff_all_resource_blocks" ON public.resource_blocks
  FOR ALL TO authenticated
  USING (public.is_aura_staff())
  WITH CHECK (public.is_aura_staff());

DROP POLICY IF EXISTS "crm_staff_all_payment_transactions" ON public.payment_transactions;
CREATE POLICY "crm_staff_all_payment_transactions" ON public.payment_transactions
  FOR ALL TO authenticated
  USING (
    public.is_aura_staff()
    OR contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
    OR company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
  )
  WITH CHECK (public.is_aura_staff());

DROP POLICY IF EXISTS "crm_staff_all_booking_documents" ON public.booking_documents;
CREATE POLICY "crm_staff_all_booking_documents" ON public.booking_documents
  FOR ALL TO authenticated
  USING (
    public.is_aura_staff()
    OR contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
    OR company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
  )
  WITH CHECK (public.is_aura_staff());

DROP POLICY IF EXISTS "crm_staff_all_credit_passes" ON public.credit_passes;
CREATE POLICY "crm_staff_all_credit_passes" ON public.credit_passes
  FOR ALL TO authenticated
  USING (public.is_aura_staff())
  WITH CHECK (public.is_aura_staff());

DROP POLICY IF EXISTS "crm_staff_all_sub_resources" ON public.sub_resources;
CREATE POLICY "crm_staff_all_sub_resources" ON public.sub_resources
  FOR ALL TO authenticated
  USING (public.is_aura_staff())
  WITH CHECK (public.is_aura_staff());

DROP POLICY IF EXISTS "crm_staff_all_sub_resource_packages" ON public.sub_resource_packages;
CREATE POLICY "crm_staff_all_sub_resource_packages" ON public.sub_resource_packages
  FOR ALL TO authenticated
  USING (public.is_aura_staff())
  WITH CHECK (public.is_aura_staff());

DROP POLICY IF EXISTS "crm_staff_all_sub_resource_package_items" ON public.sub_resource_package_items;
CREATE POLICY "crm_staff_all_sub_resource_package_items" ON public.sub_resource_package_items
  FOR ALL TO authenticated
  USING (public.is_aura_staff())
  WITH CHECK (public.is_aura_staff());

-- 6. Tighten AuraFolio RLS Policies (Explicit is_aura_staff() + Assigned Clients + Collaborators)
DROP POLICY IF EXISTS "aurafolio_folios_access" ON public.folios;
CREATE POLICY "aurafolio_folios_access" ON public.folios
  FOR ALL TO authenticated
  USING (
    public.is_aura_staff()
    OR (
      status <> 'draft'
      AND (
        contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
        OR company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
        OR EXISTS (
          SELECT 1 FROM public.folio_collaborators fc
          WHERE fc.folio_id = folios.id
            AND (
              fc.auth_user_id = (SELECT auth.uid())
              OR lower(fc.email) = lower(COALESCE((SELECT auth.jwt() ->> 'email'), ''))
            )
        )
      )
    )
  )
  WITH CHECK (public.is_aura_staff());

DROP POLICY IF EXISTS "aurafolio_plates_select" ON public.folio_plates;
CREATE POLICY "aurafolio_plates_select" ON public.folio_plates
  FOR SELECT TO authenticated
  USING (
    public.is_aura_staff()
    OR EXISTS (
      SELECT 1 FROM public.folios f
      WHERE f.id = folio_plates.folio_id
        AND f.status <> 'draft'
        AND (
          f.contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
          OR f.company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
          OR EXISTS (
            SELECT 1 FROM public.folio_collaborators fc
            WHERE fc.folio_id = f.id
              AND (
                fc.auth_user_id = (SELECT auth.uid())
                OR lower(fc.email) = lower(COALESCE((SELECT auth.jwt() ->> 'email'), ''))
              )
          )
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
          OR EXISTS (
            SELECT 1 FROM public.folio_collaborators fc
            WHERE fc.folio_id = f.id
              AND (
                fc.auth_user_id = (SELECT auth.uid())
                OR lower(fc.email) = lower(COALESCE((SELECT auth.jwt() ->> 'email'), ''))
              )
          )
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
          OR EXISTS (
            SELECT 1 FROM public.folio_collaborators fc
            WHERE fc.folio_id = f.id
              AND (
                fc.auth_user_id = (SELECT auth.uid())
                OR lower(fc.email) = lower(COALESCE((SELECT auth.jwt() ->> 'email'), ''))
              )
          )
        )
    )
  );

DROP POLICY IF EXISTS "aurafolio_plates_staff_write" ON public.folio_plates;
CREATE POLICY "aurafolio_plates_staff_write" ON public.folio_plates
  FOR ALL TO authenticated
  USING (public.is_aura_staff())
  WITH CHECK (public.is_aura_staff());

DROP POLICY IF EXISTS "aurafolio_tiers_access" ON public.folio_license_tiers;
CREATE POLICY "aurafolio_tiers_access" ON public.folio_license_tiers
  FOR ALL TO authenticated
  USING (
    public.is_aura_staff()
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
  WITH CHECK (public.is_aura_staff());

DROP POLICY IF EXISTS "aurafolio_orders_access" ON public.folio_orders;
CREATE POLICY "aurafolio_orders_access" ON public.folio_orders
  FOR ALL TO authenticated
  USING (
    public.is_aura_staff()
    OR contact_id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
    OR company_id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
  )
  WITH CHECK (public.is_aura_staff());