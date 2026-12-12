import { createPolar } from "@polar-sh/sdk/2026-04";
import { query } from "./db.js";
import { handleOrderPaid, upsertSubscriptionFromEvent } from "./polarWebhooks.js";

export const TRIAL_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

let cachedPolarClient = null;

export function getPolarClient() {
  const accessToken = process.env.POLAR_ACCESS_TOKEN?.trim();
  if (!accessToken) {
    throw new Error("POLAR_ACCESS_TOKEN is not configured on the server.");
  }

  if (!cachedPolarClient) {
    const environment =
      process.env.POLAR_ENVIRONMENT === "production" ? "production" : "sandbox";
    cachedPolarClient = createPolar({
      accessToken,
      environment,
    });
  }

  return cachedPolarClient;
}

function getAppUrl() {
  return (
    process.env.FRONTEND_URL?.trim() ||
    process.env.APP_URL?.trim() ||
    "http://localhost:3000"
  ).replace(/\/+$/, "");
}

function getProductIdForInterval(interval) {
  if (interval === "year") {
    const annualId = process.env.POLAR_PRO_ANNUAL_PRODUCT_ID?.trim();
    if (!annualId) {
      throw new Error(
        "POLAR_PRO_ANNUAL_PRODUCT_ID is not configured on the server."
      );
    }
    return annualId;
  }

  const monthlyId = process.env.POLAR_PRO_MONTHLY_PRODUCT_ID?.trim();
  if (!monthlyId) {
    throw new Error(
      "POLAR_PRO_MONTHLY_PRODUCT_ID is not configured on the server."
    );
  }
  return monthlyId;
}

export function evaluateBillingAccess(userCreatedAt, subscriptionRow) {
  const now = new Date();
  const createdAt = new Date(userCreatedAt);
  const trialEndsAt = new Date(createdAt.getTime() + TRIAL_DAYS * MS_PER_DAY);
  const isInTrial = now < trialEndsAt;
  const trialDaysRemaining = isInTrial
    ? Math.max(1, Math.ceil((trialEndsAt.getTime() - now.getTime()) / MS_PER_DAY))
    : 0;

  const hasPolarSub = Boolean(subscriptionRow?.polar_subscription_id);
  const periodEnd = subscriptionRow?.current_period_end
    ? new Date(subscriptionRow.current_period_end)
    : null;
  const periodActive = periodEnd ? periodEnd > now : false;
  const status = subscriptionRow?.status || (isInTrial ? "trialing" : "expired");

  const entitledStatus =
    status === "active" ||
    status === "trialing" ||
    (status === "canceled" && Boolean(subscriptionRow?.cancel_at_period_end));

  const isPaid = Boolean(
    hasPolarSub &&
      subscriptionRow?.plan === "pro" &&
      entitledStatus &&
      periodActive
  );

  const hasAccess = isPaid || isInTrial;

  return {
    plan: isPaid ? "pro" : "starter",
    status: isPaid ? status : isInTrial ? "trialing" : "expired",
    hasAccess,
    isPaid,
    isInTrial,
    trialExpired: !isInTrial && !isPaid,
    trialEndsAt: trialEndsAt.toISOString(),
    trialDaysRemaining,
    billingInterval: subscriptionRow?.billing_interval || null,
    currentPeriodEnd: periodEnd ? periodEnd.toISOString() : null,
    cancelAtPeriodEnd: Boolean(subscriptionRow?.cancel_at_period_end),
    canManagePortal: Boolean(subscriptionRow?.polar_customer_id),
  };
}

export async function getBillingStatus(user) {
  const res = await query(
    `SELECT * FROM subscriptions WHERE user_id = $1 LIMIT 1`,
    [user.id]
  );
  return evaluateBillingAccess(user.created_at, res.rows[0] || null);
}

export async function hasUserAccess(userId) {
  const res = await query(
    `SELECT
       u.created_at,
       u.is_banned,
       s.polar_subscription_id,
       s.polar_customer_id,
       s.plan,
       s.status,
       s.billing_interval,
       s.cancel_at_period_end,
       s.current_period_end
     FROM users u
     LEFT JOIN subscriptions s ON s.user_id = u.id
     WHERE u.id = $1
     LIMIT 1`,
    [userId]
  );

  const row = res.rows[0];
  if (!row || row.is_banned) return false;

  const billing = evaluateBillingAccess(row.created_at, row);
  return billing.hasAccess;
}

