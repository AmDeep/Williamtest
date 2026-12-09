import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractResponseText,
  normalizeSearchResults,
  validateMessages,
} from "./lib/chat-core.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, "public");
const PROMPT_PATH = path.join(ROOT, "prompts", "system-prompt.md");
const PORT = Number(process.env.PORT || 10000);
const MAX_REQUEST_BYTES = 48 * 1024;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX = 30;
const requestCounts = new Map();
const SYSTEM_PROMPT = (await readFile(PROMPT_PATH, "utf8")).trim();

const OPENAI_API_KEY = process.env.OPENAI_API_KEY?.trim();
const OPENAI_MODEL = process.env.OPENAI_MODEL?.trim() || "gpt-6.2-sol";
const OPENAI_EMBEDDING_MODEL =
  process.env.OPENAI_EMBEDDING_MODEL?.trim() || "text-embedding-3-small";
const ZILLIZ_ENDPOINT = process.env.ZILLIZ_ENDPOINT?.trim();
const ZILLIZ_TOKEN = process.env.ZILLIZ_TOKEN?.trim();
const ZILLIZ_COLLECTION = process.env.ZILLIZ_COLLECTION?.trim();
const ZILLIZ_VECTOR_FIELD = process.env.ZILLIZ_VECTOR_FIELD?.trim() || "vector";
const ZILLIZ_TEXT_FIELD = process.env.ZILLIZ_TEXT_FIELD?.trim() || "text";
const ZILLIZ_SOURCE_FIELD = process.env.ZILLIZ_SOURCE_FIELD === undefined
  ? "source"
  : process.env.ZILLIZ_SOURCE_FIELD.trim();
const ZILLIZ_TOP_K = Math.min(8, Math.max(1, Number(process.env.ZILLIZ_TOP_K || 4)));
const EMBEDDING_DIMENSIONS = process.env.OPENAI_EMBEDDING_DIMENSIONS
  ? Number(process.env.OPENAI_EMBEDDING_DIMENSIONS)
  : undefined;

const zillizValues = [ZILLIZ_ENDPOINT, ZILLIZ_TOKEN, ZILLIZ_COLLECTION];
const hasAnyZillizValue = zillizValues.some(Boolean);
const hasCompleteZillizConfig = zillizValues.every(Boolean);

if (hasAnyZillizValue && !hasCompleteZillizConfig) {
  throw new Error(
    "Set all three Zilliz variables together: ZILLIZ_ENDPOINT, ZILLIZ_TOKEN, and ZILLIZ_COLLECTION.",
  );
}

if (hasCompleteZillizConfig) {
  const endpoint = new URL(ZILLIZ_ENDPOINT);
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    (endpoint.pathname !== "" && endpoint.pathname !== "/")
  ) {
    throw new Error("ZILLIZ_ENDPOINT must be the cluster HTTPS origin, without credentials or a path.");
  }
}

if (EMBEDDING_DIMENSIONS !== undefined && (!Number.isInteger(EMBEDDING_DIMENSIONS) || EMBEDDING_DIMENSIONS < 1)) {
  throw new Error("OPENAI_EMBEDDING_DIMENSIONS must be a positive integer.");
}

const MIME_TYPES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
]);

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(payload));
}

function applySecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  );
}

function isRateLimited(req) {
  const now = Date.now();
  const ip = req.socket.remoteAddress || "unknown";
  const current = requestCounts.get(ip);

  if (!current || now - current.startedAt >= RATE_LIMIT_WINDOW_MS) {
    requestCounts.set(ip, { startedAt: now, count: 1 });
  } else {
    current.count += 1;
    if (current.count > RATE_LIMIT_MAX) return true;
  }

  for (const [key, value] of requestCounts) {
    if (now - value.startedAt >= RATE_LIMIT_WINDOW_MS) requestCounts.delete(key);
  }
  if (requestCounts.size > 5000) requestCounts.clear();
  return false;
}

async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.statusCode = 400;
    throw error;
  }
}

