-- =========================================================================
-- SUPABASE DYNAMIC PG_CRON SCHEDULER: CONTROLLED 100% BY UI SETTINGS
-- =========================================================================
-- Run this script ONCE in Supabase Dashboard -> SQL Editor.
-- After this one-time setup, all changes made in the app's
-- "Financial Email Automation & Templates" modal (Active/Paused, Frequency,
-- Day of Week, Scheduled Time IST, Recipients, Template) take effect
-- automatically without ever editing or re-running SQL again.

-- 1. Enable required Supabase extensions
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

-- 2. Create/update the dynamic schedule evaluator function
CREATE OR REPLACE FUNCTION public.check_and_send_weekly_ledger_email()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_profile jsonb;
  v_enabled boolean;
  v_frequency text;
  v_day_of_week text;
  v_time_str text;
  v_recipients jsonb;
  v_last_sent_date text;
  v_last_sent_at timestamptz;
  v_now_ist timestamp;
  v_ist_date text;
  v_ist_weekday text;
  v_ist_day int;
  v_ist_last_day int;
  v_ist_minutes int;
  v_target_h int;
  v_target_m int;
  v_target_minutes int;
  v_day_matches boolean := false;
  v_updated_profile jsonb;
BEGIN
  -- Read live UI configuration from public.company_settings
  SELECT profile INTO v_profile
  FROM public.company_settings
  WHERE id = 'weekly_email_settings'
  LIMIT 1;

  IF v_profile IS NULL THEN
    RETURN 'skip: weekly_email_settings not configured yet';
  END IF;

  v_enabled := COALESCE((v_profile->>'enabled')::boolean, true);
  IF NOT v_enabled THEN
    RETURN 'skip: automated email digest is paused in UI settings';
  END IF;

  v_recipients := v_profile->'recipients';
  IF v_recipients IS NULL OR jsonb_typeof(v_recipients) <> 'array' OR jsonb_array_length(v_recipients) = 0 THEN
    RETURN 'skip: no recipients configured';
  END IF;

  v_frequency := COALESCE(NULLIF(trim(v_profile->>'frequency'), ''), 'weekly');
  v_day_of_week := COALESCE(NULLIF(trim(v_profile->>'dayOfWeek'), ''), 'Sunday');
  v_time_str := COALESCE(NULLIF(trim(v_profile->>'timeStr'), ''), '10:00');
  v_last_sent_date := v_profile->>'lastAutoSentDateIst';

  -- Current time in IST (Asia/Kolkata)
  v_now_ist := NOW() AT TIME ZONE 'Asia/Kolkata';
  v_ist_date := to_char(v_now_ist, 'YYYY-MM-DD');
  v_ist_weekday := trim(to_char(v_now_ist, 'FMDay'));
  v_ist_day := EXTRACT(DAY FROM v_now_ist)::int;
  v_ist_last_day := EXTRACT(DAY FROM (date_trunc('month', v_now_ist) + INTERVAL '1 month - 1 day'))::int;
  v_ist_minutes := (EXTRACT(HOUR FROM v_now_ist)::int * 60) + EXTRACT(MINUTE FROM v_now_ist)::int;

  -- Prevent duplicate sends on the same IST day
  IF v_last_sent_date = v_ist_date THEN
    RETURN 'skip: already sent today (' || v_ist_date || ' IST)';
  END IF;

  -- Match Frequency & Day
  IF v_frequency = 'daily' THEN
    v_day_matches := true;
  ELSIF v_frequency = 'weekly' THEN
    v_day_matches := lower(v_ist_weekday) = lower(v_day_of_week);
  ELSIF v_frequency = 'biweekly' THEN
    IF lower(v_ist_weekday) = lower(v_day_of_week) THEN
      IF (v_profile->>'lastAutoSentAt') IS NULL OR trim(v_profile->>'lastAutoSentAt') = '' THEN
        v_day_matches := true;
      ELSE
        BEGIN
          v_last_sent_at := (v_profile->>'lastAutoSentAt')::timestamptz;
          v_day_matches := (NOW() - v_last_sent_at) >= INTERVAL '13 days';
        EXCEPTION WHEN OTHERS THEN
          v_day_matches := true;
        END;
      END IF;
    END IF;
  ELSIF v_frequency = 'monthly_1st' THEN
    v_day_matches := (v_ist_day = 1);
  ELSIF v_frequency = 'monthly_15th' THEN
    v_day_matches := (v_ist_day = 15);
  ELSIF v_frequency = 'monthly_end' THEN
    v_day_matches := (v_ist_day = v_ist_last_day);
  ELSE
    v_day_matches := lower(v_ist_weekday) = lower(v_day_of_week);
  END IF;

  IF NOT v_day_matches THEN
    RETURN 'skip: today (' || v_ist_weekday || ' ' || v_ist_date || ' IST) does not match ' || v_frequency || '/' || v_day_of_week;
  END IF;

  -- Parse scheduled HH:MM (IST) and allow a 3-hour dispatch window
  v_target_h := COALESCE(NULLIF(split_part(v_time_str, ':', 1), '')::int, 10);
  v_target_m := COALESCE(NULLIF(split_part(v_time_str, ':', 2), '')::int, 0);
  v_target_minutes := (v_target_h * 60) + v_target_m;

  IF v_ist_minutes < v_target_minutes THEN
    RETURN 'skip: current IST time (' || to_char(v_now_ist, 'HH24:MI') || ') is before ' || v_time_str || ' IST';
  END IF;

  IF v_ist_minutes >= (v_target_minutes + 180) THEN
    RETURN 'skip: past dispatch window for ' || v_time_str || ' IST';
  END IF;

  -- Record dispatch timestamp before calling HTTP POST to prevent duplicates
  v_updated_profile := v_profile
    || jsonb_build_object(
         'lastAutoSentAt', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'lastAutoSentDateIst', v_ist_date
       );

  UPDATE public.company_settings
  SET profile = v_updated_profile,
      updated_at = NOW()
  WHERE id = 'weekly_email_settings';

  PERFORM net.http_post(
    url := 'https://dsyicahqdiavaidsjmvl.supabase.co/functions/v1/send-weekly-ledger-summary',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', 'sb_publishable_1xz2VR6veUpoVGMxjtC18Q_1CRofOJn',
      'Authorization', 'Bearer sb_publishable_1xz2VR6veUpoVGMxjtC18Q_1CRofOJn'
    ),
    body := '{}'::jsonb
  );

  RETURN 'dispatched: ' || v_frequency || ' / ' || v_day_of_week || ' at ' || v_time_str || ' IST';
END;
$$;

-- 3. Remove any previous hardcoded cron job and register the dynamic 30-minute check
-- Runs at :00 and :30 every hour (matching every :00 and :30 IST slot in the UI)
DO $$
BEGIN
  PERFORM cron.unschedule('weekly-tisha-ledger-email-summary');
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

SELECT cron.schedule(
  'weekly-tisha-ledger-email-summary',
  '0,30 * * * *',
  $$SELECT public.check_and_send_weekly_ledger_email();$$
);

-- =========================================================================
-- HELPER COMMANDS FOR MONITORING & TESTING
-- =========================================================================
-- Check active cron job:
-- SELECT jobid, jobname, schedule, active FROM cron.job;
--
-- Check what the evaluator sees right now (safe dry check unless currently due):
-- SELECT public.check_and_send_weekly_ledger_email();
--
-- View cron execution logs:
-- SELECT * FROM cron.job_run_details ORDER BY start_time DESC LIMIT 10;
