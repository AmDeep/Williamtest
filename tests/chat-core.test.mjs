import test from "node:test";
import assert from "node:assert/strict";
import {
  extractResponseText,
  normalizeSearchResults,
  validateMessages,
} from "../lib/chat-core.mjs";

test("chat history accepts user and assistant turns and keeps the latest twelve", () => {
  const history = Array.from({ length: 14 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `message ${index}`,
  }));
  history.push({ role: "user", content: "latest" });

  const result = validateMessages(history);
  assert.equal(result.length, 12);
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

test("Zilliz search results are reduced to bounded text and safe labels", () => {
  const rows = normalizeSearchResults({
    code: 0,
    data: [
      { id: "1", text: "A useful paragraph", source: "https://example.org/page" },
      { entity: { text: "Nested result", source: 42 } },
      { text: "", source: "empty" },
    ],
  }, { textField: "text", sourceField: "source", limit: 2 });

  assert.deepEqual(rows, [
    { text: "A useful paragraph", source: "https://example.org/page" },
    { text: "Nested result", source: "" },
  ]);
});

test("Zilliz application-level errors are rejected", () => {
  assert.throws(() => normalizeSearchResults(
    { code: 1100, message: "Invalid search" },
    { textField: "text", sourceField: "source", limit: 4 },
  ));
});
