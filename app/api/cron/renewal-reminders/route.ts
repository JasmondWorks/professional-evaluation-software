/** The daily renewal-reminder sweep.
 *
 *  Scheduled by vercel.json (08:00 UTC daily). Vercel Cron sends a GET with
 *  `Authorization: Bearer $CRON_SECRET`, which is the only thing that may run
 *  this unattended — the sweep sends email, so an open endpoint is an open
 *  mailer. A platform admin may also run it by hand from their own token, which
 *  is how it gets tested without waiting for 08:00.
 *
 *  `?dryRun=1` reports what would be sent and sends nothing.
 *
 *  Safe to call repeatedly: every reminder is recorded, and the sweep skips
 *  what it has already sent. See app/lib/billing/renewalReminders.ts.
 */

export const dynamic = 'force-dynamic';
// The sweep emails every administrator of every organization inside the
// window, so it needs more than the default serverless 10s on a busy day.
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { tokenFromRequest, verifyToken } from '@/app/api/_lib/authGuard';
import { sweepRenewalReminders } from '@/app/lib/billing/renewalReminders';

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  const bearer = tokenFromRequest(req);

  // Vercel Cron's own call.
  if (secret && bearer === secret) return true;

  // A platform admin running it manually.
  const user = verifyToken(bearer);
  if (user?.role === 'super-admin') return true;

  return false;
}

async function run(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: 'Not authorized to run this job.' }, { status: 401 });
  }

  const dryRun = ['1', 'true'].includes(
    (new URL(req.url).searchParams.get('dryRun') ?? '').toLowerCase(),
  );

  try {
    const result = await sweepRenewalReminders({ dryRun });
    console.log(
      `renewal-reminders: considered ${result.considered}, sent ${result.sent}, skipped ${result.skipped}, failed ${result.failed}${dryRun ? ' (dry run)' : ''}`,
    );
    return NextResponse.json({ ok: true, dryRun, ...result });
  } catch (err) {
    console.error('renewal-reminders: sweep failed', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Sweep failed' },
      { status: 500 },
    );
  }
}

export async function GET(req: NextRequest) {
  return run(req);
}

// POST as well, so it can be triggered from a button or a one-off curl without
// a query string being mistaken for a browser visit.
export async function POST(req: NextRequest) {
  return run(req);
}
