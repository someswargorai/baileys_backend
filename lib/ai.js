import {
  getBotSettings,
  getRecentSenderHistory,
  logChatMessage,
  searchRelevantChunks,
} from "./knowledge.js";
import { getEffectiveAiKeys } from "./userApiKeys.js";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const DEFAULT_GROQ_MODEL = "openai/gpt-oss-20b";
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_GEMINI_CHAT_MODEL = "gemini-3.8-flash";

async function callGroqChat({ apiKey, systemContent, historyMessages, text }) {
  const messages = [
    { role: "system", content: systemContent },
    ...historyMessages,
    { role: "user", content: text },
  ];

  const response = await fetch(GROQ_URL, {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: process.env.GROQ_MODEL || DEFAULT_GROQ_MODEL,
      messages,
      temperature: 0.5,
      max_tokens: 1024,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Groq API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const reply = data?.choices?.[0]?.message?.content?.trim();
  if (!reply) {
    throw new Error("Empty response from Groq API");
  }
  return reply;
}

async function callGeminiChat({
  apiKey,
  systemContent,
  historyMessages,
  text,
}) {
  const model = process.env.GEMINI_CHAT_MODEL || DEFAULT_GEMINI_CHAT_MODEL;
  const contents = [
    ...historyMessages.map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    })),
    { role: "user", parts: [{ text }] },
  ];

  const response = await fetch(
    `${GEMINI_BASE_URL}/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemContent }] },
        contents,
        generationConfig: {
          temperature: 0.5,
          maxOutputTokens: 1024,
        },
      }),
    }
  );

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Gemini API error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const reply = data?.candidates?.[0]?.content?.parts
    ?.map((p) => p?.text || "")
    .join("")
    .trim();

  if (!reply) {
    throw new Error("Empty response from Gemini API");
  }
  return reply;
}

export async function generateKnowledgeReply(
  text,
  sender,
  { userId, logToDb = true } = {}
) {
  if (!userId) {
    throw new Error("userId is required to generate an AI reply.");
  }

  const { chatProviders, embeddingGeminiKey } =
    await getEffectiveAiKeys(userId);
  if (!chatProviders || chatProviders.length === 0) {
    throw new Error("No AI provider API key is configured.");
  }

  const [settings, chunks, recentHistory] = await Promise.all([
    getBotSettings(userId),
    searchRelevantChunks(userId, text, 6, { apiKey: embeddingGeminiKey }),
    sender ? getRecentSenderHistory(userId, sender, 5) : Promise.resolve([]),
  ]);

  const matchedSourceTitles = [
    ...new Set(chunks.map((c) => c.source_title).filter(Boolean)),
  ];

  const knowledgeBlock =
    chunks.length > 0
      ? chunks
          .map(
            (chunk, index) =>
              `[Source ${index + 1}: ${chunk.source_title} (${chunk.source_type})]\n${chunk.content}`
          )
          .join("\n\n---\n\n")
      : "No knowledge documents have been uploaded yet.";

  const systemContent = [
    `Bot Name: ${settings.bot_name}`,
    settings.system_prompt,
    "",
    "=== KNOWLEDGE BASE CONTEXT ===",
    knowledgeBlock,
    "=== END KNOWLEDGE BASE ===",
    "Use the knowledge base context above to answer the contact's message accurately and concisely for WhatsApp.",
  ].join("\n");

  const historyMessages = recentHistory.flatMap((item) => [
    { role: "user", content: item.user_message },
    { role: "assistant", content: item.ai_reply },
  ]);

  let reply = null;
  let lastError = null;

  for (let i = 0; i < chatProviders.length; i++) {
    const { provider, apiKey } = chatProviders[i];
    try {
      if (provider === "groq") {
        reply = await callGroqChat({
          apiKey,
          systemContent,
          historyMessages,
          text,
        });
      } else {
        reply = await callGeminiChat({
          apiKey,
          systemContent,
          historyMessages,
          text,
        });
      }
      break;
    } catch (err) {
      lastError = err;
      const hasFallback = i < chatProviders.length - 1;
      console.warn(
        `AI provider '${provider}' failed for user ${userId}${hasFallback ? ", falling back..." : " (no fallback configured)"}:`,
        err?.message || err
      );
    }
  }

  if (!reply) {
    throw lastError || new Error("Failed to generate AI reply.");
  }

  if (logToDb && sender) {
    await logChatMessage({
      userId,
      senderJid: sender,
      userMessage: text,
      aiReply: reply,
      matchedSourceTitles,
    }).catch((err) => {
      console.error("Failed to log chat message:", err);
    });
  }

  return {
    reply,
    matchedSources: matchedSourceTitles,
    autoReplyEnabled: settings.auto_reply_enabled,
  };
}

export async function getAIReply(text, sender, userId) {
  const result = await generateKnowledgeReply(text, sender, {
    userId,
    logToDb: true,
  });
  return result.reply;
}
