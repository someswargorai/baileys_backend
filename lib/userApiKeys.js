import crypto from "node:crypto";
import { query } from "./db.js";
import { evaluateBillingAccess, getBillingStatus } from "./polar.js";

function getEncryptionKey() {
  const secret =
    process.env.API_KEYS_ENCRYPTION_SECRET ||
    process.env.JWT_SECRET ||
    "baileys-local-dev-jwt-secret-change-me";
  return crypto.createHash("sha256").update(secret).digest();
}

function encryptKey(plainText) {
  const trimmed = plainText?.trim();
  if (!trimmed) return null;

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(trimmed, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

function decryptKey(stored) {
  if (!stored || typeof stored !== "string") return null;
  if (!stored.startsWith("enc:v1:")) {
    return stored.trim() || null;
  }

  try {
    const parts = stored.split(":");
    if (parts.length !== 5) return null;
    const [, , ivHex, tagHex, dataHex] = parts;
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      getEncryptionKey(),
      Buffer.from(ivHex, "hex")
    );
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, "hex")),
      decipher.final(),
    ]);
    return decrypted.toString("utf8").trim() || null;
  } catch {
    return null;
  }
}

export function getEncryptedDefaultApiKeys() {
  const defaultGemini = process.env.GEMINI_API_KEY?.trim() || null;
  const defaultGroq = process.env.GROQ_API_KEY?.trim() || null;
  return {
    geminiApiKey: defaultGemini ? encryptKey(defaultGemini) : null,
    groqApiKey: defaultGroq ? encryptKey(defaultGroq) : null,
  };
}

