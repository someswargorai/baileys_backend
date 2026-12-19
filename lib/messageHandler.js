import { getAIReply } from "./ai.js";
import { getBotSettings } from "./knowledge.js";
import { hasUserAccess } from "./polar.js";

function extractText(msg) {
  const content =
    msg.message?.ephemeralMessage?.message ||
    msg.message?.viewOnceMessage?.message ||
    msg.message?.viewOnceMessageV2?.message ||
    msg.message;

  if (!content) return null;

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    null
  );
}

export async function handleIncomingMessages(sock, { messages, type }, userId) {
  if (type !== "notify" || !userId) return;

  const entitled = await hasUserAccess(userId).catch(() => false);
  if (!entitled) {
    console.log(`[User ${userId}] Skipping auto-reply: trial/subscription inactive`);
    return;
  }

  const settings = await getBotSettings(userId).catch(() => ({
    auto_reply_enabled: true,
  }));
  if (!settings.auto_reply_enabled) {
    console.log(`[User ${userId}] Skipping auto-reply: disabled in settings`);
    return;
  }

  for (const msg of messages) {
    try {
      if (msg.key.fromMe || !msg.message) continue;

      const sender = msg.key.remoteJid;
      if (
        !sender ||
        sender === "status@broadcast" ||
        sender.endsWith("@g.us") ||
        sender.endsWith("@newsletter")
      ) {
        continue;
      }

      const text = extractText(msg);
      if (!text) continue;

      console.log(`[User ${userId}] Incoming from ${sender}: ${text}`);
      const reply = await getAIReply(text, sender, userId);
      await sock.sendMessage(sender, { text: reply });
      console.log(`[User ${userId}] Replied to ${sender}`);
    } catch (err) {
      console.error(`[User ${userId}] Failed to handle incoming message:`, err);
    }
  }
}
