/**
 * Billing helpers for the web (W6). Providers are created here so
 * routes share one instance; tests replace them with
 * setBillingProviderForTests / setBillingProvidersForTests. The
 * webhook apply logic lives here too so the routes stay thin and
 * the behaviour is unit-testable.
 */
import { NextResponse } from "next/server";
import {
  createFreemiusProvider,
  createPayPalProvider,
  createPolarProvider,
  createStripeProvider,
  resolveSubscriptionState,
  type BillingProvider,
  type BillingProviderKey,
  type NormalizedBillingEvent,
} from "@reponyx/billing";
import {
  findPackageById,
  findPackageByProviderPrice,
  findUserByEmail,
  recordAudit,
  recordBillingEvent,
  setUserSubscription,
  type DbClient,
} from "@reponyx/database";
import { ApiError, errorResponse } from "@/lib/api-errors";

let testProviders: Partial<Record<BillingProviderKey, BillingProvider>> = {};

export function setBillingProvidersForTests(
  providers: Partial<Record<BillingProviderKey, BillingProvider>> | null
): void {
  testProviders = providers ?? {};
}

/** Backwards-compatible single-provider injection (Stripe). */
export function setBillingProviderForTests(
  provider: BillingProvider | null
): void {
  setBillingProvidersForTests(provider ? { stripe: provider } : null);
}

export function getBillingProvider(key: BillingProviderKey): BillingProvider {
  const test = testProviders[key];
  if (test) return test;
  switch (key) {
    case "stripe":
      return createStripeProvider();
    case "paypal":
      return createPayPalProvider();
    case "polar":
      return createPolarProvider();
    case "freemius":
      return createFreemiusProvider();
    case "gumroad":
      throw new Error("gumroad_no_checkout");
  }
}

export function getStripeProvider(): BillingProvider {
  return getBillingProvider("stripe");
}

export function appBaseUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
}

/**
 * Fills in what a normalized event does not carry directly. Some
 * providers name the account by email (Freemius) and some name the
 * package by their own price id (PayPal plan, Polar product,
 * Freemius plan version) — both resolve here, against the
 * database, before the event is applied.
 */
export async function resolveBillingEvent(
  client: DbClient,
  provider: string,
  event: NormalizedBillingEvent
): Promise<NormalizedBillingEvent> {
  let userId = event.userId;
  if (!userId && event.userEmail) {
    const user = await findUserByEmail(client, event.userEmail);
    userId = user?.id ?? null;
  }
  let packageId = event.packageId;
  if (!packageId && event.providerPriceId) {
    const price = await findPackageByProviderPrice(
      client,
      provider,
      event.providerPriceId
    );
    packageId = price?.package_id ?? null;
  }
  return { ...event, userId, packageId };
}

/**
 * Applies one normalized webhook event to the database. Returns
 * "applied" when the subscription was written, "skipped" when the
 * event carries no account (missing metadata — logged for the admin
 * to see) or no matching package. The caller handles idempotency
 * (recordBillingEvent) before calling this.
 */
export async function applyBillingEvent(
  client: DbClient,
  provider: string,
  event: NormalizedBillingEvent
): Promise<"applied" | "skipped"> {
  if (!event.userId || !event.packageId) {
    await recordAudit(client, {
      userId: event.userId,
      action: "billing.webhook_skipped",
      details: {
        provider,
        type: event.type,
        reason: "missing_metadata",
      },
    });
    return "skipped";
  }
  const pkg = await findPackageById(client, event.packageId);
  if (!pkg) {
    await recordAudit(client, {
      userId: event.userId,
      action: "billing.webhook_skipped",
      details: {
        provider,
        type: event.type,
        reason: "package_not_found",
        packageId: event.packageId,
      },
    });
    return "skipped";
  }
  const state = resolveSubscriptionState(event);
  await setUserSubscription(client, {
    userId: event.userId,
    packageId: event.packageId,
    status: state.status,
    expiresAt: state.expiresAt,
    provider,
    providerSubscriptionId: event.providerSubscriptionId,
    providerCustomerId: event.providerCustomerId,
  });
  await recordAudit(client, {
    userId: event.userId,
    action: "billing.webhook_applied",
    details: {
      provider,
      type: event.type,
      package: pkg.name,
      status: state.status,
      expiresAt: state.expiresAt,
    },
  });
  return "applied";
}

/**
 * The shared webhook flow every provider route runs: verify the
 * signature (a bad one is a 400), record the event id so a retry
 * is acknowledged without re-applying, then normalize, resolve
 * and apply the event. Always returns 200 for a verified event —
 * even one we skip — so the provider stops retrying it.
 */
export async function handleBillingWebhook(
  client: DbClient,
  providerKey: BillingProviderKey,
  req: Request
): Promise<Response> {
  try {
    const provider = getBillingProvider(providerKey);
    if (!provider.isConfigured()) {
      throw new ApiError("billing_not_configured", 503);
    }
    const rawBody = await req.text();
    const headers: Record<string, string> = {};
    req.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    let event: unknown;
    try {
      event = await provider.verifyWebhook(rawBody, headers);
    } catch {
      throw new ApiError("invalid_body", 400);
    }
    const eventId = provider.eventId(event, headers);
    const firstSeen = await recordBillingEvent(client, providerKey, eventId);
    if (!firstSeen) {
      return NextResponse.json({ received: true, replay: true });
    }
    const normalized = await provider.normalizeEvent(event);
    if (normalized) {
      const resolved = await resolveBillingEvent(
        client,
        providerKey,
        normalized
      );
      await applyBillingEvent(client, providerKey, resolved);
    }
    return NextResponse.json({ received: true });
  } catch (err) {
    return errorResponse(err);
  }
}
