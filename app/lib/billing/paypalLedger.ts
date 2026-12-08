/** Writing PayPal webhook events into the subscription ledger. SERVER ONLY.
 *
 *  Both webhook routes (app/api/paypal/webhook and the older, typo'd
 *  app/api/paypal-wehook — either may be the URL registered in the PayPal
 *  dashboard) used to write their own raw INSERT into subscriptions_info, and
 *  both wrote columns the table does not have:
 *
 *      INSERT INTO subscriptions_info (..., org, ...) VALUES (..., 'N/A', ...)
 *
 *  `org` does not exist (the column is `org_id`), nor do `updated_at`,
 *  `started_at` or `replaced_by` as they used them, so every delivery threw and
 *  nothing was recorded. The plan was stored as the literal 'PAYPAL_PLAN' and
 *  the organization as 'N/A', so even had it worked the row could not have been
 *  attributed to anybody.
 *
 *  This is the one place that translates a PayPal event into a ledger row. It
 *  resolves which organization paid, turns PayPal's plan id back into a product
 *  and tier through the catalogue, and then defers to recordPlanPayment so that
 *  a webhook-driven plan change ends the previous plan exactly as an in-app one
 *  does.
 */

import prisma from '@/app/api/prisma.dev';
import { findByPaypalPlanId, normalizeInstitution, normalizePlan } from './catalog';
import { addInterval } from './verify';
import { recordPlanPayment } from './planMigration';

type Resolved = {
  orgId: string | null;
  adminEmail: string;
  adminName: string | null;
};

/** Who this payment belongs to.
 *
 *  Three routes to an answer, in order of how much we trust them: the ledger
 *  row for this reference if it has been seen before; the `subscriptions` row
 *  /api/subByPaypal writes when the subscription is created in-app, which
 *  carries the paying user; and finally the payer's own email address, which is
 *  all an off-site purchase gives us and need not match the administrator's.
 */
async function resolvePayer(reference: string, payerEmail: string | null, payerName: string | null): Promise<Resolved> {
  const existing = await prisma.subscriptions_info.findUnique({
    where: { reference },
    select: { org_id: true, pesuser_email: true, pesuser_name: true },
  });
  if (existing?.org_id) {
    return { orgId: existing.org_id, adminEmail: existing.pesuser_email, adminName: existing.pesuser_name };
  }

  const inApp = await prisma.subscriptions.findUnique({
    where: { paypal_subscription_id: reference },
    select: { pesuser: { select: { org_id: true, email: true, name: true } } },
  });
  if (inApp?.pesuser?.org_id) {
    return {
      orgId: inApp.pesuser.org_id,
      adminEmail: inApp.pesuser.email,
      adminName: inApp.pesuser.name,
    };
  }

  if (payerEmail) {
    const byEmail = await prisma.pesuser.findUnique({
      where: { email: payerEmail },
      select: { org_id: true, email: true, name: true },
    });
    if (byEmail?.org_id) {
      return { orgId: byEmail.org_id, adminEmail: byEmail.email, adminName: byEmail.name };
    }
  }

  return { orgId: null, adminEmail: payerEmail ?? 'unknown@paypal', adminName: payerName };
}

/** A subscription created or activated at PayPal.
 *
 *  Attributable payments go through recordPlanPayment, which supersedes the
 *  plan being migrated away from and dates the new period from the payment.
 *  One that cannot be attributed to an organization is still recorded — with
 *  the columns that do exist — so the money is visible in the platform admin's
 *  view as unattributed rather than lost. */
export async function recordPaypalSubscription(event: {
  reference: string;
  paypalPlanId: string | null;
  status: string | null;
  paidAt: Date;
  nextBillingTime?: Date | null;
  /** Whole currency units. */
  amount?: number | null;
  payerEmail?: string | null;
  payerName?: string | null;
}): Promise<{ recorded: boolean; reason?: string }> {
  const { orgId, adminEmail, adminName } = await resolvePayer(
    event.reference,
    event.payerEmail ?? null,
    event.payerName ?? null,
  );

  const catalogued = findByPaypalPlanId(event.paypalPlanId);

  // A plan id that is not in the catalogue (one created by hand in the PayPal
  // dashboard, or a live id while the catalogue still holds sandbox ones)
  // leaves the tier unknown. The organization's own record is the fallback.
  let product = catalogued?.institutionType ?? null;
  let plan = catalogued?.plan ?? null;

  if (orgId && (!product || !plan)) {
    const org = await prisma.org.findUnique({ where: { id: orgId }, select: { category: true, plan: true } });
    product = product ?? normalizeInstitution(org?.category ?? null);
    plan = plan ?? normalizePlan(org?.plan ?? null);
  }

  if (orgId && product && plan) {
    await recordPlanPayment({
      orgId,
      product,
      plan,
      reference: event.reference,
      paidAt: event.paidAt,
      expiresAt: event.nextBillingTime ?? null,
      amount: event.amount ?? null,
      adminEmail,
      adminName,
      // PayPal's own vocabulary is upper case ('ACTIVE'); the ledger's is lower
      // case, and 'success' is what the rest of the app tests for.
      status: (event.status ?? '').toUpperCase() === 'ACTIVE' ? 'success' : 'pending',
    });
    return { recorded: true };
  }

  const expiresAt = event.nextBillingTime ?? addInterval(event.paidAt, 'YEAR', 1);
  await prisma.subscriptions_info.upsert({
    where: { reference: event.reference },
    create: {
      pesuser_email: adminEmail,
      pesuser_name: adminName,
      org_id: orgId,
      product,
      plan_code: event.paypalPlanId ?? 'unknown',
      plan_name: plan?.toLowerCase() ?? null,
      reference: event.reference,
      status: (event.status ?? '').toUpperCase() === 'ACTIVE' ? 'success' : 'pending',
      amount: event.amount ?? null,
      paid_at: event.paidAt,
      expires_at: expiresAt,
    },
    update: {
      status: (event.status ?? '').toUpperCase() === 'ACTIVE' ? 'success' : 'pending',
      paid_at: event.paidAt,
      expires_at: expiresAt,
    },
  });

  console.warn(
    `paypalLedger: recorded ${event.reference} without attribution (org=${orgId ?? 'none'}, plan=${event.paypalPlanId ?? 'none'})`,
  );
  return { recorded: true, reason: 'unattributed' };
}

/** A renewal payment: the year starts again from the day the money landed.
 *
 *  The client, 23 November: "the renewal is every 365 days (year) from the day
 *  they purchased the product". The old handlers moved `paid_at` and left
 *  `expires_at` where it was, so a renewed organization stayed on its original
 *  expiry and was locked out on the old date despite having paid. */
export async function recordPaypalRenewal(input: {
  reference: string;
  paidAt: Date;
  nextBillingTime?: Date | null;
}): Promise<{ renewed: boolean }> {
  const row = await prisma.subscriptions_info.findUnique({
    where: { reference: input.reference },
    select: { id: true },
  });
  if (!row) return { renewed: false };

  await prisma.subscriptions_info.update({
    where: { reference: input.reference },
    data: {
      status: 'success',
      paid_at: input.paidAt,
      expires_at: input.nextBillingTime ?? addInterval(input.paidAt, 'YEAR', 1),
      // A renewal of this subscription is not a migration away from it.
      replaced_by: null,
    },
  });
  return { renewed: true };
}

export async function recordPaypalCancellation(reference: string): Promise<void> {
  await prisma.subscriptions_info.updateMany({
    where: { reference },
    data: { status: 'cancelled' },
  });
}
