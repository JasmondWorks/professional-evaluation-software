import { NextRequest, NextResponse } from "next/server";
import {
  recordPaypalCancellation,
  recordPaypalRenewal,
  recordPaypalSubscription,
} from "@/app/lib/billing/paypalLedger";

// PayPal has separate live/sandbox API hosts; verifying against sandbox in
// production would reject every real webhook. PAYPAL_MODE must be set to
// "live" in production.
const PAYPAL_API_BASE =
  process.env.PAYPAL_MODE === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";

// ✅ verify webhook using PayPal API
async function verifyWebhook(
  bodyText: string,
  request: NextRequest,
  webhookId: string
): Promise<boolean> {
  const certUrl = request.headers.get("paypal-cert-url");
  const authAlgo = request.headers.get("paypal-auth-algo");
  const transmissionId = request.headers.get("paypal-transmission-id");
  const transmissionTime = request.headers.get("paypal-transmission-time");
  const transmissionSig = request.headers.get("paypal-transmission-sig");

  if (!certUrl || !authAlgo || !transmissionId || !transmissionTime || !transmissionSig) {
    console.error("Missing PayPal headers");
    return false;
  }

  // 🔐 get access token
  const tokenRes = await fetch(`${PAYPAL_API_BASE}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization:
        "Basic " +
        Buffer.from(
          `${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_SECRET}`
        ).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

  const tokenJson = await tokenRes.json();
  if (!tokenRes.ok) {
    console.error("PayPal token error:", tokenJson);
    return false;
  }

  const accessToken = tokenJson.access_token;

  // 🔎 verify signature
  const verifyRes = await fetch(
    `${PAYPAL_API_BASE}/v1/notifications/verify-webhook-signature`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        auth_algo: authAlgo,
        cert_url: certUrl,
        transmission_id: transmissionId,
        transmission_sig: transmissionSig,
        transmission_time: transmissionTime,
        webhook_id: webhookId,
        webhook_event: JSON.parse(bodyText),
      }),
    }
  );

  const verifyJson = await verifyRes.json();
  return verifyRes.ok && verifyJson.verification_status === "SUCCESS";
}

// Deliberately public: a PayPal webhook, authenticated by signature.
export async function POST(req: NextRequest) {
  try {
    const webhookId = process.env.PAYPAL_WEBHOOK_ID!;
    const bodyText = await req.text();
    const webhookEvent = JSON.parse(bodyText);

    // ✅ verify signature
    const isValid = await verifyWebhook(bodyText, req, webhookId);
    if (!isValid) {
      console.error("❌ Invalid PayPal webhook signature");
      return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
    }

    const eventType = webhookEvent.event_type;
    const resource = webhookEvent.resource;

    console.log("📩 PayPal event:", eventType);

    // =====================================================
    // SUBSCRIPTION CREATED / ACTIVATED  (UPGRADE-AWARE)
    // =====================================================
    //
    // The upgrade-awareness, the attribution and the renewal arithmetic all
    // live in app/lib/billing/paypalLedger.ts now, shared with the other
    // webhook route (app/api/paypal/webhook) — the two held near-identical
    // copies of this logic and both wrote columns subscriptions_info does not
    // have ('org', 'started_at', 'updated_at'), so neither ever recorded
    // anything. Either URL may be the one registered in the PayPal dashboard,
    // so both are kept and both now behave identically.

    if (
      eventType === "BILLING.SUBSCRIPTION.CREATED" ||
      eventType === "BILLING.SUBSCRIPTION.ACTIVATED"
    ) {
      const amountValue =
        resource.billing_info?.last_payment?.amount?.value ??
        resource.plan?.billing_cycles?.[0]?.pricing_scheme?.fixed_price?.value ??
        null;

      await recordPaypalSubscription({
        reference: resource.id,
        paypalPlanId: resource.plan_id ?? null,
        status: resource.status ?? null,
        paidAt: new Date(
          resource.billing_info?.last_payment?.time ?? resource.create_time ?? Date.now(),
        ),
        nextBillingTime: resource.billing_info?.next_billing_time
          ? new Date(resource.billing_info.next_billing_time)
          : null,
        amount: amountValue === null ? null : Number(amountValue),
        payerEmail: resource.subscriber?.email_address ?? null,
        payerName:
          `${resource.subscriber?.name?.given_name ?? ""} ${
            resource.subscriber?.name?.surname ?? ""
          }`.trim() || null,
      });
    }

    // =====================================================
    // PAYMENT SUCCESS — the year starts again from this payment
    // =====================================================

    if (
      eventType === "BILLING.SUBSCRIPTION.PAYMENT.SUCCEEDED" ||
      eventType === "PAYMENT.SALE.COMPLETED"
    ) {
      const reference = resource.billing_agreement_id ?? resource.id;
      const renewal = await recordPaypalRenewal({
        reference,
        paidAt: new Date(resource.update_time ?? resource.create_time ?? Date.now()),
        nextBillingTime: resource.billing_info?.next_billing_time
          ? new Date(resource.billing_info.next_billing_time)
          : null,
      });
      if (!renewal.renewed) {
        console.warn("paypal-wehook: payment for an unknown subscription", reference);
      }
    }

    // =====================================================
    // CANCELLED
    // =====================================================

    if (eventType === "BILLING.SUBSCRIPTION.CANCELLED") {
      await recordPaypalCancellation(resource.id);
    }

    return NextResponse.json({ received: true });
  } catch (err) {
    console.error("🔥 PayPal webhook error:", err);
    return NextResponse.json(
      { error: "Webhook processing failed" },
      { status: 500 }
    );
  }
}
