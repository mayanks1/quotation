/**
 * Automated Financial Email Digest Dispatcher
 *
 * Reads the live configuration from Supabase (`company_settings.id = 'weekly_email_settings'`),
 * checks whether the current IST date & time matches the configured schedule
 * (e.g., Weekly -> Every Sunday at 10:00 AM IST), prevents duplicate sends on the same IST day,
 * and invokes the `send-weekly-ledger-summary` Supabase Edge Function with valid auth headers.
 *
 * Usage:
 *   node scripts/dispatch-weekly-email.mjs
 *   node scripts/dispatch-weekly-email.mjs --dry-run
 *   node scripts/dispatch-weekly-email.mjs --dry-run --now-iso=2026-12-13T04:35:00Z
 *   node scripts/dispatch-weekly-email.mjs --force
 */

const SUPABASE_URL =
  process.env.SUPABASE_URL ||
  process.env.VITE_SUPABASE_URL ||
  'https://dsyicahqdiavaidsjmvl.supabase.co';

const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY ||
  'sb_publishable_1xz2VR6veUpoVGMxjtC18Q_1CRofOJn';

const args = process.argv.slice(2);
const isDryRun = args.includes('--dry-run');
const isForce = args.includes('--force');
const nowIsoArg = args.find((a) => a.startsWith('--now-iso='));
const now = nowIsoArg ? new Date(nowIsoArg.split('=')[1]) : new Date();

if (Number.isNaN(now.getTime())) {
  console.error('Invalid --now-iso value provided.');
  process.exit(1);
}

function getIstParts(date) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });

  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      parts[part.type] = part.value;
    }
  }

  const year = parseInt(parts.year, 10);
  const month = parseInt(parts.month, 10);
  const day = parseInt(parts.day, 10);
  const hour = parseInt(parts.hour, 10);
  const minute = parseInt(parts.minute, 10);
  const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  return {
    year,
    month,
    day,
    weekday: parts.weekday,
    hour,
    minute,
    istDateStr: `${parts.year}-${parts.month}-${parts.day}`,
    istTimeStr: `${parts.hour}:${parts.minute}`,
    istMinutesOfDay: hour * 60 + minute,
    lastDayOfMonth,
  };
}

function evaluateSchedule(profile, ist, currentDate) {
  if (profile.enabled === false) {
    return { shouldSend: false, reason: 'Automated email digest is paused in settings.' };
  }

  const recipients = Array.isArray(profile.recipients)
    ? profile.recipients.map((r) => String(r).trim()).filter(Boolean)
    : [];

  if (recipients.length === 0) {
    return { shouldSend: false, reason: 'No recipient email addresses configured.' };
  }

  const frequency = profile.frequency || 'weekly';
  const dayOfWeek = profile.dayOfWeek || 'Sunday';
  const timeStr = profile.timeStr || '10:00';

  if (profile.lastAutoSentDateIst === ist.istDateStr) {
    return {
      shouldSend: false,
      reason: `Already dispatched automatically today (${ist.istDateStr} IST).`,
    };
  }

  let dayMatches = false;
  switch (frequency) {
    case 'daily':
      dayMatches = true;
      break;
    case 'weekly':
      dayMatches = ist.weekday.toLowerCase() === dayOfWeek.toLowerCase();
      break;
    case 'biweekly': {
      const weekdayOk = ist.weekday.toLowerCase() === dayOfWeek.toLowerCase();
      if (!weekdayOk) {
        dayMatches = false;
      } else if (!profile.lastAutoSentAt) {
        dayMatches = true;
      } else {
        const lastMs = Date.parse(profile.lastAutoSentAt);
        const daysSince = Number.isFinite(lastMs)
          ? (currentDate.getTime() - lastMs) / (1000 * 60 * 60 * 24)
          : 999;
        dayMatches = daysSince >= 13;
      }
      break;
    }
    case 'monthly_1st':
      dayMatches = ist.day === 1;
      break;
    case 'monthly_15th':
      dayMatches = ist.day === 15;
      break;
    case 'monthly_end':
      dayMatches = ist.day === ist.lastDayOfMonth;
      break;
    default:
      dayMatches = ist.weekday.toLowerCase() === dayOfWeek.toLowerCase();
  }

  if (!dayMatches) {
    return {
      shouldSend: false,
      reason: `Today (${ist.weekday} ${ist.istDateStr} IST) does not match configured schedule (${frequency}, ${dayOfWeek}).`,
    };
  }

  const [hStr, mStr] = timeStr.split(':');
  const targetH = parseInt(hStr || '10', 10);
  const targetM = parseInt(mStr || '0', 10);
  const targetMinutes = targetH * 60 + targetM;
  const windowMinutes = 180; // 3-hour catch-up window to tolerate cron jitter

  if (ist.istMinutesOfDay < targetMinutes) {
    return {
      shouldSend: false,
      reason: `Current IST time (${ist.istTimeStr}) is before scheduled time (${timeStr} IST).`,
    };
  }

  if (ist.istMinutesOfDay >= targetMinutes + windowMinutes) {
    return {
      shouldSend: false,
      reason: `Current IST time (${ist.istTimeStr}) is past the ${windowMinutes}-minute dispatch window for ${timeStr} IST.`,
    };
  }

  return {
    shouldSend: true,
    reason: `Matches schedule (${frequency}, ${dayOfWeek} at ${timeStr} IST).`,
  };
}

