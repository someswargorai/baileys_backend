import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { pool, query } from "./db.js";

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

export function signToken(user) {
  return jwt.sign(
    { sub: user.id, email: user.email, name: user.name },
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
      `INSERT INTO users (name, email, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, name, email, created_at`,
      [cleanName, cleanEmail, passwordHash]
    );
    const user = userRes.rows[0];

    await client.query(
      `INSERT INTO bot_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
      [user.id]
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
    `SELECT id, name, email, password_hash, created_at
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

  const user = {
    id: row.id,
    name: row.name,
    email: row.email,
    created_at: row.created_at,
  };
  const token = signToken(user);
  return { user, token };
}

export async function getUserById(userId) {
  const res = await query(
    `SELECT id, name, email, created_at FROM users WHERE id = $1`,
    [userId]
  );
  return res.rows[0] || null;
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

    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired session." });
  }
}
