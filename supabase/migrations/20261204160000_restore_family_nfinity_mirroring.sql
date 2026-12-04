-- 1. Fix resource_blocks constraints & add Nfinity mirrored event tracking
DO $$
DECLARE
  v_con record;
BEGIN
  FOR v_con IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.resource_blocks'::regclass
      AND contype = 'c'
      AND (
        pg_get_constraintdef(oid) ILIKE '%block_source%'
        OR pg_get_constraintdef(oid) ILIKE '%status%'
      )
      AND conname <> 'resource_blocks_review_status_check'
  LOOP
    EXECUTE format('ALTER TABLE public.resource_blocks DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
END $$;

ALTER TABLE public.resource_blocks
  ADD COLUMN IF NOT EXISTS mirrored_calendar_events jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.resource_blocks
  ADD CONSTRAINT resource_blocks_block_source_check
  CHECK (block_source IN ('booking', 'dependency', 'google_calendar', 'manual', 'family_calendar'));

ALTER TABLE public.resource_blocks
  ADD CONSTRAINT resource_blocks_status_check
  CHECK (status IN ('active', 'released', 'cancelled', 'released_maybe', 'conflict_hold'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_resource_blocks_family_event_resource
  ON public.resource_blocks (resource_id, external_event_id)
  WHERE block_source = 'family_calendar' AND external_event_id IS NOT NULL;

-- 2. Update fn_renew_expiring_gcal_watches() to monitor both primary & family calendars
CREATE OR REPLACE FUNCTION public.fn_renew_expiring_gcal_watches()
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'vault', 'net'
AS $function$
DECLARE
  v_needs_renewal boolean;
  v_project_url text;
  v_api_key text;
  v_request_id bigint;
BEGIN
  WITH expected_calendars AS (
    SELECT r.id AS resource_id, r.google_calendar_id AS calendar_id
    FROM public.resources r
    WHERE r.is_active = true
      AND r.google_calendar_id IS NOT NULL
    UNION
    SELECT r.id AS resource_id, fc->>'calendar_id' AS calendar_id
    FROM public.resources r,
         jsonb_array_elements(COALESCE(r.metadata->'family_calendars', '[]'::jsonb)) AS fc
    WHERE r.is_active = true
      AND COALESCE(fc->>'calendar_id', '') <> ''
      AND (fc->>'calendar_id') <> 'HER_CALENDAR_ID@gmail.com'
  )
  SELECT EXISTS (
    SELECT 1
    FROM expected_calendars ec
    LEFT JOIN public.google_calendar_channels c
      ON c.google_calendar_id = ec.calendar_id
    WHERE c.id IS NULL
       OR c.expires_at IS NULL
       OR c.expires_at <= (now() + interval '3 days')
  ) INTO v_needs_renewal;

  IF NOT v_needs_renewal THEN
    RETURN NULL;
  END IF;

  SELECT decrypted_secret INTO v_project_url FROM vault.decrypted_secrets WHERE name = 'project_url' LIMIT 1;
  SELECT decrypted_secret INTO v_api_key FROM vault.decrypted_secrets WHERE name = 'edge_function_key' LIMIT 1;

  SELECT net.http_post(
    url := v_project_url || '/functions/v1/gcal-inbound-sync',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', v_api_key
    ) || CASE
      WHEN v_api_key LIKE 'eyJ%' THEN jsonb_build_object('Authorization', 'Bearer ' || v_api_key)
      ELSE '{}'::jsonb
    END,
    body := '{"action":"register_watches"}'::jsonb
  ) INTO v_request_id;

  RETURN v_request_id;
END;
$function$;