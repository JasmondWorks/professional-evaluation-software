import prisma from "../../prisma.dev";
import { NextRequest, NextResponse } from "next/server";
import { tokenFromRequest } from "../../_lib/authGuard";
import { consoleViewer } from "../_scope";
import { INSTITUTION_TYPES, PLAN_TYPES } from "@/app/lib/billing/catalog";
import { RENEWAL_WARNING_DAYS } from "@/app/lib/billing/subscription";

export const dynamic = "force-dynamic";

/** Every purchase on the platform, what it bought, and whether it is still
 *  paid up — for the platform admin's subscription view.
 *
 *  The client, 23 and 29 November, on what this view has to say:
 *
 *    - the PRODUCT each organization bought (academic / company / public),
 *      and an organization "is not limited to just one product" — a firm with
 *      an academic institution may hold both;
 *    - their PLAN (Basic / Standard / Premium), of which they hold "one at a
 *      time" per product: migrating to another plan invalidates the previous
 *      one from the day it is paid for;
 *    - whether they are ACTIVE, i.e. paid for the current year — renewal
 *      falling 365 days after the purchase, or after a plan migration;
 *    - a total count of each product bought, and how many of those are active,
 *      broken down by plan.
 *
 *  `subscriptions_info` is the purchase ledger those answers come from: one row
 *  per payment, carrying the product (see the `product` column), the plan tier
 *  and the expiry. The `subscriptions` table is a PayPal-only mirror with no
 *  product on it, so it is not read here — /api/admin/overview still counts it
 *  for the dashboard's status tiles.
 *
 *  Because a plan migration writes a NEW row rather than editing the old one,
 *  "what is this organization on today" is the LATEST row per organization and
 *  product. The ledger is returned in full for the table; the counts are taken
 *  from the current rows only, so an org that has migrated twice counts once.
 */

type Ledger = {
  id: string;
  org_id: string | null;
  org: string | null;
  admin_name: string | null;
  admin_email: string;
  product: string | null;
  plan: string | null;
  status: string | null;
  amount: number | null;
  paid_at: string | null;
  expires_at: string | null;
  /** Negative once lapsed; null when no expiry was ever recorded. */
  daysLeft: number | null;
  active: boolean;
  /** True only on the newest row for this org + product — the one in force. */
  current: boolean;
};

const DAY = 24 * 60 * 60 * 1000;

/** Paid, as opposed to pending / cancelled / upgraded. Matches the definition
 *  /api/subscriptions/active already uses. */
const PAID_STATUSES = new Set(["success", "active"]);

/** Rows with no expiry are the client's own seeded and pre-billing
 *  organizations. `orgSubscription` treats a missing date as "no opinion" and
 *  lets them in rather than locking them out, and this view agrees with it —
 *  the table shows them as active with no renewal date, not as lapsed. */
function isActive(status: string | null, expiresAt: Date | null): boolean {
  if (!PAID_STATUSES.has((status ?? "").toLowerCase())) return false;
  return expiresAt === null || expiresAt.getTime() > Date.now();
}

