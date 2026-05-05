# Image Optimization Service — Approach & System Design

## 1. Executive Summary

This document describes the **system design** and **Node.js application approach** for an image optimization service that serves resized, WebP-optimized images via a CDN, with origin storage in S3 and on-demand optimization when the requested variant is not yet cached.

---

## 2. System Design

### 2.1 High-Level Architecture

```
User Browser
     ↓
CloudFront CDN
     ↓ (Cache Miss)
Optimized S3 Bucket
     ↓ (Object Not Found)
Image Optimizer Service (Node.js, Auto-Scaled)
     ↓
Fetch from Original S3 → Resize + WebP → Store in Optimized S3
     ↓
Return to CDN (and cache)
```

### 2.2 Component Diagram

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│  User's Browser │     │  CloudFront CDN │    │  Optimized S3   │    │ Image Optimizer │    │  Original S3    │
└────────┬────────┘     └────────┬────────┘     └────────┬────────┘     └───────┬────────-┘      └───────┬────────┘
         │                       │                       │                      │                       │
         │  GET /opt/w-800/hash  │                       │                      │                       │
         │─────────────────────> │                       │                      │                       │
         │                       │  Cache hit?           │                      │                       │
         │                       │  ─── No ───          │                       │                       │
         │                       │  Check Optimized S3  │                       │                       │
         │                       │─────────────────────>│                       │                       │
         │                       │                      │  Object exists?       │                       │
         │                       │                      │  ─── No ───           │                       │
         │                       │  Trigger Optimizer   │                       │                       │
         │                       │─────────────────────────────────────────────>│                       │
         │                       │                      │                       │  Fetch original       │
         │                       │                      │                       │─────────────────────> │
         │                       │                      │                       │  Resize + WebP        │
         │                       │                      │  PutObject (optimized)│                       │
         │                       │                      │<───────────────────── │                       │
         │                       │  Get optimized       │                       │                       │
         │                       │<─────────────────────│                       │                       │
         │                       │  CDN caches response │                       │                       │
         │  Optimized Image      │                      │                       │                       │
         │<───────────────────── │                      │                       │                       │
```

### 2.3 Query-Based Request Flow (Current — Image Optimized Once)

**URL:** `GET /api/image?url=<encoded-image-url>&size=<width>`  
**Rule:** Image is **resized and compressed once** (resize + WebP). The result is cached and served as-is; **no further modification** to the image.

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────────────────────────────┐
│  User's Browser │     │  CloudFront CDN │     │     Image Optimizer (Node.js API)       │
└────────┬────────┘     └────────┬────────┘     └───────────────────┬───────────────────┘
         │                       │                                   │
         │  GET /api/image?url=..&size=..                            │
         │─────────────────────> │                                   │
         │                       │  Cache hit?                       │
         │                       │  ─── No ───                       │
         │                       │  GET /api/image?url=..&size=..    │
         │                       │──────────────────────────────────>│
         │                       │                                   │  In-memory cache?
         │                       │                                   │  ─── No ───
         │                       │                                   │  Fetch source URL
         │                       │                                   │  Resize + WebP (once)
         │                       │                                   │  Store in cache (no further change)
         │                       │  Response (image bytes, as-is)    │
         │                       │<──────────────────────────────────│
         │                       │  CDN caches response              │
         │  Optimized Image      │                                   │
         │<───────────────────── │                                   │
         │  (same URL again)     │                                   │
         │─────────────────────> │  Cache hit? Yes                   │
         │  Response (from CDN)   │  (no request to API; same image) │
         │<───────────────────── │                                   │
```

**Summary:** One optimization step (fetch → resize + compress → cache). After that, the same image is served from cache or CDN with **no re-resize or re-compress**.

### 2.4 Request Flow (Summary)

| Step | Actor | Action |
|------|--------|--------|
| 1 | User | `GET https://cdn.example.com/opt/w-800/{hash}` |
| 2 | CloudFront | Cache miss → forward to origin (Optimized S3 or Optimizer API) |
| 3 | Origin | If origin is Optimized S3: 404 → custom error / secondary origin triggers Optimizer. If origin is API: API checks S3, on miss runs optimizer. |
| 4 | Image Optimizer | Fetch original from Original S3, resize + WebP, upload to Optimized S3, return response (or redirect to S3 URL) |
| 5 | CloudFront | Caches response and serves user |

---

## 3. Design Validation & Improvements

### 3.1 Is the design OK?

**Yes.** The design is sound and follows common patterns:

- **CDN first** — Reduces latency and load on origin.
- **Optimized S3** — Persists variants so the same request is not re-optimized.
- **On-demand optimization** — Only compute when a variant is missing.
- **Auto-scaled optimizer** — Handles CPU-bound work and traffic spikes.

### 3.2 Suggested Improvements

| Area | Suggestion |
|------|------------|
| **Origin configuration** | Decide clearly: (A) CloudFront origin = **Optimized S3 only** → use Lambda@Edge or custom error to call Optimizer on 404, or (B) CloudFront origin = **Image Optimizer API** → API checks Optimized S3 (head/get), on miss fetches from Original S3, optimizes, writes to Optimized S3, returns body. Option (B) is simpler to implement in Node. |
| **Error handling** | On optimizer failure (timeout, bad source, Sharp error): return 502/503 and set `Cache-Control: no-store` so CDN does not cache errors. |
| **Cache headers** | Serve long `Cache-Control` (e.g. `max-age=86400`) on optimized responses and set similar metadata on objects in Optimized S3. |
| **Security** | Validate `hash` (and width) to prevent path traversal and abuse; use IAM/signed URLs for S3 if buckets are private. |
| **Idempotency** | Keep URL scheme like `/opt/w-800/{hash}` so the same key always maps to the same variant — good for caching and correctness. |

