export function validateMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 20) {
    throw new Error("Send between 1 and 20 messages.");
  }

  const cleaned = messages.map((message) => {
    if (
      !message ||
      !["user", "assistant"].includes(message.role) ||
      typeof message.content !== "string"
    ) {
      throw new Error("Each message needs a user or assistant role and text.");
    }

    const content = message.content.trim();
    if (!content || content.length > 8000) {
      throw new Error("Messages must contain 1 to 8000 characters.");
    }

    return { role: message.role, content };
  });

  if (cleaned.at(-1)?.role !== "user") {
    throw new Error("The last message must be from the user.");
  }

  return cleaned.slice(-20);
}

export function extractResponseText(payload) {
  if (typeof payload?.output_text === "string" && payload.output_text.trim()) {
    return payload.output_text.trim();
  }

  const text = (payload?.output ?? [])
    .filter((item) => item?.type === "message" && item?.role === "assistant")
    .flatMap((item) => item.content ?? [])
    .filter((part) => part?.type === "output_text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
    .trim();

  if (!text) throw new Error("The model returned no text.");
  return text;
}

export function normalizeSearchResults(payload, {
  textField,
  sourceField,
  pageField,
  docTypeField,
  contentTypeField,
  limit,
}) {
  if (payload?.code !== undefined && Number(payload.code) !== 0) {
    throw new Error("Zilliz returned an unsuccessful search response.");
  }

  const rows = Array.isArray(payload?.data) ? payload.data : [];
  return rows.slice(0, limit).flatMap((row) => {
    const entity = row?.entity && typeof row.entity === "object" ? row.entity : row;
    const text = entity?.[textField];
    if (typeof text !== "string" || text.trim().length <= 20) return [];

    const source = sourceField ? entity?.[sourceField] : "";
    const docType = docTypeField ? entity?.[docTypeField] : "";
    const contentType = contentTypeField ? entity?.[contentTypeField] : "";
    const rawId = row?.id ?? entity?.id;
    const rawScore = row?.distance ?? row?.score;
    return [{
      text: text.trim(),
      source: typeof source === "string" ? source.trim().slice(0, 300) : "",
      docType: typeof docType === "string" ? docType.trim().slice(0, 100) : "",
      contentType: typeof contentType === "string" ? contentType.trim().slice(0, 100) : "",
      page: pageField && Number.isFinite(Number(entity?.[pageField]))
        ? Number(entity[pageField])
        : null,
      chunkId: rawId == null ? "" : String(rawId).slice(0, 150),
      score: rawScore != null && Number.isFinite(Number(rawScore))
        ? Number(rawScore)
        : null,
    }];
  });
}

export function mergeHybridSearchResults(denseResults, bm25Results, limit, rankConstant = 60) {
  const merged = new Map();

  const addResults = (results, channel) => {
    for (const [index, result] of results.entries()) {
      const key = result.chunkId
        ? `id:${result.chunkId}`
        : `text:${result.source}\u0000${result.page ?? ""}\u0000${result.text}`;
      const existing = merged.get(key) ?? {
        ...result,
        denseScore: null,
        bm25Score: null,
        denseRank: null,
        bm25Rank: null,
        rrfScore: 0,
      };
      const rank = index + 1;
      existing.rrfScore += 1 / (rankConstant + rank);
      if (channel === "dense") {
        existing.denseScore = result.score;
        existing.denseRank = rank;
      } else {
        existing.bm25Score = result.score;
        existing.bm25Rank = rank;
      }
      merged.set(key, existing);
    }
  };

  addResults(denseResults, "dense");
  addResults(bm25Results, "bm25");

  return [...merged.values()]
    .map((result) => ({
      ...result,
      score: result.rrfScore,
      retrievalMethod: result.denseRank != null && result.bm25Rank != null
        ? "dense+bm25"
        : result.denseRank != null
          ? "dense"
          : "bm25",
    }))
    .sort((a, b) => b.rrfScore - a.rrfScore
      || (a.denseRank ?? Number.MAX_SAFE_INTEGER) - (b.denseRank ?? Number.MAX_SAFE_INTEGER)
      || (a.bm25Rank ?? Number.MAX_SAFE_INTEGER) - (b.bm25Rank ?? Number.MAX_SAFE_INTEGER))
    .slice(0, limit);
}
