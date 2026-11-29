import { handleBillingWebhook } from "@/lib/billing";
import { getDb } from "@/lib/db";

/**
 * Polar webhook (W6b). Verifies the signature with
 * POLAR_WEBHOOK_SECRET (Standard Webhooks, offline HMAC), records
 * the event id — the `webhook-id` header, since a Polar payload
 * carries no id of its own — so a retry is acknowledged without
 * re-applying, then applies the event to the user's subscription.
 * Always returns 200 for a verified event — even one we skip —
 * so Polar stops retrying it.
 */
export async function POST(req: Request) {
  return handleBillingWebhook(getDb(), "polar", req);
}
