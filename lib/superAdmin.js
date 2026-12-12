import { logoutSock } from "./baileys.js";
import { query } from "./db.js";
import { evaluateBillingAccess } from "./polar.js";

export async function getSuperAdminOverview() {
  const [usersRes, ordersRes, paymentsListRes, waSessionsRes] =
    await Promise.all([
      query(`
        SELECT
          u.id,
          u.name,
          u.email,
          u.role,
          u.is_banned,
          u.ban_reason,
          u.banned_at,
          u.created_at,
          s.id AS subscription_id,
          s.polar_customer_id,
          s.polar_subscription_id,
          s.polar_product_id,
          s.plan,
          s.billing_interval,
          s.amount_cents,
          s.currency,
          s.status AS sub_status,
          s.cancel_at_period_end,
          s.current_period_start,
          s.current_period_end,
          s.canceled_at,
          (SELECT COUNT(*)::int FROM knowledge_sources ks WHERE ks.user_id = u.id) AS docs_count,
          (SELECT COUNT(*)::int FROM chat_logs cl WHERE cl.user_id = u.id) AS chat_count
        FROM users u
        LEFT JOIN subscriptions s ON s.user_id = u.id
        ORDER BY u.created_at DESC
      `),
      query(`
        SELECT
          COALESCE(SUM(amount_cents) FILTER (WHERE status = 'paid'), 0)::int AS total_earnings_cents,
          COALESCE(SUM(amount_cents) FILTER (
            WHERE status = 'paid' AND paid_at >= date_trunc('month', NOW())
          ), 0)::int AS month_earnings_cents,
          COUNT(*) FILTER (WHERE status = 'paid')::int AS paid_orders_count
        FROM payment_orders
      `),
      query(`
        SELECT
          po.id,
          po.polar_order_id,
          po.polar_subscription_id,
          po.amount_cents,
          po.currency,
          po.billing_reason,
          po.status,
          po.paid_at,
          u.name AS user_name,
          u.email AS user_email
        FROM payment_orders po
        LEFT JOIN users u ON u.id = po.user_id
        ORDER BY po.paid_at DESC
        LIMIT 50
      `),
      query(`
        SELECT COUNT(DISTINCT user_id)::int AS linked_sessions
        FROM baileys_auth_state
        WHERE category = 'creds'
      `),
    ]);

  let activeProSubscriptions = 0;
  let trialingUsers = 0;
  let expiredUsers = 0;
  let canceledAtPeriodEnd = 0;
  let bannedUsers = 0;
  let superAdmins = 0;
  let mrrCents = 0;

  const users = usersRes.rows.map((row) => {
    const billing = evaluateBillingAccess(row.created_at, {
      polar_subscription_id: row.polar_subscription_id,
      polar_customer_id: row.polar_customer_id,
      plan: row.plan,
      status: row.sub_status,
      billing_interval: row.billing_interval,
      cancel_at_period_end: row.cancel_at_period_end,
      current_period_end: row.current_period_end,
    });

    if (row.is_banned) bannedUsers += 1;
    if (row.role === "super_admin") superAdmins += 1;

    if (billing.isPaid) {
      activeProSubscriptions += 1;
      if (billing.cancelAtPeriodEnd) canceledAtPeriodEnd += 1;

      const rawAmount =
        row.amount_cents > 0
          ? row.amount_cents
          : billing.billingInterval === "year"
            ? 120000
            : 10000;
      mrrCents +=
        billing.billingInterval === "year"
          ? Math.round(rawAmount / 12)
          : rawAmount;
    } else if (billing.isInTrial) {
      trialingUsers += 1;
    } else {
      expiredUsers += 1;
    }

    return {
      id: row.id,
      name: row.name,
      email: row.email,
      role: row.role,
      isBanned: Boolean(row.is_banned),
      banReason: row.ban_reason,
      bannedAt: row.banned_at,
      createdAt: row.created_at,
      docsCount: row.docs_count ?? 0,
      chatCount: row.chat_count ?? 0,
      billing: {
        ...billing,
        amountCents: row.amount_cents ?? 0,
        currency: row.currency || "usd",
        polarCustomerId: row.polar_customer_id || null,
        polarSubscriptionId: row.polar_subscription_id || null,
      },
    };
  });

  const orderTotals = ordersRes.rows[0] || {
    total_earnings_cents: 0,
    month_earnings_cents: 0,
    paid_orders_count: 0,
  };

  // Fallback if Polar order webhooks haven't populated payment_orders yet
  const recordedTotalCents = orderTotals.total_earnings_cents;
  const fallbackProRevenueCents = users.reduce((sum, u) => {
    if (!u.billing.isPaid) return sum;
    return (
      sum +
      (u.billing.amountCents > 0
        ? u.billing.amountCents
        : u.billing.billingInterval === "year"
          ? 120000
          : 10000)
    );
  }, 0);

  return {
    metrics: {
      totalUsers: users.length,
      bannedUsers,
      superAdmins,
      activeProSubscriptions,
      trialingUsers,
      expiredUsers,
      canceledAtPeriodEnd,
      mrrCents,
      arrCents: mrrCents * 12,
      totalEarningsCents:
        recordedTotalCents > 0 ? recordedTotalCents : fallbackProRevenueCents,
      monthEarningsCents:
        orderTotals.month_earnings_cents > 0
          ? orderTotals.month_earnings_cents
          : mrrCents,
      paidOrdersCount: orderTotals.paid_orders_count,
      linkedWhatsAppSessions: waSessionsRes.rows[0]?.linked_sessions ?? 0,
    },
    users,
    subscriptions: users.filter(
      (u) => u.billing.polarSubscriptionId || u.billing.isPaid
    ),
    recentPayments: paymentsListRes.rows,
  };
}

