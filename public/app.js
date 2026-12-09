const form = document.querySelector("#chat-form");
const input = document.querySelector("#message-input");
const sendButton = document.querySelector("#send-button");
const messagesElement = document.querySelector("#messages");
const newChatButton = document.querySelector("#new-chat");

// The only conversation state is this JavaScript array. It is never written to
// localStorage, cookies, IndexedDB, or a server-side database.
let messages = [];

function scrollToLatest() {
  messagesElement.scrollTop = messagesElement.scrollHeight;
}

function retrievalMessage(status, count = 0) {
  if (status === "retrieved") {
    return `${count} Healthwise passage${count === 1 ? "" : "s"} retrieved with dense + BM25 search and supplied to William.`;
  }
  if (status === "partial") {
    return `Only one retrieval channel worked; ${count} passage${count === 1 ? "" : "s"} from the available channel${count === 1 ? "" : "s"} supplied to William.`;
  }
  if (status === "no_results") {
    return "Zilliz search succeeded but found no matching passages. William was instructed not to use general medical knowledge.";
  }
  if (status === "failed") {
    return "Zilliz search failed. This answer has no retrieved Healthwise evidence.";
  }
  if (status === "not_configured") {
    return "Zilliz is not configured. This answer has no retrieved Healthwise evidence.";
  }
  return "";
}

function addMessage(role, text, sources = [], retrievalStatus = null) {
  const article = document.createElement("article");
  article.className = `message ${role === "user" ? "user-message" : "assistant-message"}`;

  const avatar = document.createElement("div");
  avatar.className = "avatar";
  avatar.setAttribute("aria-hidden", "true");
  avatar.textContent = role === "user" ? "Y" : "W";

  const content = document.createElement("div");
  content.className = "message-content";
  const paragraph = document.createElement("p");
  paragraph.textContent = text;
  content.append(paragraph);

  if (role === "assistant" && retrievalStatus) {
    const statusNote = document.createElement("div");
    statusNote.className = `retrieval-status retrieval-${retrievalStatus}`;
    statusNote.textContent = retrievalMessage(retrievalStatus, sources.length);
    content.append(statusNote);
  }

  if (role === "assistant" && sources.length > 0) {
    const sourceBlock = document.createElement("div");
    sourceBlock.className = "sources";
    const label = document.createElement("p");
    label.className = "sources-label";
    label.textContent = "Retrieved evidence";
    const intro = document.createElement("p");
    intro.className = "sources-intro";
    intro.textContent = "These are the exact passages supplied to William, with metadata returned by Zilliz.";
    sourceBlock.append(label, intro);

    for (const [index, source] of sources.entries()) {
      const details = document.createElement("details");
      details.className = "source-detail";
      const summary = document.createElement("summary");
      summary.textContent = `Passage ${index + 1}${source.source ? ` · ${source.source}` : ""}`;

      const metadata = document.createElement("div");
      metadata.className = "source-metadata";
      const metadataParts = [];
      if (source.docType) metadataParts.push(`Document type: ${source.docType}`);
      if (source.contentType) metadataParts.push(`Content type: ${source.contentType}`);
      if (source.page != null) metadataParts.push(`Page: ${source.page}`);
      if (source.chunkId) metadataParts.push(`Chunk ID: ${source.chunkId}`);
      if (source.retrievalMethod) metadataParts.push(`Matched by: ${source.retrievalMethod}`);
      if (Number.isFinite(source.rrfScore)) metadataParts.push(`RRF rank: ${source.rrfScore.toFixed(4)}`);
      if (Number.isFinite(source.denseScore)) metadataParts.push(`Dense IP: ${source.denseScore.toFixed(4)}`);
      if (Number.isFinite(source.bm25Score)) metadataParts.push(`BM25: ${source.bm25Score.toFixed(4)}`);
      metadata.textContent = metadataParts.join(" · ") || "Zilliz returned no document metadata.";

      const passage = document.createElement("p");
      passage.className = "source-passage";
      passage.textContent = source.text;
      details.append(summary, metadata, passage);
      sourceBlock.append(details);
    }
    if (sources.some((source) => Number.isFinite(source.rrfScore)
      || Number.isFinite(source.denseScore)
      || Number.isFinite(source.bm25Score))) {
      const scoreNote = document.createElement("p");
      scoreNote.className = "score-note";
      scoreNote.textContent = "Dense, BM25, and RRF values are retrieval ranking signals, not confidence percentages.";
      sourceBlock.append(scoreNote);
    }
    content.append(sourceBlock);
  }

  article.append(avatar, content);
  messagesElement.append(article);
  scrollToLatest();
  return article;
}

function setBusy(busy) {
  sendButton.disabled = busy;
  input.disabled = busy;
  sendButton.setAttribute("aria-label", busy ? "Sending message" : "Send message");
}

function resizeInput() {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 150)}px`;
}

input.addEventListener("input", resizeInput);

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || sendButton.disabled) return;

  messages.push({ role: "user", content: text });
  addMessage("user", text);
  input.value = "";
  resizeInput();
  setBusy(true);

  const pending = addMessage("assistant", "Thinking…");
  pending.querySelector(".message-content").classList.add("typing");

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: messages.slice(-20) }),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || "The message could not be sent.");
    }
    if (!response.body) throw new Error("The response stream was unavailable.");

    const paragraph = pending.querySelector(".message-content p");
    let answer = "";
    let sources = [];
    let currentRetrievalStatus = null;
    let receivedDone = false;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const handleEvent = (rawEvent) => {
      const data = rawEvent.split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!data) return;
      const event = JSON.parse(data);
      if (event.type === "retrieval") {
        currentRetrievalStatus = event.status;
        if (event.status === "searching") paragraph.textContent = "Searching Healthwise knowledge…";
      } else if (event.type === "chunk") {
        answer += event.text || "";
        paragraph.textContent = answer;
        pending.querySelector(".message-content").classList.remove("typing");
        scrollToLatest();
      } else if (event.type === "done") {
        answer = event.message || answer;
        sources = event.sources || [];
        currentRetrievalStatus = event.retrievalStatus || currentRetrievalStatus;
        receivedDone = true;
      } else if (event.type === "error") {
        throw new Error(event.error || "The message could not be sent.");
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)[0];
        handleEvent(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + separator.length);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleEvent(buffer);
    if (!receivedDone) throw new Error("William’s response ended before it was complete.");

    messages.push({ role: "assistant", content: answer });
    pending.remove();
    addMessage("assistant", answer, sources, currentRetrievalStatus);
  } catch (error) {
    pending.remove();
    addMessage("assistant", error.message || "The message could not be sent.");
  } finally {
    setBusy(false);
    input.focus();
  }
});

newChatButton.addEventListener("click", () => {
  messages = [];
  messagesElement.replaceChildren();
  addMessage("assistant", "What name would you like me to use? What type of diabetes do you have, and what medications are you taking?");
  input.value = "";
  resizeInput();
  input.focus();
});
