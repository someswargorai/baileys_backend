import { generateKnowledgeReply } from "./ai.js";
import { getBaileysState, sendWhatsAppMessage, startSock } from "./baileys.js";
import { query } from "./db.js";
import {
  createKnowledgeSource,
  getBotSettings,
  listChatLogs,
  listKnowledgeSources,
  toggleKnowledgeSource,
  updateBotSettings,
} from "./knowledge.js";

export class AgentTools {
  constructor(userId) {
    this.userId = userId;
  }

  async getWhatsAppStatus() {
    try {
      const [baileys, settings] = await Promise.all([
        Promise.resolve(getBaileysState(this.userId)),
        getBotSettings(this.userId),
      ]);
      return {
        success: true,
        whatsapp: {
          status: baileys.status,
          hasQr: Boolean(baileys.qr),
        },
        settings,
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async startWhatsAppSession() {
    try {
      const state = await startSock(this.userId);
      return {
        success: true,
        status: state.status,
        qr: state.qr,
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async toggleAutoReply(enabled) {
    try {
      const settings = await updateBotSettings(this.userId, {
        autoReplyEnabled: Boolean(enabled),
      });
      return {
        success: true,
        autoReplyEnabled: settings.auto_reply_enabled,
        message: `AI auto-reply is now ${settings.auto_reply_enabled ? "enabled" : "paused"}.`,
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async updateBotPrompt(botName, systemPrompt) {
    try {
      const settings = await updateBotSettings(this.userId, {
        botName,
        systemPrompt,
      });
      return { success: true, settings };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async sendMessage(to, message) {
    try {
      const sent = await sendWhatsAppMessage(this.userId, to, message);
      return {
        success: true,
        ...sent,
        message: `Message sent to ${sent.to}.`,
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async listKnowledgeSources(limit = 10, offset = 0) {
    try {
      const result = await listKnowledgeSources(this.userId, { limit, offset });
      return { success: true, ...result };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async addKnowledgeText(title, content) {
    try {
      const source = await createKnowledgeSource({
        userId: this.userId,
        title,
        sourceType: "text",
        rawContent: content,
      });
      return { success: true, source };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async toggleKnowledge(sourceId, isActive) {
    try {
      const source = await toggleKnowledgeSource(
        this.userId,
        sourceId,
        Boolean(isActive)
      );
      if (!source) {
        return { success: false, error: "Knowledge source not found." };
      }
      return { success: true, source };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async getChatLogs(limit = 10, offset = 0) {
    try {
      const result = await listChatLogs(this.userId, { limit, offset });
      return { success: true, ...result };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async getAnalytics() {
    try {
      const [totalMessagesRes, topContactsRes, knowledgeStatsRes] =
        await Promise.all([
          query(
            `SELECT COUNT(*)::int AS total FROM chat_logs WHERE user_id = $1`,
            [this.userId]
          ),
          query(
            `SELECT sender_jid, COUNT(*)::int AS message_count
             FROM chat_logs
             WHERE user_id = $1
             GROUP BY sender_jid
             ORDER BY message_count DESC
             LIMIT 10`,
            [this.userId]
          ),
          query(
            `SELECT
               COUNT(*)::int AS total_sources,
               COUNT(*) FILTER (WHERE is_active)::int AS active_sources,
               COALESCE((SELECT COUNT(*)::int FROM knowledge_chunks WHERE user_id = $1), 0) AS total_chunks
             FROM knowledge_sources
             WHERE user_id = $1`,
            [this.userId]
          ),
        ]);

      return {
        success: true,
        totalReplies: totalMessagesRes.rows[0]?.total ?? 0,
        knowledge: knowledgeStatsRes.rows[0] ?? {
          total_sources: 0,
          active_sources: 0,
          total_chunks: 0,
        },
        topContacts: topContactsRes.rows.map((r) => ({
          jid: r.sender_jid,
          messageCount: r.message_count,
        })),
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async testAiReply(message) {
    try {
      const result = await generateKnowledgeReply(message, null, {
        userId: this.userId,
        logToDb: false,
      });
      return { success: true, ...result };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }
}