export async function GET(req: NextRequest) {
  const auth = consoleViewer(tokenFromRequest(req));
  if (!auth.ok) return auth.response;
  if (!auth.viewer.isPlatform) {
    return NextResponse.json({ error: "Platform access required" }, { status: 403 });
  }

  // One org per purchase, and purchases are counted in the hundreds at most —
  // the whole ledger is read so the counts below are over everything, not over
  // a page of it.
  const [rows, orgs] = await Promise.all([
    prisma.subscriptions_info.findMany({
      orderBy: [{ paid_at: "desc" }, { created_at: "desc" }],
      select: {
        id: true,
        org_id: true,
        pesuser_name: true,
        pesuser_email: true,
        product: true,
        plan_name: true,
        plan_code: true,
        status: true,
        amount: true,
        paid_at: true,
        created_at: true,
        expires_at: true,
      },
    }),
    prisma.org.findMany({ select: { id: true, name: true, category: true } }),
  ]);

  const orgById = new Map(orgs.map((o) => [o.id, o]));

  /** The product a row bought. `product` is authoritative; rows written before
   *  that column existed fall back to their organization's category, which is
   *  correct for every organization holding a single product. */
  function productOf(row: (typeof rows)[number]): string | null {
    const explicit = (row.product ?? "").toUpperCase();
    if ((INSTITUTION_TYPES as readonly string[]).includes(explicit)) return explicit;
    const category = (orgById.get(row.org_id ?? "")?.category ?? "").toUpperCase();
    return (INSTITUTION_TYPES as readonly string[]).includes(category) ? category : null;
  }

  /** The plan tier. `plan_name` is what provisioning writes; `plan_code` is the
   *  tier on a storefront purchase and a PayPal plan id on a webhook row, so it
   *  is only trusted when it names a tier. */
  function planOf(row: (typeof rows)[number]): string | null {
    for (const candidate of [row.plan_name, row.plan_code]) {
      const upper = (candidate ?? "").toUpperCase();
      if ((PLAN_TYPES as readonly string[]).includes(upper)) return upper;
    }
    return null;
  }

  // Rows arrive newest first, so the first one seen for an org + product pair
  // is the one in force; everything after it is a superseded plan.
  const seen = new Set<string>();
  const ledger: Ledger[] = rows.map((row) => {
    const product = productOf(row);
    const plan = planOf(row);
    const key = `${row.org_id ?? row.pesuser_email}::${product ?? "?"}`;
    const current = !seen.has(key);
    seen.add(key);

    const expiresAt = row.expires_at;
    return {
      id: row.id,
      org_id: row.org_id,
      org: orgById.get(row.org_id ?? "")?.name ?? null,
      admin_name: row.pesuser_name,
      admin_email: row.pesuser_email,
      product,
      plan,
      status: row.status,
      amount: row.amount === null ? null : Number(row.amount),
      paid_at: (row.paid_at ?? row.created_at)?.toISOString() ?? null,
      expires_at: expiresAt?.toISOString() ?? null,
      daysLeft: expiresAt ? Math.floor((expiresAt.getTime() - Date.now()) / DAY) : null,
      active: isActive(row.status, expiresAt),
      current,
    };
  });

  // Counts over the rows in force only. "Bought" is the number of
  // organizations holding that product at all — an org that bought academic
  // and company counts once under each, which is the point of the column.
  const current = ledger.filter((r) => r.current);

  const byProduct = INSTITUTION_TYPES.map((product) => {
    const mine = current.filter((r) => r.product === product);
    const active = mine.filter((r) => r.active);
    return {
      product,
      bought: mine.length,
      active: active.length,
      lapsed: mine.length - active.length,
      // Active by plan: how many of this product's live subscriptions sit on
      // each tier. `unknown` is a paid row whose tier we cannot name (a PayPal
      // webhook row, which records a plan id and not a tier).
      activeByPlan: [
        ...PLAN_TYPES.map((plan) => ({ plan, count: active.filter((r) => r.plan === plan).length })),
        { plan: "UNKNOWN", count: active.filter((r) => r.plan === null).length },
      ],
      renewingSoon: active.filter((r) => r.daysLeft !== null && r.daysLeft <= RENEWAL_WARNING_DAYS).length,
    };
  });

  const unclassified = current.filter((r) => r.product === null);

  return NextResponse.json({
    ledger,
    summary: {
      byProduct,
      // Subscriptions in force whose product cannot be named — kept visible
      // rather than silently dropped from the totals.
      unclassified: { bought: unclassified.length, active: unclassified.filter((r) => r.active).length },
      totals: {
        bought: current.length,
        active: current.filter((r) => r.active).length,
        renewingSoon: current.filter((r) => r.active && r.daysLeft !== null && r.daysLeft <= RENEWAL_WARNING_DAYS).length,
        organizations: new Set(current.map((r) => r.org_id ?? r.admin_email)).size,
      },
      renewalWarningDays: RENEWAL_WARNING_DAYS,
    },
  });
}
