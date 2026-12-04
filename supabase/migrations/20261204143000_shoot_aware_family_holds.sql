-- 1. Extend resource_blocks with Shoot-Aware review & expiration tracking
ALTER TABLE public.resource_blocks
  ADD COLUMN IF NOT EXISTS review_status text NOT NULL DEFAULT 'not_required',
  ADD COLUMN IF NOT EXISTS hold_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS review_calendar_event_id text,
  ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'America/New_York';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'resource_blocks_review_status_check'
  ) THEN
    ALTER TABLE public.resource_blocks
      ADD CONSTRAINT resource_blocks_review_status_check
      CHECK (
        review_status IN (
          'not_required',
          'pending_review',
          'sanctioned',
          'auto_released_maybe',
          'manual_released_maybe',
          'conflict_client_booked'
        )
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_resource_blocks_pending_family_holds
  ON public.resource_blocks (hold_expires_at)
  WHERE status = 'active' AND review_status = 'pending_review';

-- 2. Smart Expiry Calculator: 4-hour default window + Quiet-Hours protection (9:00 PM - 7:00 AM -> 9:00 AM)
CREATE OR REPLACE FUNCTION public.compute_family_hold_expiry(
  p_created_at timestamptz DEFAULT now(),
  p_tz text DEFAULT 'America/New_York'
)
RETURNS timestamptz
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_local timestamp;
  v_hour integer;
BEGIN
  v_local := p_created_at AT TIME ZONE p_tz;
  v_hour := EXTRACT(HOUR FROM v_local)::integer;

  -- Added between 9:00 PM and 11:59 PM -> hold until 9:00 AM next morning
  IF v_hour >= 21 THEN
    RETURN ((v_local::date + 1) + time '09:00:00') AT TIME ZONE p_tz;
  END IF;

  -- Added between 12:00 AM and 6:59 AM -> hold until 9:00 AM same morning
  IF v_hour < 7 THEN
    RETURN (v_local::date + time '09:00:00') AT TIME ZONE p_tz;
  END IF;

  -- Standard daytime window -> 4-hour review hold
  RETURN p_created_at + interval '4 hours';
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_fn_set_family_hold_expiry()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.review_status = 'pending_review' AND NEW.hold_expires_at IS NULL THEN
    NEW.hold_expires_at := public.compute_family_hold_expiry(
      COALESCE(NEW.created_at, now()),
      COALESCE(NEW.timezone, 'America/New_York')
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_set_family_hold_expiry ON public.resource_blocks;
CREATE TRIGGER trg_set_family_hold_expiry
  BEFORE INSERT ON public.resource_blocks
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_fn_set_family_hold_expiry();

-- 3. Shoot-Aware Expiration Sweep (pauses release if on an active shoot; otherwise auto-releases to Maybe)
CREATE OR REPLACE FUNCTION public.process_expired_family_holds()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_active_shoot_resume_at timestamptz;
  v_paused_count integer := 0;
  v_released_count integer := 0;
BEGIN
  -- Check if any confirmed shoot (including buffers) is currently underway
  SELECT MAX(
    b.ends_at
    + (COALESCE(b.buffer_after_mins, 0) || ' minutes')::interval
    + interval '60 minutes'
  )
  INTO v_active_shoot_resume_at
  FROM public.bookings b
  WHERE b.status::text = 'confirmed'
    AND now() >= (b.starts_at - (COALESCE(b.buffer_before_mins, 0) || ' minutes')::interval)
    AND now() <= (b.ends_at + (COALESCE(b.buffer_after_mins, 0) || ' minutes')::interval);

  -- Active-Shoot Pause: extend hold until 60 mins after wrap
  IF v_active_shoot_resume_at IS NOT NULL THEN
    UPDATE public.resource_blocks
    SET hold_expires_at = GREATEST(hold_expires_at, v_active_shoot_resume_at)
    WHERE status = 'active'
      AND review_status = 'pending_review'
      AND hold_expires_at <= now();

    GET DIAGNOSTICS v_paused_count = ROW_COUNT;

    RETURN jsonb_build_object(
      'action', 'paused_for_active_shoot',
      'resume_at', v_active_shoot_resume_at,
      'paused_blocks', v_paused_count
    );
  END IF;

  -- Off-set & past expiration: transition to released_maybe (reopens NMC & Nfinity availability)
  UPDATE public.resource_blocks
  SET
    status = 'released_maybe',
    review_status = 'auto_released_maybe',
    reviewed_at = now()
  WHERE status = 'active'
    AND review_status = 'pending_review'
    AND hold_expires_at <= now();

  GET DIAGNOSTICS v_released_count = ROW_COUNT;

  RETURN jsonb_build_object(
    'action', 'swept_expired_holds',
    'released_to_maybe_blocks', v_released_count
  );
END;
$$;

-- 4. Conflict-Guarded Sanction / Maybe / Re-Lock RPC (called by GCal RSVP sync or Aura CRM Morning Digest)
CREATE OR REPLACE FUNCTION public.review_family_hold(
  p_external_event_id text,
  p_decision text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_has_conflict boolean := false;
  v_updated_count integer := 0;
BEGIN
  IF p_decision NOT IN ('sanction', 'maybe', 'release') THEN
    RAISE EXCEPTION 'Invalid decision %. Must be sanction, maybe, or release.', p_decision;
  END IF;

  IF p_decision = 'sanction' THEN
    -- Check whether a client booking took this slot while the hold was in Maybe status
    SELECT EXISTS (
      SELECT 1
      FROM public.resource_blocks target
      JOIN public.resource_blocks other
        ON other.resource_id = target.resource_id
       AND other.id <> target.id
       AND other.status = 'active'
       AND other.blocked_range && target.blocked_range
      WHERE target.external_event_id = p_external_event_id
        AND target.block_source = 'family_calendar'
    )
    INTO v_has_conflict;

    IF v_has_conflict THEN
      UPDATE public.resource_blocks
      SET
        status = 'conflict_hold',
        review_status = 'conflict_client_booked',
        hold_expires_at = NULL,
        reviewed_at = now()
      WHERE external_event_id = p_external_event_id
        AND block_source = 'family_calendar';

      GET DIAGNOSTICS v_updated_count = ROW_COUNT;

      RETURN jsonb_build_object(
        'external_event_id', p_external_event_id,
        'outcome', 'conflict_client_booked',
        'blocks_updated', v_updated_count
      );
    END IF;

    -- Safe to lock or re-lock across NMC & Nfinity
    UPDATE public.resource_blocks
    SET
      status = 'active',
      review_status = 'sanctioned',
      hold_expires_at = NULL,
      reviewed_at = now()
    WHERE external_event_id = p_external_event_id
      AND block_source = 'family_calendar';

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;

    RETURN jsonb_build_object(
      'external_event_id', p_external_event_id,
      'outcome', 'sanctioned',
      'blocks_updated', v_updated_count
    );
  END IF;

  -- Decision is 'maybe' or 'release': reopen availability while keeping event trackable for later re-lock
  UPDATE public.resource_blocks
  SET
    status = 'released_maybe',
    review_status = 'manual_released_maybe',
    hold_expires_at = NULL,
    reviewed_at = now()
  WHERE external_event_id = p_external_event_id
    AND block_source = 'family_calendar';

  GET DIAGNOSTICS v_updated_count = ROW_COUNT;

  RETURN jsonb_build_object(
    'external_event_id', p_external_event_id,
    'outcome', 'released_maybe',
    'blocks_updated', v_updated_count
  );
END;
$$;

-- 5. Morning Digest & Aura CRM Review Queue View
CREATE OR REPLACE VIEW public.v_family_calendar_review_queue AS
SELECT
  rb.external_event_id,
  MIN(rb.summary) AS event_summary,
  MIN(lower(rb.blocked_range)) AS starts_at,
  MAX(upper(rb.blocked_range)) AS ends_at,
  MIN(rb.review_status) AS review_status,
  MAX(rb.hold_expires_at) AS hold_expires_at,
  MAX(rb.review_calendar_event_id) AS review_calendar_event_id,
  array_agg(DISTINCT r.name ORDER BY r.name) AS affected_resources,
  bool_or(
    EXISTS (
      SELECT 1
      FROM public.resource_blocks other
      WHERE other.resource_id = rb.resource_id
        AND other.id <> rb.id
        AND other.status = 'active'
        AND other.blocked_range && rb.blocked_range
    )
  ) AS has_booking_conflict
FROM public.resource_blocks rb
JOIN public.resources r ON r.id = rb.resource_id
WHERE rb.block_source = 'family_calendar'
  AND rb.review_status IN ('pending_review', 'auto_released_maybe', 'conflict_client_booked')
  AND upper(rb.blocked_range) >= now() - interval '12 hours'
GROUP BY rb.external_event_id
ORDER BY starts_at ASC;

-- 6. Schedule 5-minute pg_cron sweep for Shoot-Aware auto-Maybe release
DO $$
BEGIN
  PERFORM cron.unschedule('sweep-expired-family-holds');
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

SELECT cron.schedule(
  'sweep-expired-family-holds',
  '*/5 * * * *',
  $$SELECT public.process_expired_family_holds();$$
);