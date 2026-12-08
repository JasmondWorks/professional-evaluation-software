"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { apiFetch } from "@/app/utils/apiFetch";
import {
  Alert,
  Badge,
  Card,
  CardBody,
  CardHeader,
  DataTable,
  PageHeader,
  Skeleton,
} from "@/app/components/ui";
import type { BadgeTone } from "@/app/components/ui/Badge";
import type { TableColumn } from "@/app/components/ui/Table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/app/components/ui/select";

// The platform admin's subscription view. The client, 23 and 29 November:
// show each organization's product (academic / company / public), their plan,
// and whether they are active — paid for the current year — plus a total count
// of each product bought and how many of those are active, by plan.
//
// An organization may hold more than one product, so a row here is a
// subscription, not an organization. A plan migration writes a new row, so by
// default only the row in force per organization and product is shown; the
// superseded ones are available behind the history filter, since the client's
// own framing is that the previous plan "becomes invalid from the day they
// migrate" — invalid, but part of the record.

type Row = {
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
  daysLeft: number | null;
  active: boolean;
  current: boolean;
};

type ProductSummary = {
  product: string;
  bought: number;
  active: number;
  lapsed: number;
  activeByPlan: { plan: string; count: number }[];
  renewingSoon: number;
};

type Overview = {
  ledger: Row[];
  summary: {
    byProduct: ProductSummary[];
    unclassified: { bought: number; active: number };
    totals: { bought: number; active: number; renewingSoon: number; organizations: number };
    renewalWarningDays: number;
  };
};

const titleCase = (value: string) => value.charAt(0) + value.slice(1).toLowerCase();

function formatDate(iso: string | null) {
  return iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "—";
}

/** The money column: amounts are stored in whole currency units, in USD. */
function formatAmount(amount: number | null) {
  if (amount === null) return "—";
  return amount.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 0 });
}

function StatTile({ label, value, hint, loading }: { label: string; value: number; hint?: string; loading: boolean }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <p className="text-sm text-muted">{label}</p>
      {loading ? (
        <Skeleton className="mt-2 h-8 w-16" />
      ) : (
        <p className="mt-1 text-3xl font-semibold text-strong tabular-nums">{value}</p>
      )}
      {hint && <p className="mt-1 text-xs text-muted">{hint}</p>}
    </div>
  );
}

/** One product's card: how many were bought, how many are still paid up, and
 *  the active ones split by the plan they sit on. */
function ProductCard({ summary, warningDays }: { summary: ProductSummary; warningDays: number }) {
  const named = summary.activeByPlan.filter((p) => p.plan !== "UNKNOWN" || p.count > 0);
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-4">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted">{titleCase(summary.product)}</h3>
        <Badge tone={summary.active > 0 ? "success" : "neutral"}>{summary.active} active</Badge>
      </div>

      <p className="text-3xl font-semibold text-strong tabular-nums">{summary.bought}</p>
      <p className="-mt-2 text-xs text-muted">
        bought{summary.lapsed > 0 ? ` · ${summary.lapsed} not paid for this year` : ""}
      </p>

      <dl className="flex flex-col gap-1 border-t border-line pt-3">
        {named.map((p) => (
          <div key={p.plan} className="flex items-center justify-between text-sm">
            <dt className="text-body">{p.plan === "UNKNOWN" ? "Plan not recorded" : titleCase(p.plan)}</dt>
            <dd className="font-medium text-strong tabular-nums">{p.count}</dd>
          </div>
        ))}
      </dl>

      {summary.renewingSoon > 0 && (
        <p className="text-xs text-warning-700">
          {summary.renewingSoon} renewing within {warningDays} days
        </p>
      )}
    </div>
  );
}

function statusBadge(row: Row): { tone: BadgeTone; label: string } {
  if (row.active) {
    if (row.daysLeft === null) return { tone: "success", label: "Active" };
    if (row.daysLeft <= 14) return { tone: "warning", label: `Renews in ${row.daysLeft}d` };
    return { tone: "success", label: "Active" };
  }
  const status = (row.status ?? "").toLowerCase();
  if (status === "upgraded") return { tone: "neutral", label: "Superseded" };
  if (status === "cancelled") return { tone: "neutral", label: "Cancelled" };
  if (status === "pending" || status === "upgrade_pending") return { tone: "info", label: "Pending payment" };
  return { tone: "danger", label: "Lapsed" };
}

