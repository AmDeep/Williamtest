import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  mergeHybridSearchResults,
  extractResponseText,
  normalizeSearchResults,
  validateMessages,
} from "./lib/chat-core.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, "public");
const PROMPT_PATH = path.join(ROOT, "prompts", "william-system-prompt.md");
const PORT = Number(process.env.PORT || 10000);
const MAX_REQUEST_BYTES = 180 * 1024;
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
const ZILLIZ_COLLECTION = process.env.ZILLIZ_COLLECTION?.trim() || "william_knowledge";
const ZILLIZ_VECTOR_FIELD = process.env.ZILLIZ_VECTOR_FIELD?.trim() || "dense_vector";
const ZILLIZ_SPARSE_VECTOR_FIELD = process.env.ZILLIZ_SPARSE_VECTOR_FIELD?.trim();
const ZILLIZ_TEXT_FIELD = process.env.ZILLIZ_TEXT_FIELD?.trim() || "chunk_text";
const ZILLIZ_SOURCE_FIELD = process.env.ZILLIZ_SOURCE_FIELD === undefined
  ? "file_name"
  : process.env.ZILLIZ_SOURCE_FIELD.trim();
const ZILLIZ_TOP_K = 10;
const EMBEDDING_DIMENSIONS = process.env.OPENAI_EMBEDDING_DIMENSIONS
  ? Number(process.env.OPENAI_EMBEDDING_DIMENSIONS)
  : 384;

const zillizValues = [ZILLIZ_ENDPOINT, ZILLIZ_TOKEN];
const hasAnyZillizValue = zillizValues.some(Boolean);
const hasCompleteZillizConfig = zillizValues.every(Boolean);
let sparseVectorFieldPromise;