export async function requireActiveSubscription(req, res, next) {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "Authentication required." });
    }

    const billing = await getBillingStatus(req.user);
    req.billing = billing;

    if (!billing.hasAccess) {
      return res.status(402).json({
        error:
          "Your 7-day free trial has ended. Subscribe to Pro (₹100/month or ₹1,200/year) to continue.",
        code: "SUBSCRIPTION_REQUIRED",
        billing,
      });
    }

    next();
  } catch (error) {
    console.error("Subscription check failed:", error);
    return res
      .status(500)
      .json({ error: "Failed to verify subscription status." });
  }
}

export async function createCheckoutSession(user, interval = "month") {
  const normalizedInterval = interval === "year" ? "year" : "month";
  const productId = getProductIdForInterval(normalizedInterval);
  const polar = getPolarClient();
  const appUrl = getAppUrl();

  const existingRes = await query(
    `SELECT polar_customer_id FROM subscriptions WHERE user_id = $1 LIMIT 1`,
    [user.id]
  );
  const existingCustomerId = existingRes.rows[0]?.polar_customer_id || null;

  const checkout = await polar.checkouts.create({
    products: [productId],
    ...(existingCustomerId
      ? { customer_id: existingCustomerId }
      : {
          external_customer_id: user.id,
          customer_email: user.email,
          customer_name: user.name,
        }),
    success_url: `${appUrl}/dashboard?checkout=success&checkout_id={CHECKOUT_ID}`,
    return_url: `${appUrl}/dashboard`,
    metadata: {
      user_id: user.id,
      interval: normalizedInterval,
    },
  });

  return {
    id: checkout.id,
    url: checkout.url,
  };
}

export async function createCustomerPortalSession(user) {
  const polar = getPolarClient();
  const appUrl = getAppUrl();

  const subRes = await query(
    `SELECT polar_customer_id FROM subscriptions WHERE user_id = $1 LIMIT 1`,
    [user.id]
  );
  const polarCustomerId = subRes.rows[0]?.polar_customer_id || null;

  try {
    const session = await polar.customerSessions.create({
      ...(polarCustomerId
        ? { customer_id: polarCustomerId }
        : { external_customer_id: user.id }),
      return_url: `${appUrl}/dashboard`,
    });

    return {
      url: session.customer_portal_url,
    };
  } catch (error) {
    const statusCode = error?.statusCode ?? error?.status;
    if (statusCode === 404) {
      throw new Error(
        "No Polar billing account found yet. Subscribe to Pro first to manage your billing."
      );
    }
    throw error;
  }
}

export async function syncUserBillingFromPolar(user, checkoutId = null) {
  const polar = getPolarClient();
  let customerId = null;

  if (checkoutId && typeof checkoutId === "string" && checkoutId.trim()) {
    try {
      const checkout = await polar.checkouts.get(checkoutId.trim());
      if (checkout?.customer_id) {
        customerId = checkout.customer_id;
      }
    } catch (err) {
      console.warn("Could not fetch Polar checkout:", err?.message || err);
    }
  }

  let matchedSubs = [];
  if (customerId) {
    const res = await polar.subscriptions.list({
      customer_id: customerId,
      limit: 10,
    });
    matchedSubs = res?.result?.items || res?.items || [];
  }

  if (matchedSubs.length === 0) {
    const res = await polar.subscriptions.list({
      external_customer_id: user.id,
      limit: 10,
    });
    matchedSubs = res?.result?.items || res?.items || [];
  }

  if (matchedSubs.length === 0 && user.email) {
    const custRes = await polar.customers.list({
      email: user.email,
      limit: 5,
    });
    const customers = custRes?.result?.items || custRes?.items || [];
    for (const c of customers) {
      const subRes = await polar.subscriptions.list({
        customer_id: c.id,
        limit: 10,
      });
      const items = subRes?.result?.items || subRes?.items || [];
      if (items.length > 0) {
        customerId = c.id;
        matchedSubs = items;
        break;
      }
    }
  }

  if (matchedSubs.length > 0) {
    // Prefer active/trialing subscription first
    const preferred =
      matchedSubs.find((s) => s.status === "active" || s.status === "trialing") ||
      matchedSubs[0];

    await upsertSubscriptionFromEvent({
      ...preferred,
      metadata: {
        ...(preferred.metadata || {}),
        user_id: user.id,
      },
    });
    customerId = customerId || preferred.customer_id || preferred.customer?.id || null;
  }

  if (customerId) {
    try {
      const ordersRes = await polar.orders.list({
        customer_id: customerId,
        limit: 10,
      });
      const orders = ordersRes?.result?.items || ordersRes?.items || [];
      for (const order of orders) {
        if (order.paid || order.status === "paid") {
          await handleOrderPaid({
            ...order,
            metadata: {
              ...(order.metadata || {}),
              user_id: user.id,
            },
          });
        }
      }
    } catch (err) {
      console.warn("Could not sync Polar orders:", err?.message || err);
    }
  }

  return getBillingStatus(user);
}
