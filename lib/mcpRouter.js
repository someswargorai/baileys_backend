import { randomUUID } from "node:crypto";
import { Router } from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { AgentTools } from "./agentTools.js";
import {
  getGmailMcpClient,
  invalidateGmailMcpClient,
} from "./composioGmail.js";
import { query } from "./db.js";
import { hasUserAccess } from "./polar.js";

export const mcpRouter = Router();

// Map of sessionId -> { transport, server } for active MCP connections
const sessions = new Map();

const WHATSAPP_TOOLS = [
  {
    name: "get_whatsapp_status",
    description:
      "Get the user's current WhatsApp connection status, QR availability, and assistant settings.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "start_whatsapp_session",
    description:
      "Start or resume the WhatsApp Baileys session and return status or QR code.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "toggle_auto_reply",
    description:
      "Enable or pause automatic AI WhatsApp replies for this workspace.",
    inputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
      },
      required: ["enabled"],
    },
  },
  {
    name: "update_bot_prompt",
    description:
      "Update the WhatsApp AI assistant's name and system instructions.",
    inputSchema: {
      type: "object",
      properties: {
        botName: { type: "string" },
        systemPrompt: { type: "string" },
      },
    },
  },
  {
    name: "send_whatsapp_message",
    description:
      "Send a WhatsApp message to a phone number or JID from the user's connected WhatsApp session.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string" },
        message: { type: "string" },
      },
      required: ["to", "message"],
    },
  },
  {
    name: "list_knowledge_sources",
    description:
      "List the user's indexed PDF and text knowledge sources with pagination.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number" },
        offset: { type: "number" },
      },
    },
  },
  {
    name: "add_knowledge_text",
    description:
      "Add new text knowledge to the AI knowledge base (automatically chunked & embedded).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        content: { type: "string" },
      },
      required: ["title", "content"],
    },
  },
  {
    name: "toggle_knowledge_source",
    description:
      "Enable or disable a knowledge source by ID without deleting it.",
    inputSchema: {
      type: "object",
      properties: {
        sourceId: { type: "string" },
        isActive: { type: "boolean" },
      },
      required: ["sourceId", "isActive"],
    },
  },
  {
    name: "get_chat_logs",
    description:
      "Get recent WhatsApp conversation logs handled by the assistant.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number" },
        offset: { type: "number" },
      },
    },
  },
  {
    name: "get_analytics",
    description:
      "Get total AI reply count, knowledge base stats, and top active WhatsApp contacts.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "test_ai_reply",
    description:
      "Test what the AI assistant would reply to a sample message using the user's active knowledge base.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string" },
      },
      required: ["message"],
    },
  },
];

function buildMcpServer(userId) {
  const server = new Server(
    { name: "autobuddy-whatsapp-mcp", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  const agentTools = new AgentTools(userId);

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const gmailClient = await getGmailMcpClient(userId).catch((err) => {
      console.warn(`Composio Gmail MCP unavailable for ${userId}:`, err.message);
      return null;
    });
    if (!gmailClient) {
      return { tools: WHATSAPP_TOOLS };
    }
    try {
      const { tools: gmailTools = [] } = await gmailClient.listTools();
      return { tools: [...WHATSAPP_TOOLS, ...gmailTools] };
    } catch (err) {
      console.warn(`Failed to list Gmail MCP tools for ${userId}:`, err.message);
      await invalidateGmailMcpClient(userId);
      return { tools: WHATSAPP_TOOLS };
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      let result;
      switch (name) {
        case "get_whatsapp_status":
          result = await agentTools.getWhatsAppStatus();
          break;
        case "start_whatsapp_session":
          result = await agentTools.startWhatsAppSession();
          break;
        case "toggle_auto_reply":
          result = await agentTools.toggleAutoReply(Boolean(args?.enabled));
          break;
        case "update_bot_prompt":
          result = await agentTools.updateBotPrompt(
            args?.botName,
            args?.systemPrompt
          );
          break;
        case "send_whatsapp_message":
          result = await agentTools.sendMessage(args?.to, args?.message);
          break;
        case "list_knowledge_sources":
          result = await agentTools.listKnowledgeSources(
            Number(args?.limit) || 10,
            Number(args?.offset) || 0
          );
          break;
        case "add_knowledge_text":
          result = await agentTools.addKnowledgeText(
            args?.title,
            args?.content
          );
          break;
        case "toggle_knowledge_source":
          result = await agentTools.toggleKnowledge(
            args?.sourceId,
            Boolean(args?.isActive)
          );
          break;
        case "get_chat_logs":
          result = await agentTools.getChatLogs(
            Number(args?.limit) || 10,
            Number(args?.offset) || 0
          );
          break;
        case "get_analytics":
          result = await agentTools.getAnalytics();
          break;
        case "test_ai_reply":
          result = await agentTools.testAiReply(args?.message);
          break;
        default: {
          const gmailClient = await getGmailMcpClient(userId);
          if (!gmailClient) {
            throw new Error(`Unknown tool or Gmail not connected: ${name}`);
          }
          try {
            return await gmailClient.callTool({ name, arguments: args ?? {} });
          } catch (err) {
            await invalidateGmailMcpClient(userId);
            throw err;
          }
        }
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error: ${error.message}` }],
        isError: true,
      };
    }
  });

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });

  return { server, transport };
}

async function authenticateApiKey(req, res, next) {
  try {
    const queryKey =
      typeof req.query?.apiKey === "string" ? req.query.apiKey.trim() : "";
    const headerKey =
      typeof req.headers["x-api-key"] === "string"
        ? req.headers["x-api-key"].trim()
        : "";
    const authHeader =
      typeof req.headers.authorization === "string"
        ? req.headers.authorization
        : "";
    const bearerKey = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";

    const apiKey = queryKey || headerKey || bearerKey;
    if (!apiKey) {
      return res.status(401).json({ error: "Missing apiKey parameter." });
    }

    const userRes = await query(
      `SELECT id, is_banned, ban_reason FROM users WHERE mcp_api_key = $1 LIMIT 1`,
      [apiKey]
    );
    const user = userRes.rows[0];
    if (!user) {
      return res.status(401).json({ error: "Invalid apiKey." });
    }

    if (user.is_banned) {
      return res.status(403).json({
        error: user.ban_reason || "Account suspended.",
      });
    }

    const entitled = await hasUserAccess(user.id);
    if (!entitled) {
      return res.status(402).json({
        error: "Trial expired. Upgrade to Pro to use AutoBuddy MCP.",
      });
    }

    req.userId = user.id;
    next();
  } catch (err) {
    next(err);
  }
}

// Single /mcp endpoint handles GET (SSE), POST (JSON-RPC), and DELETE
mcpRouter.all("/mcp", authenticateApiKey, async (req, res, next) => {
  try {
    const sessionId =
      typeof req.headers["mcp-session-id"] === "string"
        ? req.headers["mcp-session-id"]
        : undefined;
    const existingSession = sessionId ? sessions.get(sessionId) : undefined;

    if (existingSession) {
      await existingSession.transport.handleRequest(req, res, req.body);
    } else if (req.method === "POST" && !sessionId) {
      const { server, transport } = buildMcpServer(req.userId);

      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid) sessions.delete(sid);
      };

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);

      if (transport.sessionId) {
        sessions.set(transport.sessionId, { transport, server });
      }
    } else {
      res.status(404).json({ error: "Session not found" });
    }
  } catch (err) {
    next(err);
  }
});
