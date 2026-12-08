/** The renewal reminder email. SERVER ONLY.
 *
 *  Deliberately plain: what expires, when, and where to renew. It carries no
 *  link that signs anybody in and nothing about the amount — the price is on
 *  the pricing page, and a figure in an old email is a figure that goes stale.
 */

import { sendMail } from '@/app/lib/email';
import { escapeHtml } from '@/app/api/_lib/escapeHtml';
import type { InstitutionType, PlanType } from './catalog';

const PRODUCT_LABEL: Record<InstitutionType, string> = {
  ACADEMIC: 'Academic',
  COMPANY: 'Company',
  PUBLIC: 'Public sector',
};

const PLAN_LABEL: Record<PlanType, string> = {
  BASIC: 'Basic',
  STANDARD: 'Standard',
  PREMIUM: 'Premium',
};

function formatDate(d: Date): string {
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

export async function sendRenewalReminderEmail(input: {
  to: string;
  organization: string;
  product: InstitutionType | null;
  plan: PlanType | null;
  daysLeft: number;
  expiresAt: Date;
}) {
  const { to, organization, product, plan, daysLeft, expiresAt } = input;

  const when =
    daysLeft <= 0 ? 'today' : daysLeft === 1 ? 'tomorrow' : `in ${daysLeft} days`;

  const subscription = [
    product ? PRODUCT_LABEL[product] : null,
    plan ? PLAN_LABEL[plan] : null,
  ]
    .filter(Boolean)
    .join(' — ');

  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? '';
  const pricing = appUrl ? `${appUrl.replace(/\/$/, '')}/pricing` : null;

  return sendMail({
    to,
    subject:
      daysLeft <= 1
        ? `${organization}: your PES subscription expires ${when}`
        : `${organization}: your PES subscription renews in ${daysLeft} days`,
    html: `
<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;line-height:1.6;color:#1b1b28;max-width:560px;margin:0 auto;padding:8px">
  <h1 style="font-size:20px;font-weight:600;margin:0 0 4px">Your subscription renews ${escapeHtml(when)}</h1>
  <p style="font-size:15px;color:#4b4b5c;margin:0 0 24px">
    ${escapeHtml(organization)}${subscription ? ` · ${escapeHtml(subscription)}` : ''}
  </p>

  <table style="width:100%;border-collapse:collapse;font-size:14px;margin:0 0 24px">
    <tr>
      <td style="padding:10px 0;border-bottom:1px solid #ecebf3;color:#6b6b7b">Renewal date</td>
      <td style="padding:10px 0;border-bottom:1px solid #ecebf3;text-align:right;font-weight:600">${escapeHtml(formatDate(expiresAt))}</td>
    </tr>
    ${
      subscription
        ? `<tr>
      <td style="padding:10px 0;border-bottom:1px solid #ecebf3;color:#6b6b7b">Subscription</td>
      <td style="padding:10px 0;border-bottom:1px solid #ecebf3;text-align:right;font-weight:600">${escapeHtml(subscription)}</td>
    </tr>`
        : ''
    }
  </table>

  <p style="font-size:14px;color:#4b4b5c;margin:0 0 20px">
    Renewing keeps the models, evaluations and records available to everyone in your organization. If the
    subscription lapses, access closes until it is renewed — nothing is deleted.
  </p>

  ${
    pricing
      ? `<p style="margin:0 0 24px">
    <a href="${escapeHtml(pricing)}" style="display:inline-block;background:#2f2a8f;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:11px 22px;border-radius:8px">Renew now</a>
  </p>`
      : `<p style="font-size:14px;color:#4b4b5c;margin:0 0 24px">Renew from the Pricing page when you sign in.</p>`
  }

  <p style="font-size:13px;color:#8b8b99;margin:0">
    You are receiving this because you administer ${escapeHtml(organization)} on PES.
  </p>
</div>`,
  });
}
