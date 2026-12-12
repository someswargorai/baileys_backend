import { PDFParse } from "pdf-parse";
import { pool, query } from "./db.js";
import {
  embedDocumentsBatch,
  embedText,
  toPgVectorLiteral,
} from "./embeddings.js";
import { getEffectiveAiKeys } from "./userApiKeys.js";

const DEFAULT_CHUNK_SIZE = 900;
const DEFAULT_CHUNK_OVERLAP = 150;

export function chunkText(
  rawText,
  maxChunkSize = DEFAULT_CHUNK_SIZE,
  overlap = DEFAULT_CHUNK_OVERLAP
) {
  const cleaned = rawText
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!cleaned) return [];
  if (cleaned.length <= maxChunkSize) return [cleaned];

  const chunks = [];
  let start = 0;

  while (start < cleaned.length) {
    let end = Math.min(start + maxChunkSize, cleaned.length);

    if (end < cleaned.length) {
      const paragraphBreak = cleaned.lastIndexOf("\n\n", end);
      const sentenceBreak = cleaned.lastIndexOf(". ", end);
      const spaceBreak = cleaned.lastIndexOf(" ", end);

      if (paragraphBreak > start + maxChunkSize * 0.4) {
        end = paragraphBreak + 2;
      } else if (sentenceBreak > start + maxChunkSize * 0.4) {
        end = sentenceBreak + 2;
      } else if (spaceBreak > start + maxChunkSize * 0.4) {
        end = spaceBreak + 1;
      }
    }

    const slice = cleaned.slice(start, end).trim();
    if (slice) {
      chunks.push(slice);
    }

    if (end >= cleaned.length) break;
    start = Math.max(end - overlap, start + 1);
  }

  return chunks;
}

export async function extractPdfText(buffer) {
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    return (result?.text || "").trim();
  } finally {
    await parser.destroy().catch(() => {});
  }
}

