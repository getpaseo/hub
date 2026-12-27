import { createHmac } from "node:crypto";

/** Build a real HMAC-signed Stripe webhook request matching `stripe.webhooks.constructEvent`. */
export function signedStripeWebhook(
  secret: string,
  eventId: string,
  type: string,
  object: Record<string, unknown>,
): Request {
  const payload = JSON.stringify({
    id: eventId,
    type,
    data: { object },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  return new Request("http://hub.test/api/billing/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": `t=${timestamp},v1=${signature}`,
    },
    body: payload,
  });
}
