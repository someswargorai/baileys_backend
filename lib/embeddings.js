const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const EMBEDDING_MODEL = "models/gemini-embedding-001";
export const EMBEDDING_DIMENSIONS = 768;

function getGeminiApiKey(overrideKey) {
  const key = overrideKey?.trim() || process.env.GEMINI_API_KEY;
  if (!key) {
    throw new Error("GEMINI_API_KEY is not set in environment variables.");
  }
  return key;
}

export function toPgVectorLiteral(values) {
  if (!Array.isArray(values) || values.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS}-dimensional embedding, got ${values?.length ?? 0}.`
    );
  }
  return `[${values.join(",")}]`;
}

export async function embedText(
  text,
  { taskType = "RETRIEVAL_QUERY", title, apiKey: overrideKey } = {}
) {
  const apiKey = getGeminiApiKey(overrideKey);
  const body = {
    model: EMBEDDING_MODEL,
    content: { parts: [{ text }] },
    taskType,
    outputDimensionality: EMBEDDING_DIMENSIONS,
  };
  if (title && taskType === "RETRIEVAL_DOCUMENT") {
    body.title = title;
  }

  const response = await fetch(
    `${GEMINI_BASE_URL}/${EMBEDDING_MODEL}:embedContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Gemini embedding error (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const values = data?.embedding?.values;
  if (!Array.isArray(values) || values.length !== EMBEDDING_DIMENSIONS) {
    throw new Error("Invalid embedding returned from Gemini API.");
  }
  return values;
}

export async function embedDocumentsBatch(
  texts,
  { title, apiKey: overrideKey } = {}
) {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  const apiKey = getGeminiApiKey(overrideKey);

  const BATCH_SIZE = 50;
  const allEmbeddings = [];

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const requests = batch.map((text) => {
      const req = {
        model: EMBEDDING_MODEL,
        content: { parts: [{ text }] },
        taskType: "RETRIEVAL_DOCUMENT",
        outputDimensionality: EMBEDDING_DIMENSIONS,
      };
      if (title) {
        req.title = title;
      }
      return req;
    });

    const response = await fetch(
      `${GEMINI_BASE_URL}/${EMBEDDING_MODEL}:batchEmbedContents?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requests }),
      }
    );

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(
        `Gemini batch embedding error (${response.status}): ${errText}`
      );
    }

    const data = await response.json();
    const embeddings = data?.embeddings;
    if (!Array.isArray(embeddings) || embeddings.length !== batch.length) {
      throw new Error("Unexpected batch embedding response from Gemini API.");
    }

    for (const item of embeddings) {
      if (
        !Array.isArray(item?.values) ||
        item.values.length !== EMBEDDING_DIMENSIONS
      ) {
        throw new Error("Invalid vector dimension in batch embedding.");
      }
      allEmbeddings.push(item.values);
    }
  }

  return allEmbeddings;
}
