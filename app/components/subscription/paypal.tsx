"use client";

import { memo, useCallback } from "react";
import { notify } from "@/lib/toast";
import { PayPalButtons } from "@paypal/react-paypal-js";
import { jwtDecode } from "jwt-decode";
import { getAccessToken } from '@/app/utils/auth';
import { apiFetch } from '@/app/utils/apiFetch';

// Static — hoisted so it's the same object reference on every render. The
// @paypal/react-paypal-js SDK tears down and rebuilds its button iframe
// whenever `style` or any of the callback props change identity, and an
// inline object/arrow function here is a *new* reference on every render of
// this component. The pricing page re-renders several times in quick
// succession right after mount (email, maintenance flag and active plan each
// land as separate state updates), which was tearing the buttons down
// mid-render and sometimes left them blank until a full page reload.
const BUTTON_STYLE = { layout: "vertical" as const, label: "subscribe" as const };

function SubscriptionButton({ plan, onRecorded }: { plan: string; onRecorded?: () => void }) {
  const createSubscription = useCallback(
    async () => {
      const token = getAccessToken();
      if (!token) throw new Error("Not authenticated");
      type MyJwtPayload = { userID: string; name: string };
      const { userID, name } = jwtDecode<MyJwtPayload>(token);

      const res = await apiFetch("/api/subByPaypal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan, userID, name }),
      });
      const sub = await res.json();
      if (sub.error) {
        throw new Error(sub.error);
      }
      // PayPal JS SDK expects actions.subscription.create from client
      // But instead you can return sub.id so PayPal picks up the subscription
      // If you want, you could also provide a direct JS-SDK create with plan_id
      return sub.paypal.id;
    },
    [plan],
  );

  // Approval at PayPal is not the end of it: the plan has to be recorded
  // against the organization, which is what starts the new 365 days and ends
  // the plan being migrated away from (the client, 23 November). The webhook
  // does the same thing and is idempotent on the reference, so this is the
  // fast path rather than the only one — if it fails, or PayPal has not
  // finished activating the subscription yet, the webhook still lands it.
  const onApprove = useCallback(
    async (data: { subscriptionID?: string | null }) => {
      const reference = data.subscriptionID;
      if (!reference) {
        notify.success("Subscription successful");
        return;
      }

      try {
        const res = await apiFetch("/api/subscriptions/upgrade", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ plan, reference }),
        });
        const body = await res.json().catch(() => ({}));

        if (res.ok) {
          const renews = body.renewsOn
            ? new Date(body.renewsOn).toLocaleDateString(undefined, {
                day: "numeric",
                month: "long",
                year: "numeric",
              })
            : null;
          notify.success(
            `You are now on the ${plan} plan`,
            renews ? `Renews on ${renews}.` : undefined,
          );
        } else {
          // Most often a subscription PayPal has accepted but not yet
          // activated. The payment is real either way, so this is not
          // reported as a failure.
          notify.success(
            "Payment received",
            "Your plan will be updated as soon as PayPal confirms it.",
          );
          console.warn("upgrade after approval:", body);
        }
      } catch (err) {
        console.error("Could not record the plan change:", err);
        notify.success(
          "Payment received",
          "Your plan will be updated as soon as PayPal confirms it.",
        );
      } finally {
        onRecorded?.();
      }
    },
    [plan, onRecorded],
  );

  const onError = useCallback((err: Record<string, unknown>) => {
    console.error("PayPal subscription error:", err);
    notify.error("Subscription could not be completed.");
  }, []);

  return (
    <PayPalButtons
      style={BUTTON_STYLE}
      createSubscription={createSubscription}
      onApprove={onApprove}
      onError={onError}
    />
  );
}

export default memo(SubscriptionButton);
