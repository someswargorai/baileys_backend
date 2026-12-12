import { webhooks } from "@polar-sh/sdk/2026-04";
import { query } from "./db.js";

const {
  validateEvent,
  PolarWebhookVerificationError,
  PolarWebhookUnknownTypeError,
} = webhooks;

async function resolveUserId({ metadata, customer, customerId }) {
  if (typeof metadata?.user_id === "string" && metadata.user_id.trim()) {
    return metadata.user_id.trim();
  }

  if (typeof customer?.external_id === "string" && customer.external_id.trim()) {
    return customer.external_id.trim();
  }

  if (customerId) {
    const subRes = await query(
      `SELECT user_id FROM subscriptions WHERE polar_customer_id = $1 LIMIT 1`,
      [customerId]
    );
    if (subRes.rows[0]?.user_id) {
      return subRes.rows[0].user_id;
    }
  }

  if (typeof customer?.email === "string" && customer.email.trim()) {
    const userRes = await query(
      `SELECT id FROM users WHERE email = $1 LIMIT 1`,
      [customer.email.trim().toLowerCase()]
    );
    if (userRes.rows[0]?.id) {
      return userRes.rows[0].id;
    }
  }

  return null;
}

function mapInterval(recurringInterval) {
  if (recurringInterval === "year") return "year";
  if (recurringInterval === "month") return "month";
  return null;
}

export async function upsertSubscriptionFromEvent(sub) {
  const customerId = sub.customer_id || sub.customer?.id || null;
  const userId = await resolveUserId({
    metadata: sub.metadata,
    customer: sub.customer,
    customerId,
  });

  if (!userId) {
    console.warn(
      "Polar webhook subscription could not be matched to a local user:",
      { subscriptionId: sub.id, customerId }
    );
    return;
  }

  const interval =
    mapInterval(sub.recurring_interval) ||
    (sub.metadata?.interval === "year" ? "year" : "month");

  const status = sub.status || "active";
  const isEntitled =
    status === "active" ||
    status === "trialing" ||
    (status === "canceled" && Boolean(sub.cancel_at_period_end));
  const amountCents =
    typeof sub.amount === "number"
      ? sub.amount
      : interval === "year"
        ? 120000
        : 10000;
  const currency = (sub.currency || "inr").toLowerCase();

  await query(
    `INSERT INTO subscriptions (
       user_id,
       polar_customer_id,
       polar_subscription_id,
       polar_product_id,
       plan,
       billing_interval,
       amount_cents,
       currency,
       status,
       cancel_at_period_end,
       current_period_start,
       current_period_end,
       canceled_at,
       updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       polar_customer_id = COALESCE(EXCLUDED.polar_customer_id, subscriptions.polar_customer_id),
       polar_subscription_id = COALESCE(EXCLUDED.polar_subscription_id, subscriptions.polar_subscription_id),
       polar_product_id = COALESCE(EXCLUDED.polar_product_id, subscriptions.polar_product_id),
       plan = EXCLUDED.plan,
       billing_interval = COALESCE(EXCLUDED.billing_interval, subscriptions.billing_interval),
       amount_cents = EXCLUDED.amount_cents,
       currency = EXCLUDED.currency,
       status = EXCLUDED.status,
       cancel_at_period_end = EXCLUDED.cancel_at_period_end,
       current_period_start = COALESCE(EXCLUDED.current_period_start, subscriptions.current_period_start),
       current_period_end = COALESCE(EXCLUDED.current_period_end, subscriptions.current_period_end),
       canceled_at = EXCLUDED.canceled_at,
       updated_at = NOW()`,
    [
      userId,
      customerId,
      sub.id,
      sub.product_id || sub.product?.id || null,
      isEntitled ? "pro" : "starter",
      interval,
      amountCents,
      currency,
      status,
      Boolean(sub.cancel_at_period_end),
      sub.current_period_start || sub.started_at || null,
      sub.current_period_end || sub.ends_at || null,
      sub.canceled_at || null,
    ]
  );

  console.log(
    `Polar webhook synced subscription ${sub.id} for user ${userId}: status=${status}, period_end=${sub.current_period_end}`
  );
}

