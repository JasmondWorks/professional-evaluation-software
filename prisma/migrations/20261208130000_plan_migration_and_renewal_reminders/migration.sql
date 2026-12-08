-- Plan migration, and the ledger behind the renewal reminders.
--
-- The client, 23 November: a plan is held "one at a time to which they can
-- migrate to any by paying for the plan ... So the plan they on before becomes
-- invalid from the day they migrate to the new plan", and "the renewal is every
-- 365 days ... from the day when a new plan is migrated to".
--
-- A migration therefore ends the old subscription and starts a new one on the
-- day of payment, rather than editing the old row. `replaced_by` is the link
-- between the two: the reference of the subscription that superseded this one,
-- so the trail is readable both ways. /api/subscriptions/upgrade already wrote
-- to this column (and to a `next_plan` that was never wanted) against a table
-- that had neither — the route failed at runtime for as long as it existed.
ALTER TABLE "subscriptions_info" ADD COLUMN IF NOT EXISTS "replaced_by" VARCHAR(100);

-- The client, 23 November: "I will be glad if there's something like a reminder
-- notification prior to their renewal date."
--
-- One row per reminder actually sent, which is what makes the daily sweep
-- idempotent: it can run twice in a day, or be re-run after a failure, without
-- emailing anybody a second time. Keyed on the subscription and the milestone
-- (30 / 14 / 7 / 1 days out) rather than on a date, so a subscription that is
-- renewed and later approaches its next expiry is reminded again under its own
-- new reference.
CREATE TABLE IF NOT EXISTS "subscription_reminders" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    -- subscriptions_info.reference of the subscription being reminded about.
    "subscription_reference" VARCHAR(100) NOT NULL,
    "org_id" UUID,
    -- How many days before expiry this reminder was for: 30, 14, 7 or 1.
    "days_before" INTEGER NOT NULL,
    "expires_at" TIMESTAMP(6),
    -- Where it went, kept so a bounce can be traced back to a reminder.
    "sent_to" VARCHAR(255),
    "sent_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

    CONSTRAINT "subscription_reminders_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "subscription_reminders_unique"
    ON "subscription_reminders"("subscription_reference", "days_before");
CREATE INDEX IF NOT EXISTS "subscription_reminders_org_id_idx"
    ON "subscription_reminders"("org_id");
