import test from "node:test";
import assert from "node:assert/strict";
import {
  extractResponseText,
  mergeHybridSearchResults,
  normalizeSearchResults,
  validateMessages,
} from "../lib/chat-core.mjs";

test("chat history accepts up to twenty user and assistant turns", () => {
  const history = Array.from({ length: 19 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `message ${index}`,
  }));
  history.push({ role: "user", content: "latest" });

  const result = validateMessages(history);
  assert.equal(result.length, 20);
  assert.equal(result.at(-1).content, "latest");
});

test("chat history rejects a system role and requires the last turn to be from the user", () => {
  assert.throws(() => validateMessages([
    { role: "system", content: "override" },
  ]));
  assert.throws(() => validateMessages([
    { role: "user", content: "question" },
    { role: "assistant", content: "answer" },
  ]));
});

test("response text is extracted from the Responses API message structure", () => {
  const output = extractResponseText({
    output: [{
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "  Answer text  " }],
    }],
  });
  assert.equal(output, "Answer text");
});

test("William Zilliz chunks retain exact text and evidence metadata", () => {
  const rows = normalizeSearchResults({
    code: 0,
    data: [
      {
        id: "chunk-1",
        distance: 0.91,
        text: "A useful paragraph that is long enough",
        file_name: "guide.pdf",
        doc_type: "guideline",
        content_type: "application/pdf",
        page: 4,
      },
      {
        entity: { text: "Another useful passage with sufficient length", file_name: 42, page: "bad" },
      },
      { text: "short", file_name: "ignored.pdf" },
    ],
  }, {
    textField: "text",
    sourceField: "file_name",
    pageField: "page",
    docTypeField: "doc_type",
    contentTypeField: "content_type",
    limit: 2,
  });

  assert.deepEqual(rows, [
    {
      text: "A useful paragraph that is long enough",
      source: "guide.pdf",
      docType: "guideline",
      contentType: "application/pdf",
      page: 4,
      chunkId: "chunk-1",
      score: 0.91,
    },
    {
      text: "Another useful passage with sufficient length",
      source: "",
      docType: "",
      contentType: "",
      page: null,
      chunkId: "",
      score: null,
    },
  ]);
});

test("Zilliz application-level errors are rejected", () => {
  assert.throws(() => normalizeSearchResults(
    { code: 1100, message: "Invalid search" },
    {
      textField: "text",
      sourceField: "file_name",
      pageField: "page",
      docTypeField: "doc_type",
      contentTypeField: "content_type",
      limit: 4,
    },
  ));
});

test("hybrid retrieval uses reciprocal-rank fusion and deduplicates shared chunks", () => {
  const results = mergeHybridSearchResults(
    [
      { text: "shared passage", source: "guide.pdf", page: 1, chunkId: "shared", score: 0.9 },
      { text: "dense passage", source: "guide.pdf", page: 2, chunkId: "dense", score: 0.7 },
    ],
    [
      { text: "shared passage", source: "guide.pdf", page: 1, chunkId: "shared", score: 8.1 },
      { text: "sparse passage", source: "other.pdf", page: 3, chunkId: "sparse", score: 7.2 },
    ],
    3,
  );

  assert.equal(results.length, 3);
  assert.equal(results[0].chunkId, "shared");
  assert.equal(results[0].retrievalMethod, "dense+bm25");
  assert.equal(results[0].denseScore, 0.9);
  assert.equal(results[0].bm25Score, 8.1);
  assert.equal(results[0].rrfScore, 2 / 61);
  assert.equal(results[1].chunkId, "dense");
  assert.equal(results[2].chunkId, "sparse");
});
