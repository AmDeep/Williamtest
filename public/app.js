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

function addMessage(role, text, sources = []) {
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

  if (sources.length > 0) {
    const sourceBlock = document.createElement("div");
    sourceBlock.className = "sources";
    const label = document.createElement("p");
    label.className = "sources-label";
    label.textContent = "Sources";
    const list = document.createElement("ul");

    for (const source of sources) {
      const item = document.createElement("li");
      const title = source.source
        ? `${source.source}${source.page ? ` · page ${source.page}` : ""}`
        : "Healthwise knowledge";
      let safeUrl;
      try {
        const parsed = new URL(title);
        if (parsed.protocol === "https:" || parsed.protocol === "http:") safeUrl = parsed.href;
      } catch {
        // Non-URL source labels are displayed as plain text.
      }
      if (safeUrl) {
        const link = document.createElement("a");
        link.href = safeUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = title;
        item.append(link);
      } else {
        item.textContent = title;
      }
      list.append(item);
    }
    sourceBlock.append(label, list);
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
      if (event.type === "chunk") {
        answer += event.text || "";
        paragraph.textContent = answer;
        pending.querySelector(".message-content").classList.remove("typing");
        scrollToLatest();
      } else if (event.type === "done") {
        answer = event.message || answer;
        sources = event.sources || [];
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
    addMessage("assistant", answer, sources);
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
