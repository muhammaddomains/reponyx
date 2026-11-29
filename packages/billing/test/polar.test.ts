import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createPolarProvider, type PolarClient } from "../src/polar";

const SECRET_KEY = Buffer.from("test-secret-key-32-bytes-long!!").toString(
  "base64"
);
const ENV = {
  POLAR_ACCESS_TOKEN: "polar_oat_test",
  POLAR_WEBHOOK_SECRET: `whsec_${SECRET_KEY}`,
  POLAR_ENVIRONMENT: "sandbox",
} as NodeJS.ProcessEnv;

function stubClient(overrides?: Partial<PolarClient>): PolarClient {
  return {
    async createCheckout() {
      return {
        id: "chk_1",
        url: "https://sandbox-api.polar.sh/checkout/chk_1",
      };
    },
    async getCheckout() {
      return {
        metadata: { userId: "u1", packageId: "p1" },
        externalCustomerId: "u1",
      };
    },
    async getCustomer() {
      return { externalId: "u1" };
    },
    ...overrides,
  };
}

/** Signs a payload the Standard Webhooks way (what Polar sends). */
function polarHeaders(
  id: string,
  body: string,
  timestamp?: number
): Record<string, string> {
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  const key = Buffer.from(SECRET_KEY, "base64");
  const signature = createHmac("sha256", key)
    .update(`${id}.${ts}.${body}`)
    .digest("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": String(ts),
    "webhook-signature": `v1,${signature}`,
  };
}

test("createCheckoutSession returns the hosted URL and stores the account", async () => {
  let seen: Parameters<PolarClient["createCheckout"]>[0] | null = null;
  const client = stubClient({
    async createCheckout(params) {
      seen = params;
      return { id: "chk_1", url: "https://polar.sh/checkout/chk_1" };
    },
  });
  const provider = createPolarProvider({ env: ENV, client });
  const result = await provider.createCheckoutSession({
    userId: "u1",
    userEmail: "a@example.com",
    packageId: "p1",
    packageName: "Bronze",
    providerPriceId: "prod_1",
    successUrl: "https://reponyx.bond/billing/success",
    cancelUrl: "https://reponyx.bond/billing/cancel",
  });
  assert.equal(result.url, "https://polar.sh/checkout/chk_1");
  assert.ok(seen);
  assert.deepEqual(seen.products, ["prod_1"]);
  assert.equal(seen.successUrl, "https://reponyx.bond/billing/success");
  assert.equal(seen.customerEmail, "a@example.com");
  assert.equal(seen.externalCustomerId, "u1");
  assert.deepEqual(seen.metadata, { userId: "u1", packageId: "p1" });
});

test("createCheckoutSession throws when Polar is not configured", async () => {
  const provider = createPolarProvider({
    env: {} as NodeJS.ProcessEnv,
    client: stubClient(),
  });
  assert.equal(provider.isConfigured(), false);
  await assert.rejects(
    provider.createCheckoutSession({
      userId: "u1",
      userEmail: "a@example.com",
      packageId: "p1",
      packageName: "Bronze",
      providerPriceId: "prod_1",
      successUrl: "https://example.com/success",
      cancelUrl: "https://example.com/cancel",
    }),
    /polar_not_configured/
  );
});

test("webhook: a signed subscription.active normalizes with the checkout account", async () => {
  const payload = JSON.stringify({
    type: "subscription.active",
    timestamp: "2026-11-28T10:00:00Z",
    api_version: "2027-01",
    data: {
      id: "sub_1",
      status: "active",
      current_period_end: "2027-01-01T00:00:00Z",
      cancel_at_period_end: false,
      customer_id: "cus_1",
      product_id: "prod_1",
      checkout_id: "chk_1",
    },
  });
  const headers = polarHeaders("msg_1", payload);
  const provider = createPolarProvider({ env: ENV, client: stubClient() });
  const event = await provider.verifyWebhook(payload, headers);
  assert.equal(provider.eventId(event, headers), "msg_1");
  assert.deepEqual(await provider.normalizeEvent(event), {
    type: "subscription_updated",
    userId: "u1",
    packageId: "p1",
    providerCustomerId: "cus_1",
    providerSubscriptionId: "sub_1",
    providerPriceId: "prod_1",
    providerStatus: "active",
    cancelAtPeriodEnd: false,
    currentPeriodEnd: "2027-01-01T00:00:00Z",
  });
});

test("webhook: a tampered body and a stale timestamp are rejected", async () => {
  const payload = JSON.stringify({
    type: "subscription.active",
    data: { id: "sub_1", status: "active" },
  });
  const provider = createPolarProvider({ env: ENV, client: stubClient() });
  const headers = polarHeaders("msg_2", payload);
  await assert.rejects(
    provider.verifyWebhook(`${payload} `, headers),
    /verification/i
  );
  const stale = polarHeaders(
    "msg_3",
    payload,
    Math.floor(Date.now() / 1000) - 3600
  );
  await assert.rejects(provider.verifyWebhook(payload, stale), /verification/i);
});

test("webhook: canceled at period end stays active; immediate cancel and revoke end it", async () => {
  const provider = createPolarProvider({ env: ENV, client: stubClient() });
  const base = {
    id: "sub_1",
    current_period_end: "2027-01-01T00:00:00Z",
    customer_id: "cus_1",
    product_id: "prod_1",
    checkout_id: "chk_1",
  };
  const atPeriodEnd = await provider.normalizeEvent({
    type: "subscription.canceled",
    data: { ...base, status: "canceled", cancel_at_period_end: true },
  });
  assert.equal(atPeriodEnd?.type, "subscription_updated");
  assert.equal(atPeriodEnd?.providerStatus, "active");
  assert.equal(atPeriodEnd?.cancelAtPeriodEnd, true);
  const immediate = await provider.normalizeEvent({
    type: "subscription.canceled",
    data: { ...base, status: "canceled", cancel_at_period_end: false },
  });
  assert.equal(immediate?.type, "subscription_deleted");
  assert.equal(immediate?.providerStatus, "canceled");
  const revoked = await provider.normalizeEvent({
    type: "subscription.revoked",
    data: { ...base, status: "canceled", cancel_at_period_end: false },
  });
  assert.equal(revoked?.type, "subscription_deleted");
  assert.equal(revoked?.providerStatus, "revoked");
  assert.equal(
    await provider.normalizeEvent({
      type: "subscription.created",
      data: { ...base, status: "incomplete", cancel_at_period_end: false },
    }),
    null
  );
  assert.equal(
    await provider.normalizeEvent({
      type: "subscription.updated",
      data: { ...base, status: "past_due", cancel_at_period_end: false },
    }),
    null
  );
});

test("webhook: the account falls back to the customer's external id", async () => {
  const provider = createPolarProvider({
    env: ENV,
    client: stubClient({
      async getCheckout() {
        throw new Error("checkout gone");
      },
      async getCustomer() {
        return { externalId: "u9" };
      },
    }),
  });
  const normalized = await provider.normalizeEvent({
    type: "subscription.active",
    data: {
      id: "sub_1",
      status: "active",
      current_period_end: "2027-01-01T00:00:00Z",
      cancel_at_period_end: false,
      customer_id: "cus_1",
      product_id: "prod_1",
      checkout_id: "chk_1",
    },
  });
  assert.equal(normalized?.userId, "u9");
  assert.equal(normalized?.packageId, null);
});
