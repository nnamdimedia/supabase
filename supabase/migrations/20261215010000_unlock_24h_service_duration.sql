-- @purpose Unlock 24-hour (1440-minute) maximum reservation window across all catalog services.
-- @invariants Preserves each service's minimum duration while allowing continuous reservations up to 24 hours.
-- @touches public.services
UPDATE public.services
SET max_duration_mins = 1440
WHERE max_duration_mins < 1440;
