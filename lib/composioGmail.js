import { Composio } from "@composio/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

let cachedComposio = null;
const gmailClients = new Map();

function getComposioConfig() {
  const apiKey = process.env.COMPOSIO_API_KEY?.trim();
  const authConfigId = process.env.COMPOSIO_GMAIL_AUTH_CONFIG_ID?.trim();
  return { apiKey, authConfigId };
}

function getComposioClient() {
  const { apiKey } = getComposioConfig();
  if (!apiKey) {
    throw new Error("COMPOSIO_API_KEY is not configured on the server.");
  }
  if (!cachedComposio) {
    cachedComposio = new Composio({ apiKey });
  }
  return cachedComposio;
}

export function isComposioGmailConfigured() {
  const { apiKey, authConfigId } = getComposioConfig();
  return Boolean(apiKey && authConfigId);
}

export async function invalidateGmailMcpClient(userId) {
  const existing = gmailClients.get(userId);
  if (existing) {
    gmailClients.delete(userId);
    await existing.close().catch(() => {});
  }
}

export async function getGmailConnectionStatus(userId) {
  const { apiKey, authConfigId } = getComposioConfig();
  if (!apiKey || !authConfigId) {
    return { configured: false, connected: false, connectedAccountId: null };
  }

  const composio = getComposioClient();
  const list = await composio.connectedAccounts.list({
    userIds: [userId],
    toolkitSlugs: ["gmail"],
    statuses: ["ACTIVE"],
  });

  const active = list?.items?.[0] || null;
  return {
    configured: true,
    connected: Boolean(active),
    connectedAccountId: active?.id || null,
  };
}

export async function initiateGmailConnect(userId, callbackUrl) {
  const { authConfigId } = getComposioConfig();
  if (!authConfigId) {
    throw new Error("COMPOSIO_GMAIL_AUTH_CONFIG_ID is not configured.");
  }

  const composio = getComposioClient();
  const req = await composio.connectedAccounts.link(userId, authConfigId, {
    callbackUrl,
  });

  if (!req?.redirectUrl) {
    throw new Error("Composio did not return a Gmail authorization URL.");
  }

  return { redirectUrl: req.redirectUrl };
}

export async function disconnectGmailAccount(userId) {
  const composio = getComposioClient();
  const list = await composio.connectedAccounts.list({
    userIds: [userId],
    toolkitSlugs: ["gmail"],
  });

  for (const item of list?.items || []) {
    if (item?.id) {
      await composio.connectedAccounts.delete(item.id).catch(() => {});
    }
  }

  await invalidateGmailMcpClient(userId);
  return { connected: false };
}

export async function getGmailMcpClient(userId) {
  if (!isComposioGmailConfigured()) {
    return null;
  }

  if (gmailClients.has(userId)) {
    return gmailClients.get(userId);
  }

  const status = await getGmailConnectionStatus(userId);
  if (!status.connected) {
    return null;
  }

  const { authConfigId } = getComposioConfig();
  const composio = getComposioClient();
  const session = await composio.create(userId, {
    toolkits: ["gmail"],
    authConfigs: { gmail: authConfigId },
    manageConnections: false,
  });

  const client = new Client({
    name: "autobuddy-gmail-proxy",
    version: "1.0.0",
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(session.mcp.url), {
      requestInit: { headers: session.mcp.headers || {} },
    })
  );

  gmailClients.set(userId, client);
  return client;
}
