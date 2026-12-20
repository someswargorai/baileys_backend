import "dotenv/config";
import fs from "node:fs";
import dotenv from "dotenv";

if (fs.existsSync(".env.local")) {
  dotenv.config({ path: ".env.local", override: true });
}
import cors from "cors";
import express from "express";
import multer from "multer";
import { generateKnowledgeReply } from "./lib/ai.js";
import {
  getOrCreateMcpApiKey,
  loginUser,
  regenerateMcpApiKey,
  registerUser,
  requireAuth,
  requireSuperAdmin,
} from "./lib/auth.js";
import {
  getBaileysState,
  logoutSock,
  resumeExistingSessions,
  startSock,
} from "./lib/baileys.js";
import {
  createKnowledgeSource,
  deleteKnowledgeSource,
  extractPdfText,
  getBotSettings,
  listChatLogs,
  listKnowledgeSources,
  toggleKnowledgeSource,
  updateBotSettings,
} from "./lib/knowledge.js";
import {
  createCheckoutSession,
  createCustomerPortalSession,
  getBillingStatus,
  requireActiveSubscription,
  syncUserBillingFromPolar,
} from "./lib/polar.js";
import { handlePolarWebhook } from "./lib/polarWebhooks.js";
import { mcpRouter } from "./lib/mcpRouter.js";
import {
  disconnectGmailAccount,
  getGmailConnectionStatus,
  initiateGmailConnect,
  invalidateGmailMcpClient,
} from "./lib/composioGmail.js";
import {
  banUser,
  getSuperAdminOverview,
  unbanUser,
  updateUserRole,
} from "./lib/superAdmin.js";
import { getUserApiKeysStatus, saveUserApiKeys } from "./lib/userApiKeys.js";

const app = express();
const port = process.env.PORT || 3001;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

app.use(cors());

// Raw body must be preserved for Polar webhook HMAC signature verification
app.post(
  "/api/webhooks/polar",
  express.raw({ type: "application/json" }),
  handlePolarWebhook
);

app.use(express.json({ limit: "2mb" }));
app.use(mcpRouter);

app.get("/health", (_req, res) => {
  res.send("Health check successful!");
});

app.post("/api/auth/register", async (req, res) => {
  try {
    const { name, email, password } = req.body ?? {};
    const result = await registerUser({ name, email, password });
    res.status(201).json(result);
  } catch (error) {
    console.error("Error in POST /api/auth/register:", error);
    res.status(400).json({
      error: error instanceof Error ? error.message : "Registration failed.",
    });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body ?? {};
    const result = await loginUser({ email, password });
    res.status(200).json(result);
  } catch (error) {
    console.error("Error in POST /api/auth/login:", error);
    res.status(401).json({
      error: error instanceof Error ? error.message : "Login failed.",
    });
  }
});

app.get("/api/auth/me", requireAuth, async (req, res) => {
  try {
    const billing = await getBillingStatus(req.user);
    res.json({ user: req.user, billing });
  } catch (error) {
    console.error("Error in GET /api/auth/me:", error);
    res.json({ user: req.user });
  }
});

app.get("/api/billing/status", requireAuth, async (req, res) => {
  try {
    const billing = await getBillingStatus(req.user);
    res.json({ billing });
  } catch (error) {
    console.error("Error in GET /api/billing/status:", error);
    res.status(500).json({ error: "Failed to load billing status." });
  }
});

app.post("/api/billing/checkout", requireAuth, async (req, res) => {
  try {
    const interval = req.body?.interval === "year" ? "year" : "month";
    const checkout = await createCheckoutSession(req.user, interval);
    res.json(checkout);
  } catch (error) {
    console.error("Error in POST /api/billing/checkout:", error);
    res.status(500).json({
      error:
        error instanceof Error
          ? error.message
          : "Failed to create Polar checkout session.",
    });
  }
});

app.post("/api/billing/portal", requireAuth, async (req, res) => {
  try {
    const portal = await createCustomerPortalSession(req.user);
    res.json(portal);
  } catch (error) {
    console.error("Error in POST /api/billing/portal:", error);
    res.status(400).json({
      error:
        error instanceof Error
          ? error.message
          : "Failed to open Polar customer portal.",
    });
  }
});

app.post("/api/billing/sync", requireAuth, async (req, res) => {
  try {
    const billing = await syncUserBillingFromPolar(
      req.user,
      req.body?.checkoutId
    );
    res.json({ billing });
  } catch (error) {
    console.error("Error in POST /api/billing/sync:", error);
    res.status(500).json({
      error:
        error instanceof Error
          ? error.message
          : "Failed to sync Polar billing status.",
    });
  }
});

// Super Admin Endpoints
app.get("/api/super-admin/overview", requireAuth, requireSuperAdmin, async (_req, res) => {
  try {
    const overview = await getSuperAdminOverview();
    res.json(overview);
  } catch (error) {
    console.error("Error in GET /api/super-admin/overview:", error);
    res.status(500).json({ error: "Failed to load super admin overview." });
  }
});

