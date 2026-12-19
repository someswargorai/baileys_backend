import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { pool, query } from "./db.js";
import { getEncryptedDefaultApiKeys } from "./userApiKeys.js";

const JWT_EXPIRES_IN = "7d";

function getJwtSecret() {
  if (!process.env.JWT_SECRET) {
    console.warn(
      "JWT_SECRET is not set in .env; using a local fallback secret."
    );
    return "baileys-local-dev-jwt-secret-change-me";
  }
  return process.env.JWT_SECRET;
}

function isEnvSuperAdmin(email) {
  const list = (process.env.SUPER_ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return Boolean(email && list.includes(email.trim().toLowerCase()));
}

function resolveUserRole(row) {
  if (row.role === "super_admin" || isEnvSuperAdmin(row.email)) {
    return "super_admin";
  }
  return "user";
}

export function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role || "user",
    },
    getJwtSecret(),
    { expiresIn: JWT_EXPIRES_IN }
  );
}

export function verifyToken(token) {
  return jwt.verify(token, getJwtSecret());
}

export async function registerUser({ name, email, password }) {
  const cleanName = name?.trim();
  const cleanEmail = email?.trim().toLowerCase();

  if (!cleanName || cleanName.length < 2) {
    throw new Error("Name must be at least 2 characters.");
  }
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new Error("Please enter a valid email address.");
  }
  if (!password || password.length < 6) {
    throw new Error("Password must be at least 6 characters.");
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const initialRole = isEnvSuperAdmin(cleanEmail) ? "super_admin" : "user";
  const mcpApiKey = `ab_mcp_${crypto.randomBytes(20).toString("hex")}`;
  const defaultKeys = getEncryptedDefaultApiKeys();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const existing = await client.query(
      `SELECT id FROM users WHERE email = $1`,
      [cleanEmail]
    );
    if (existing.rows.length > 0) {
      throw new Error("An account with this email already exists.");
    }

    const userRes = await client.query(
      `INSERT INTO users (name, email, password_hash, role, mcp_api_key, gemini_api_key, groq_api_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, name, email, role, is_banned, ban_reason, banned_at, created_at`,
      [
        cleanName,
        cleanEmail,
        passwordHash,
        initialRole,
        mcpApiKey,
        defaultKeys.geminiApiKey,
        defaultKeys.groqApiKey,
      ]
    );
    const user = userRes.rows[0];

    await client.query(
      `INSERT INTO bot_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
      [user.id]
    );

    await client.query(
      `INSERT INTO subscriptions (user_id, plan, status, current_period_start, current_period_end)
       VALUES ($1, 'starter', 'trialing', $2, $2::timestamptz + INTERVAL '7 days')
       ON CONFLICT (user_id) DO NOTHING`,
      [user.id, user.created_at]
    );

    await client.query("COMMIT");

    const token = signToken(user);
    return { user, token };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function loginUser({ email, password }) {
  const cleanEmail = email?.trim().toLowerCase();
  if (!cleanEmail || !password) {
    throw new Error("Email and password are required.");
  }

  const res = await query(
    `SELECT id, name, email, password_hash, role, is_banned, ban_reason, banned_at, created_at
     FROM users
     WHERE email = $1`,
    [cleanEmail]
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error("Invalid email or password.");
  }

  const isMatch = await bcrypt.compare(password, row.password_hash);
  if (!isMatch) {
    throw new Error("Invalid email or password.");
  }

  if (row.is_banned) {
    throw new Error(
      row.ban_reason
        ? `Account suspended: ${row.ban_reason}`
        : "Your account has been suspended by an administrator."
    );
  }

  const user = {
    id: row.id,
    name: row.name,
    email: row.email,
    role: resolveUserRole(row),
    is_banned: Boolean(row.is_banned),
    ban_reason: row.ban_reason,
    banned_at: row.banned_at,
    created_at: row.created_at,
  };
  const token = signToken(user);
  return { user, token };
}

export async function getUserById(userId) {
  const res = await query(
    `SELECT id, name, email, role, is_banned, ban_reason, banned_at, created_at
     FROM users
     WHERE id = $1`,
    [userId]
  );
  const row = res.rows[0];
  if (!row) return null;

  return {
    ...row,
    role: resolveUserRole(row),
    is_banned: Boolean(row.is_banned),
  };
}

export async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : null;

    if (!token) {
      return res.status(401).json({ error: "Authentication required." });
    }

    const payload = verifyToken(token);
    const userId = payload?.sub;
    if (!userId || typeof userId !== "string") {
      return res.status(401).json({ error: "Invalid token." });
    }

    const user = await getUserById(userId);
    if (!user) {
      return res.status(401).json({ error: "User account not found." });
    }

    if (user.is_banned) {
      return res.status(403).json({
        error: user.ban_reason
          ? `Account suspended: ${user.ban_reason}`
          : "Your account has been suspended by an administrator.",
        code: "ACCOUNT_BANNED",
      });
    }

    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired session." });
  }
}

export function requireSuperAdmin(req, res, next) {
  if (!req.user || req.user.role !== "super_admin") {
    return res.status(403).json({
      error: "Super admin privileges are required to access this resource.",
      code: "FORBIDDEN",
    });
  }
  next();
}

export async function getOrCreateMcpApiKey(userId) {
  const existing = await query(
    `SELECT mcp_api_key FROM users WHERE id = $1 LIMIT 1`,
    [userId]
  );
  if (existing.rows[0]?.mcp_api_key) {
    return existing.rows[0].mcp_api_key;
  }

  const newKey = `ab_mcp_${crypto.randomBytes(20).toString("hex")}`;
  await query(`UPDATE users SET mcp_api_key = $2 WHERE id = $1`, [
    userId,
    newKey,
  ]);
  return newKey;
}

export async function regenerateMcpApiKey(userId) {
  const newKey = `ab_mcp_${crypto.randomBytes(20).toString("hex")}`;
  await query(`UPDATE users SET mcp_api_key = $2 WHERE id = $1`, [
    userId,
    newKey,
  ]);
  return newKey;
}
