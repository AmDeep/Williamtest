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
  avatar.textContent = role === "user" ? "Y" : "K";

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
      const title = source.source || "Knowledge item";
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
      body: JSON.stringify({ messages: messages.slice(-12) }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "The message could not be sent.");

    messages.push({ role: "assistant", content: result.answer });
    pending.remove();
    addMessage("assistant", result.answer, result.sources || []);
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
  addMessage("assistant", "Hello. What would you like to know?");
  input.value = "";
  resizeInput();
  input.focus();
});
