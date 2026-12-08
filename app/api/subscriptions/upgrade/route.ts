/** Migrate an organization to another plan, against a payment for it.
 *
 *  The client, 23 November: a plan is held one at a time per product, an
 *  organization "can migrate to any by paying for the plan", the new one takes
 *  effect "from the day of payment", and the previous one "becomes invalid from
 *  the day they migrate". Renewal then runs 365 days from that day.
 *
 *  What this route used to do: set status = 'upgrade_pending' and write a
 *  `next_plan` column. Three things were wrong with it — the organization was
 *  never actually moved to the plan, neither `next_plan` nor the `provider`
 *  columns it then read back exist on subscriptions_info (so every call threw),
 *  and nothing checked that the new plan had been paid for. It now confirms the
 *  payment with PayPal first and records the migration through the one helper
 *  that knows what a migration means (app/lib/billing/planMigration.ts).
 */

// Reads the caller's token, so this can never be a static route: Next tries to
// prerender route handlers at build time, and reading headers there throws.
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import prisma from '../../prisma.dev';
import { authorize, tokenFromRequest } from '../../_lib/authGuard';
import { isModelAdmin } from '@/app/lib/models/access';
import {
  normalizeInstitution,
  normalizePlan,
  findPlan,
  type InstitutionType,
} from '@/app/lib/billing/catalog';
import { verifyPayment } from '@/app/lib/billing/verify';
import { recordPlanPayment, currentSubscription } from '@/app/lib/billing/planMigration';

export async function POST(req: NextRequest) {
  const auth = authorize(tokenFromRequest(req), {});
  if (!auth.ok) return auth.response;

  // Paying for the organization is the administrator's job, and the plan binds
  // everyone in it — the same test SubscriptionGate uses to decide who is
  // shown "Renew now".
  if (!isModelAdmin(auth.user.role)) {
    return NextResponse.json(
      { error: 'Only an organization administrator can change the plan.' },
      { status: 403 },
    );
  }

  const orgId = auth.user.orgId ? String(auth.user.orgId) : null;
  const email = auth.user.email ? String(auth.user.email) : null;
  if (!orgId) {
    return NextResponse.json({ error: 'This account is not attached to an organization.' }, { status: 403 });
  }
  if (!email) {
    return NextResponse.json({ error: 'No email on this account' }, { status: 403 });
  }

  const body = await req.json().catch(() => ({}));

  // `plan` is the tier being migrated to. `newPlan` is accepted too: that is
  // what the pricing page has always sent.
  const plan = normalizePlan(body.plan ?? body.newPlan ?? null);
  if (!plan) {
    return NextResponse.json(
      { error: 'Which plan? Expected one of basic, standard or premium.' },
      { status: 400 },
    );
  }

  // The PayPal subscription or order id for the new plan. Without it there is
  // no payment, and without a payment there is no migration — the previous
  // version of this route moved an organization on request alone.
  const reference = typeof body.reference === 'string' ? body.reference.trim() : '';
  if (!reference) {
    return NextResponse.json(
      { error: 'A PayPal payment reference for the new plan is required.' },
      { status: 400 },
    );
  }

  const org = await prisma.org.findUnique({
    where: { id: orgId },
    select: { name: true, category: true },
  });
  if (!org) {
    return NextResponse.json({ error: 'Organization not found.' }, { status: 404 });
  }

  // Which product is being migrated. An organization may hold more than one,
  // and the plan is one at a time per product, so the caller may say which;
  // the organization's own category is the default and covers every org
  // holding a single product.
  const product: InstitutionType | null =
    normalizeInstitution(body.product ?? null) ?? normalizeInstitution(org.category);
  if (!product) {
    return NextResponse.json(
      { error: 'Which product? Expected one of academic, company or public.' },
      { status: 400 },
    );
  }

  if (!findPlan(product, plan)) {
    return NextResponse.json(
      { error: 'That plan does not exist for this product.' },
      { status: 400 },
    );
  }

  // One payment buys one subscription. Without this the same reference could
  // be replayed to extend the year indefinitely, or presented by a second
  // organization.
  const alreadyUsed = await prisma.subscriptions_info.findUnique({
    where: { reference },
    select: { org_id: true },
  });
  if (alreadyUsed && alreadyUsed.org_id !== orgId) {
    return NextResponse.json(
      { error: 'That payment has already been used for another organization.' },
      { status: 409 },
    );
  }

  const verified = await verifyPayment(reference, { institutionType: product, plan });
  if (!verified.ok) {
    return NextResponse.json({ error: verified.reason }, { status: 402 });
  }

  const previous = await currentSubscription(orgId, product);

  const recorded = await recordPlanPayment({
    orgId,
    product,
    plan,
    reference: verified.payment.reference,
    paidAt: verified.payment.paidAt,
    expiresAt: verified.payment.expiresAt,
    amount: verified.payment.amount / 100,
    adminEmail: email,
    adminName: auth.user.name ? String(auth.user.name) : null,
  });

  return NextResponse.json({
    ok: true,
    product,
    plan,
    reference: recorded.reference,
    paidAt: verified.payment.paidAt.toISOString(),
    // The renewal date the client asked for: 365 days from the day of payment.
    renewsOn: recorded.expiresAt.toISOString(),
    previous: previous
      ? { plan: previous.plan_name, reference: previous.reference, endedOn: verified.payment.paidAt.toISOString() }
      : null,
  });
}