---

## 4. Node.js Application Approach

### 4.1 Role in the System

The **Image Optimizer Service** is a Node.js (Express) API that:

1. Exposes an endpoint that matches the CDN path pattern (e.g. `/opt/w-800/:hash` or query-based like `/api/image?url=...&size=...`).
2. On request: checks **Optimized S3** for an existing object; if found, redirects to S3 or streams the object (or returns 304).
3. On miss: fetches the **original** from **Original S3** (or from URL if hybrid), runs **resize + WebP** (Sharp), uploads result to **Optimized S3**, then returns the image (or redirects to the new S3 object).
4. Uses in-memory/in-process cache and concurrency limits to protect the service under load (as in the current codebase).

### 4.2 Current vs Target Behaviour

| Aspect | Current implementation | Target (with S3) |
|--------|------------------------|-------------------|
| Source | Arbitrary URL (`?url=...`) | Original S3 (key from `hash` or path) |
| Output | In-memory only, stream to client | Write to Optimized S3 + stream/redirect to client |
| URL style | `/api/image?url=...&size=...` | Path-based `/opt/w-800/:hash` (or keep query for backward compatibility) |
| CDN origin | API only | Optimized S3 (primary) + API as fallback, or API as single origin |

### 4.3 Recommended Module Layout

```
image-otimization-backend/
├── app.js                    # Express app, CORS, routes, error middleware
├── routes/
│   └── uploadRoutes.js       # GET /api/image (query) and/or GET /opt/w-800/:hash (path)
├── controllers/
│   └── uploadController.js  # Parse request → call model → set headers → send/redirect
├── models/
│   └── imageModel.js        # getOptimizedBuffer(); extend with S3 check + S3 write
├── services/                 # (optional)
│   └── s3Service.js         # getObject(Original S3), putObject(Optimized S3), headObject
├── utils/
│   ├── optimizerHelper.js   # cacheKey, in-memory cache, concurrency, in-flight coalescing
│   └── responseHelper.js    # successResponse, errorResponse
└── config/
    └── aws.js               # S3 clients, bucket names (from env)
```

### 4.4 API Contract (for CDN origin)

**Option A — Path-based (CDN-friendly)**

- **Request:** `GET /opt/w-800/:hash`
- **Response:**  
  - **200** — Body = optimized image (WebP), `Content-Type: image/webp`, `Cache-Control: public, max-age=86400`.  
  - **302** — Redirect to Optimized S3 URL (if you prefer CDN to cache from S3).  
  - **404** — Original not found.  
  - **502/503** — Optimization failed; no cache.

**Option B — Query-based (current style)**

- **Request:** `GET /api/image?url=<encoded-url>&size=800`
- **Response:** Same as above. Works with current code; add S3 read/write when source is S3.

Mapping `hash` to Original S3 key can be: (1) hash = key, or (2) store a mapping (e.g. DynamoDB) from `hash` → `s3Key`.

### 4.5 S3 Integration (Approach)

- **Original S3:** Read via `GetObject` (and optionally `HeadObject`). Key derived from `hash` or from a lookup table.
- **Optimized S3:**  
  - **HeadObject** on request to see if variant exists.  
  - If not: run Sharp pipeline, then **PutObject** with key e.g. `opt/w-800/{hash}.webp`.  
  - Return stream from memory or redirect to the new S3 object URL.
- Use **IAM roles** (EC2/ECS/Lambda) or **env-based credentials**; avoid hardcoding keys. Bucket names and region from env.

### 4.6 Scaling & Resilience

- **Auto-scaling:** Scale on CPU and/or request count (e.g. ALB + ECS or EC2 ASG). Current in-memory cache is per-instance; for multi-instance, either rely on CDN + S3 as the main cache or introduce Redis for a shared cache.
- **Concurrency:** Keep `OPTIMIZE_CONCURRENCY` and in-flight coalescing (as in `optimizerHelper.js`) to avoid thundering herd and CPU spikes.
- **Timeouts:** Keep `FETCH_TIMEOUT_MS` for S3/get calls so slow origins don’t hold connections.
- **Health:** Existing `/api/health` is suitable for load balancer health checks.

### 4.7 Security

- Validate `hash` (and width) to prevent path traversal and arbitrary key access.
- Use VPC and IAM so the service only has minimum required access to Original and Optimized S3.
- If buckets are public read for CDN, use bucket policies; otherwise use signed URLs for Optimized S3 redirects.

### 4.8 Deployment (High Level)

- Run Node behind a **load balancer** (e.g. ALB).  
- **CloudFront:**  
  - Either origin = **Optimized S3** + custom error (e.g. 404) → trigger Lambda/API to call Optimizer and then retry S3.  
  - Or origin = **Image Optimizer API** (single origin); API handles S3 check + optimize + write and returns the image.  
- Prefer **ECS Fargate** or **Lambda** (with container/image) for the optimizer to scale to zero or by demand.

---

## 5. Summary

- The **system design** (User → CloudFront → Optimized S3 → Image Optimizer → Original S3, with store back to Optimized S3 and return to CDN) is **valid**.
Small improvements: clarify origin (S3 vs API), error caching, cache headers, and security.
- The **Node application** should: (1) expose a CDN-facing endpoint (path or query), (2) check Optimized S3 first, (3) on miss fetch from Original S3, (4) optimize with Sharp, (5) write to Optimized S3 and return the image (or redirect), (6) keep existing in-memory cache and concurrency controls, and (7) add a small S3 service layer and config. This approach aligns the current codebase with the described architecture and supports auto-scaling and CDN caching.
