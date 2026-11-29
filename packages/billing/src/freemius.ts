/**
 * Freemius provider (W6b). No SDK — the checkout is a plain hosted
 * URL and the webhook signature is a hex HMAC-SHA256 over the raw
 * body, so both are implemented directly with node:crypto. The
 * official `@freemius/sdk` is 0.5.0 (pre-1.0) and would add a
 * dependency for work three lines of code do.
 *
 * The checkout links the admin's Freemius Plan (the plan map env
 * var maps our plan-version id — the package_provider_prices row
 * — to the Freemius plan id) and forces the buyer's email
 * (`readonly_user`), so the webhook names the account by email.
 * The plan id resolves back to the package through the same map.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  envValue,
  freemiusEnv,
  type BillingProvider,
  type CheckoutSessionInput,
  type CheckoutSessionResult,
  type NormalizedBillingEvent,
} from "./providers";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * The plan map (env JSON): our plan-version id -> Freemius plan
 * id. Returns null when the var is missing or unparsable.
 */
function planMap(env: NodeJS.ProcessEnv): Record<string, string> | null {
  const raw = envValue(env, "FREEMIUS_PLAN_MAP");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const record = asRecord(parsed);
    if (!record) return null;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  } catch {
    return null;
  }
}

/** The plan-version id for a Freemius plan id, or null. */
function planVersionForPlanId(
  map: Record<string, string>,
  planId: string
): string | null {
  for (const [version, mapped] of Object.entries(map)) {
    if (mapped === planId) return version;
  }
  return null;
}

export function createFreemiusProvider(options?: {
  env?: NodeJS.ProcessEnv;
}): BillingProvider {
  const env = options?.env ?? process.env;
  return {
    key: "freemius",

    isConfigured(): boolean {
      return freemiusEnv(env).configured;
    },

    async createCheckoutSession(
      input: CheckoutSessionInput
    ): Promise<CheckoutSessionResult> {
      const config = freemiusEnv(env);
      const productId = envValue(env, "FREEMIUS_PRODUCT_ID");
      const publicKey = envValue(env, "FREEMIUS_PUBLIC_KEY");
      if (!config.secretKey || !productId || !publicKey) {
        throw new Error("freemius_not_configured");
      }
      const map = planMap(env);
      const planId = map?.[input.providerPriceId];
      if (!planId) throw new Error("freemius_plan_not_mapped");
      const params = new URLSearchParams({
        user_email: input.userEmail,
        readonly_user: "true",
      });
      if (envValue(env, "FREEMIUS_SANDBOX") === "true") {
        // Sandbox token: md5(timestamp + product + secret + public
        // + "checkout"), per the Freemius docs.
        const timestamp = Math.floor(Date.now() / 1000).toString();
        const token = createHash("md5")
          .update(
            `${timestamp}${productId}${config.secretKey}${publicKey}checkout`
          )
          .digest("hex");
        params.set("sandbox", token);
        params.set("s_ctx_ts", timestamp);
      }
      return {
        url: `https://checkout.freemius.com/app/${productId}/plan/${planId}/?${params.toString()}`,
      };
    },

    verifyWebhook(rawBody: string, headers: Record<string, string>): unknown {
      const config = freemiusEnv(env);
      if (!config.webhookSecret) throw new Error("freemius_not_configured");
      const signature = headers["x-signature"];
      if (!signature) throw new Error("freemius_missing_signature");
      // Freemius signs the raw body with HMAC-SHA256 (hex) over
      // the product secret key.
      const expected = createHmac("sha256", config.webhookSecret)
        .update(rawBody)
        .digest("hex");
      const expectedBuf = Buffer.from(expected, "utf8");
      const actualBuf = Buffer.from(signature, "utf8");
      if (
        expectedBuf.length !== actualBuf.length ||
        !timingSafeEqual(expectedBuf, actualBuf)
      ) {
        throw new Error("freemius_bad_signature");
      }
      try {
        return JSON.parse(rawBody) as unknown;
      } catch {
        throw new Error("freemius_invalid_body");
      }
    },

    normalizeEvent(event: unknown): NormalizedBillingEvent | null {
      const record = asRecord(event);
      const type = asString(record?.["type"]);
      const objects = asRecord(record?.["objects"]);
      const data = asRecord(record?.["data"]);
      if (!type || !objects) return null;
      const user = asRecord(objects["user"]);
      const subscription = asRecord(objects["subscription"]);
      const license = asRecord(objects["license"]);
      const userEmail = asString(user?.["email"]);
      const map = planMap(env);

      const planVersion = (planId: string | null): string | null => {
        if (!planId || !map) return null;
        return planVersionForPlanId(map, planId);
      };

      switch (type) {
        case "subscription.created": {
          const planId = asString(subscription?.["plan_id"]);
          return {
            type: "subscription_updated",
            userId: null,
            packageId: null,
            userEmail: userEmail ?? null,
            providerCustomerId: asString(subscription?.["user_id"]),
            providerSubscriptionId:
              asString(subscription?.["id"]) ??
              asString(data?.["subscription_id"]),
            providerPriceId: planVersion(planId),
            providerStatus: "active",
            cancelAtPeriodEnd: false,
            currentPeriodEnd: asString(subscription?.["next_payment"]),
          };
        }
        case "subscription.cancelled": {
          const planId = asString(subscription?.["plan_id"]);
          return {
            type: "subscription_deleted",
            userId: null,
            packageId: null,
            userEmail: userEmail ?? null,
            providerCustomerId: asString(subscription?.["user_id"]),
            providerSubscriptionId:
              asString(subscription?.["id"]) ??
              asString(data?.["subscription_id"]),
            providerPriceId: planVersion(planId),
            providerStatus: "cancelled",
            cancelAtPeriodEnd: false,
            // The license runs to its expiration even though the
            // subscription is cancelled.
            currentPeriodEnd: asString(license?.["expiration"]),
          };
        }
        case "license.created": {
          // A one-time purchase: no subscription, the license
          // itself is the entitlement until its expiration.
          const planId = asString(license?.["plan_id"]);
          return {
            type: "subscription_updated",
            userId: null,
            packageId: null,
            userEmail: userEmail ?? null,
            providerCustomerId: asString(user?.["id"]),
            providerSubscriptionId: asString(data?.["license_id"]),
            providerPriceId: planVersion(planId),
            providerStatus: "active",
            cancelAtPeriodEnd: false,
            currentPeriodEnd: asString(data?.["expiration"]),
          };
        }
        case "license.expired":
        case "license.cancelled": {
          const planId = asString(license?.["plan_id"]);
          return {
            type: "subscription_deleted",
            userId: null,
            packageId: null,
            userEmail: userEmail ?? null,
            providerCustomerId: asString(user?.["id"]),
            providerSubscriptionId: asString(data?.["license_id"]),
            providerPriceId: planVersion(planId),
            providerStatus:
              type === "license.expired" ? "expired" : "cancelled",
            cancelAtPeriodEnd: false,
            currentPeriodEnd: null,
          };
        }
        default:
          // subscription.renewal.failed(.last), license.updated and
          // the rest change nothing on their own.
          return null;
      }
    },

    eventId(event: unknown): string {
      const record = asRecord(event);
      const id = asString(record?.["id"]);
      if (!id) throw new Error("freemius_event_without_id");
      return id;
    },
  };
}