if (hasAnyZillizValue && !hasCompleteZillizConfig) {
  throw new Error(
    "Set both Zilliz variables together: ZILLIZ_ENDPOINT and ZILLIZ_TOKEN.",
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

async function resolveSparseVectorField() {
  if (ZILLIZ_SPARSE_VECTOR_FIELD) return ZILLIZ_SPARSE_VECTOR_FIELD;
  if (!sparseVectorFieldPromise) {
    sparseVectorFieldPromise = (async () => {
      const response = await fetch(
        `${new URL(ZILLIZ_ENDPOINT).origin}/v2/vectordb/collections/describe`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ZILLIZ_TOKEN}`,
            "Content-Type": "application/json",
            "Request-Timeout": "8",
          },
          body: JSON.stringify({ collectionName: ZILLIZ_COLLECTION }),
          signal: AbortSignal.timeout(10000),
        },
      );
      if (!response.ok) throw new Error("Could not inspect the Zilliz collection schema.");
      const payload = await response.json();
      if (payload?.code !== 0 && payload?.code !== undefined) {
        throw new Error("Zilliz could not describe the configured collection.");
      }
      const sparseField = payload?.data?.fields?.find((field) =>
        /sparse.*vector/i.test(field?.type || ""),
      );
      if (!sparseField?.name) {
        throw new Error("The configured Zilliz collection has no sparse-vector field.");
      }
      return sparseField.name;
    })();
  }
  return sparseVectorFieldPromise;
}

async function searchZilliz(data, annsField, metricType, params = {}) {
  const outputFields = [
    ZILLIZ_TEXT_FIELD,
    "content_type",
    ...(ZILLIZ_SOURCE_FIELD ? [ZILLIZ_SOURCE_FIELD] : []),
    "doc_type",
    "page",
  ];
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
        data,
        annsField,
        limit: ZILLIZ_TOP_K,
        outputFields,
        searchParams: { metricType, params },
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
    pageField: "page",
    docTypeField: "doc_type",
    contentTypeField: "content_type",
    limit: ZILLIZ_TOP_K,
  });
}

async function retrieveKnowledge(query) {
  if (!hasCompleteZillizConfig) return { sources: [], status: "not_configured" };

  const denseSearch = async () => {
    const embeddingResult = await callOpenAI("embeddings", {
      model: OPENAI_EMBEDDING_MODEL,
      input: query,
      dimensions: EMBEDDING_DIMENSIONS,
    });
    const vector = embeddingResult?.data?.[0]?.embedding;
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error("OpenAI returned an invalid embedding.");
    }
    return searchZilliz([vector], ZILLIZ_VECTOR_FIELD, "IP", { nprobe: 10 });
  };

  const bm25Search = async () => {
    const sparseField = await resolveSparseVectorField();
    return searchZilliz([query], sparseField, "BM25");
  };

  const [denseResult, bm25Result] = await Promise.allSettled([
    denseSearch(),
    bm25Search(),
  ]);
  const denseOk = denseResult.status === "fulfilled";
  const bm25Ok = bm25Result.status === "fulfilled";
  if (!denseOk) console.warn("William dense retrieval channel failed.");
  if (!bm25Ok) console.warn("William BM25 retrieval channel failed.");
  if (!denseOk && !bm25Ok) {
    throw new Error("Both Healthwise knowledge retrieval channels failed.");
  }

  const dense = denseOk ? denseResult.value : [];
  const bm25 = bm25Ok ? bm25Result.value : [];
  const sources = mergeHybridSearchResults(dense, bm25, ZILLIZ_TOP_K);
  return {
    sources,
    status: denseOk && bm25Ok
      ? sources.length > 0 ? "retrieved" : "no_results"
      : "partial",
  };
}

function formatContextForPrompt(chunks) {
  if (chunks.length === 0) {
    return "\n\n## Relevant Knowledge\nNo specific knowledge retrieved for this query. Rely only on the rules and guidelines in this system prompt.";
  }
  return `\n\n## Relevant Knowledge\nThe following passages are retrieved from the curated medical knowledge base. Ground your response in these — do not add information beyond what is here or in this system prompt:\n\n${chunks.map((chunk, index) => `[${index + 1}] ${chunk.trim()}`).join("\n\n")}`;
}

function writeEvent(res, event) {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function parseProviderEvent(rawEvent, onText, onComplete) {
  const data = rawEvent.split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
  if (!data || data === "[DONE]") return;

  const event = JSON.parse(data);
  if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
    onText(event.delta);
  }
  if (event.type === "response.completed") onComplete(event.response);
  if (event.type === "response.failed" || event.type === "error") {
    throw new Error("The AI provider could not complete the response.");
  }
}

async function streamWilliamReply(messages, sources, retrievalStatus, res) {
  const knowledge = formatContextForPrompt(sources.map((source) => source.text));
  const withKnowledge = messages.map((message, index) => {
    if (index !== messages.length - 1) return message;
    return {
      role: message.role,
      content: `${knowledge}\n\nUser: ${message.content}`,
    };
  });

  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({
    model: OPENAI_MODEL,
      instructions: SYSTEM_PROMPT,
      input: withKnowledge,
      max_output_tokens: 1000,
      store: false,
      stream: true,
    }),
    signal: AbortSignal.timeout(60000),
  });

  if (!response.ok) {
    console.error(`OpenAI response stream failed with HTTP ${response.status}.`);
    throw new Error("The AI provider could not complete the response.");
  }
  if (!response.body) throw new Error("The AI provider returned no response stream.");

  let answer = "";
  let buffer = "";
  const decoder = new TextDecoder();
  const reader = response.body.getReader();

  const acceptEvent = (rawEvent) => {
    parseProviderEvent(
      rawEvent,
      (text) => {
        answer += text;
        writeEvent(res, { type: "chunk", text });
      },
      (completedResponse) => {
        if (!answer.trim()) {
          try {
            answer = extractResponseText(completedResponse);
            writeEvent(res, { type: "chunk", text: answer });
          } catch {
            // The final empty-text check below handles unexpected response shapes.
          }
        }
      },
    );
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary;
    while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
      const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)[0];
      acceptEvent(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + separator.length);
    }
  }

  buffer += decoder.decode();
  if (buffer.trim()) acceptEvent(buffer);
  if (!answer.trim()) throw new Error("The AI provider returned no text.");
  writeEvent(res, {
    type: "done",
    message: answer.trim(),
    retrievalStatus,
    sources,
  });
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
    const recentContent = messages.slice(0, -1).slice(-4).map((message) => message.content);
    const latestQuestion = messages.at(-1).content;
    const searchQuery = recentContent.length
      ? `${recentContent.join(" ")} ${latestQuestion}`
      : latestQuestion;

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    writeEvent(res, { type: "retrieval", status: "searching" });
    let sources = [];
    let retrievalStatus = "not_configured";
    if (hasCompleteZillizConfig) {
      try {
        const retrieval = await retrieveKnowledge(searchQuery);
        sources = retrieval.sources.filter((result) => result.text.trim().length > 20);
        retrievalStatus = sources.length > 0
          ? retrieval.status
          : retrieval.status === "partial" ? "partial" : "no_results";
      } catch {
        console.warn("William knowledge retrieval failed; continuing without retrieved passages.");
        retrievalStatus = "failed";
      }
    }
    writeEvent(res, {
      type: "retrieval",
      status: retrievalStatus,
      count: sources.length,
    });

    await streamWilliamReply(messages, sources, retrievalStatus, res);
    res.end();
  } catch (error) {
    const status = error?.statusCode || (error?.message?.startsWith("Send ") ||
      error?.message?.startsWith("Each message") ||
      error?.message?.startsWith("Messages ") ||
      error?.message?.startsWith("The last message")
      ? 400
      : 502);
    if (status >= 500) console.error("Chat request failed; provider details were omitted.");
    const message = status === 400 || status === 413
      ? error.message
      : "The chat request could not be completed. Check the service settings and try again.";
    if (res.headersSent) {
      writeEvent(res, { type: "error", error: message });
      res.end();
    } else {
      sendJson(res, status, { error: message });
    }
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Chatbot listening on 0.0.0.0:${PORT}`);
  });
}

export { server };
