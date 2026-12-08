-- Which product a subscription was bought for: ACADEMIC | COMPANY | PUBLIC.
--
-- The client, 23 November: "an organisation is not limited to just one
-- product" — a firm with an academic institution may buy both — "but the plan
-- (Basic, Standard or Premium) is one at a time". So the product belongs to
-- the purchase, not to the organization: org.category is a single column and
-- cannot describe an org that owns two products. plan_name already carries the
-- tier per purchase; this adds the other half, so the platform admin's
-- subscription view can count products bought and plans active.
--
-- Nullable, because rows written before this (and the PayPal webhook's own
-- 'PAYPAL_PLAN' rows, which never knew the institution type) have no honest
-- value to put here. The backfill below takes the org's category where there
-- is one, which is correct for every single-product org — i.e. all of them
-- today.
ALTER TABLE "subscriptions_info" ADD COLUMN IF NOT EXISTS "product" VARCHAR(20);

UPDATE "subscriptions_info" s
SET "product" = UPPER(o."category")
FROM "org" o
WHERE s."org_id" = o."id"
  AND s."product" IS NULL
  AND UPPER(o."category") IN ('ACADEMIC', 'COMPANY', 'PUBLIC');

-- The platform view groups by product, and the org detail view filters by org.
CREATE INDEX IF NOT EXISTS "subscriptions_info_product_idx" ON "subscriptions_info"("product");
CREATE INDEX IF NOT EXISTS "subscriptions_info_org_id_idx" ON "subscriptions_info"("org_id");