app.post("/api/super-admin/users/:id/ban", requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const result = await banUser({
      targetUserId: req.params.id,
      adminUserId: req.user.id,
      reason: req.body?.reason,
    });
    res.json(result);
  } catch (error) {
    console.error("Error in POST /api/super-admin/users/:id/ban:", error);
    res.status(400).json({
      error: error instanceof Error ? error.message : "Failed to ban user.",
    });
  }
});

app.post("/api/super-admin/users/:id/unban", requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const result = await unbanUser({ targetUserId: req.params.id });
    res.json(result);
  } catch (error) {
    console.error("Error in POST /api/super-admin/users/:id/unban:", error);
    res.status(400).json({
      error: error instanceof Error ? error.message : "Failed to unban user.",
    });
  }
});

app.patch("/api/super-admin/users/:id/role", requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const result = await updateUserRole({
      targetUserId: req.params.id,
      adminUserId: req.user.id,
      role: req.body?.role,
    });
    res.json(result);
  } catch (error) {
    console.error("Error in PATCH /api/super-admin/users/:id/role:", error);
    res.status(400).json({
      error: error instanceof Error ? error.message : "Failed to update role.",
    });
  }
});

app.get("/api/mcp/key", requireAuth, async (req, res) => {
  try {
    const apiKey = await getOrCreateMcpApiKey(req.user.id);
    res.json({ apiKey });
  } catch (error) {
    console.error("Error in GET /api/mcp/key:", error);
    res.status(500).json({ error: "Failed to load MCP API key." });
  }
});

app.post("/api/mcp/key/regenerate", requireAuth, async (req, res) => {
  try {
    const apiKey = await regenerateMcpApiKey(req.user.id);
    res.json({ apiKey });
  } catch (error) {
    console.error("Error in POST /api/mcp/key/regenerate:", error);
    res.status(500).json({ error: "Failed to regenerate MCP API key." });
  }
});

app.get("/api/gmail/status", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const status = await getGmailConnectionStatus(req.user.id);
    res.json(status);
  } catch (error) {
    console.error("Error in GET /api/gmail/status:", error);
    res.status(500).json({ error: "Failed to load Gmail connection status." });
  }
});

app.post("/api/gmail/connect", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const frontendBase = (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
    const callbackUrl =
      typeof req.body?.callbackUrl === "string" && req.body.callbackUrl.startsWith("http")
        ? req.body.callbackUrl
        : `${frontendBase}/dashboard?gmail=connected`;

    await invalidateGmailMcpClient(req.user.id);
    const { redirectUrl } = await initiateGmailConnect(req.user.id, callbackUrl);
    res.json({ url: redirectUrl });
  } catch (error) {
    console.error("Error in POST /api/gmail/connect:", error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to initiate Gmail connection.",
    });
  }
});

app.delete("/api/gmail/disconnect", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const status = await disconnectGmailAccount(req.user.id);
    res.json(status);
  } catch (error) {
    console.error("Error in DELETE /api/gmail/disconnect:", error);
    res.status(500).json({ error: "Failed to disconnect Gmail account." });
  }
});

app.get("/api/baileys", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const userId = req.user.id;
    const state = (await startSock(userId)) ?? getBaileysState(userId);
    res.status(200).json({
      message: "Baileys connection started successfully!",
      status: state.status,
      qr: state.qr,
    });
  } catch (error) {
    console.error("Error in GET /api/baileys:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
});

app.post("/api/baileys/logout", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const state = await logoutSock(req.user.id);
    res.json({ status: state.status, qr: state.qr });
  } catch (error) {
    console.error("Error in POST /api/baileys/logout:", error);
    res.status(500).json({ error: "Failed to disconnect WhatsApp session." });
  }
});

function parsePagination(queryParams, defaultLimit = 10, maxLimit = 50) {
  const parsedLimit = Number.parseInt(String(queryParams?.limit ?? ""), 10);
  const parsedOffset = Number.parseInt(String(queryParams?.offset ?? ""), 10);

  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), maxLimit)
    : defaultLimit;
  const offset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;

  return { limit, offset };
}

app.get("/api/knowledge", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const { limit, offset } = parsePagination(req.query, 10, 50);
    const result = await listKnowledgeSources(req.user.id, { limit, offset });
    res.json(result);
  } catch (error) {
    console.error("Error in GET /api/knowledge:", error);
    res.status(500).json({ error: "Failed to load knowledge sources." });
  }
});

app.post("/api/knowledge/text", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const { title, content } = req.body ?? {};
    const source = await createKnowledgeSource({
      userId: req.user.id,
      title,
      sourceType: "text",
      rawContent: content,
    });
    res.status(201).json({ source });
  } catch (error) {
    console.error("Error in POST /api/knowledge/text:", error);
    res.status(400).json({
      error: error instanceof Error ? error.message : "Failed to save text.",
    });
  }
});

