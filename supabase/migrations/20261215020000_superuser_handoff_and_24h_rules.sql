-- @purpose Lock icnnamdi@gmail.com SuperUser RLS, create single-use staff_handoff_tokens bridge, and unlock 24h hourly service duration.
-- @invariants Enforces 5-minute single-use handoff tokens under is_aura_staff() RLS and preserves fixed durations on flat-rate services.
-- @touches public.is_aura_staff(), public.staff_handoff_tokens, public.services

CREATE OR REPLACE FUNCTION public.is_aura_staff()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT lower(coalesce(auth.jwt() ->> 'email', '')) IN (
    'icnnamdi@gmail.com',
    'dm@charlesnnamdi.com',
    'sloane.yamaris@charlesnnamdi.com'
  )
  OR EXISTS (
    SELECT 1
    FROM public.platform_contacts
    WHERE lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
      AND contact_role = 'staff'
  );
$$;

CREATE TABLE IF NOT EXISTS public.staff_handoff_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token text UNIQUE NOT NULL DEFAULT replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  staff_user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  staff_email text NOT NULL,
  target_brand text NOT NULL CHECK (target_brand IN ('nmc', 'nfinity')),
  prefill_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '5 minutes'),
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_staff_handoff_tokens_lookup
  ON public.staff_handoff_tokens (token)
  WHERE used_at IS NULL;

ALTER TABLE public.staff_handoff_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Staff manage handoff tokens" ON public.staff_handoff_tokens;
CREATE POLICY "Staff manage handoff tokens"
  ON public.staff_handoff_tokens
  FOR ALL
  TO authenticated
  USING (public.is_aura_staff())
  WITH CHECK (public.is_aura_staff());

-- Unlock 24h (1440m) ceiling on hourly services while keeping flat-rate services locked to their catalog duration
UPDATE public.services
SET max_duration_mins = 1440
WHERE is_hourly = true
  AND max_duration_mins < 1440;

UPDATE public.services
SET max_duration_mins = min_duration_mins
WHERE is_hourly = false
  AND max_duration_mins <> min_duration_mins;