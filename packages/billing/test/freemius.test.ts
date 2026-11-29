import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createFreemiusProvider } from "../src/freemius";

const ENV = {
  FREEMIUS_PRODUCT_ID: "123",
  FREEMIUS_API_KEY: "api-key",
  FREEMIUS_SECRET_KEY: "secret-key",
  FREEMIUS_PUBLIC_KEY: "pk_test",
  FREEMIUS_PLAN_MAP: JSON.stringify({ v1: "plan_9", v2: "plan_10" }),
} as NodeJS.ProcessEnv;

function signature(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

test("createCheckoutSession builds the hosted URL with the mapped plan", async () => {
  const provider = createFreemiusProvider({ env: ENV });
  const result = await provider.createCheckoutSession({
    userId: "u1",
    userEmail: "a@example.com",
    packageId: "p1",
    packageName: "Bronze",
    providerPriceId: "v1",
    successUrl: "https://reponyx.bond/billing/success",
    cancelUrl: "https://reponyx.bond/billing/cancel",
  });
  const url = new URL(result.url);
  assert.equal(
    url.origin + url.pathname,
    "https://checkout.freemius.com/app/123/plan/plan_9/"
  );
  assert.equal(url.searchParams.get("user_email"), "a@example.com");
  assert.equal(url.searchParams.get("readonly_user"), "true");
  assert.equal(url.searchParams.get("sandbox"), null);
});

test("createCheckoutSession adds the sandbox token in sandbox mode", async () => {
  const provider = createFreemiusProvider({
    env: { ...ENV, FREEMIUS_SANDBOX: "true" },
  });
  const result = await provider.createCheckoutSession({
    userId: "u1",
    userEmail: "a@example.com",
    packageId: "p1",
    packageName: "Bronze",
    providerPriceId: "v1",
    successUrl: "https://reponyx.bond/billing/success",
    cancelUrl: "https://reponyx.bond/billing/cancel",
  });
  const url = new URL(result.url);
  const timestamp = url.searchParams.get("s_ctx_ts");
  const token = url.searchParams.get("sandbox");
  assert.ok(timestamp);
  assert.ok(token);
  assert.equal(
    token,
    createHash("md5")
      .update(`${timestamp}123secret-keypk_testcheckout`)
      .digest("hex")
  );
});

test("createCheckoutSession throws for an unmapped plan and when unconfigured", async () => {
  const provider = createFreemiusProvider({ env: ENV });
  await assert.rejects(
    provider.createCheckoutSession({
      userId: "u1",
      userEmail: "a@example.com",
      packageId: "p1",
      packageName: "Bronze",
      providerPriceId: "v99",
      successUrl: "https://example.com/success",
      cancelUrl: "https://example.com/cancel",
    }),
    /freemius_plan_not_mapped/
  );
  const unconfigured = createFreemiusProvider({
    env: {} as NodeJS.ProcessEnv,
  });
  assert.equal(unconfigured.isConfigured(), false);
  await assert.rejects(
    unconfigured.createCheckoutSession({
      userId: "u1",
      userEmail: "a@example.com",
      packageId: "p1",
      packageName: "Bronze",
      providerPriceId: "v1",
      successUrl: "https://example.com/success",
      cancelUrl: "https://example.com/cancel",
    }),
    /freemius_not_configured/
  );
});

test("webhook: a signed subscription.created normalizes with the email and plan version", () => {
  const payload = JSON.stringify({
    id: "evt_fs_1",
    type: "subscription.created",
    objects: {
      user: { id: "fs_user_1", email: "a@example.com" },
      subscription: {
        id: "fs_sub_1",
        user_id: "fs_user_1",
        plan_id: "plan_9",
        next_payment: "2027-01-01 00:00:00",
      },
      license: { id: "fs_lic_1", plan_id: "plan_9" },
    },
    data: { subscription_id: "fs_sub_1", license_id: "fs_lic_1" },
  });
  const provider = createFreemiusProvider({ env: ENV });
  const event = provider.verifyWebhook(payload, {
    "x-signature": signature(payload, "secret-key"),
  });
  assert.equal(provider.eventId(event), "evt_fs_1");
  assert.deepEqual(provider.normalizeEvent(event), {
    type: "subscription_updated",
    userId: null,
    packageId: null,
    userEmail: "a@example.com",
    providerCustomerId: "fs_user_1",
    providerSubscriptionId: "fs_sub_1",
    providerPriceId: "v1",
    providerStatus: "active",
    cancelAtPeriodEnd: false,
    currentPeriodEnd: "2027-01-01 00:00:00",
  });
});

test("webhook: a bad signature and a missing signature are rejected", () => {
  const provider = createFreemiusProvider({ env: ENV });
  assert.throws(
    () =>
      provider.verifyWebhook('{"id":"evt_fs_1"}', {
        "x-signature": "deadbeef",
      }),
    /freemius_bad_signature/
  );
  assert.throws(
    () => provider.verifyWebhook('{"id":"evt_fs_1"}', {}),
    /freemius_missing_signature/
  );
});

test("webhook: cancelled, license purchase and expiry normalize; renewals are ignored", () => {
  const provider = createFreemiusProvider({ env: ENV });
  const objects = {
    user: { id: "fs_user_1", email: "a@example.com" },
    subscription: {
      id: "fs_sub_1",
      user_id: "fs_user_1",
      plan_id: "plan_9",
      next_payment: "2027-01-01 00:00:00",
    },
    license: {
      id: "fs_lic_1",
      plan_id: "plan_9",
      expiration: "2027-01-01 00:00:00",
    },
  };
  const cancelled = provider.normalizeEvent({
    id: "evt_fs_2",
    type: "subscription.cancelled",
    objects,
    data: { subscription_id: "fs_sub_1", license_id: "fs_lic_1" },
  });
  assert.equal(cancelled?.type, "subscription_deleted");
  assert.equal(cancelled?.providerStatus, "cancelled");
  assert.equal(cancelled?.currentPeriodEnd, "2027-01-01 00:00:00");
  assert.equal(cancelled?.providerPriceId, "v1");
  // A one-time license purchase is an entitlement until expiry.
  const purchase = provider.normalizeEvent({
    id: "evt_fs_3",
    type: "license.created",
    objects,
    data: { license_id: "fs_lic_1", expiration: "2027-06-01 00:00:00" },
  });
  assert.equal(purchase?.type, "subscription_updated");
  assert.equal(purchase?.providerStatus, "active");
  assert.equal(purchase?.providerSubscriptionId, "fs_lic_1");
  assert.equal(purchase?.currentPeriodEnd, "2027-06-01 00:00:00");
  const expired = provider.normalizeEvent({
    id: "evt_fs_4",
    type: "license.expired",
    objects,
    data: { license_id: "fs_lic_1" },
  });
  assert.equal(expired?.type, "subscription_deleted");
  assert.equal(expired?.providerStatus, "expired");
  assert.equal(
    provider.normalizeEvent({
      id: "evt_fs_5",
      type: "subscription.renewal.failed",
      objects,
      data: { subscription_id: "fs_sub_1", license_id: "fs_lic_1" },
    }),
    null
  );
});
