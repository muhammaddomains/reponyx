import { handleBillingWebhook } from "@/lib/billing";
import { getDb } from "@/lib/db";

/**
 * Stripe webhook (W6). Verifies the signature with
 * STRIPE_WEBHOOK_SECRET (offline HMAC), records the event id so a
 * retry is acknowledged without re-applying, then applies the event
 * to the user's subscription. Always returns 200 for a verified
 * event — even one we skip — so Stripe stops retrying it.
 */
export async function POST(req: Request) {
  return handleBillingWebhook(getDb(), "stripe", req);
}