export async function createKnowledgeSource({
  userId,
  title,
  sourceType,
  fileName = null,
  rawContent,
}) {
  if (!userId) throw new Error("userId is required.");

  const trimmedTitle = title?.trim();
  const trimmedContent = rawContent?.trim();

  if (!trimmedTitle) {
    throw new Error("Title is required.");
  }
  if (!trimmedContent) {
    throw new Error("Knowledge content cannot be empty.");
  }

  const chunks = chunkText(trimmedContent);
  if (chunks.length === 0) {
    throw new Error("Could not extract usable text chunks from content.");
  }

  const { geminiApiKey } = await getEffectiveAiKeys(userId);
  const embeddings = await embedDocumentsBatch(chunks, {
    title: trimmedTitle,
    apiKey: geminiApiKey,
  });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const sourceRes = await client.query(
      `INSERT INTO knowledge_sources (user_id, title, source_type, file_name, raw_content, char_count)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, user_id, title, source_type, file_name, char_count, is_active, created_at, updated_at`,
      [
        userId,
        trimmedTitle,
        sourceType,
        fileName,
        trimmedContent,
        trimmedContent.length,
      ]
    );

    const source = sourceRes.rows[0];

    for (let i = 0; i < chunks.length; i++) {
      const vectorLiteral = toPgVectorLiteral(embeddings[i]);
      await client.query(
        `INSERT INTO knowledge_chunks (user_id, source_id, chunk_index, content, embedding)
         VALUES ($1, $2, $3, $4, $5::vector)`,
        [userId, source.id, i, chunks[i], vectorLiteral]
      );
    }

    await client.query("COMMIT");

    return {
      ...source,
      chunk_count: chunks.length,
      preview: trimmedContent.slice(0, 240),
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function backfillMissingEmbeddings() {
  const missing = await query(
    `SELECT kc.id, kc.content, ks.title
     FROM knowledge_chunks kc
     JOIN knowledge_sources ks ON ks.id = kc.source_id
     WHERE kc.embedding IS NULL
     ORDER BY kc.created_at ASC`
  );

  if (missing.rows.length === 0) return 0;

  let updated = 0;
  for (const row of missing.rows) {
    const values = await embedText(row.content, {
      taskType: "RETRIEVAL_DOCUMENT",
      title: row.title,
    });
    const vectorLiteral = toPgVectorLiteral(values);
    await query(
      `UPDATE knowledge_chunks SET embedding = $2::vector WHERE id = $1`,
      [row.id, vectorLiteral]
    );
    updated++;
  }
  return updated;
}

export async function listKnowledgeSources(
  userId,
  { limit = 10, offset = 0 } = {}
) {
  const [rowsRes, statsRes] = await Promise.all([
    query(
      `SELECT
         ks.id,
         ks.title,
         ks.source_type,
         ks.file_name,
         ks.char_count,
         ks.is_active,
         ks.created_at,
         ks.updated_at,
         LEFT(ks.raw_content, 240) AS preview,
         COUNT(kc.id)::int AS chunk_count
       FROM knowledge_sources ks
       LEFT JOIN knowledge_chunks kc ON kc.source_id = ks.id
       WHERE ks.user_id = $1
       GROUP BY ks.id
       ORDER BY ks.created_at DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    ),
    query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE is_active)::int AS active_count,
         COALESCE((
           SELECT COUNT(*)::int FROM knowledge_chunks WHERE user_id = $1
         ), 0) AS total_chunks
       FROM knowledge_sources
       WHERE user_id = $1`,
      [userId]
    ),
  ]);

  const sources = rowsRes.rows;
  const stats = statsRes.rows[0] || {
    total: 0,
    active_count: 0,
    total_chunks: 0,
  };
  const total = stats.total ?? 0;
  const hasMore = offset + sources.length < total;

  return {
    sources,
    total,
    activeCount: stats.active_count ?? 0,
    totalChunks: stats.total_chunks ?? 0,
    limit,
    offset,
    hasMore,
    nextOffset: hasMore ? offset + sources.length : null,
  };
}

export async function toggleKnowledgeSource(userId, id, isActive) {
  const res = await query(
    `UPDATE knowledge_sources
     SET is_active = $3, updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING id, title, source_type, file_name, char_count, is_active, created_at, updated_at`,
    [id, userId, Boolean(isActive)]
  );
  return res.rows[0] || null;
}

export async function deleteKnowledgeSource(userId, id) {
  const res = await query(
    `DELETE FROM knowledge_sources WHERE id = $1 AND user_id = $2 RETURNING id`,
    [id, userId]
  );
  return res.rowCount > 0;
}

export async function searchRelevantChunks(
  userId,
  queryText,
  limit = 6,
  { apiKey } = {}
) {
  if (!userId) return [];
  const cleanedQuery = (queryText || "").trim();
  const effectiveGeminiKey =
    apiKey || (await getEffectiveAiKeys(userId)).geminiApiKey;

  if (cleanedQuery && effectiveGeminiKey) {
    try {
      const queryValues = await embedText(cleanedQuery, {
        taskType: "RETRIEVAL_QUERY",
        apiKey: effectiveGeminiKey,
      });
      const vectorLiteral = toPgVectorLiteral(queryValues);

      const vecRes = await query(
        `SELECT
           kc.id,
           kc.content,
           kc.chunk_index,
           ks.id AS source_id,
           ks.title AS source_title,
           ks.source_type,
           (1 - (kc.embedding <=> $2::vector))::float AS rank
         FROM knowledge_chunks kc
         JOIN knowledge_sources ks ON ks.id = kc.source_id
         WHERE kc.user_id = $1
           AND ks.user_id = $1
           AND ks.is_active = TRUE
           AND kc.embedding IS NOT NULL
         ORDER BY kc.embedding <=> $2::vector ASC
         LIMIT $3`,
        [userId, vectorLiteral, limit]
      );

      if (vecRes.rows.length > 0) {
        return vecRes.rows;
      }
    } catch (err) {
      console.error("Vector search failed, falling back to FTS:", err);
    }
  }

  if (cleanedQuery) {
    const words = cleanedQuery
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2)
      .slice(0, 12);

    if (words.length > 0) {
      const orTsQuery = words.join(" | ");
      const ftsRes = await query(
        `SELECT
           kc.id,
           kc.content,
           kc.chunk_index,
           ks.id AS source_id,
           ks.title AS source_title,
           ks.source_type,
           ts_rank_cd(kc.search_vector, to_tsquery('english', $2)) AS rank
         FROM knowledge_chunks kc
         JOIN knowledge_sources ks ON ks.id = kc.source_id
         WHERE kc.user_id = $1
           AND ks.user_id = $1
           AND ks.is_active = TRUE
           AND kc.search_vector @@ to_tsquery('english', $2)
         ORDER BY rank DESC, kc.chunk_index ASC
         LIMIT $3`,
        [userId, orTsQuery, limit]
      );

      if (ftsRes.rows.length > 0) {
        return ftsRes.rows;
      }
    }
  }

  const fallbackRes = await query(
    `SELECT
       kc.id,
       kc.content,
       kc.chunk_index,
       ks.id AS source_id,
       ks.title AS source_title,
       ks.source_type,
       0::float AS rank
     FROM knowledge_chunks kc
     JOIN knowledge_sources ks ON ks.id = kc.source_id
     WHERE kc.user_id = $1
       AND ks.user_id = $1
       AND ks.is_active = TRUE
     ORDER BY ks.created_at DESC, kc.chunk_index ASC
     LIMIT $2`,
    [userId, limit]
  );

  return fallbackRes.rows;
}

export async function getBotSettings(userId) {
  const res = await query(
    `SELECT user_id, bot_name, system_prompt, auto_reply_enabled, updated_at
     FROM bot_settings
     WHERE user_id = $1`,
    [userId]
  );

  if (res.rows.length > 0) {
    return res.rows[0];
  }

  const inserted = await query(
    `INSERT INTO bot_settings (user_id) VALUES ($1)
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
     RETURNING user_id, bot_name, system_prompt, auto_reply_enabled, updated_at`,
    [userId]
  );
  return inserted.rows[0];
}

export async function updateBotSettings(
  userId,
  { botName, systemPrompt, autoReplyEnabled }
) {
  const current = await getBotSettings(userId);
  const nextName =
    typeof botName === "string" && botName.trim()
      ? botName.trim()
      : current.bot_name;
  const nextPrompt =
    typeof systemPrompt === "string" && systemPrompt.trim()
      ? systemPrompt.trim()
      : current.system_prompt;
  const nextAutoReply =
    typeof autoReplyEnabled === "boolean"
      ? autoReplyEnabled
      : current.auto_reply_enabled;

  const res = await query(
    `UPDATE bot_settings
     SET bot_name = $2,
         system_prompt = $3,
         auto_reply_enabled = $4,
         updated_at = NOW()
     WHERE user_id = $1
     RETURNING user_id, bot_name, system_prompt, auto_reply_enabled, updated_at`,
    [userId, nextName, nextPrompt, nextAutoReply]
  );
  return res.rows[0];
}

export async function logChatMessage({
  userId,
  senderJid,
  userMessage,
  aiReply,
  matchedSourceTitles = [],
}) {
  const res = await query(
    `INSERT INTO chat_logs (user_id, sender_jid, user_message, ai_reply, matched_source_titles)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, user_id, sender_jid, user_message, ai_reply, matched_source_titles, created_at`,
    [userId, senderJid, userMessage, aiReply, matchedSourceTitles]
  );
  return res.rows[0];
}

export async function getRecentSenderHistory(userId, senderJid, limit = 6) {
  const res = await query(
    `SELECT user_message, ai_reply
     FROM chat_logs
     WHERE user_id = $1 AND sender_jid = $2
     ORDER BY created_at DESC
     LIMIT $3`,
    [userId, senderJid, limit]
  );
  return res.rows.reverse();
}

export async function listChatLogs(userId, { limit = 10, offset = 0 } = {}) {
  const [rowsRes, countRes] = await Promise.all([
    query(
      `SELECT id, sender_jid, user_message, ai_reply, matched_source_titles, created_at
       FROM chat_logs
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    ),
    query(
      `SELECT COUNT(*)::int AS total
       FROM chat_logs
       WHERE user_id = $1`,
      [userId]
    ),
  ]);

  const logs = rowsRes.rows;
  const total = countRes.rows[0]?.total ?? 0;
  const hasMore = offset + logs.length < total;

  return {
    logs,
    total,
    limit,
    offset,
    hasMore,
    nextOffset: hasMore ? offset + logs.length : null,
  };
}
