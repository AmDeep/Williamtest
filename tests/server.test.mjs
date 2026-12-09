import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

process.env.OPENAI_API_KEY = "unit-test-openai-key";
process.env.OPENAI_MODEL = "unit-test-model";
process.env.OPENAI_EMBEDDING_MODEL = "text-embedding-3-small";
process.env.OPENAI_EMBEDDING_DIMENSIONS = "384";
process.env.ZILLIZ_ENDPOINT = "https://unit-test.serverless.example";
process.env.ZILLIZ_TOKEN = "unit-test-zilliz-token";
process.env.ZILLIZ_COLLECTION = "william_knowledge";
process.env.ZILLIZ_VECTOR_FIELD = "dense_vector";
process.env.ZILLIZ_TEXT_FIELD = "chunk_text";
process.env.ZILLIZ_SOURCE_FIELD = "file_name";

const realFetch = globalThis.fetch;
const providerRequests = [];
let simulateZillizFailure = false;

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const body = init.body ? JSON.parse(init.body) : null;
  providerRequests.push({ url, body, headers: init.headers });

  if (url === "https://api.openai.com/v1/embeddings") {
    return Response.json({ data: [{ embedding: Array(384).fill(0.125) }] });
  }
  if (url === "https://unit-test.serverless.example/v2/vectordb/entities/search") {
    if (simulateZillizFailure) {
      return Response.json({ code: 1100, message: "Mocked Zilliz failure" });
    }
    return Response.json({
      code: 0,
      data: [{
        id: "chunk-17",
        distance: 0.9382,
        chunk_text: "HealthWise knowledge passage for diabetes education and support.",
        file_name: "william-guide.pdf",
        doc_type: "guideline",
        content_type: "application/pdf",
        page: 7,
      }],
    });
  }
  if (url === "https://api.openai.com/v1/responses") {
    const encoder = new TextEncoder();
    const events = [
      { type: "response.output_text.delta", delta: "Hi, I’m William. " },
      { type: "response.output_text.delta", delta: "How can I support you?" },
      { type: "response.completed", response: { id: "resp_test" } },
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const event of events) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        }
        controller.close();
      },
    });
    return new Response(stream, {
      headers: { "Content-Type": "text/event-stream" },
    });
  }
  throw new Error("Unexpected provider request in offline test.");
};

const { server } = await import("../server.mjs");

function parseEvents(stream) {
  return stream.split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/)
      .find((line) => line.startsWith("data:"))
      ?.slice(5)
      .trim())
    .filter(Boolean)
    .map((data) => JSON.parse(data));
}

test("chat streams William responses, shows evidence, and flags failed Zilliz retrieval", async (t) => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    globalThis.fetch = realFetch;
    await new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()),
    );
  });

  const address = server.address();
  const response = await realFetch(`http://127.0.0.1:${address.port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "user", content: "I feel overwhelmed about diabetes." }],
    }),
  });

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const stream = await response.text();
  assert.match(stream, /Hi, I’m William\./);
  assert.match(stream, /"type":"done"/);
  assert.match(stream, /william-guide\.pdf/);
  const events = parseEvents(stream);
  const retrievalEvent = events.find((event) => event.type === "retrieval" && event.status !== "searching");
  assert.deepEqual(retrievalEvent, { type: "retrieval", status: "retrieved", count: 1 });
  const doneEvent = events.find((event) => event.type === "done");
  assert.equal(doneEvent.retrievalStatus, "retrieved");
  assert.deepEqual(doneEvent.sources[0], {
    text: "HealthWise knowledge passage for diabetes education and support.",
    source: "william-guide.pdf",
    docType: "guideline",
    contentType: "application/pdf",
    page: 7,
    chunkId: "chunk-17",
    score: 0.9382,
  });

  const embedding = providerRequests.find((request) => request.url.endsWith("/embeddings"));
  assert.equal(embedding.body.model, "text-embedding-3-small");
  assert.equal(embedding.body.dimensions, 384);

  const search = providerRequests.find((request) => request.url.endsWith("/entities/search"));
  assert.equal(search.body.collectionName, "william_knowledge");
  assert.equal(search.body.annsField, "dense_vector");
  assert.equal(search.body.limit, 10);
  assert.deepEqual(search.body.searchParams, {
    metricType: "IP",
    params: { nprobe: 10 },
  });

  const answer = providerRequests.find((request) => request.url.endsWith("/responses"));
  const williamPrompt = await readFile(
    new URL("../prompts/william-system-prompt.md", import.meta.url),
    "utf8",
  );
  assert.equal(answer.body.instructions, williamPrompt.trim());
  assert.equal(answer.body.store, false);
  assert.equal(answer.body.stream, true);
  assert.match(answer.body.input.at(-1).content, /## Relevant Knowledge/);
  assert.match(answer.body.input.at(-1).content, /HealthWise knowledge passage for diabetes education and support\./);
  assert.match(answer.body.input.at(-1).content, /I feel overwhelmed about diabetes\./);

  simulateZillizFailure = true;
  const failedSearchResponse = await realFetch(`http://127.0.0.1:${address.port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "user", content: "How can I manage diabetes?" }],
    }),
  });
  const failedEvents = parseEvents(await failedSearchResponse.text());
  const failedRetrieval = failedEvents.find(
    (event) => event.type === "retrieval" && event.status !== "searching",
  );
  assert.deepEqual(failedRetrieval, { type: "retrieval", status: "failed", count: 0 });
  const failedDone = failedEvents.find((event) => event.type === "done");
  assert.equal(failedDone.retrievalStatus, "failed");
  assert.deepEqual(failedDone.sources, []);
});