export async function banUser({ targetUserId, adminUserId, reason }) {
  if (targetUserId === adminUserId) {
    throw new Error("You cannot ban your own super admin account.");
  }

  const targetRes = await query(
    `SELECT id, role, email FROM users WHERE id = $1 LIMIT 1`,
    [targetUserId]
  );
  const target = targetRes.rows[0];
  if (!target) {
    throw new Error("User not found.");
  }
  if (target.role === "super_admin") {
    throw new Error("Cannot ban a super admin account. Demote role first.");
  }

  const cleanReason =
    typeof reason === "string" && reason.trim()
      ? reason.trim().slice(0, 500)
      : "Violated platform terms";

  await query(
    `UPDATE users
     SET is_banned = TRUE,
         ban_reason = $2,
         banned_at = NOW()
     WHERE id = $1`,
    [targetUserId, cleanReason]
  );

  // Immediately terminate active WhatsApp session if linked
  await logoutSock(targetUserId).catch(() => {});

  return { id: targetUserId, isBanned: true, banReason: cleanReason };
}

export async function unbanUser({ targetUserId }) {
  const res = await query(
    `UPDATE users
     SET is_banned = FALSE,
         ban_reason = NULL,
         banned_at = NULL
     WHERE id = $1
     RETURNING id`,
    [targetUserId]
  );
  if (res.rows.length === 0) {
    throw new Error("User not found.");
  }
  return { id: targetUserId, isBanned: false };
}

export async function updateUserRole({ targetUserId, adminUserId, role }) {
  if (targetUserId === adminUserId) {
    throw new Error("You cannot change your own role.");
  }
  if (role !== "user" && role !== "super_admin") {
    throw new Error("Invalid role. Must be 'user' or 'super_admin'.");
  }

  const res = await query(
    `UPDATE users SET role = $2 WHERE id = $1 RETURNING id, role`,
    [targetUserId, role]
  );
  if (res.rows.length === 0) {
    throw new Error("User not found.");
  }
  return res.rows[0];
}
