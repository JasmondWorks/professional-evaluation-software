import { NextRequest, NextResponse } from "next/server";
import {
  recordPaypalCancellation,
  recordPaypalRenewal,
  recordPaypalSubscription,
} from "@/app/lib/billing/paypalLedger";

// PayPal has separate live/sandbox API hosts; verifying against sandbox in
// production would reject every real webhook (or worse, validate against the
// wrong environment's certs). PAYPAL_MODE must be set to "live" in production.
const PAYPAL_API_BASE =
  process.env.PAYPAL_MODE === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";

// The raw body is passed in rather than read here: a request body can only be
// consumed once, and POST below has already read it to parse the event. This
// function used to call request.text() a second time, which throws — so every
// delivery failed signature verification before any of it was recorded.
async function verifyWebhook(
  request: NextRequest,
  webhookId: string,
  webhookEventBody: string,
): Promise<boolean> {
  const certUrl = request.headers.get("paypal-cert-url")!;
  const authAlgo = request.headers.get("paypal-auth-algo")!;
  const transmissionId = request.headers.get("paypal-transmission-id")!;
  const transmissionTime = request.headers.get("paypal-transmission-time")!;
  const transmissionSig = request.headers.get("paypal-transmission-sig")!;

  // ====== Get Access Token ======
  const resp = await fetch(`${PAYPAL_API_BASE}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization:
        "Basic " +
        Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_SECRET}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

  const j = await resp.json();
  if (!resp.ok) throw new Error("Could not fetch access token");
  const accessToken = j.access_token;

  // ====== Verify Webhook Signature ======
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
        webhook_event: JSON.parse(webhookEventBody),
      }),
    }
  );

  const verifyJson = await verifyRes.json();
  return verifyRes.ok && verifyJson.verification_status === "SUCCESS";
}

// Deliberately public: PayPal calls this. Authenticated by signature, verified
// against PayPal's verify-webhook-signature endpoint.
export async function POST(req: NextRequest) {
  try {
    const webhookId = process.env.PAYPAL_WEBHOOK_ID!;
    const bodyText = await req.text();
    const webhookEvent = JSON.parse(bodyText);

    const isValid = await verifyWebhook(req, webhookId, bodyText);
    if (!isValid) {
      console.error("Invalid webhook signature");
      return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
    }

    const eventType = webhookEvent.event_type;
    const resource = webhookEvent.resource;
    console.log("Received PayPal webhook:", eventType);

    // ===== Handle Event Types =====
    //
    // Every branch here used to write its own raw SQL against columns
    // subscriptions_info does not have ('org', 'updated_at'), storing the
    // organization as 'N/A' and the plan as the literal 'PAYPAL_PLAN'. The
    // ledger module below is the single place that knows how to attribute a
    // payment, what a plan migration does to the plan before it, and that a
    // renewal restarts the 365 days — see app/lib/billing/paypalLedger.ts.
    switch (eventType) {
      case "BILLING.SUBSCRIPTION.CREATED":
      case "BILLING.SUBSCRIPTION.ACTIVATED": {
        const amountValue =
          resource.billing_info?.last_payment?.amount?.value ??
          resource.plan?.billing_cycles?.[0]?.pricing_scheme?.fixed_price?.value ??
          null;

        await recordPaypalSubscription({
          reference: resource.id,
          paypalPlanId: resource.plan_id ?? null,
          status: resource.status ?? null,
          paidAt: new Date(
            resource.billing_info?.last_payment?.time ?? resource.start_time ?? Date.now(),
          ),
          nextBillingTime: resource.billing_info?.next_billing_time
            ? new Date(resource.billing_info.next_billing_time)
            : null,
          amount: amountValue === null ? null : Number(amountValue),
          payerEmail: resource.subscriber?.email_address ?? null,
          payerName:
            [resource.subscriber?.name?.given_name, resource.subscriber?.name?.surname]
              .filter(Boolean)
              .join(" ") || null,
        });
        break;
      }

      case "BILLING.SUBSCRIPTION.PAYMENT.SUCCEEDED":
      case "PAYMENT.SALE.COMPLETED": {
        const reference = resource.billing_agreement_id ?? resource.id;
        const renewal = await recordPaypalRenewal({
          reference,
          paidAt: new Date(resource.update_time ?? resource.create_time ?? Date.now()),
          nextBillingTime: resource.billing_info?.next_billing_time
            ? new Date(resource.billing_info.next_billing_time)
            : null,
        });
        if (!renewal.renewed) {
          console.warn("paypal/webhook: payment for an unknown subscription", reference);
        }
        break;
      }

      case "BILLING.SUBSCRIPTION.CANCELLED": {
        await recordPaypalCancellation(resource.id);
        break;
      }

      default:
        console.log("Unhandled event type:", eventType);
    }

    return NextResponse.json({ received: true });
  } catch (err) {
    console.error("PayPal webhook error:", err);
    return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
  }
}
