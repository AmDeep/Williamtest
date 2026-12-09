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
let simulateSparseFailure = false;

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const body = init.body ? JSON.parse(init.body) : null;
  providerRequests.push({ url, body, headers: init.headers });

  if (url === "https://api.openai.com/v1/embeddings") {
    return Response.json({ data: [{ embedding: Array(384).fill(0.125) }] });
  }
  if (url === "https://unit-test.serverless.example/v2/vectordb/collections/describe") {
    return Response.json({
      code: 0,
      data: {
        fields: [
          { name: "dense_vector", type: "FloatVector" },
          { name: "sparse_terms", type: "SparseFloatVector" },
        ],
      },
    });
  }
  if (url === "https://unit-test.serverless.example/v2/vectordb/entities/search") {
    if (simulateZillizFailure) {
      return Response.json({ code: 1100, message: "Mocked Zilliz failure" });
    }
    if (body.annsField === "sparse_terms" && simulateSparseFailure) {
      return Response.json({ code: 1100, message: "Mocked BM25 failure" });
    }
    if (body.annsField === "sparse_terms") {
      return Response.json({
        code: 0,
        data: [
          {
            id: "shared-chunk",
            distance: 8.1,
            chunk_text: "Shared HealthWise passage for diabetes education.",
            file_name: "shared-guide.pdf",
            doc_type: "guideline",
            content_type: "application/pdf",
            page: 3,
          },
          {
            id: "sparse-only",
            distance: 7.4,
            chunk_text: "BM25-only HealthWise passage about glucose education.",
            file_name: "terms-guide.pdf",
            doc_type: "guide",
            page: 8,
          },
        ],
      });
    }
    return Response.json({
      code: 0,
      data: [
        {
          id: "shared-chunk",
          distance: 0.9382,
          chunk_text: "Shared HealthWise passage for diabetes education.",
          file_name: "shared-guide.pdf",
          doc_type: "guideline",
          content_type: "application/pdf",
          page: 3,
        },
        {
          id: "dense-only",
          distance: 0.81,
          chunk_text: "Dense-only HealthWise passage about diabetes support.",
          file_name: "dense-guide.pdf",
          doc_type: "guide",
          page: 6,
        },
      ],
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
  assert.match(stream, /shared-guide\.pdf/);
  const events = parseEvents(stream);
  const retrievalEvent = events.find((event) => event.type === "retrieval" && event.status !== "searching");
  assert.deepEqual(retrievalEvent, { type: "retrieval", status: "retrieved", count: 3 });
  const doneEvent = events.find((event) => event.type === "done");
  assert.equal(doneEvent.retrievalStatus, "retrieved");
  assert.equal(doneEvent.sources.length, 3);
  assert.deepEqual(doneEvent.sources[0], {
    text: "Shared HealthWise passage for diabetes education.",
    source: "shared-guide.pdf",
    docType: "guideline",
    contentType: "application/pdf",
    page: 3,
    chunkId: "shared-chunk",
    score: 2 / 61,
    denseScore: 0.9382,
    bm25Score: 8.1,
    denseRank: 1,
    bm25Rank: 1,
    rrfScore: 2 / 61,
    retrievalMethod: "dense+bm25",
  });

  const embedding = providerRequests.find((request) => request.url.endsWith("/embeddings"));
  assert.equal(embedding.body.model, "text-embedding-3-small");
  assert.equal(embedding.body.dimensions, 384);

  const searchRequests = providerRequests.filter((request) => request.url.endsWith("/entities/search"));
  const denseSearch = searchRequests.find((request) => request.body.annsField === "dense_vector");
  const bm25Search = searchRequests.find((request) => request.body.annsField === "sparse_terms");
  assert.equal(denseSearch.body.collectionName, "william_knowledge");
  assert.equal(denseSearch.body.limit, 10);
  assert.deepEqual(denseSearch.body.searchParams, {
    metricType: "IP",
    params: { nprobe: 10 },
  });
  assert.deepEqual(bm25Search.body, {
    collectionName: "william_knowledge",
    data: ["I feel overwhelmed about diabetes."],
    annsField: "sparse_terms",
    limit: 10,
    outputFields: ["chunk_text", "content_type", "file_name", "doc_type", "page"],
    searchParams: { metricType: "BM25", params: {} },
  });

  const answer = providerRequests.find((request) => request.url.endsWith("/responses"));
  const williamPrompt = await readFile(
    new URL("../prompts/william-system-prompt.md", import.meta.url),
    "utf8",
  );
  assert.equal(answer.body.instructions, williamPrompt.trim());
  assert.equal(answer.body.store, false);
  assert.equal(answer.body.stream, true);
  assert.match(answer.body.instructions, /answer a direct diabetes-education question/);
  assert.match(answer.body.input.at(-1).content, /## Relevant Knowledge/);
  assert.match(answer.body.input.at(-1).content, /Shared HealthWise passage for diabetes education\./);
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

  simulateZillizFailure = false;
  simulateSparseFailure = true;
  const partialSearchResponse = await realFetch(`http://127.0.0.1:${address.port}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "user", content: "Tell me about diabetes support." }],
    }),
  });
  const partialEvents = parseEvents(await partialSearchResponse.text());
  const partialRetrieval = partialEvents.find(
    (event) => event.type === "retrieval" && event.status !== "searching",
  );
  assert.deepEqual(partialRetrieval, { type: "retrieval", status: "partial", count: 2 });
  const partialDone = partialEvents.find((event) => event.type === "done");
  assert.equal(partialDone.retrievalStatus, "partial");
  assert.equal(partialDone.sources[0].retrievalMethod, "dense");
});
