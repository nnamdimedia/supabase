-- Trigger active in production; auth header omitted from version control
DROP TRIGGER IF EXISTS sync_booking_communications_delete ON public.bookings;
CREATE TRIGGER sync_booking_communications_delete
  AFTER DELETE ON public.bookings
  FOR EACH ROW
  EXECUTE FUNCTION supabase_functions.http_request(
    'https://vpqglsjocmqrsgsmetip.supabase.co/functions/v1/sync-booking-communications',
    'POST',
    '{"Content-type":"application/json"}',
    '{}',
    '10000'
  );
