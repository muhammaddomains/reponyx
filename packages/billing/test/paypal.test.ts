import test from "node:test";
import assert from "node:assert/strict";
import { createPayPalProvider, type PayPalClient } from "../src/paypal";

const ENV = {
  PAYPAL_MODE: "sandbox",
  PAYPAL_CLIENT_ID: "client-id",
  PAYPAL_CLIENT_SECRET: "client-secret",
  PAYPAL_WEBHOOK_ID: "wh_1",
} as NodeJS.ProcessEnv;

function stubClient(overrides?: Partial<PayPalClient>): PayPalClient {
  return {
    async createSubscription() {
      return {
        id: "I-ABC123",
        approveUrl:
          "https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-1",
      };
    },
    ...overrides,
  };
}

/** A fetch stub that answers the token call and the verify call. */
function stubFetch(verificationStatus: string): typeof fetch {
  return (async (url: unknown, init?: unknown) => {
    const target = String(url);
    const body = (init as { body?: string } | undefined)?.body ?? "";
    if (target.endsWith("/v1/oauth2/token")) {
      assert.equal(body, "grant_type=client_credentials");
      return new Response(JSON.stringify({ access_token: "tok_1" }), {
        status: 200,
      });
    }
    if (target.endsWith("/v1/notifications/verify-webhook-signature")) {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      assert.equal(parsed.webhook_id, "wh_1");
      assert.equal(parsed.transmission_id, "tx_1");
      return new Response(
        JSON.stringify({ verification_status: verificationStatus }),
        { status: 200 }
      );
    }
    throw new Error(`unexpected fetch ${target}`);
  }) as typeof fetch;
}

const TRANSMISSION_HEADERS = {
  "paypal-transmission-id": "tx_1",
  "paypal-transmission-time": "2026-11-28T10:00:00Z",
  "paypal-transmission-sig": "sig_1",
  "paypal-cert-url": "https://api.paypal.com/v1/notifications/certs/CERT-1",
  "paypal-auth-algo": "SHA256withRSA",
};

test("createCheckoutSession returns the approval URL and stores the user id", async () => {
  let seen: Parameters<PayPalClient["createSubscription"]>[0] | null = null;
  const client = stubClient({
    async createSubscription(params) {
      seen = params;
      return {
        id: "I-ABC123",
        approveUrl: "https://www.sandbox.paypal.com/approve",
      };
    },
  });
  const provider = createPayPalProvider({ env: ENV, client });
  const result = await provider.createCheckoutSession({
    userId: "u1",
    userEmail: "a@example.com",
    packageId: "p1",
    packageName: "Bronze",
    providerPriceId: "P-PLAN1",
    successUrl: "https://reponyx.bond/billing/success",
    cancelUrl: "https://reponyx.bond/billing/cancel",
  });
  assert.equal(result.url, "https://www.sandbox.paypal.com/approve");
  assert.ok(seen);
  assert.equal(seen.planId, "P-PLAN1");
  assert.equal(seen.customId, "u1");
  assert.equal(seen.subscriberEmail, "a@example.com");
  assert.equal(seen.returnUrl, "https://reponyx.bond/billing/success");
  assert.equal(seen.cancelUrl, "https://reponyx.bond/billing/cancel");
});

test("createCheckoutSession throws when PayPal is not configured", async () => {
  const provider = createPayPalProvider({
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
      providerPriceId: "P-PLAN1",
      successUrl: "https://example.com/success",
      cancelUrl: "https://example.com/cancel",
    }),
    /paypal_not_configured/
  );
});

test("webhook: a verified ACTIVATED event normalizes with the plan id", async () => {
  const payload = JSON.stringify({
    id: "WH-1",
    event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
    resource: {
      id: "I-ABC123",
      plan_id: "P-PLAN1",
      status: "ACTIVE",
      custom_id: "u1",
      subscriber: { payer_id: "PAYER1", email_address: "a@example.com" },
      billing_info: { next_billing_time: "2027-01-01T00:00:00Z" },
    },
  });
  const provider = createPayPalProvider({
    env: ENV,
    fetchImpl: stubFetch("SUCCESS"),
  });
  const event = await provider.verifyWebhook(payload, TRANSMISSION_HEADERS);
  assert.equal(provider.eventId(event), "WH-1");
  assert.deepEqual(provider.normalizeEvent(event), {
    type: "subscription_updated",
    userId: "u1",
    packageId: null,
    providerCustomerId: "PAYER1",
    providerSubscriptionId: "I-ABC123",
    providerPriceId: "P-PLAN1",
    providerStatus: "active",
    cancelAtPeriodEnd: false,
    currentPeriodEnd: "2027-01-01T00:00:00Z",
  });
});

test("webhook: a failed verification is rejected", async () => {
  const provider = createPayPalProvider({
    env: ENV,
    fetchImpl: stubFetch("FAILURE"),
  });
  await assert.rejects(
    provider.verifyWebhook('{"id":"WH-1"}', TRANSMISSION_HEADERS),
    /paypal_bad_signature/
  );
});

test("webhook: missing transmission headers are rejected", async () => {
  const provider = createPayPalProvider({
    env: ENV,
    fetchImpl: stubFetch("SUCCESS"),
  });
  await assert.rejects(
    provider.verifyWebhook('{"id":"WH-1"}', {}),
    /paypal_missing_transmission_headers/
  );
});

test("webhook: cancelled, expired and suspended normalize; created is ignored", async () => {
  const provider = createPayPalProvider({ env: ENV });
  const base = {
    id: "I-ABC123",
    plan_id: "P-PLAN1",
    custom_id: "u1",
    subscriber: { payer_id: "PAYER1" },
    billing_info: { next_billing_time: "2027-01-01T00:00:00Z" },
  };
  const cancelled = provider.normalizeEvent({
    id: "WH-2",
    event_type: "BILLING.SUBSCRIPTION.CANCELLED",
    resource: { ...base, status: "CANCELLED" },
  });
  assert.equal(cancelled?.type, "subscription_deleted");
  assert.equal(cancelled?.providerStatus, "cancelled");
  const expired = provider.normalizeEvent({
    id: "WH-3",
    event_type: "BILLING.SUBSCRIPTION.EXPIRED",
    resource: { ...base, status: "EXPIRED" },
  });
  assert.equal(expired?.type, "subscription_deleted");
  assert.equal(expired?.providerStatus, "expired");
  const suspended = provider.normalizeEvent({
    id: "WH-4",
    event_type: "BILLING.SUBSCRIPTION.SUSPENDED",
    resource: { ...base, status: "SUSPENDED" },
  });
  assert.equal(suspended?.type, "subscription_updated");
  assert.equal(suspended?.providerStatus, "suspended");
  assert.equal(
    provider.normalizeEvent({
      id: "WH-5",
      event_type: "BILLING.SUBSCRIPTION.CREATED",
      resource: { ...base, status: "APPROVAL_PENDING" },
    }),
    null
  );
  // An UPDATED event with a not-yet-paid status is ignored too.
  assert.equal(
    provider.normalizeEvent({
      id: "WH-6",
      event_type: "BILLING.SUBSCRIPTION.UPDATED",
      resource: { ...base, status: "APPROVED" },
    }),
    null
  );
  const updated = provider.normalizeEvent({
    id: "WH-7",
    event_type: "BILLING.SUBSCRIPTION.UPDATED",
    resource: { ...base, status: "ACTIVE" },
  });
  assert.equal(updated?.type, "subscription_updated");
  assert.equal(updated?.providerStatus, "active");
});
