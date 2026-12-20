-- @purpose Permanent Postgres audit log for transactional and authentication emails across NMC and Nfinity Studios.
-- @invariants Preserves delivery records beyond Resend's 30-day retention window; restricted to staff RLS.
-- @touches supabase/functions/_shared/mailer.ts, supabase/functions/auth-send-email/index.ts

CREATE TABLE IF NOT EXISTS public.email_dispatch_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand text NOT NULL CHECK (brand IN ('nmc', 'nfinity')),
  category text NOT NULL,
  from_address text NOT NULL,
  recipient_email text NOT NULL,
  subject text NOT NULL,
  resend_message_id text,
  reference_code text,
  status text NOT NULL DEFAULT 'sent',
  error_detail text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_email_dispatch_log_recipient
  ON public.email_dispatch_log (lower(recipient_email), created_at DESC);

ALTER TABLE public.email_dispatch_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Staff read email dispatch log" ON public.email_dispatch_log;
CREATE POLICY "Staff read email dispatch log"
  ON public.email_dispatch_log
  FOR SELECT
  TO authenticated
  USING (public.is_aura_staff());