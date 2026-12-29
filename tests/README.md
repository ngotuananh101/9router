# 9Router Embeddings Tests

Unit tests for the `/v1/embeddings` endpoint implementation.

## Setup

Install dependencies in both packages using the same Node version.

```bash
npm install
cd tests && npm install
```

## Running Tests

From the `tests/` directory:

```bash
npm test -- --config vitest.config.js
```

Or run vitest directly with npx:

```bash
npx vitest run --reporter=verbose --config ./vitest.config.js
```

## Test Files

| File | What it tests |
|------|--------------|
| `unit/embeddingsCore.test.js` | `open-sse/handlers/embeddingsCore.js` — core logic: body builder, URL router, headers, handler flow |
| `unit/embeddings-route.test.js` | `src/app/api/v1/embeddings/route.js` and the SSE handler with a mocked upstream |

## Coverage Summary

### `embeddingsCore.test.js` (36 tests)
- `buildEmbeddingsBody`: single string, array, encoding_format, default float
- `buildEmbeddingsUrl`: openai, openrouter, openai-compatible-*, unsupported providers
- `buildEmbeddingsHeaders`: per-provider header sets, fallback to accessToken
- `handleEmbeddingsCore` input validation: missing, wrong type, null, empty
- `handleEmbeddingsCore` success: response format, CORS, Content-Type, callbacks
- `handleEmbeddingsCore` errors: 400/429/500, network error, invalid JSON
- `handleEmbeddingsCore` token refresh: 401 retry, graceful fallback

### `embeddings-route.test.js`
- OPTIONS preflight and CORS on embedding responses
- Required and optional authentication, model access rules and input validation
- Single strings and arrays through the provider adapter
- Account availability, retry headers, fallback and upstream errors

## Running the wider suite

The audio tests use system FFmpeg when available, with a test-only binary on supported platforms. The database benchmark uses lowdb as its comparison driver. The MiMo live tests and translator provider probes require `RUN_REAL=1` and contact external services.
