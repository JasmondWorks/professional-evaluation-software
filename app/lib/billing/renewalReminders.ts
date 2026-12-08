/** Renewal reminders. SERVER ONLY.
 *
 *  The client, 23 November: "I will be glad if there's something like a reminder
 *  notification prior to their renewal date."
 *
 *  Until now the only warning was the banner in SubscriptionGate, which an
 *  administrator sees only if they happen to sign in during the last fortnight.
 *  This is the part that reaches them without them coming to look: an email to
 *  every administrator of the organization, and a bell notification for each of
 *  them, at four milestones before the renewal date.
 *
 *  Run it daily — app/api/cron/renewal-reminders is the entry point, and
 *  vercel.json schedules it. It is idempotent: every reminder sent is recorded
 *  in `subscription_reminders`, keyed on the subscription reference and the
 *  milestone, so running it twice in a day, or re-running it after a failure
 *  halfway through, sends nobody a second copy.
 *
 *  A reminder is about the subscription IN FORCE for each product. An
 *  organization holding two products is reminded about each on its own date,
 *  because each was bought on its own day — and a superseded plan (migrated
 *  away from) is never reminded about, since its expiry is the day the
 *  migration happened and nothing is owed on it.
 */

import prisma from '@/app/api/prisma.dev';
import { sendRenewalReminderEmail } from './renewalEmail';
import { normalizeInstitution, normalizePlan } from './catalog';

/** How far ahead of the renewal date to write, in days.
 *
 *  Descending, and a subscription first seen inside a milestone gets the
 *  closest one that applies — an organization 3 days from expiry is emailed
 *  once, not four times. The milestones it has already passed are recorded as
 *  handled so they cannot fire later.
 */
export const REMINDER_MILESTONES = [30, 14, 7, 1] as const;

const DAY = 24 * 60 * 60 * 1000;

/** Statuses that mean a row is a live subscription. Matches
 *  /api/subscriptions/active and planMigration. */
const PAID_STATUSES = ['success', 'active'];

export type ReminderOutcome = {
  reference: string;
  org: string | null;
  product: string | null;
  plan: string | null;
  daysLeft: number;
  milestone: number;
  recipients: string[];
  sent: boolean;
  error?: string;
};

export type SweepResult = {
  /** Subscriptions inside the reminder window at all. */
  considered: number;
  /** Reminders actually sent on this run. */
  sent: number;
  /** Already reminded at this milestone on an earlier run. */
  skipped: number;
  failed: number;
  outcomes: ReminderOutcome[];
};

/** Send every reminder that is due and has not been sent.
 *
 *  `now` is injectable so the sweep can be tested, and `dryRun` reports what
 *  would be sent without sending or recording anything. */
export async function sweepRenewalReminders(options?: {
  now?: Date;
  dryRun?: boolean;
}): Promise<SweepResult> {
  const now = options?.now ?? new Date();
  const dryRun = options?.dryRun ?? false;
  const widest = Math.max(...REMINDER_MILESTONES);

  // Everything live whose renewal falls inside the widest milestone. Rows with
  // no expiry are the client's own seeded and pre-billing organizations: they
  // are treated as active everywhere else precisely because no date is known,
  // and there is no date to remind them about either.
  const due = await prisma.subscriptions_info.findMany({
    where: {
      status: { in: PAID_STATUSES },
      replaced_by: null,
      expires_at: { gt: now, lte: new Date(now.getTime() + widest * DAY) },
      org_id: { not: null },
    },
    orderBy: { expires_at: 'asc' },
  });

  const result: SweepResult = { considered: due.length, sent: 0, skipped: 0, failed: 0, outcomes: [] };

  for (const row of due) {
    const expiresAt = row.expires_at!;
    // Ceiling, not floor: a subscription expiring in 30 hours has "2 days" left
    // and should get the 1-day reminder on its last day, not two days running.
    const daysLeft = Math.ceil((expiresAt.getTime() - now.getTime()) / DAY);

    const passed = REMINDER_MILESTONES.filter((m) => m >= daysLeft);
    if (passed.length === 0) continue;
    const milestone = Math.min(...passed);

    const already = await prisma.subscription_reminders.findUnique({
      where: {
        subscription_reference_days_before: {
          subscription_reference: row.reference,
          days_before: milestone,
        },
      },
      select: { id: true },
    });
    if (already) {
      result.skipped += 1;
      continue;
    }

    const org = row.org_id
      ? await prisma.org.findUnique({ where: { id: row.org_id }, select: { name: true, category: true } })
      : null;

    // Paying is the administrator's job, so they are who is written to. The
    // email on the subscription itself is included as well: an organization
    // provisioned from the storefront was bought by that address, and it is
    // not necessarily still an admin account.
    const admins = row.org_id
      ? await prisma.pesuser.findMany({
          where: { org_id: row.org_id, role: { in: ['admin', 'super-admin'] } },
          select: { id: true, name: true, email: true },
        })
      : [];

    const recipients = [...new Set([...admins.map((a) => a.email), row.pesuser_email].filter(Boolean))];

    const outcome: ReminderOutcome = {
      reference: row.reference,
      org: org?.name ?? null,
      product: row.product ?? null,
      plan: row.plan_name ?? null,
      daysLeft,
      milestone,
      recipients,
      sent: false,
    };

    if (dryRun) {
      result.outcomes.push(outcome);
      continue;
    }

    try {
      for (const to of recipients) {
        await sendRenewalReminderEmail({
          to,
          organization: org?.name ?? 'your organization',
          product: normalizeInstitution(row.product) ?? normalizeInstitution(org?.category ?? null),
          plan: normalizePlan(row.plan_name ?? null),
          daysLeft,
          expiresAt,
        });
      }

      // The bell, for whoever signs in before reading their email.
      if (admins.length > 0 && row.org_id) {
        await prisma.notifications.createMany({
          data: admins.map((admin) => ({
            user_id: admin.id,
            org_id: row.org_id,
            title: daysLeft <= 1 ? 'Subscription expires tomorrow' : `Subscription renews in ${daysLeft} days`,
            message:
              `Your ${row.plan_name ?? ''} plan expires on ` +
              `${expiresAt.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}. ` +
              'Renew from the Pricing page to keep access for everyone in your organization.',
          })),
        });
      }

      // Recorded last and for every milestone already passed, so a failure
      // above is retried on the next run rather than being marked as sent, and
      // so a subscription first seen close to expiry is not then reminded at
      // the wider milestones it has already gone past.
      await prisma.subscription_reminders.createMany({
        data: passed.map((m) => ({
          subscription_reference: row.reference,
          org_id: row.org_id,
          days_before: m,
          expires_at: expiresAt,
          sent_to: recipients.join(', ').slice(0, 255),
        })),
        skipDuplicates: true,
      });

      outcome.sent = true;
      result.sent += 1;
    } catch (err) {
      outcome.error = err instanceof Error ? err.message : 'Reminder failed';
      result.failed += 1;
      console.error(`renewalReminders: ${row.reference} failed`, err);
    }

    result.outcomes.push(outcome);
  }

  return result;
}
