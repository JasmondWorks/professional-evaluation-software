/** Recording a purchase, and a migration from one plan to another. SERVER ONLY.
 *
 *  The client, 23 November, on what a plan change means:
 *
 *    "the plan (Basic, Standard or Premium) is one at a time to which they can
 *     migrate to any by paying for the plan and whichever they migrate to
 *     becomes their default as long as they paid for the plan with effect from
 *     the day of payment. So the plan they on before becomes invalid from the
 *     day they migrate to the new plan."
 *
 *    "The renewal is every 365 days (year) from the day they purchased the
 *     product and also from the day when a new plan is migrated to."
 *
 *  Three consequences, all of them handled here so no caller has to remember
 *  them:
 *
 *    1. A migration does not edit the old row. It ends it — status 'upgraded',
 *       expires_at = the day of payment, replaced_by = the new reference — and
 *       writes a new row. The ledger therefore reads as a history, and the
 *       platform admin's subscription view can show the plan in force per
 *       product (the newest row) and the plans before it.
 *    2. The new period runs 365 days from the payment, not from whatever was
 *       left of the old one. PayPal's own next_billing_time is preferred when
 *       it gives one; otherwise the catalogue interval is added to the payment
 *       date.
 *    3. The plan is one at a time PER PRODUCT. An organization holding the
 *       academic and the company product migrates each separately, so the row
 *       superseded is the one for the same product and no other.
 *
 *  `org.plan` and `pesuser.plan` are display copies of the tier (the sidebar,
 *  the pricing page's badge) and are moved with it; `subscriptions_info` stays
 *  the source of truth, which is what resolveEntitlements and
 *  /api/subscription-state read.
 */

import prisma from '@/app/api/prisma.dev';
import { addInterval } from './verify';
import { findPlan, type InstitutionType, type PlanType } from './catalog';

export type RecordedSubscription = {
  /** The reference of the row written. */
  reference: string;
  product: InstitutionType;
  plan: PlanType;
  expiresAt: Date;
  /** The reference of the subscription this one replaced, if any. */
  supersededReference: string | null;
};

/** Statuses that mean a row is a live subscription rather than a superseded,
 *  cancelled or unpaid one. Matches /api/subscriptions/active. */
const PAID_STATUSES = ['success', 'active'];

/** The subscription in force for an organization and product: the newest paid
 *  row that has not already been superseded. */
export async function currentSubscription(orgId: string, product: InstitutionType) {
  return prisma.subscriptions_info.findFirst({
    where: {
      org_id: orgId,
      product,
      status: { in: PAID_STATUSES },
      replaced_by: null,
    },
    orderBy: [{ paid_at: 'desc' }, { created_at: 'desc' }],
  });
}

/** Write a payment into the ledger, ending the plan it migrates away from.
 *
 *  Safe to call for a first purchase of a product as well as for a migration:
 *  with nothing to supersede it simply records the purchase. Idempotent on the
 *  payment reference — a webhook delivered twice, or a webhook arriving after
 *  the same payment was recorded at signup, updates the existing row instead
 *  of adding a second one.
 */
export async function recordPlanPayment(input: {
  orgId: string;
  product: InstitutionType;
  plan: PlanType;
  /** PayPal's subscription or order id. */
  reference: string;
  /** The day the money landed — the day the new period starts. */
  paidAt: Date;
  /** PayPal's next billing time where it gives one; otherwise null and the
   *  catalogue interval (365 days) is used. */
  expiresAt?: Date | null;
  /** Whole currency units, as stored. */
  amount?: number | null;
  adminEmail: string;
  adminName?: string | null;
  status?: string;
}): Promise<RecordedSubscription> {
  const plan = findPlan(input.product, input.plan);
  const expiresAt =
    input.expiresAt ??
    addInterval(input.paidAt, plan?.interval ?? 'YEAR', plan?.intervalCount ?? 1);

  const superseded = await currentSubscription(input.orgId, input.product);
  // A redelivered webhook for the payment we already recorded is not a
  // migration away from itself.
  const supersededReference =
    superseded && superseded.reference !== input.reference ? superseded.reference : null;

  await prisma.$transaction(async (tx) => {
    if (supersededReference) {
      await tx.subscriptions_info.update({
        where: { reference: supersededReference },
        data: {
          status: 'upgraded',
          // "becomes invalid from the day they migrate to the new plan" — the
          // old period ends on the day the new one was paid for, however much
          // of it was left.
          expires_at: input.paidAt,
          replaced_by: input.reference,
        },
      });
    }

    await tx.subscriptions_info.upsert({
      where: { reference: input.reference },
      create: {
        pesuser_email: input.adminEmail,
        pesuser_name: input.adminName ?? null,
        org_id: input.orgId,
        product: input.product,
        plan_code: input.plan,
        plan_name: input.plan.toLowerCase(),
        reference: input.reference,
        status: input.status ?? 'success',
        amount: input.amount ?? null,
        paid_at: input.paidAt,
        expires_at: expiresAt,
      },
      update: {
        product: input.product,
        plan_code: input.plan,
        plan_name: input.plan.toLowerCase(),
        status: input.status ?? 'success',
        paid_at: input.paidAt,
        expires_at: expiresAt,
        ...(input.amount === null || input.amount === undefined ? {} : { amount: input.amount }),
      },
    });

    // Display copies of the tier. The product is not moved: an organization
    // may hold more than one, and org.category is the one it was created
    // under — the per-purchase product lives on the ledger row above.
    await tx.org.update({
      where: { id: input.orgId },
      data: { plan: input.plan.toLowerCase(), updated_at: new Date() },
    });
    await tx.pesuser.updateMany({
      where: { org_id: input.orgId },
      data: { plan: input.plan.toLowerCase() },
    });
  });

  return {
    reference: input.reference,
    product: input.product,
    plan: input.plan,
    expiresAt,
    supersededReference,
  };
}
