import { handleBillingWebhook } from "@/lib/billing";
import { getDb } from "@/lib/db";

/**
 * Freemius webhook (W6b). Verifies the `x-signature` header
 * (HMAC-SHA256 over the raw body with the product secret key,
 * offline), records the event id so a retry is acknowledged
 * without re-applying, then applies the event to the user's
 * subscription. Always returns 200 for a verified event — even
 * one we skip — so Freemius stops retrying it.
 */
export async function POST(req: Request) {
  return handleBillingWebhook(getDb(), "freemius", req);
}