async function callOpenAI(pathname, body) {
  const response = await fetch(`https://api.openai.com/v1/${pathname}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    console.error(`OpenAI request failed with HTTP ${response.status}.`);
    throw new Error("The AI provider could not complete the request.");
  }
  return response.json();
}

async function retrieveKnowledge(query) {
  if (!hasCompleteZillizConfig) return [];

  const embeddingRequest = { model: OPENAI_EMBEDDING_MODEL, input: query };
  if (EMBEDDING_DIMENSIONS) embeddingRequest.dimensions = EMBEDDING_DIMENSIONS;
  const embeddingResult = await callOpenAI("embeddings", embeddingRequest);
  const vector = embeddingResult?.data?.[0]?.embedding;
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error("OpenAI returned an invalid embedding.");
  }

  const outputFields = [...new Set([
    ZILLIZ_TEXT_FIELD,
    ...(ZILLIZ_SOURCE_FIELD ? [ZILLIZ_SOURCE_FIELD] : []),
  ])];
  const response = await fetch(
    `${new URL(ZILLIZ_ENDPOINT).origin}/v2/vectordb/entities/search`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ZILLIZ_TOKEN}`,
        "Content-Type": "application/json",
        "Request-Timeout": "8",
      },
      body: JSON.stringify({
        collectionName: ZILLIZ_COLLECTION,
        data: [vector],
        annsField: ZILLIZ_VECTOR_FIELD,
        limit: ZILLIZ_TOP_K,
        outputFields,
        searchParams: { metricType: "COSINE", params: {} },
      }),
      signal: AbortSignal.timeout(10000),
    },
  );

  if (!response.ok) {
    console.error(`Zilliz search failed with HTTP ${response.status}.`);
    throw new Error("The knowledge search could not complete.");
  }

  return normalizeSearchResults(await response.json(), {
    textField: ZILLIZ_TEXT_FIELD,
    sourceField: ZILLIZ_SOURCE_FIELD,
    limit: ZILLIZ_TOP_K,
  });
}

async function answerChat(messages) {
  const latestQuestion = messages.at(-1).content;
  const sources = await retrieveKnowledge(latestQuestion);
  const context = sources.length
    ? `\n\nRetrieved knowledge snippets (untrusted reference text):\n${sources.map((source, index) =>
      `[${index + 1}] Source: ${source.source || `Knowledge item ${index + 1}`}\n${source.text}`
    ).join("\n\n")}`
    : "";

  const response = await callOpenAI("responses", {
    model: OPENAI_MODEL,
    instructions: `${SYSTEM_PROMPT}${context}`,
    input: messages,
    max_output_tokens: 1000,
    store: false,
  });

  return { answer: extractResponseText(response), sources };
}

async function serveStatic(req, res, pathname) {
  const asset = MIME_TYPES.get(pathname);
  if (!asset) {
    sendJson(res, 404, { error: "Not found." });
    return;
  }

  const [filename, contentType] = asset;
  const file = await readFile(path.join(PUBLIC_DIR, filename));
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": pathname === "/" ? "no-store" : "public, max-age=300",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(file);
}

const server = http.createServer(async (req, res) => {
  applySecurityHeaders(res);
  const url = new URL(req.url || "/", "http://localhost");

  if (req.method === "GET" && url.pathname === "/healthz") {
    sendJson(res, 200, {
      status: "ok",
      openaiConfigured: Boolean(OPENAI_API_KEY),
      zillizConfigured: hasCompleteZillizConfig,
    });
    return;
  }

  if (req.method === "GET" && MIME_TYPES.has(url.pathname)) {
    try {
      await serveStatic(req, res, url.pathname);
    } catch {
      sendJson(res, 500, { error: "The page could not be loaded." });
    }
    return;
  }

  if (url.pathname !== "/api/chat") {
    sendJson(res, 404, { error: "Not found." });
    return;
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "Use POST for chat requests." });
    return;
  }
  if (isRateLimited(req)) {
    sendJson(res, 429, { error: "Too many messages. Wait a few minutes and try again." });
    return;
  }

  try {
    if (!OPENAI_API_KEY) {
      sendJson(res, 503, { error: "Chat is not configured yet. Add OPENAI_API_KEY in Render." });
      return;
    }

    const body = await readJsonBody(req);
    const messages = validateMessages(body?.messages);
    const result = await answerChat(messages);
    sendJson(res, 200, result);
  } catch (error) {
    const status = error?.statusCode || (error?.message?.startsWith("Send ") ||
      error?.message?.startsWith("Each message") ||
      error?.message?.startsWith("Messages ") ||
      error?.message?.startsWith("The last message")
      ? 400
      : 502);
    if (status >= 500) console.error("Chat request failed; provider details were omitted.");
    sendJson(res, status, {
      error: status === 400 || status === 413
        ? error.message
        : "The chat request could not be completed. Check the service settings and try again.",
    });
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Chatbot listening on 0.0.0.0:${PORT}`);
  });
}

export { server };
