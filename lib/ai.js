import {
  getBotSettings,
  getRecentSenderHistory,
  logChatMessage,
  searchRelevantChunks,
} from "./knowledge.js";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const DEFAULT_MODEL = "openai/gpt-oss-20b";

export async function generateKnowledgeReply(
  text,
  sender,
  { userId, logToDb = true } = {}
) {
  if (!userId) {
    throw new Error("userId is required to generate an AI reply.");
  }

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error("GROQ_API_KEY is not set in environment variables");
  }

  const [settings, chunks, recentHistory] = await Promise.all([
    getBotSettings(userId),
    searchRelevantChunks(userId, text, 6),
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

  const messages = [
    { role: "system", content: systemContent },
    ...historyMessages,
    { role: "user", content: text },
  ];

  const response = await fetch(GROQ_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: process.env.GROQ_MODEL || DEFAULT_MODEL,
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