export function maskApiKey(key) {
  if (!key || typeof key !== "string") return null;
  const trimmed = key.trim();
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function resolveAiProviderPlan({
  isPaid,
  customGroq,
  customGemini,
  defaultGroq,
  defaultGemini,
}) {
  const cleanCustomGroq = customGroq?.trim() || null;
  const cleanCustomGemini = customGemini?.trim() || null;
  const cleanDefaultGroq = defaultGroq?.trim() || null;
  const cleanDefaultGemini = defaultGemini?.trim() || null;

  // Free/trial OR Pro user with neither custom key set -> platform defaults (Groq main, Gemini fallback)
  if (!isPaid || (!cleanCustomGroq && !cleanCustomGemini)) {
    const chatProviders = [];
    if (cleanDefaultGroq) {
      chatProviders.push({ provider: "groq", apiKey: cleanDefaultGroq });
    }
    if (cleanDefaultGemini) {
      chatProviders.push({ provider: "gemini", apiKey: cleanDefaultGemini });
    }
    return {
      chatProviders,
      embeddingGeminiKey: cleanDefaultGemini,
      geminiApiKey: cleanDefaultGemini,
      groqApiKey: cleanDefaultGroq,
      usingCustomGemini: false,
      usingCustomGroq: false,
    };
  }

  // Pro user with BOTH custom keys -> custom Groq main, custom Gemini fallback
  if (cleanCustomGroq && cleanCustomGemini) {
    return {
      chatProviders: [
        { provider: "groq", apiKey: cleanCustomGroq },
        { provider: "gemini", apiKey: cleanCustomGemini },
      ],
      embeddingGeminiKey: cleanCustomGemini,
      geminiApiKey: cleanCustomGemini,
      groqApiKey: cleanCustomGroq,
      usingCustomGemini: true,
      usingCustomGroq: true,
    };
  }

  // Pro user with ONLY custom Groq -> custom Groq ONLY (no Gemini fallback)
  if (cleanCustomGroq) {
    return {
      chatProviders: [{ provider: "groq", apiKey: cleanCustomGroq }],
      embeddingGeminiKey: cleanDefaultGemini,
      geminiApiKey: cleanDefaultGemini,
      groqApiKey: cleanCustomGroq,
      usingCustomGemini: false,
      usingCustomGroq: true,
    };
  }

  // Pro user with ONLY custom Gemini -> custom Gemini ONLY (no Groq fallback)
  return {
    chatProviders: [{ provider: "gemini", apiKey: cleanCustomGemini }],
    embeddingGeminiKey: cleanCustomGemini,
    geminiApiKey: cleanCustomGemini,
    groqApiKey: null,
    usingCustomGemini: true,
    usingCustomGroq: false,
  };
}

export async function getEffectiveAiKeys(userId) {
  const defaultGemini = process.env.GEMINI_API_KEY || null;
  const defaultGroq = process.env.GROQ_API_KEY || null;

  if (!userId) {
    return resolveAiProviderPlan({
      isPaid: false,
      customGroq: null,
      customGemini: null,
      defaultGroq,
      defaultGemini,
    });
  }

  const res = await query(
    `SELECT
       u.created_at,
       u.gemini_api_key,
       u.groq_api_key,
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
  if (!row) {
    return resolveAiProviderPlan({
      isPaid: false,
      customGroq: null,
      customGemini: null,
      defaultGroq,
      defaultGemini,
    });
  }

  const billing = evaluateBillingAccess(row.created_at, row);
  const customGemini = decryptKey(row.gemini_api_key);
  const customGroq = decryptKey(row.groq_api_key);

  return resolveAiProviderPlan({
    isPaid: billing.isPaid,
    customGroq,
    customGemini,
    defaultGroq,
    defaultGemini,
  });
}

export async function getUserApiKeysStatus(user) {
  const [billing, keyRes] = await Promise.all([
    getBillingStatus(user),
    query(
      `SELECT gemini_api_key, groq_api_key FROM users WHERE id = $1 LIMIT 1`,
      [user.id]
    ),
  ]);

  const row = keyRes.rows[0] || {};
  const gemini = decryptKey(row.gemini_api_key);
  const groq = decryptKey(row.groq_api_key);
  const defaultGemini = process.env.GEMINI_API_KEY?.trim() || null;
  const defaultGroq = process.env.GROQ_API_KEY?.trim() || null;

  const hasCustomGemini = Boolean(gemini && gemini !== defaultGemini);
  const hasCustomGroq = Boolean(groq && groq !== defaultGroq);

  return {
    isPro: billing.isPaid,
    hasGeminiKey: hasCustomGemini,
    geminiKeyPreview: hasCustomGemini ? maskApiKey(gemini) : null,
    hasGroqKey: hasCustomGroq,
    groqKeyPreview: hasCustomGroq ? maskApiKey(groq) : null,
  };
}

export async function saveUserApiKeys(user, { geminiApiKey, groqApiKey }) {
  const billing = await getBillingStatus(user);
  if (!billing.isPaid) {
    const err = new Error(
      "Upgrade to Pro (₹100/month or ₹1,200/year) to configure your own Gemini and Groq API keys."
    );
    err.statusCode = 403;
    throw err;
  }

  const existingRes = await query(
    `SELECT gemini_api_key, groq_api_key FROM users WHERE id = $1 LIMIT 1`,
    [user.id]
  );
  const existing = existingRes.rows[0] || {};
  const defaults = getEncryptedDefaultApiKeys();

  const nextGemini =
    geminiApiKey === undefined
      ? existing.gemini_api_key
      : geminiApiKey === null || geminiApiKey.trim() === ""
        ? defaults.geminiApiKey
        : encryptKey(geminiApiKey);

  const nextGroq =
    groqApiKey === undefined
      ? existing.groq_api_key
      : groqApiKey === null || groqApiKey.trim() === ""
        ? defaults.groqApiKey
        : encryptKey(groqApiKey);

  await query(
    `UPDATE users
     SET gemini_api_key = $2,
         groq_api_key = $3
     WHERE id = $1`,
    [user.id, nextGemini, nextGroq]
  );

  return getUserApiKeysStatus(user);
}
