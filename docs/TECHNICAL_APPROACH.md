# Image Optimization Backend — Total Technical Approach Document

**Document version:** 1.0  
**Last updated:** March 2025  
**Scope:** Node Application + Image Optimizer + Functionality-wise breakdown

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Node Application](#2-node-application)
3. [Image Optimizer](#3-image-optimizer)
4. [Functionality-wise Specification](#4-functionality-wise-specification)
5. [System Architecture & Request Flow](#5-system-architecture--request-flow)
6. [Configuration & Environment](#6-configuration--environment)
7. [Security, Scaling & Operations](#7-security-scaling--operations)

---

## 1. Executive Summary

This document describes the **complete technical approach** for the Image Optimization Backend: a **Node.js (Express)** service that fetches images from URLs, **resizes and converts them to WebP** on-the-fly using **Sharp**, and serves optimized images with **in-memory cache**, **concurrency limits**, and **in-flight coalescing** to handle multiple sites and traffic spikes. The design supports placing a **CDN** in front for caching and can be extended to **S3 (Original + Optimized)** and path-based URLs (e.g. `/opt/w-800/:hash`).

---

## 2. Node Application

### 2.1 Technology Stack

| Layer | Technology | Purpose |
|-------|------------|--------|
| Runtime | Node.js | JavaScript runtime |
| Framework | Express 5.x | HTTP server, routing, middleware |
| Module system | ES Modules (`"type": "module"`) | `import`/`export` |
| Image processing | Sharp | Resize, WebP encode |
| HTTP client (fetch) | undici | Fast fetch with connection pooling |
| Config | dotenv | Environment variables from `.env` |
| CORS | cors | Cross-origin requests |

### 2.2 Application Structure

```
image-otimization-backend/
├── app.js                    # Entry: Express app, CORS, routes, error middleware
├── routes/
│   └── uploadRoutes.js       # GET /api/health, GET /api/image
├── controllers/
│   └── uploadController.js   # Request parsing, model calls, response/headers
├── models/
│   └── imageModel.js         # getOptimizedBuffer(): fetch → resize → WebP
├── utils/
│   ├── optimizerHelper.js    # Cache, concurrency, in-flight coalescing, fetch agent
│   └── responseHelper.js     # successResponse, errorResponse
├── config/                   # (optional future: aws.js for S3)
├── docs/
│   ├── APPROACH.md           # System design & approach
│   └── TECHNICAL_APPROACH.md # This document
├── package.json
└── .env                      # PORT, MAX_AGE, CACHE_MAX_ENTRIES, etc.
```

### 2.3 Entry Point: `app.js`

- Loads **dotenv** for environment variables.
- Creates **Express** app; applies **CORS**, **express.json** (limit 50mb), **express.urlencoded** (limit 50mb).
- Mounts **routes** under `/api` via `uploadRoutes`.
- Registers **global error middleware** (500 + JSON body).
- Starts HTTP server on **PORT** (default 3001).

### 2.4 Middleware Pipeline

| Order | Middleware | Role |
|-------|------------|------|
| 1 | `cors()` | Allow cross-origin requests (e.g. from CDN/frontends) |
| 2 | `express.json({ limit: '50mb' })` | Parse JSON body (for future upload/API use) |
| 3 | `express.urlencoded({ extended: true, limit: '50mb' })` | Parse form-urlencoded |
| 4 | `/api` router | All API routes |
| 5 | `(err, req, res, next)` | Catch errors; respond with 500 + `{ success: false, message }` |

### 2.5 Routing

| Method | Path | Handler | Description |
|--------|------|---------|-------------|
| GET | `/api/health` | `uploadController.healthCheck` | Health check for load balancer/CDN |
| GET | `/api/image` | `uploadController.renderOptimizedImage` | On-the-fly optimized image (query: `url`, `size`) |

---

## 3. Image Optimizer

### 3.1 Role

The **Image Optimizer** is the core logic that:

1. Takes a **source** (URL or Buffer).
2. **Fetches** the image if URL (with timeout and connection pooling).
3. **Resizes** to a target width (or width+height) using Sharp.
4. **Encodes** to WebP (quality 85, effort 0 for speed).
5. Returns **buffer + contentType** (`image/webp`).
6. Uses **in-memory cache**, **concurrency limit**, and **in-flight coalescing** to protect the server and avoid duplicate work.

### 3.2 Pipeline (Sharp)

- **Input:** Buffer from fetch or direct Buffer.
- **Resize:** `sharp(buffer, { sequentialRead: true }).resize({ width, kernel: sharp.kernel.cubic })`.
  - `sequentialRead: true` — better memory/read behavior.
  - `sharp.kernel.cubic` — good speed/quality tradeoff (faster than Lanczos).
- **Output:** `.webp({ quality: 85, effort: 0 }).toBuffer()`.
  - `effort: 0` — minimal CPU for WebP; higher effort = smaller file but slower.

### 3.3 Fetch Layer

- **Client:** `undici` Agent (`fetchAgent`) with `keepAliveTimeout: 60000`, `maxSockets: 50` for connection reuse across many origins.
- **Timeout:** `FETCH_TIMEOUT_MS` (env, default 15s); request aborted on timeout to avoid hanging.
- **Headers:** `User-Agent` (Chrome), `Accept: image/*,*/*`.
- **Error handling:** Non-2xx or empty body throws; AbortError mapped to “Source image request timed out”.

### 3.4 In-Memory Cache (`optimizerHelper.js`)

| Concept | Implementation |
|--------|-----------------|
| **Key** | `cacheKey(url, size)` = MD5 of `url|size`. |
| **Storage** | `Map`: key → `{ buffer, contentType, expiresAt }`. |
| **TTL** | 1 hour (`CACHE_TTL_MS`). |
| **Capacity** | `CACHE_MAX_ENTRIES` (env, default 800). Eviction: FIFO when full. |
| **Usage** | On cache hit, return cached `{ buffer, contentType }` without fetch or Sharp. |

### 3.5 Concurrency Limit

- **Purpose:** Cap simultaneous “fetch + resize + WebP” jobs to avoid CPU/memory spikes (e.g. when many sites request at once).
- **Mechanism:** `acquireSlot()` / `releaseSlot()` with a queue; max concurrent = `OPTIMIZE_CONCURRENCY` (env, default 15).
- **Scope:** Per process (in-memory). With multiple instances, CDN + S3 (or Redis) act as shared cache.

### 3.6 In-Flight Coalescing

- **Purpose:** If the same `(url, size)` is requested multiple times before the first request completes, only one fetch+optimize runs; others wait on the same promise.
- **Mechanism:** `inFlightByKey` Map: key → Promise. Before starting work, check `getInFlight(key)`; if present, return that promise. When work finishes, `deleteInFlight(key)`.
- **Effect:** Reduces duplicate network and CPU work for popular images.

### 3.7 Data Flow (Model)

```
Request (url, size)
  → cacheKey(url, size)
  → getCached(key)? → return cached
  → getInFlight(key)? → return that promise
  → setInFlight(key, promise)
  → acquireSlot()
  → fetch(url) [with timeout]
  → sharp(buffer).resize(sizeOption).webp(...).toBuffer()
  → setCache(key, buffer, 'image/webp')
  → releaseSlot(); deleteInFlight(key)
  → return { buffer, contentType }
```

---

## 4. Functionality-wise Specification

### 4.1 Health Check

| Item | Detail |
|------|--------|
| **Endpoint** | `GET /api/health` |
| **Purpose** | Load balancer / CDN health checks. |
| **Response** | 200 JSON: `{ status: 'OK', message: 'Server is running', timestamp }`. |
| **Implementation** | `uploadController.healthCheck` → `res.status(200).json(...)`. |

### 4.2 On-the-Fly Optimized Image (Query-based)

| Item | Detail |
|------|--------|
| **Endpoint** | `GET /api/image?url=<encoded-image-url>&size=<width>` |
| **Purpose** | Serve a single optimized (resized + WebP) image for use in `<img src="...">`. |
| **Required query** | `url` — full image URL (can be URL-encoded). |
| **Optional query** | `size` — target width in pixels. If omitted, parsed from URL query params (`w` or `width`) or default 800. |
| **Device handling** | If `User-Agent` looks mobile, and `size > 480`, size is capped at 480. |
| **Response (success)** | 200, body = WebP image binary, `Content-Type: image/webp`, `Cache-Control: public, max-age=<MAX_AGE>`, `Vary: User-Agent`. |
| **Response (client error)** | 400 if `url` missing; JSON `errorResponse('url query parameter is required')`. |
| **Response (server error)** | 500 on fetch/Sharp failure; JSON `errorResponse(message)`. |
| **Flow** | Controller parses `url` (decode if needed), derives `size` → calls `imageModel.getOptimizedBuffer(imageUrl, size)` → sets headers and sends buffer. |

### 4.3 Response Helpers (API Contract)

| Helper | Use | Shape |
|--------|-----|--------|
| `successResponse(data, message)` | Success JSON | `{ success: true, message, data, timestamp }` |
| `errorResponse(message, errors)` | Error JSON | `{ success: false, message, timestamp [, errors ] }` |

### 4.4 Error Handling (Application-Wide)

- **Route-level:** `renderOptimizedImage` catches errors, logs, and returns 500 with `errorResponse(message)`.
- **Global:** Express error middleware returns 500 with `{ success: false, message: err.message || 'Internal server error', timestamp }`.

---

## 5. System Architecture & Request Flow

### 5.1 Current: API as Origin (Query-based)

```
User/App
  GET https://cdn.example.com/api/image?url=...&size=...
       ↓
  CDN (cache key = URL + optionally Vary: User-Agent)
       ↓ cache miss
  Image Optimization API (Node)
       ↓
  In-memory cache? → return
  Else: fetch URL → Sharp (resize + WebP) → cache → return
       ↓
  CDN caches response → 200 + image to user
```

### 5.2 Target: Path-based + S3 (from APPROACH.md)

- **Path-based URL:** `GET /opt/w-800/:hash` (hash maps to original object in S3 or to URL).
- **Origin:** CloudFront → Optimized S3 (404) → Image Optimizer API.
- **Optimizer:** HeadObject Optimized S3; if missing, GetObject Original S3 → resize + WebP → PutObject Optimized S3 → return/redirect.
- **Current codebase** implements the “query-based” API; path-based and S3 read/write can be added in routes, controller, model, and a new `s3Service.js` without changing the core Sharp/cache/concurrency logic.

### 5.3 Component Diagram (High-Level)

```
┌─────────────┐     ┌─────────────┐     ┌─────────────────────┐
│   Client    │────▶│     CDN     │────▶│  Node API (Express) │
└─────────────┘     └─────────────┘     └──────────┬──────────┘
                           │                       │
                           │                       ▼
                           │              ┌─────────────────────┐
                           │              │  In-memory cache    │
                           │              │  Concurrency limit  │
                           │              │  In-flight coalesce │
                           │              └──────────┬──────────┘
                           │                         │
                           │                         ▼
                           │              ┌─────────────────────┐
                           │              │  Fetch (undici)      │
                           │              │  Sharp (resize+WebP) │
                           │              └─────────────────────┘
                           │                         │
                           │              (Future: Original S3 → Optimized S3)
                           ▼
                  Cache hit → response to client
```

---

## 6. Configuration & Environment

| Variable | Purpose | Default / Note |
|----------|---------|-----------------|
| `PORT` | HTTP server port | 3001 |
| `API_BASE_URL` | Base URL for logs (e.g. health URL) | — |
| `MAX_AGE` | Cache-Control max-age (seconds) for image response | Set in .env |
| `CACHE_MAX_ENTRIES` | Max entries in in-memory image cache | 800 |
| `FETCH_TIMEOUT_MS` | Timeout for source image fetch (ms) | 15000 |
| `OPTIMIZE_CONCURRENCY` | Max concurrent fetch+optimize operations | 15 |

---

## 7. Security, Scaling & Operations

### 7.1 Security (Current & Recommended)

- **Input:** Validate and sanitize `url` (allowlist scheme/host if needed); decode carefully to avoid injection.
- **Path-based (future):** Validate `hash` (e.g. alphanumeric) and width to prevent path traversal and abuse.
- **Secrets:** No credentials in code; use IAM or env for S3 (when added).
- **CORS:** Configured via `cors()`; restrict origins in production if required.

### 7.2 Scaling

- **Horizontal:** Stateless API; run behind load balancer, multiple instances. In-memory cache is per-instance; CDN (and optional S3/Redis) provide shared caching.
- **Concurrency:** `OPTIMIZE_CONCURRENCY` and in-flight coalescing avoid thundering herd and CPU spikes on a single node.
- **Timeouts:** `FETCH_TIMEOUT_MS` prevents slow origins from holding connections.

### 7.3 Operations

- **Health:** `GET /api/health` for ALB/CloudFront health checks.
- **Logging:** Errors logged in controller and global error middleware; extend with request ID and metrics as needed.
- **Deployment:** Run Node behind ALB; optional CloudFront with API as origin; consider ECS Fargate or Lambda (container) for auto-scaling.

---

## Summary Table: Functionality vs Component

| Functionality | Route/Endpoint | Controller | Model | Utils |
|---------------|----------------|------------|-------|--------|
| Health check | GET /api/health | healthCheck | — | — |
| Optimized image (query) | GET /api/image | renderOptimizedImage | getOptimizedBuffer | optimizerHelper (cache, concurrency, coalesce, fetch), responseHelper |
| Error responses | — | — | — | responseHelper (errorResponse) |
| Global errors | — | Express error middleware | — | — |

This document is the **single technical reference** for the Node application, the Image Optimizer behavior, and functionality-wise behavior. For system design and S3/CDN evolution, see **docs/APPROACH.md**.
