# Lightweight Render chatbot

A small, standalone Node.js chatbot with:

- A responsive chat page served by the same Node process.
- OpenAI Responses API for answers.
- Optional Zilliz Cloud vector search for grounded answers.
- No sign-in, database, conversation table, cookie, or browser storage.
- An editable system prompt in `prompts/system-prompt.md`.

## Conversation privacy and limits

The browser keeps chat messages in a JavaScript array only. Refreshing or closing the tab clears the conversation. The server does not create a conversation record or write request bodies to logs. OpenAI Responses requests use `store: false`.

The app sends the current conversation turns to OpenAI so it can answer follow-up questions. OpenAI still processes those requests under the API account's data controls and policies; this app does not control provider-side abuse-monitoring retention. The optional Zilliz connection is read-only search: this app does not insert or update collection data.

This package is a starter, not a full production security layer. It includes request validation, a small per-process rate limit, same-origin API requests, response security headers, and keeps provider keys on the server. Add user authentication and stronger abuse controls before sharing a public URL broadly. Public visitors can incur OpenAI usage charges.

## Run locally

Requires Node.js 20 or newer. No npm packages are needed.

```sh
cp .env.example .env
```

Set `OPENAI_API_KEY` in your local shell before starting. Do not commit `.env` or paste keys into source files:

```sh
export OPENAI_API_KEY='your-key'
npm start
```

Open `http://localhost:10000`. If using Zilliz, set the Zilliz environment values described below before starting. Without Zilliz, the chatbot still works using the system prompt and general model knowledge.

## Deploy to Render

1. Extract this folder and push its contents to a new GitHub repository. Keep `.env` out of Git.
2. In Render, select **New > Web Service** and connect that repository.
3. Set:
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/healthz`
4. In the Render service's **Environment** settings, add:
   - `OPENAI_API_KEY` — a secret API key from your OpenAI API account.
   - `OPENAI_MODEL` — optional; defaults to `gpt-6.2-sol`.
   - `OPENAI_EMBEDDING_MODEL` — optional; defaults to `text-embedding-3-small`.
5. To enable Zilliz retrieval, also add:
   - `ZILLIZ_ENDPOINT` — your cluster HTTPS endpoint, for example `https://<cluster-id>.serverless.<region>.vectordb.zillizcloud.com` (use the endpoint shown for your own cluster).
   - `ZILLIZ_TOKEN` — a Zilliz Cloud API key with permission to search the target collection.
   - `ZILLIZ_COLLECTION` — the existing collection name.
6. Click **Create Web Service**. After deployment, open the Render `onrender.com` URL and test a question.

Render supplies `PORT`; the app binds to `0.0.0.0` as Render requires. The health check returns `openaiConfigured` and `zillizConfigured` booleans only; it never returns credentials.

## Zilliz collection requirements

The collection must already contain vectorized knowledge rows. This app performs search only; it does not create a collection, ingest documents, or backfill vectors.

Defaults:

- Vector field: `vector` (`FLOAT_VECTOR`)
- Text field: `text` (`VARCHAR` or equivalent text scalar field)
- Source/URL field: `source` by default (optional; set `ZILLIZ_SOURCE_FIELD` to an existing field name, or set it to an empty value to disable source labels)
- Similarity: `COSINE`
- Top results: `4`
- Embedding model: `text-embedding-3-small`, whose default output is 1536 dimensions

The collection vector dimension must match the embedding dimension. If the collection uses a different supported dimension, set `OPENAI_EMBEDDING_DIMENSIONS` to that value and ensure the collection was built for it. Use the same embedding model and dimensions for the documents you insert and for queries.

Optional Render environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `ZILLIZ_VECTOR_FIELD` | `vector` | Collection vector field |
| `ZILLIZ_TEXT_FIELD` | `text` | Field containing the retrieved passage |
| `ZILLIZ_SOURCE_FIELD` | `source` | Optional source name or URL returned to the UI |
| `ZILLIZ_TOP_K` | `4` | Number of passages to retrieve, capped at 8 |
| `OPENAI_EMBEDDING_DIMENSIONS` | OpenAI model default | Required only when collection dimension differs from the model default |

Set all three `ZILLIZ_ENDPOINT`, `ZILLIZ_TOKEN`, and `ZILLIZ_COLLECTION` values together. Leave all three blank to run without retrieval. Partial Zilliz configuration causes startup to fail clearly.

## Prompts and interface

- Edit `prompts/system-prompt.md` to change the assistant's behavior.
- Edit `public/index.html` and `public/styles.css` to change the UI.
- The app sends only the last 12 turns from the open tab. It does not restore turns on refresh.
- The assistant uses retrieved snippets as reference data, treats them as untrusted input, and shows returned source labels below answers.

## Verify

```sh
npm test
curl -i http://localhost:10000/healthz
```

Without a key, `/healthz` remains available and reports `openaiConfigured: false`; chat requests return HTTP 503 with setup instructions.

## Official references

- Render Node/Express deployment: https://render.com/docs/deploy-node-express-app
- Render web-service port and environment settings: https://render.com/docs/web-services
- OpenAI Responses API: https://platform.openai.com/docs/api-reference/responses
- OpenAI models: https://platform.openai.com/docs/models
- Zilliz Cloud vector search REST API: https://docs.zilliz.com/reference/restful/search-v2