app.post(
  "/api/knowledge/pdf",
  requireAuth,
  requireActiveSubscription,
  upload.single("file"),
  async (req, res) => {
    try {
      const file = req.file;
      if (!file) {
        return res.status(400).json({ error: "Please attach a PDF file." });
      }

      const isPdf =
        file.mimetype === "application/pdf" ||
        file.originalname.toLowerCase().endsWith(".pdf");
      if (!isPdf) {
        return res.status(400).json({ error: "Only PDF files are supported." });
      }

      const extractedText = await extractPdfText(file.buffer);
      if (!extractedText) {
        return res.status(400).json({
          error:
            "Could not extract any selectable text from this PDF. Please upload a text-based PDF or paste the text directly.",
        });
      }

      const title =
        (typeof req.body?.title === "string" && req.body.title.trim()) ||
        file.originalname.replace(/\.pdf$/i, "");

      const source = await createKnowledgeSource({
        userId: req.user.id,
        title,
        sourceType: "pdf",
        fileName: file.originalname,
        rawContent: extractedText,
      });

      res.status(201).json({ source });
    } catch (error) {
      console.error("Error in POST /api/knowledge/pdf:", error);
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : "Failed to process PDF file.",
      });
    }
  }
);

app.patch("/api/knowledge/:id", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const { id } = req.params;
    const { is_active } = req.body ?? {};
    const updated = await toggleKnowledgeSource(
      req.user.id,
      id,
      Boolean(is_active)
    );
    if (!updated) {
      return res.status(404).json({ error: "Knowledge source not found." });
    }
    res.json({ source: updated });
  } catch (error) {
    console.error("Error in PATCH /api/knowledge/:id:", error);
    res.status(500).json({ error: "Failed to update knowledge source." });
  }
});

app.delete("/api/knowledge/:id", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const deleted = await deleteKnowledgeSource(req.user.id, req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: "Knowledge source not found." });
    }
    res.json({ deleted: true });
  } catch (error) {
    console.error("Error in DELETE /api/knowledge/:id:", error);
    res.status(500).json({ error: "Failed to delete knowledge source." });
  }
});

app.get("/api/settings", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const settings = await getBotSettings(req.user.id);
    res.json({ settings });
  } catch (error) {
    console.error("Error in GET /api/settings:", error);
    res.status(500).json({ error: "Failed to load bot settings." });
  }
});

app.put("/api/settings", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const { bot_name, system_prompt, auto_reply_enabled } = req.body ?? {};
    const settings = await updateBotSettings(req.user.id, {
      botName: bot_name,
      systemPrompt: system_prompt,
      autoReplyEnabled: auto_reply_enabled,
    });
    res.json({ settings });
  } catch (error) {
    console.error("Error in PUT /api/settings:", error);
    res.status(500).json({ error: "Failed to update bot settings." });
  }
});

app.get("/api/settings/api-keys", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const apiKeys = await getUserApiKeysStatus(req.user);
    res.json({ apiKeys });
  } catch (error) {
    console.error("Error in GET /api/settings/api-keys:", error);
    res.status(500).json({ error: "Failed to load API key settings." });
  }
});

app.put("/api/settings/api-keys", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const { geminiApiKey, groqApiKey } = req.body ?? {};
    const apiKeys = await saveUserApiKeys(req.user, {
      geminiApiKey,
      groqApiKey,
    });
    res.json({ apiKeys });
  } catch (error) {
    const status = error?.statusCode || 500;
    console.error("Error in PUT /api/settings/api-keys:", error);
    res.status(status).json({
      error:
        error instanceof Error
          ? error.message
          : "Failed to update API keys.",
    });
  }
});

app.get("/api/chats", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const { limit, offset } = parsePagination(req.query, 10, 50);
    const result = await listChatLogs(req.user.id, { limit, offset });
    res.json(result);
  } catch (error) {
    console.error("Error in GET /api/chats:", error);
    res.status(500).json({ error: "Failed to load chat logs." });
  }
});

app.post("/api/test-reply", requireAuth, requireActiveSubscription, async (req, res) => {
  try {
    const message = req.body?.message?.trim();
    if (!message) {
      return res.status(400).json({ error: "Message is required." });
    }

    const result = await generateKnowledgeReply(message, null, {
      userId: req.user.id,
      logToDb: false,
    });
    res.json(result);
  } catch (error) {
    console.error("Error in POST /api/test-reply:", error);
    res.status(500).json({
      error:
        error instanceof Error ? error.message : "Failed to generate reply.",
    });
  }
});

app.listen(port, () => {
  console.log(`Server is running on http://localhost:${port}`);
  void resumeExistingSessions();
});
