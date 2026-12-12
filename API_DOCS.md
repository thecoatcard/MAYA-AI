# Coatcard AiMagic Backend API — Developer Guide (Latest)

**Base URL** · `http://127.0.0.1:3001` (development) · `https://aimagicbackend.onrender.com` (hosted default)

See the [Coatcard route map](docs/coatcard-audit/sdk.md) for client entry points, limits and backend sources. The desktop and CLI use the original user JWT flow. The SDK also offers explicit installation session creation, refresh and logout.
**Content-Type:** `application/json` for all requests and responses (except `/v1/metrics`, `/v1/generate/stream`, and `/v1/ai/stream`)

> Verified directly against `AiMagicBackend/src/` routes and contracts.

---

## Table of Contents

1. [Authentication Overview](#1-authentication-overview)
2. [Auth Endpoints (OTP & v2 Sessions)](#2-auth-endpoints-otp--v2-sessions)
3. [Making Authenticated Requests](#3-making-authenticated-requests)
4. [AI Generation & Streaming (User JWT)](#4-ai-generation--streaming-user-jwt)
5. [Embeddings](#5-embeddings)
6. [V2 Gateway Endpoints (Installations & Web BFF)](#6-v2-gateway-endpoints-installations--web-bff)
7. [Quota, Usage & Limits](#7-quota-usage--limits)
8. [User Profile & Settings](#8-user-profile--settings)
9. [Models Discovery](#9-models-discovery)
10. [Health & Infrastructure](#10-health--infrastructure)
11. [Error Reference](#11-error-reference)

---

## 1. Authentication Overview

All `/v1/*` endpoints require a valid Bearer JWT in the `Authorization` header (`Authorization: Bearer <token>`).

The standard user login flow is **two-step Email OTP**:

```
Step 1:  POST /auth/login   ->  6-digit OTP sent to email
Step 2:  POST /auth/verify  ->  OTP verified -> JWT token returned
Step 3:  Use token in Authorization: Bearer <token> for all /v1/* calls
Step 4:  POST /auth/logout  ->  Current session invalidated
```

### Session & Rate-Limit Enforcement

- Standard users have one active session per client. Use `coatcard` for desktop and `cli` for a separate CLI session. A new login with the same client can invalidate the previous session.
- Every AI endpoint enforces per-minute (`RATE_LIMIT_EXCEEDED`) and daily plan (`DAILY_LIMIT_EXCEEDED`) limits via Redis-backed atomic counters, with automatic quota refunds when an upstream provider fails.

---

## 2. Auth Endpoints (OTP & v2 Sessions)

### `POST /auth/login`

Send a 6-digit OTP to the given email. Throttled: 5 req/min per IP, 3 OTPs/10 min per email.

**Request:**
```json
{
  "email": "user@example.com",
  "client": "coatcard"
}
```

**Success `200`:**
```json
{
  "message": "OTP sent to your email. It expires in 10 minutes.",
  "isNewUser": false
}
```

**Errors:** `403 NOT_WHITELISTED`, `429 RATE_LIMITED`, `502 EMAIL_ERROR`, `503 REGISTRATION_DISABLED`

---

### `POST /auth/verify`

Verify the 6-digit OTP and issue a JWT session token. Throttled: 10 attempts/min per IP, 10 attempts/10 min per email.

**Request:**
```json
{
  "email": "user@example.com",
  "client": "coatcard",
  "otp": "123456",
  "referralCode": "OPTIONAL_CODE"
}
```

**Success `200`:**
```json
{
  "token": "<jwt>",
  "message": "Logged in successfully."
}
```

**Errors:** `401 OTP_INVALID`, `429 RATE_LIMITED`

---

### `POST /auth/logout`

Invalidate the current device session. Requires `Authorization: Bearer <token>`.

**Success `200`:**
```json
{
  "message": "Logged out successfully."
}
```

---

### `GET /auth/me`

Return the authenticated user's email and role. Requires `Authorization: Bearer <token>`.

**Success `200`:**
```json
{
  "email": "user@example.com",
  "role": "user"
}
```

---

### V2 Installation & Web BFF Auth Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/auth/v2/installations/session` | Exchange a user JWT for a v2 installation session. Coatcard sends `product: "coatcard"`, `platform` and `version`. Other products include `flow`, `interview` and `dictation`. |
| `POST` | `/auth/v2/installations/refresh` | Rotate refresh token (`refresh_token`, `installation_id`) |
| `POST` | `/auth/v2/installations/logout` | Revoke refresh token and installation (`refresh_token`, `installation_id?`) |
| `POST` | `/auth/v2/web/session` | Issue web BFF session (requires `x-web-bff-secret`) |
| `POST` | `/auth/v2/web/refresh` | Rotate web BFF refresh token (requires `x-web-bff-secret`) |
| `POST` | `/auth/v2/web/logout` | Revoke web BFF refresh token (requires `x-web-bff-secret`) |
| `POST` | `/auth/impersonation/exchange` | Exchange support grant (`grant`, `tab_nonce`) |
| `POST` | `/auth/impersonation/revoke` | Revoke active support impersonation token |

---

## 3. Making Authenticated Requests

```http
Authorization: Bearer <jwt_token>
Content-Type: application/json
```

---

## 4. AI Generation & Streaming (User JWT)

### `POST /v1/generate`

Generate text, function calls, or audio (TTS) with full conversation history, tool declarations, images, and files. Rate-limited per user (`checkUserRateLimit`).

**Request:**
```json
{
  "prompt": "Summarize this file",
  "parts": [{ "text": "Alternative structured user parts" }],
  "history": [
    { "role": "user", "parts": [{ "text": "Hi" }] },
    { "role": "model", "parts": [{ "text": "Hello!" }] }
  ],
  "systemInstruction": "Max 32768 characters",
  "model": "optional-model-name",
  "temperature": 0.7,
  "maxOutputTokens": 4096,
  "thinkingBudget": 8192,
  "tools": [{ "functionDeclarations": [] }],
  "toolConfig": {},
  "responseModalities": ["TEXT"],
  "speechConfig": { "voiceConfig": { "prebuiltVoiceConfig": { "voiceName": "Kore" } } },
  "images": [{ "type": "base64", "mimeType": "image/png", "data": "<base64>" }],
  "files": [{ "mimeType": "application/pdf", "data": "<base64>", "name": "doc.pdf" }]
}
```

**Success `200`:**
```json
{
  "text": "Generated response text",
  "audio": null,
  "mimeType": null,
  "functionCalls": null,
  "model": "gemini-3.5-flash-lite",
  "usageMetadata": {
    "promptTokenCount": 120,
    "candidatesTokenCount": 85,
    "totalTokenCount": 205
  },
  "request_id": "uuid",
  "retries": 0,
  "latency_ms": 640
}
```

---

### `POST /v1/generate/stream`

Server-Sent Events (`text/event-stream`) streaming generation. Accepts the exact same body schema as `POST /v1/generate` and enforces the same per-user rate/daily limits.

- Emits SSE `data: <Gemini candidate JSON chunk>\n\n` frames (`candidates[0].content.parts`, `finishReason`, `usageMetadata`).
- Response headers include `X-Request-Id` and `X-Model-Used`.
- Pre-stream failures (e.g. `401`, `429`, `400`, `503`) return standard JSON error payloads.

---

## 5. Embeddings

### `POST /v1/embeddings`

Generate dense vector embeddings for a single string or an array of strings. Rate-limited per user (`checkUserRateLimit`).

**Request:**
```json
{
  "text": ["First chunk", "Second chunk"],
  "model": "gemini-embedding-2-preview"
}
```

**Success `200` (single string):**
```json
{
  "embedding": { "values": [0.012, -0.034] },
  "model": "gemini-embedding-2-preview",
  "request_id": "uuid",
  "retries": 0,
  "latency_ms": 180
}
```

**Success `200` (string array):**
```json
{
  "embeddings": [
    { "values": [0.012, -0.034] },
    { "values": [0.045, 0.019] }
  ],
  "model": "gemini-embedding-2-preview",
  "request_id": "uuid",
  "retries": 0,
  "latency_ms": 210
}
```

---

## 6. V2 Gateway Endpoints (Installations & Web BFF)

Requires a **v2 installation session token** (`sessionVersion: "v2"`) and an `Idempotency-Key` header on POST inference calls.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/ai/generate` | Typed capability-gated non-streaming generation (`operation`, `model`, `input`, `tools?`) |
| `POST` | `/v1/ai/stream` | Typed capability-gated SSE streaming generation |
| `POST` | `/v1/ai/embed` | Typed capability-gated embeddings (up to 32 texts, 768d) |
| `GET` | `/v1/ai/models` | Capability & limit discovery for the installation's product |
| `GET` | `/v1/ai/status` | Gateway HTTP & Live availability for the installation's product |
| `GET` | `/v1/ai/usage` | Aggregated v2 gateway usage (`?from=&to=`) |
| `GET` | `/v1/ai/usage/events` | Paginated v2 gateway usage events (`?limit=&cursor=`) |
| `GET` | `/v1/ai/requests/:requestId` | Durable status lookup for a v2 gateway request |
| `POST` | `/v1/ai/live/sessions` | Create a v2 live audio session ticket + WebSocket relay |

---

## 7. Quota, Usage & Limits

### `GET /v1/quota`

Real-time daily quota status for the authenticated user (admins/owners have `limit: null`).

**Success `200`:**
```json
{
  "plan": "free",
  "used_today": 12,
  "limit": 50,
  "remaining": 38,
  "reset_in_seconds": 43120,
  "plan_details": {}
}
```

### `GET /v1/usage`

Aggregated request statistics (user-scoped for regular users; global for admins/owners).

### `GET /v1/usage/services?days=30`

Per-service request and token breakdown across Web, Flow, Dictation, Interview, and Legacy API.

### `GET /v1/logs?limit=50&skip=0&model=&status=`

Paginated request history for the authenticated user.

---

## 8. User Profile & Settings

### `GET /v1/users/me`

Return the authenticated user's profile, plan, status, and custom limits.

### `PATCH /v1/users/me/otp-settings`

Toggle 3-day reusable OTP support: `{ "enabled": true }`.

---

## 9. Models Discovery

### `GET /v1/models/available`

Return the list of currently available model names.

**Success `200`:**
```json
{
  "models": ["gemini-3.5-flash-lite", "gemini-3.8-flash"]
}
```

---

## 10. Health & Infrastructure

| Method | Path | Auth | Response |
|---|---|---|---|
| `GET` | `/health` | Public | `{ "status": "ok" }` |
| `GET` | `/health/deep` | Public | `{ "status": "ok" \| "degraded", "redis": "ok" \| "error", "mongo": "ok" \| "error" }` |

---

## 11. Error Reference

| HTTP | Code | Meaning |
|---|---|---|
| `400` | `BAD_REQUEST` / `INVALID_REQUEST` / `INVALID_MODEL` | Missing/malformed input or unsupported model |
| `401` | `UNAUTHORIZED` / `OTP_INVALID` / `session_superseded` | Missing, expired, or superseded session token; invalid OTP |
| `403` | `NOT_WHITELISTED` / `CAPABILITY_DENIED` / `FORBIDDEN` | Account not authorised or capability not permitted |
| `429` | `RATE_LIMIT_EXCEEDED` | Per-minute request limit exceeded (includes `reset_in_seconds`) |
| `429` | `DAILY_LIMIT_EXCEEDED` | Daily plan quota exceeded (includes `limit`, `reset_in_seconds`) |
| `429` | `QUOTA_EXCEEDED` | V2 gateway quota exceeded (includes `quota_reason`) |
| `502` | `UPSTREAM_ERROR` / `EMPTY_RESPONSE` / `PROVIDER_FAILED` | Upstream AI provider failure (quota refunded on `/v1/generate*`) |
| `503` | `NO_KEYS` / `POOL_EXHAUSTED` / `NO_MODELS` / `GATEWAY_UNAVAILABLE` | Backend capacity temporarily unavailable |
