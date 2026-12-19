import makeWASocket, { DisconnectReason } from "@whiskeysockets/baileys";
import { handleIncomingMessages } from "./messageHandler.js";
import {
  clearPostgresAuthState,
  listPostgresAuthUserIds,
  usePostgresAuthState,
} from "./pgAuthState.js";

const sessions = new Map();

function getOrCreateSession(userId) {
  let session = sessions.get(userId);
  if (!session) {
    session = {
      activeSock: null,
      latestQr: null,
      connectionStatus: "disconnected",
      startPromise: null,
      reconnectTimer: null,
    };
    sessions.set(userId, session);
  }
  return session;
}

function scheduleReconnect(userId, delayMs = 1500) {
  const session = getOrCreateSession(userId);
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
  }
  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = null;
    void startSock(userId);
  }, delayMs);
}

export function getBaileysState(userId) {
  const session = sessions.get(userId);
  return {
    status: session?.connectionStatus ?? "disconnected",
    qr: session?.latestQr ?? null,
  };
}

export async function startSock(userId) {
  if (!userId) {
    throw new Error("userId is required to start a WhatsApp session.");
  }

  const session = getOrCreateSession(userId);

  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }

  if (
    session.activeSock &&
    (session.connectionStatus === "open" ||
      session.connectionStatus === "qr" ||
      session.connectionStatus === "connecting")
  ) {
    return getBaileysState(userId);
  }

  if (session.startPromise) {
    return session.startPromise;
  }

  session.startPromise = (async () => {
    session.connectionStatus = "connecting";
    const { state, saveCreds } = await usePostgresAuthState(userId);
    const hadExistingCreds = Boolean(state.creds?.me?.id);

    const sock = makeWASocket({ auth: state });
    session.activeSock = sock;

    const initialState = new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve(getBaileysState(userId));
        }
      };

      setTimeout(done, 4000);

      sock.ev.on("creds.update", saveCreds);
      sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
        if (qr) {
          console.log(`QR code ready for user ${userId}`);
          session.latestQr = qr;
          session.connectionStatus = "qr";
          done();
        }
        if (connection === "open") {
          console.log(`WhatsApp connected for user ${userId}`);
          session.latestQr = null;
          session.connectionStatus = "open";
          done();
        }
        if (connection === "close") {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const isLoggedOut = statusCode === DisconnectReason.loggedOut;
          const isReplaced = statusCode === DisconnectReason.connectionReplaced;
          console.log(
            `WhatsApp closed for user ${userId} (status: ${statusCode ?? "unknown"}), loggedOut: ${isLoggedOut}`
          );

          session.activeSock = null;
          session.latestQr = null;

          if (isLoggedOut) {
            session.connectionStatus = "disconnected";
            const deletedCount = await clearPostgresAuthState(userId).catch(
              () => 0
            );
            console.log(
              `Cleared ${deletedCount} auth rows & stale files for user ${userId}`
            );
            done();
            if (hadExistingCreds) {
              scheduleReconnect(userId, 500);
            }
          } else if (isReplaced) {
            session.connectionStatus = "close";
            console.warn(
              `WhatsApp session replaced by another connection for user ${userId}; not auto-reconnecting.`
            );
            done();
          } else {
            session.connectionStatus = "close";
            done();
            const delay =
              statusCode === DisconnectReason.restartRequired ? 500 : 2000;
            scheduleReconnect(userId, delay);
          }
        }
      });

      sock.ev.on("messages.upsert", (event) => {
        void handleIncomingMessages(sock, event, userId);
      });
    });

    return initialState;
  })();

  try {
    return await session.startPromise;
  } finally {
    session.startPromise = null;
  }
}

export async function logoutSock(userId) {
  const session = sessions.get(userId);
  if (session?.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session?.activeSock) {
    try {
      await session.activeSock.logout();
    } catch {
      try {
        session.activeSock.end(undefined);
      } catch {
        // ignore close errors
      }
    }
  }
  sessions.delete(userId);
  await clearPostgresAuthState(userId).catch(() => {});
  return getBaileysState(userId);
}

export async function sendWhatsAppMessage(userId, to, message) {
  const session = sessions.get(userId);
  if (!session?.activeSock || session.connectionStatus !== "open") {
    throw new Error(
      `WhatsApp session is not connected (status: ${session?.connectionStatus ?? "disconnected"}). Connect via QR first.`
    );
  }

  const rawTo = String(to || "").trim();
  const text = String(message || "").trim();
  if (!rawTo) {
    throw new Error("Recipient phone number or JID is required.");
  }
  if (!text) {
    throw new Error("Message text is required.");
  }

  const jid = rawTo.includes("@")
    ? rawTo
    : `${rawTo.replace(/\D/g, "")}@s.whatsapp.net`;

  if (!jid || jid.startsWith("@")) {
    throw new Error("Invalid recipient phone number.");
  }

  const sent = await session.activeSock.sendMessage(jid, { text });
  return {
    to: jid,
    messageId: sent?.key?.id || null,
  };
}

export async function resumeExistingSessions() {
  try {
    const userIds = await listPostgresAuthUserIds();
    for (const userId of userIds) {
      startSock(userId).catch((err) => {
        console.error(`Failed to resume session for ${userId}:`, err);
      });
    }
  } catch (err) {
    console.error("Failed to list Postgres auth sessions:", err);
  }
}
