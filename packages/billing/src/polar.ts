/**
 * Polar provider (W6b). Hosted checkout + Standard Webhooks
 * verification through the Polar SDK (`validateEvent` — offline
 * HMAC-SHA256, so this is unit-testable).
 *
 * The checkout takes the admin's Polar Product id (the
 * package_provider_prices row holds it — a product IS the
 * purchasable unit in Polar) and stores our user and package in
 * the checkout metadata. The subscription object carries no
 * metadata of its own, so the webhook resolves the account by
 * reading the checkout that created it (`checkout_id`), falling
 * back to the customer's external id (our user id).
 */
import { createPolar, webhooks } from "@polar-sh/sdk/2027-01";
import {
  envValue,
  polarEnv,
  type BillingProvider,
  type CheckoutSessionInput,
  type CheckoutSessionResult,
  type NormalizedBillingEvent,
} from "./providers";

/** The narrow slice of the Polar SDK this provider uses. */
export interface PolarClient {
  createCheckout(params: {
    products: string[];
    successUrl: string;
    customerEmail: string;
    externalCustomerId: string;
    metadata: Record<string, string>;
  }): Promise<{ id: string; url: string }>;
  getCheckout(id: string): Promise<{
    metadata?: Record<string, string | number | boolean> | null;
    externalCustomerId?: string | null;
  }>;
  getCustomer(id: string): Promise<{ externalId?: string | null }>;
}

function createRealPolarClient(
  token: string,
  environment: "sandbox" | "production"
): PolarClient {
  const polar = createPolar({ accessToken: token, environment });
  return {
    async createCheckout(params) {
      const checkout = await polar.checkouts.create({
        products: params.products,
        success_url: params.successUrl,
        customer_email: params.customerEmail,
        external_customer_id: params.externalCustomerId,
        metadata: params.metadata,
      });
      return { id: checkout.id, url: checkout.url };
    },
    async getCheckout(id) {
      const checkout = await polar.checkouts.get(id);
      return {
        metadata: checkout.metadata,
        externalCustomerId: checkout.external_customer_id,
      };
    },
    async getCustomer(id) {
      const customer = await polar.customers.get(id);
      return { externalId: customer.external_id };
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

export function createPolarProvider(options?: {
  env?: NodeJS.ProcessEnv;
  client?: PolarClient;
}): BillingProvider {
  const env = options?.env ?? process.env;
  let realClient: PolarClient | null = null;
  function getClient(): PolarClient {
    if (options?.client) return options.client;
    if (!realClient) {
      const config = polarEnv(env);
      if (!config.secretKey) throw new Error("polar_not_configured");
      const environment =
        envValue(env, "POLAR_ENVIRONMENT") === "production"
          ? "production"
          : "sandbox";
      realClient = createRealPolarClient(config.secretKey, environment);
    }
    return realClient;
  }
  return {
    key: "polar",

    isConfigured(): boolean {
      return polarEnv(env).configured;
    },

    async createCheckoutSession(
      input: CheckoutSessionInput
    ): Promise<CheckoutSessionResult> {
      const config = polarEnv(env);
      if (!config.secretKey) throw new Error("polar_not_configured");
      const client = getClient();
      const checkout = await client.createCheckout({
        products: [input.providerPriceId],
        successUrl: input.successUrl,
        customerEmail: input.userEmail,
        externalCustomerId: input.userId,
        metadata: { userId: input.userId, packageId: input.packageId },
      });
      if (!checkout.url) throw new Error("polar_no_checkout_url");
      return { url: checkout.url };
    },

    async verifyWebhook(
      rawBody: string,
      headers: Record<string, string>
    ): Promise<unknown> {
      const config = polarEnv(env);
      if (!config.webhookSecret) throw new Error("polar_not_configured");
      // Throws PolarWebhookVerificationError on a bad signature or
      // a timestamp outside the 5-minute tolerance.
      return webhooks.validateEvent(rawBody, headers, config.webhookSecret);
    },

    async normalizeEvent(
      event: unknown
    ): Promise<NormalizedBillingEvent | null> {
      const record = asRecord(event);
      const type = asString(record?.["type"]);
      const data = asRecord(record?.["data"]);
      if (!type || !data) return null;
      const status = asString(data["status"]) ?? "";
      const periodEnd = asString(data["current_period_end"]);
      const cancelAtPeriodEnd = data["cancel_at_period_end"] === true;

      // The account lives on the checkout that created this
      // subscription (metadata), or on the customer (external id).
      let userId: string | null = null;
      let packageId: string | null = null;
      let client: PolarClient | null = null;
      try {
        client = getClient();
      } catch {
        // Not configured — the route already refused the webhook;
        // the event normalizes unresolvable and is skipped there.
        client = null;
      }
      if (client) {
        const checkoutId = asString(data["checkout_id"]);
        if (checkoutId) {
          try {
            const checkout = await client.getCheckout(checkoutId);
            const metadata = checkout.metadata ?? {};
            userId = asString(metadata["userId"]);
            packageId = asString(metadata["packageId"]);
            if (!userId) userId = checkout.externalCustomerId ?? null;
          } catch {
            // The checkout is gone; fall through to the customer.
          }
        }
        if (!userId) {
          const customerId = asString(data["customer_id"]);
          if (customerId) {
            try {
              const customer = await client.getCustomer(customerId);
              userId = customer.externalId ?? null;
            } catch {
              // The customer is gone; the event stays unresolvable.
            }
          }
        }
      }

      const base = {
        userId,
        packageId,
        providerCustomerId: asString(data["customer_id"]),
        providerSubscriptionId: asString(data["id"]),
        providerPriceId: asString(data["product_id"]),
        currentPeriodEnd: periodEnd,
      };
      switch (type) {
        case "subscription.active":
          return {
            type: "subscription_updated",
            ...base,
            providerStatus: "active",
            cancelAtPeriodEnd: false,
          };
        case "subscription.canceled":
          // Cancelled but running to period end keeps the package
          // until then; an immediate cancel loses it at once.
          if (cancelAtPeriodEnd) {
            return {
              type: "subscription_updated",
              ...base,
              providerStatus: "active",
              cancelAtPeriodEnd: true,
            };
          }
          return {
            type: "subscription_deleted",
            ...base,
            providerStatus: "canceled",
            cancelAtPeriodEnd: false,
          };
        case "subscription.revoked":
          return {
            type: "subscription_deleted",
            ...base,
            providerStatus: "revoked",
            cancelAtPeriodEnd: false,
          };
        case "subscription.updated": {
          if (status === "active" || status === "trialing") {
            return {
              type: "subscription_updated",
              ...base,
              providerStatus: status,
              cancelAtPeriodEnd: false,
            };
          }
          if (status === "canceled") {
            if (cancelAtPeriodEnd) {
              return {
                type: "subscription_updated",
                ...base,
                providerStatus: "active",
                cancelAtPeriodEnd: true,
              };
            }
            return {
              type: "subscription_deleted",
              ...base,
              providerStatus: "canceled",
              cancelAtPeriodEnd: false,
            };
          }
          if (status === "past_due") {
            // Payment failed but the subscription is still live;
            // leave the state alone until Polar revokes or cancels.
            return null;
          }
          return null;
        }
        default:
          // subscription.created (not yet active), checkout.*,
          // order.* and the rest carry no subscription decision.
          return null;
      }
    },

    eventId(event: unknown, headers?: Record<string, string>): string {
      // A Polar payload carries no id of its own — the Standard
      // Webhooks `webhook-id` header is the event id.
      const id = headers?.["webhook-id"];
      if (!id) throw new Error("polar_event_without_id");
      return id;
    },
  };
}