export async function handleOrderPaid(order) {
  if (order.subscription) {
    await upsertSubscriptionFromEvent({
      ...order.subscription,
      customer: order.customer || order.subscription.customer,
      customer_id: order.customer_id || order.subscription.customer_id,
      metadata: {
        ...(order.subscription.metadata || {}),
        ...(order.metadata || {}),
      },
    });
  }

  const customerId = order.customer_id || order.customer?.id || null;
  const userId = await resolveUserId({
    metadata: order.metadata,
    customer: order.customer,
    customerId,
  });

  if (userId && customerId) {
    await query(
      `UPDATE subscriptions
       SET polar_customer_id = COALESCE($2, polar_customer_id),
           updated_at = NOW()
       WHERE user_id = $1`,
      [userId, customerId]
    );
  }

  if (order.id) {
    const orderAmount =
      typeof order.total_amount === "number"
        ? order.total_amount
        : typeof order.net_amount === "number"
          ? order.net_amount
          : typeof order.amount === "number"
            ? order.amount
            : 0;

    await query(
      `INSERT INTO payment_orders (
         user_id,
         polar_order_id,
         polar_subscription_id,
         amount_cents,
         currency,
         billing_reason,
         status,
         paid_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'paid', COALESCE($7::timestamptz, NOW()))
       ON CONFLICT (polar_order_id) DO UPDATE SET
         user_id = COALESCE(EXCLUDED.user_id, payment_orders.user_id),
         amount_cents = EXCLUDED.amount_cents,
         status = 'paid'`,
      [
        userId,
        order.id,
        order.subscription_id || order.subscription?.id || null,
        orderAmount,
        (order.currency || "usd").toLowerCase(),
        order.billing_reason || null,
        order.created_at || null,
      ]
    );
  }
}

export async function handlePolarWebhook(req, res) {
  const webhookSecret = process.env.POLAR_WEBHOOK_SECRET?.trim();
  if (!webhookSecret) {
    console.error("POLAR_WEBHOOK_SECRET is not configured.");
    return res
      .status(500)
      .json({ error: "Webhook secret is not configured." });
  }

  let event;
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body.toString("utf8")
      : typeof req.body === "string"
        ? req.body
        : JSON.stringify(req.body ?? {});

    const headers = Object.fromEntries(
      Object.entries(req.headers).map(([k, v]) => [
        k,
        Array.isArray(v) ? v.join(",") : String(v ?? ""),
      ])
    );

    event = validateEvent(rawBody, headers, webhookSecret);
  } catch (error) {
    if (error instanceof PolarWebhookVerificationError) {
      console.warn("Invalid Polar webhook signature:", error.message);
      return res.status(403).json({ error: "Invalid webhook signature." });
    }
    if (error instanceof PolarWebhookUnknownTypeError) {
      return res.status(202).json({ received: true, ignored: true });
    }
    console.error("Polar webhook parse error:", error);
    return res.status(400).json({ error: "Invalid webhook payload." });
  }

  try {
    switch (event.type) {
      case "subscription.created":
      case "subscription.updated":
      case "subscription.active":
      case "subscription.canceled":
      case "subscription.uncanceled":
      case "subscription.revoked":
        await upsertSubscriptionFromEvent(event.data);
        break;
      case "order.paid":
        await handleOrderPaid(event.data);
        break;
      default:
        console.log(`Unhandled Polar webhook event type: ${event.type}`);
        break;
    }

    return res.status(200).json({ received: true, type: event.type });
  } catch (error) {
    console.error(`Error handling Polar webhook (${event?.type}):`, error);
    return res.status(500).json({ error: "Webhook processing failed." });
  }
}