export default function SubscriptionsPage() {
  const router = useRouter();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [product, setProduct] = useState<string | null>(null);
  const [state, setState] = useState<"current" | "active" | "lapsed" | "all">("current");

  useEffect(() => {
    apiFetch("/api/admin/subscriptions-overview")
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || "Failed to load subscriptions");
        }
        return res.json();
      })
      .then(setData)
      .catch((err) => setError(err.message));
  }, []);

  const loading = !data;

  const rows = useMemo(() => {
    const ledger = data?.ledger ?? [];
    return ledger.filter((row) => {
      if (product && row.product !== product) return false;
      if (state === "current") return row.current;
      if (state === "active") return row.current && row.active;
      if (state === "lapsed") return row.current && !row.active;
      return true;
    });
  }, [data, product, state]);

  const columns: TableColumn<Row>[] = [
    {
      key: "org",
      label: "Organization",
      minWidth: "200px",
      render: (row) => (
        <div className="flex flex-col">
          <span className="font-medium text-strong">{row.org ?? "—"}</span>
          <span className="text-xs text-muted">{row.admin_email}</span>
        </div>
      ),
    },
    {
      key: "product",
      label: "Product",
      render: (row) =>
        row.product ? <Badge tone="brand">{titleCase(row.product)}</Badge> : <span className="text-muted">—</span>,
    },
    {
      key: "plan",
      label: "Plan",
      render: (row) => (row.plan ? titleCase(row.plan) : <span className="text-muted">Not recorded</span>),
    },
    {
      key: "active",
      label: "Status",
      render: (row) => {
        const { tone, label } = statusBadge(row);
        return (
          <span className="flex items-center gap-2">
            <Badge tone={tone}>{label}</Badge>
            {!row.current && <span className="text-xs text-muted">previous plan</span>}
          </span>
        );
      },
    },
    { key: "paid_at", label: "Paid", render: (row) => formatDate(row.paid_at) },
    {
      key: "expires_at",
      label: "Renews",
      render: (row) =>
        row.expires_at ? formatDate(row.expires_at) : <span className="text-muted">No date recorded</span>,
    },
    { key: "amount", label: "Amount", align: "right", render: (row) => formatAmount(row.amount) },
  ];

  if (error) {
    return (
      <div className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6">
        <PageHeader title="Subscriptions" />
        <Alert tone="danger">{error}</Alert>
      </div>
    );
  }

  const summary = data?.summary;

  return (
    <div className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6">
      <PageHeader
        title="Subscriptions"
        subtitle="What every organization has bought, the plan they are on, and whether they are paid up for the current year."
      />

      <div className="flex flex-col gap-6">
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <StatTile label="Products bought" value={summary?.totals.bought ?? 0} loading={loading} />
          <StatTile label="Active" value={summary?.totals.active ?? 0} hint="paid for the current year" loading={loading} />
          <StatTile
            label="Renewing soon"
            value={summary?.totals.renewingSoon ?? 0}
            hint={`within ${summary?.renewalWarningDays ?? 14} days`}
            loading={loading}
          />
          <StatTile label="Organizations" value={summary?.totals.organizations ?? 0} loading={loading} />
        </div>

        <Card>
          <CardHeader>
            <h2 className="text-lg font-semibold text-strong">By product</h2>
            <p className="mt-0.5 text-sm text-muted">
              Each product bought, and how many of those are active, by plan. An organization may hold more than one
              product, so it is counted once under each — the plan is one at a time per product.
            </p>
          </CardHeader>
          <CardBody>
            {loading ? (
              <div className="grid gap-4 sm:grid-cols-3">
                <Skeleton className="h-52 w-full" />
                <Skeleton className="h-52 w-full" />
                <Skeleton className="h-52 w-full" />
              </div>
            ) : (
              <div className="grid gap-4 sm:grid-cols-3">
                {summary?.byProduct.map((p) => (
                  <ProductCard key={p.product} summary={p} warningDays={summary.renewalWarningDays} />
                ))}
              </div>
            )}
            {!loading && (summary?.unclassified.bought ?? 0) > 0 && (
              <p className="mt-4 text-sm text-muted">
                {summary!.unclassified.bought} subscription{summary!.unclassified.bought === 1 ? "" : "s"} could not be
                attributed to a product ({summary!.unclassified.active} active) — these are rows recorded before the
                product was captured against the payment.
              </p>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader>
            <h2 className="text-lg font-semibold text-strong">All subscriptions</h2>
            <p className="mt-0.5 text-sm text-muted">
              One row per product an organization holds. Renewal falls 365 days after the purchase, or after the day a
              new plan was migrated to.
            </p>
          </CardHeader>
          <CardBody>
            <DataTable
              columns={columns}
              data={rows}
              loading={loading}
              searchable
              searchKeys={["org", "admin_email", "admin_name", "product", "plan"]}
              searchPlaceholder="Search organizations…"
              emptyMessage="No subscriptions match these filters."
              onRowClick={(row) => row.org_id && router.push(`/organizations/${row.org_id}`)}
              toolbar={
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    value={product ?? "all"}
                    onValueChange={(value) => setProduct(value === "all" ? null : value)}
                  >
                    <SelectTrigger className="w-40">
                      <SelectValue placeholder="All products" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All products</SelectItem>
                      {(summary?.byProduct ?? []).map((p) => (
                        <SelectItem key={p.product} value={p.product}>
                          {titleCase(p.product)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Select value={state} onValueChange={(value) => setState(value as typeof state)}>
                    <SelectTrigger className="w-44">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="current">Current plans</SelectItem>
                      <SelectItem value="active">Active only</SelectItem>
                      <SelectItem value="lapsed">Not paid up</SelectItem>
                      <SelectItem value="all">Include plan history</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              }
            />
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