async function main() {
  const ist = getIstParts(now);
  console.log(`[Weekly Email Check] Current IST: ${ist.weekday} ${ist.istDateStr} ${ist.istTimeStr}`);

  // 1. Fetch settings from company_settings
  const settingsRes = await fetch(
    `${SUPABASE_URL}/rest/v1/company_settings?id=eq.weekly_email_settings&select=id,profile,updated_at`,
    {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      },
    }
  );

  if (!settingsRes.ok) {
    const errText = await settingsRes.text();
    throw new Error(`Failed to fetch weekly_email_settings (${settingsRes.status}): ${errText}`);
  }

  const rows = await settingsRes.json();
  const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  const profile = (row && row.profile) || {
    enabled: true,
    frequency: 'weekly',
    dayOfWeek: 'Sunday',
    timeStr: '10:00',
    recipients: ['ms960000@gmail.com'],
    dispatchMethod: 'edge_function',
  };

  console.log(
    `[Weekly Email Config] enabled=${profile.enabled !== false}, frequency=${profile.frequency || 'weekly'}, day=${profile.dayOfWeek || 'Sunday'}, time=${profile.timeStr || '10:00'} IST, method=${profile.dispatchMethod || 'edge_function'}, lastAutoSentDateIst=${profile.lastAutoSentDateIst || 'never'}`
  );

  const check = evaluateSchedule(profile, ist, now);
  if (!isForce && !check.shouldSend) {
    console.log(`[Skip] ${check.reason}`);
    return;
  }

  console.log(`[Dispatch] ${isForce ? 'Forced run requested.' : check.reason}`);

  if (isDryRun) {
    console.log('[Dry Run] Would invoke send-weekly-ledger-summary and update lastAutoSentAt.');
    return;
  }

  // 2. Trigger the Edge Function
  const fnRes = await fetch(`${SUPABASE_URL}/functions/v1/send-weekly-ledger-summary`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    },
    body: JSON.stringify({}),
  });

  const fnData = await fnRes.json().catch(async () => ({ raw: await fnRes.text() }));
  console.log('[Edge Function Response]', JSON.stringify(fnData));

  if (!fnRes.ok || fnData.success === false) {
    throw new Error(`Edge Function failed (${fnRes.status}): ${JSON.stringify(fnData)}`);
  }

  if (fnData.method === 'preview_only') {
    throw new Error(
      'Edge Function returned preview_only: neither RESEND_API_KEY nor Google Apps Script Webhook URL is active.'
    );
  }

  // 3. Record lastAutoSentAt & lastAutoSentDateIst so it won't double-send today
  const updatedProfile = {
    ...profile,
    lastAutoSentAt: now.toISOString(),
    lastAutoSentDateIst: ist.istDateStr,
  };

  const updateRes = await fetch(
    `${SUPABASE_URL}/rest/v1/company_settings`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        Prefer: 'resolution=merge-duplicates',
      },
      body: JSON.stringify({
        id: 'weekly_email_settings',
        profile: updatedProfile,
        updated_at: new Date().toISOString(),
      }),
    }
  );

  if (!updateRes.ok) {
    const errText = await updateRes.text();
    console.warn(`Warning: Email sent, but failed to persist lastAutoSentAt (${updateRes.status}): ${errText}`);
  } else {
    console.log(`[Success] Updated lastAutoSentDateIst=${ist.istDateStr} in company_settings.`);
  }
}

main().catch((err) => {
  console.error('[Weekly Email Error]', err);
  process.exit(1);
});

