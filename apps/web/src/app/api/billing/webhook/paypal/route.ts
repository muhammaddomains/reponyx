import { handleBillingWebhook } from "@/lib/billing";
import { getDb } from "@/lib/db";

/**
 * PayPal webhook (W6b). Verifies the signature through PayPal's
 * verify-webhook-signature API (certificate-based, so this needs
 * the network), records the event id so a retry is acknowledged
 * without re-applying, then applies the event to the user's
 * subscription. Always returns 200 for a verified event — even
 * one we skip — so PayPal stops retrying it.
 */
export async function POST(req: Request) {
  return handleBillingWebhook(getDb(), "paypal", req);
}
