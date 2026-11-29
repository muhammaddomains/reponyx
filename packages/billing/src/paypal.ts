/**
 * PayPal provider (W6b). Subscriptions API + webhook verification
 * through PayPal's verify-webhook-signature API — an API call, not
 * a local HMAC, because PayPal signs with a certificate.
 *
 * The checkout creates a subscription for the admin's PayPal Plan
 * (the package_provider_prices row holds the plan id) and stores
 * our user id in `custom_id`, so the webhook names its account.
 * The plan id resolves to the package in the web's route (the DB
 * lookup lives there, not in this package).
 */
import {
  Client,
  Environment,
  SubscriptionsController,
} from "@paypal/paypal-server-sdk";
import {
  envValue,
  paypalEnv,
  type BillingProvider,
  type CheckoutSessionInput,
  type CheckoutSessionResult,
  type NormalizedBillingEvent,
} from "./providers";

/** The narrow slice of the PayPal SDK this provider uses. */
export interface PayPalClient {
  createSubscription(params: {
    planId: string;
    customId: string;
    subscriberEmail: string;
    returnUrl: string;
    cancelUrl: string;
  }): Promise<{ id: string | undefined; approveUrl: string | undefined }>;
}

function createRealPayPalClient(
  clientId: string,
  clientSecret: string,
  mode: "sandbox" | "live"
): PayPalClient {
  const client = new Client({
    environment:
      mode === "sandbox" ? Environment.Sandbox : Environment.Production,
    clientCredentialsAuthCredentials: {
      oAuthClientId: clientId,
      oAuthClientSecret: clientSecret,
    },
  });
  const subscriptions = new SubscriptionsController(client);
  return {
    async createSubscription(params) {
      const response = await subscriptions.createSubscription({
        body: {
          planId: params.planId,
          customId: params.customId,
          subscriber: { emailAddress: params.subscriberEmail },
          applicationContext: {
            returnUrl: params.returnUrl,
            cancelUrl: params.cancelUrl,
          },
        },
      });
      const subscription = response.result;
      const approve = subscription.links?.find(
        (link) => link.rel === "approve"
      );
      return { id: subscription.id, approveUrl: approve?.href };
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function apiBase(mode: "sandbox" | "live"): string {
  return mode === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";
}

export function createPayPalProvider(options?: {
  env?: NodeJS.ProcessEnv;
  client?: PayPalClient;
  fetchImpl?: typeof fetch;
}): BillingProvider {
  const env = options?.env ?? process.env;
  const fetchImpl = options?.fetchImpl ?? fetch;
  return {
    key: "paypal",

    isConfigured(): boolean {
      return paypalEnv(env).configured;
    },

    async createCheckoutSession(
      input: CheckoutSessionInput
    ): Promise<CheckoutSessionResult> {
      const config = paypalEnv(env);
      const clientId = envValue(env, "PAYPAL_CLIENT_ID");
      if (!config.secretKey || !clientId) {
        throw new Error("paypal_not_configured");
      }
      const mode = envValue(env, "PAYPAL_MODE") === "live" ? "live" : "sandbox";
      const client =
        options?.client ??
        createRealPayPalClient(clientId, config.secretKey, mode);
      const subscription = await client.createSubscription({
        planId: input.providerPriceId,
        customId: input.userId,
        subscriberEmail: input.userEmail,
        returnUrl: input.successUrl,
        cancelUrl: input.cancelUrl,
      });
      if (!subscription.approveUrl) throw new Error("paypal_no_approve_url");
      return { url: subscription.approveUrl };
    },

    async verifyWebhook(
      rawBody: string,
      headers: Record<string, string>
    ): Promise<unknown> {
      const config = paypalEnv(env);
      const webhookId = config.webhookSecret;
      const clientId = envValue(env, "PAYPAL_CLIENT_ID");
      if (!config.secretKey || !clientId || !webhookId) {
        throw new Error("paypal_not_configured");
      }
      const transmissionId = headers["paypal-transmission-id"];
      const transmissionTime = headers["paypal-transmission-time"];
      const transmissionSig = headers["paypal-transmission-sig"];
      const certUrl = headers["paypal-cert-url"];
      const authAlgo = headers["paypal-auth-algo"];
      if (
        !transmissionId ||
        !transmissionTime ||
        !transmissionSig ||
        !certUrl ||
        !authAlgo
      ) {
        throw new Error("paypal_missing_transmission_headers");
      }
      let event: unknown;
      try {
        event = JSON.parse(rawBody) as unknown;
      } catch {
        throw new Error("paypal_invalid_body");
      }
      const mode = envValue(env, "PAYPAL_MODE") === "live" ? "live" : "sandbox";
      const base = apiBase(mode);
      const tokenRes = await fetchImpl(`${base}/v1/oauth2/token`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${config.secretKey}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
      });
      if (!tokenRes.ok) throw new Error("paypal_token_failed");
      const tokenData = (await tokenRes.json()) as {
        access_token?: string;
      };
      if (!tokenData.access_token) throw new Error("paypal_token_failed");
      const verifyRes = await fetchImpl(
        `${base}/v1/notifications/verify-webhook-signature`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            auth_algo: authAlgo,
            cert_url: certUrl,
            transmission_id: transmissionId,
            transmission_sig: transmissionSig,
            transmission_time: transmissionTime,
            webhook_id: webhookId,
            webhook_event: event,
          }),
        }
      );
      if (!verifyRes.ok) throw new Error("paypal_verify_failed");
      const verifyData = (await verifyRes.json()) as {
        verification_status?: string;
      };
      if (verifyData.verification_status !== "SUCCESS") {
        throw new Error("paypal_bad_signature");
      }
      return event;
    },

    normalizeEvent(event: unknown): NormalizedBillingEvent | null {
      const record = asRecord(event);
      const type = asString(record?.["event_type"]);
      const resource = asRecord(record?.["resource"]);
      if (!type || !resource) return null;
      const status = asString(resource["status"]) ?? "";
      const billingInfo = asRecord(resource["billing_info"]);
      const subscriber = asRecord(resource["subscriber"]);
      const base = {
        userId: asString(resource["custom_id"]),
        packageId: null,
        providerCustomerId: asString(subscriber?.["payer_id"]),
        providerSubscriptionId: asString(resource["id"]),
        providerPriceId: asString(resource["plan_id"]),
        cancelAtPeriodEnd: false,
        currentPeriodEnd: asString(billingInfo?.["next_billing_time"]),
      };
      switch (type) {
        case "BILLING.SUBSCRIPTION.ACTIVATED":
          return {
            type: "subscription_updated",
            ...base,
            providerStatus: "active",
          };
        case "BILLING.SUBSCRIPTION.CANCELLED":
          return {
            type: "subscription_deleted",
            ...base,
            providerStatus: "cancelled",
          };
        case "BILLING.SUBSCRIPTION.EXPIRED":
          return {
            type: "subscription_deleted",
            ...base,
            providerStatus: "expired",
          };
        case "BILLING.SUBSCRIPTION.SUSPENDED":
          return {
            type: "subscription_updated",
            ...base,
            providerStatus: "suspended",
          };
        case "BILLING.SUBSCRIPTION.UPDATED": {
          // An update carries the subscription's own status; only a
          // live status grants access, and approval-pending is not
          // paid yet, so it is ignored.
          if (status === "ACTIVE") {
            return {
              type: "subscription_updated",
              ...base,
              providerStatus: "active",
            };
          }
          if (status === "CANCELLED") {
            return {
              type: "subscription_deleted",
              ...base,
              providerStatus: "cancelled",
            };
          }
          if (status === "SUSPENDED") {
            return {
              type: "subscription_updated",
              ...base,
              providerStatus: "suspended",
            };
          }
          if (status === "EXPIRED") {
            return {
              type: "subscription_deleted",
              ...base,
              providerStatus: "expired",
            };
          }
          return null;
        }
        default:
          // BILLING.SUBSCRIPTION.CREATED, PAYMENT.SALE.* and the rest
          // carry no subscription decision of their own.
          return null;
      }
    },

    eventId(event: unknown): string {
      const record = asRecord(event);
      const id = asString(record?.["id"]);
      if (!id) throw new Error("paypal_event_without_id");
      return id;
    },
  };
}
