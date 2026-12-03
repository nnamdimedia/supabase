-- 1. Extend bookings for off-session vaulting, T-24h security holds, closeout overtime & weather overrides
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS stripe_customer_id text,
  ADD COLUMN IF NOT EXISTS vaulted_payment_method_id text,
  ADD COLUMN IF NOT EXISTS security_hold_payment_intent_id text,
  ADD COLUMN IF NOT EXISTS security_hold_status text DEFAULT 'unscheduled',
  ADD COLUMN IF NOT EXISTS weather_override boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS weather_original_starts_at timestamptz,
  ADD COLUMN IF NOT EXISTS actual_ended_at timestamptz,
  ADD COLUMN IF NOT EXISTS overtime_minutes integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS overtime_billed_cents integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS closeout_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS closeout_notes text;

-- 2. Strict Privacy RLS Lockdown (blocks all anon public reads; preserves authenticated CRM & scoped portal access)
ALTER TABLE public.bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.resource_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.booking_documents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "crm_staff_all_bookings" ON public.bookings;
CREATE POLICY "crm_staff_all_bookings" ON public.bookings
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

DROP POLICY IF EXISTS "crm_staff_all_contacts" ON public.platform_contacts;
CREATE POLICY "crm_staff_all_contacts" ON public.platform_contacts
  FOR ALL TO authenticated
  USING (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
    OR id IN (SELECT contact_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
  )
  WITH CHECK (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
  );

DROP POLICY IF EXISTS "crm_staff_all_companies" ON public.companies;
CREATE POLICY "crm_staff_all_companies" ON public.companies
  FOR ALL TO authenticated
  USING (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
    OR id IN (SELECT company_id FROM public.portal_accounts WHERE auth_user_id = (SELECT auth.uid()))
  )
  WITH CHECK (
    NOT EXISTS (
      SELECT 1 FROM public.portal_accounts pa
      WHERE pa.auth_user_id = (SELECT auth.uid())
        AND pa.role::text = 'client'
    )
  );

DROP POLICY IF EXISTS "crm_staff_all_resource_blocks" ON public.resource_blocks;
CREATE POLICY "crm_staff_all_resource_blocks" ON public.resource_blocks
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

DROP POLICY IF EXISTS "crm_staff_all_payment_transactions" ON public.payment_transactions;
CREATE POLICY "crm_staff_all_payment_transactions" ON public.payment_transactions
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

DROP POLICY IF EXISTS "crm_staff_all_booking_documents" ON public.booking_documents;
CREATE POLICY "crm_staff_all_booking_documents" ON public.booking_documents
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

-- Public-safe availability RPC: returns bare time intervals only (hides client names & family holds)
CREATE OR REPLACE FUNCTION public.get_public_busy_windows(
  p_resource_ids uuid[],
  p_start timestamptz,
  p_end timestamptz
)
RETURNS TABLE (
  resource_id uuid,
  busy_start timestamptz,
  busy_end timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    rb.resource_id,
    lower(rb.blocked_range) AS busy_start,
    upper(rb.blocked_range) AS busy_end
  FROM public.resource_blocks rb
  WHERE rb.resource_id = ANY(p_resource_ids)
    AND rb.status = 'active'
    AND rb.blocked_range && tstzrange(p_start, p_end, '[)');
$$;

GRANT EXECUTE ON FUNCTION public.get_public_busy_windows(uuid[], timestamptz, timestamptz) TO anon, authenticated;

-- 3. Virtual Gift & Corporate Credit Passes (4.3)
CREATE TABLE IF NOT EXISTS public.credit_passes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text UNIQUE NOT NULL,
  brand text NOT NULL CHECK (brand IN ('nmc', 'nfinity', 'universal')),
  pass_type text NOT NULL CHECK (pass_type IN ('gift_card', 'corporate_credit', 'retainer_bonus')),
  wallet_id uuid REFERENCES public.member_wallets(id) ON DELETE SET NULL,
  recipient_contact_id uuid REFERENCES public.platform_contacts(id) ON DELETE SET NULL,
  purchaser_contact_id uuid REFERENCES public.platform_contacts(id) ON DELETE SET NULL,
  initial_cents integer NOT NULL CHECK (initial_cents > 0),
  remaining_cents integer NOT NULL CHECK (remaining_cents >= 0),
  recipient_name text,
  recipient_email text,
  personal_message text,
  expires_at timestamptz,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.credit_passes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "crm_staff_all_credit_passes" ON public.credit_passes;
CREATE POLICY "crm_staff_all_credit_passes" ON public.credit_passes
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

-- 4. Studio Gear, Packages & Insurance Asset Schedule (3.9 / 4.8)
CREATE TABLE IF NOT EXISTS public.sub_resources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand text NOT NULL CHECK (brand IN ('nmc', 'nfinity', 'shared')),
  public_name text NOT NULL,
  public_description text,
  photo_url text,
  category text NOT NULL,
  quantity_total integer NOT NULL DEFAULT 1,
  rental_rate_cents integer NOT NULL DEFAULT 0,
  is_public_catalog boolean NOT NULL DEFAULT true,
  serial_number text,
  replacement_value_cents integer NOT NULL DEFAULT 0,
  purchase_date date,
  insurer_notes text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.sub_resource_packages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand text NOT NULL CHECK (brand IN ('nmc', 'nfinity', 'shared')),
  public_name text NOT NULL,
  public_description text,
  photo_url text,
  package_rate_cents integer NOT NULL DEFAULT 0,
  is_public_catalog boolean NOT NULL DEFAULT true,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.sub_resource_package_items (
  package_id uuid REFERENCES public.sub_resource_packages(id) ON DELETE CASCADE,
  sub_resource_id uuid REFERENCES public.sub_resources(id) ON DELETE RESTRICT,
  quantity integer NOT NULL DEFAULT 1,
  PRIMARY KEY (package_id, sub_resource_id)
);

ALTER TABLE public.sub_resources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sub_resource_packages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sub_resource_package_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "crm_staff_all_sub_resources" ON public.sub_resources;
CREATE POLICY "crm_staff_all_sub_resources" ON public.sub_resources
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

DROP POLICY IF EXISTS "crm_staff_all_sub_resource_packages" ON public.sub_resource_packages;
CREATE POLICY "crm_staff_all_sub_resource_packages" ON public.sub_resource_packages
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

DROP POLICY IF EXISTS "crm_staff_all_sub_resource_package_items" ON public.sub_resource_package_items;
CREATE POLICY "crm_staff_all_sub_resource_package_items" ON public.sub_resource_package_items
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

-- 5. Automatic Paid-Client CRM Pipeline & Ascension Trigger
CREATE OR REPLACE FUNCTION public.sync_confirmed_booking_to_crm()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pipeline_id uuid;
BEGIN
  IF NEW.status = 'confirmed' AND (OLD.status IS DISTINCT FROM 'confirmed') AND NEW.contact_id IS NOT NULL THEN
    -- Promote contact in Aura CRM to active_client
    UPDATE public.platform_contacts
    SET
      relationship_status = 'active_client',
      current_temp = 100,
      funnel_status = 'won',
      next_action = 'Confirm creative brief & talent releases before shoot',
      follow_up_at = GREATEST(now() + interval '2 hours', NEW.starts_at - interval '72 hours'),
      updated_at = now()
    WHERE id = NEW.contact_id;

    -- Create or advance pipeline record
    SELECT id INTO v_pipeline_id
    FROM public.pipeline
    WHERE contact_id = NEW.contact_id
      AND stage NOT IN ('closed_lost', 'archived')
    ORDER BY created_at DESC
    LIMIT 1;

    IF v_pipeline_id IS NULL THEN
      INSERT INTO public.pipeline (
        contact_id, entity, pitch_type, stage, stage_entered_at,
        temp_at_stage_entry, target_close_at, assigned_to, notes
      )
      VALUES (
        NEW.contact_id,
        NEW.brand::text,
        'paid_booking_ascension',
        'confirmed_booking',
        now(),
        100,
        (NEW.ends_at + interval '14 days')::date,
        'Charles Nnamdi',
        'Auto-created on booking ' || NEW.booking_number
      );
    ELSE
      UPDATE public.pipeline
      SET
        stage = 'confirmed_booking',
        stage_entered_at = now(),
        temp_at_stage_entry = 100,
        notes = COALESCE(notes || E'\n', '') || 'Confirmed booking ' || NEW.booking_number,
        updated_at = now()
      WHERE id = v_pipeline_id;
    END IF;

    -- Queue Paid-Client Lifecycle Touches (T-72h Prep, T+24h Momentum, T+14d Gallery + Credit-Forward Offer, T+60d Retainer)
    INSERT INTO public.funnel_touches (contact_id, touch_number, channel, status, scheduled_at, notes)
    VALUES
      (NEW.contact_id, 101, 'email', 'scheduled', GREATEST(now() + interval '1 hour', NEW.starts_at - interval '72 hours'),
       'Stage 1 (T-72h): Creative brief, wardrobe/lighting preset & model/talent release check for ' || NEW.booking_number),
      (NEW.contact_id, 102, 'email', 'scheduled', NEW.ends_at + interval '24 hours',
       'Stage 2 (T+24h): Post-shoot thank-you, delivery timeline & Google review prompt for ' || NEW.booking_number),
      (NEW.contact_id, 103, 'email', 'scheduled', NEW.ends_at + interval '14 days',
       'Stage 3 (T+14d): Gallery delivery + 14-day expiring credit-forward retainer offer for ' || NEW.booking_number),
      (NEW.contact_id, 104, 'email', 'scheduled', NEW.ends_at + interval '60 days',
       'Stage 4 (T+60d): Quarterly brand content refresh & corporate credit bank pitch for ' || NEW.booking_number);

    -- Create operational commitment for T-24h closeout/balance readiness
    INSERT INTO public.commitments (contact_id, company_id, title, commitment_type, status, due_date, notes)
    VALUES (
      NEW.contact_id,
      NEW.company_id,
      'Pre-shoot readiness & balance/hold check: ' || NEW.booking_number,
      'production_prep',
      'open',
      (NEW.starts_at - interval '24 hours')::date,
      'Verify final balance capture, security hold, and talent releases.'
    );
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_booking_confirmed_crm_sync ON public.bookings;
CREATE TRIGGER trg_booking_confirmed_crm_sync
  AFTER INSERT OR UPDATE OF status ON public.bookings
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_confirmed_booking_to_crm();