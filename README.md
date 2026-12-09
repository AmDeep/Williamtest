# William Healthwise — lightweight Render chat

This standalone app uses the current William Healthwise diabetes-education system prompt, streams responses, and optionally searches the same Zilliz knowledge collection and fields as the Healthwise chat backend.

It does not use a database or save chat messages. It does not include Healthwise login, patient profile/vitals/medication context, medication write tools, doctor-prep suggestions, or cross-session summaries. Those features in the full Healthwise app depend on authenticated users and its existing backend services.

## What matches the current Healthwise chat

- System prompt: the text in `prompts/william-system-prompt.md` is copied from `artifacts/api-server/src/lib/william-prompt.ts`.
- Knowledge search: dense `text-embedding-3-small` vectors plus Zilliz BM25 full-text search, fused with reciprocal-rank fusion (RRF).
- Zilliz schema: collection `william_knowledge`, vector field `dense_vector`, text field `chunk_text`, and source metadata `content_type`, `file_name`, `doc_type`, and `page`.
- Search settings: dense inner product (`IP`), BM25 sparse search, RRF fusion, and up to 10 final chunks for prompt grounding.
- Evidence display: expands each passage actually sent to William, with filename, document type, content type, page, chunk ID, and the raw IP score when Zilliz returns those fields.
- Retrieval state: the chat visibly reports successful retrieval, no matches, search failure, or missing Zilliz configuration.
- Retrieval query: the latest question plus up to four previous chat messages, matching the current Healthwise chat's context-building behavior.
- Streaming: assistant text appears as the response arrives.

On the first turn, William now answers a direct diabetes-education question when the prompt or retrieved passages support it, then asks for profile details when relevant. A greeting-only first turn still invites the user to share basic context.

The app uses `gpt-6.2-sol` for chat by default. The current Healthwise chat route uses an older model; this starter uses a current OpenAI model while retaining William's prompt and retrieval behavior. Set `OPENAI_MODEL` in Render if you need a different model available to your API account.

## Conversation storage

The current tab keeps up to 20 messages in JavaScript memory so William can follow the conversation. Refreshing or closing the tab clears them. The server keeps no conversation records and does not write message bodies to logs. OpenAI Responses requests use `store: false`.

Messages are still sent to OpenAI to generate answers and embeddings. Provider-side processing and retention follow the policies and data controls of the OpenAI account. Zilliz is used for search only; this app does not insert, update, or delete collection data.

## Run locally

Requires Node.js 20 or newer. The app has no npm dependencies.

Set the OpenAI API key in your local shell; do not put real keys in source files or commit `.env`:

```sh
export OPENAI_API_KEY='your-key'
npm start
```

Open `http://localhost:10000`. Without Zilliz variables, the app can load but William's prompt tells him not to answer diabetes questions from general model knowledge when no curated passages were retrieved.

## Deploy to Render

1. Extract the ZIP and push its contents to a GitHub repository. Keep API credentials out of Git.
2. In Render, select **New → Web Service** and connect the repository.
3. Use:
   - **Runtime:** Node
   - **Build command:** `npm install`
   - **Start command:** `npm start`
   - **Health check path:** `/healthz`
4. In the Render service's **Environment** settings, add `OPENAI_API_KEY`.
5. Add the Zilliz values below to enable retrieval. Use the endpoint and API key for the existing Healthwise collection; do not create a new collection unless your backend team intends to populate it separately.
6. Deploy, open the Render URL, and test a diabetes question covered by the existing indexed knowledge.

Render supplies `PORT`; this app binds to `0.0.0.0`. `/healthz` reports only whether OpenAI and Zilliz configuration is present. It never returns a credential.

## Render environment variables

| Variable | Default | Purpose |
|---|---|---|
| `OPENAI_API_KEY` | Required | OpenAI API key; set as a Render secret |
| `OPENAI_MODEL` | `gpt-6.2-sol` | Response-generation model |
| `OPENAI_EMBEDDING_MODEL` | `text-embedding-3-small` | Embeddings for Zilliz lookup |
| `OPENAI_EMBEDDING_DIMENSIONS` | `384` | Matches the current Healthwise Zilliz vector field |
| `ZILLIZ_ENDPOINT` | Off when unset | HTTPS cluster endpoint from Zilliz Cloud |
| `ZILLIZ_TOKEN` | Off when unset | Zilliz API key with read/search access |
| `ZILLIZ_COLLECTION` | `william_knowledge` | Healthwise knowledge collection |
| `ZILLIZ_VECTOR_FIELD` | `dense_vector` | Dense vector field in the existing collection |
| `ZILLIZ_SPARSE_VECTOR_FIELD` | Auto-detected | BM25 sparse vector field; set explicitly if schema describe is not permitted |
| `ZILLIZ_TEXT_FIELD` | `chunk_text` | Retrieved passage field |
| `ZILLIZ_SOURCE_FIELD` | `file_name` | Source label shown beneath answers |

Set both `ZILLIZ_ENDPOINT` and `ZILLIZ_TOKEN` together. Dense search uses the configured dense vector field. BM25 search uses a sparse-vector field detected from the collection schema, or the explicit `ZILLIZ_SPARSE_VECTOR_FIELD` value when set. The collection must have a BM25 function/index configured for raw-text sparse search. If the token cannot describe the schema, set the exact sparse field name in Render. If the BM25 search fails but dense search works, William continues with dense results and the UI marks retrieval as partial.

## Verify

```sh
npm test
curl -i http://localhost:10000/healthz
```

There are seven offline tests for input validation, the streamed William chat flow, hybrid search/RRF, evidence metadata, and Zilliz search failures. They do not call the OpenAI or Zilliz services.

Displayed dense, BM25, and RRF values are search-ranking signals, not probabilities or calibrated confidence scores.

## Security and operating limits

This is a public, unauthenticated chat page. It has a basic per-process rate limit and keeps provider keys server-side, but it is not a substitute for the authenticated Healthwise app. Anyone who can reach the Render URL may send requests that incur OpenAI usage charges. Restrict access or add authentication before sharing it broadly.

## Official references

- Render Node/Express deployment: https://render.com/docs/deploy-node-express-app
- Render web-service port and environment settings: https://render.com/docs/web-services
- OpenAI Responses API: https://platform.openai.com/docs/api-reference/responses
- OpenAI models: https://platform.openai.com/docs/models
- Zilliz Cloud vector search REST API: https://docs.zilliz.com/reference/restful/search-v2
