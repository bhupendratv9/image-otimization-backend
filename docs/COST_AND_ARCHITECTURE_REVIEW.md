# Architecture & Cost Assumptions — Reality Check

**Scenario:** 30 TB/month image delivery, mostly India traffic, CDN-first with Optimized S3 + Node Optimizer.  
**Your estimate:** ≈ ₹2.4L – ₹2.7L/month.

---

## 1. Architecture Review

### 1.1 Flow (Your Diagram) — **Sound**

```
Browser → CloudFront (CDN) → Optimized S3 (primary) → [miss] → Node Optimizer → Original S3
                ↑                        ↑                               |
                |                        |  PutObject (optimized)        |
                |                        ←───────────────────────────────
                ←── cache object ────────
```

**Verdict:** Architecture is correct and cost-optimized:

- **CDN first** — Correct. Most traffic never hits S3 or Node.
- **Optimized S3 as primary origin** — Correct. One origin, simple; 404 can trigger Lambda@Edge or custom origin (Node) to run optimizer.
- **Node with limited concurrency + whitelist** — Correct. Protects cost and abuse.
- **Resize + WebP once, save to S3** — Correct. No re-optimization for same variant.

**One clarification:** When CloudFront gets a **404 from Optimized S3**, something must invoke the Node Optimizer (e.g. CloudFront custom error → origin failover to Node API, or Lambda@Edge that calls the API). Your diagram implies that path; ensure failover/origin config is set so “File NOT Found” actually hits Node.

### 1.2 Front-End (Your HTML)

Current front-end uses **direct image URL** with query params:

- `data-src` / `src`: `https://images.tv9hindi.com/.../west-indies-4.jpg?w=280&ar=16:9`

To use this architecture you need **one** of:

- **A:** Point `src` to **CDN URL** that backs onto Optimized S3 + Node (e.g. `https://cdn.tv9hindi.com/opt/w-280/<hash>` and map hash → original key), **or**
- **B:** Keep query-based API as origin: `https://cdn.../api/image?url=<encoded-original-url>&size=280` with CDN in front.

Your cost model assumes **S3 as primary origin** (path-based or key-based), so front-end would need to use CDN URLs that ultimately resolve to Optimized S3 (option A). The HTML you showed is still “original image URL”; that’s fine for **current** query-based API, but for the **30 TB / S3-origin** scenario, images should be served via the CDN → Optimized S3 path (option A).

---

## 2. Cost Assumptions — Reality Check

### 2.1 Input Assumptions (Plausibility)

| Assumption | Your value | Realistic? | Note |
|------------|------------|------------|------|
| Monthly bandwidth | 30 TB | ✅ | Reasonable target. |
| Mostly India | Yes | ✅ | CloudFront India pricing will apply. |
| CDN cache hit ratio | 92% | ⚠️ | Achievable with long TTL (7–30 days) and stable URLs. New content or many variants can push to 85–90%. 
Plan for **88–92%**. |
| Total requests | 150M/month | ✅ | 30 TB / 150M ≈ 200 KB/request → plausible for WebP. |
| New variants/month | 50,000 | ⚠️ | Depends on whitelist and churn. Could be 30k–80k. |
| Optimized storage | 5 TB | ✅ | Order of magnitude OK; track actual growth. |
| Width whitelist | Yes | ✅ | Critical for cost control. |

### 2.2 CloudFront (Largest Component)

**Your calculation:**

- Data transfer: 30,000 GB × ₹7 ≈ **₹2,10,000**
- Requests: 150M → 15,000 × ₹0.75 ≈ **₹11,250**
- **Total ≈ ₹2,21,000**

**Reality check (India, USD → INR ~₹84):**

- **Data transfer out (India):**  
  - First 10 TB: $0.109/GB → 10,000 × 0.109 = **$1,090**  
  - Next 20 TB: $0.085/GB → 20,000 × 0.085 = **$1,700**  
  - **Subtotal:** $2,790 ≈ **₹2,34,000** (so **higher** than your ₹2,10,000 if you use list price).

- **HTTPS requests (India):** ~$0.012 per 10,000  
  - 150M → 15,000 × $0.012 = **$180** ≈ **₹15,000** (you had ₹11,250; slightly low).

**Revised CloudFront range:** **₹2,45,000 – ₹2,55,000** (list price, 30 TB + 150M requests).  
If you have **discounts** (e.g. commitment, Security Savings Bundle), ₹2,21,000 is plausible.

**Rethink:**

- Use **AWS Pricing Calculator** with “India” and your exact request mix (HTTP vs HTTPS).
- Consider **CloudFront reserved/capacity** or **Security Savings Bundle** if commitment is acceptable; can reduce effective ₹/GB.

### 2.3 Optimized S3

**Your calculation:**

- Storage: 5 TB × ₹2.3/GB ≈ **₹11,500**
- GET: 12M × (₹0.035/1000) ≈ **₹420**
- **Total ≈ ₹12,000**

**Reality check:**

- **Storage (Mumbai):** ~$0.0115/GB for 500+ GB → 5,000 × 0.0115 = **$57.5** ≈ **₹4,800**. Your ₹2.3/GB is **~2× current list price**; S3 storage is likely **lower** than ₹11,500 (e.g. **₹5,000–₹8,000** depending on tier).
- **GET requests:** In India, GET is on the order of a few cents per 10k; 12M GETs ≈ **₹400–₹600** is fine. Your ₹420 is **realistic**.

**Revised S3:** **₹5,500 – ₹9,000** (storage + requests). So **S3 total can be lower** than ₹12,000.

### 2.4 Compute (Node Optimizer)

**Your calculation:**

- 2 × EC2 (e.g. t3.medium) + ALB ≈ **₹13,000**

**Reality check:**

- **50,000 new variants/month** ≈ ~70/hour average; with concurrency limit (e.g. 15) and burst, 2 × t3.medium can be enough if traffic is not too spiky.
- **Risks:**  
  - Cold start after scale-in could cause short queues.  
  - If 92% drops to 85%, S3 + Node traffic grows; watch CPU and add instance if needed.
- **ALB:** ~₹2,500–₹4,000 depending on LCU. **₹13,000 total is plausible**; could go to **₹15,000** with 3 instances in peak months.

**Rethink:** Plan for **2–3 instances** and auto-scaling; keep **₹12,000–₹18,000** as range.

### 2.5 Miscellaneous

**Your:** CloudWatch ₹2,000, data transfer ₹2,000, WAF ₹5,000, Route53 ₹500 → **₹9,500**.

- **Data transfer between services:** Origin fetch (CloudFront → S3, S3 → Node) is usually **free within same region**; cross-region or to internet is charged. **₹2,000** is a reasonable buffer.
- **WAF:** Can be higher if you add more rules; **₹5,000** is a reasonable mid estimate.
- **Overall:** **₹9,500 is fine**; could be **₹8,000–₹12,000** depending on WAF and logs.

---

## 3. Revised Monthly Estimate (30 TB Setup)

| Component | Your estimate | Revised range (realistic) |
|-----------|----------------|----------------------------|
| CloudFront | ₹2,21,000 | **₹2,35,000 – ₹2,55,000** (list price; discounts can bring near your number) |
| S3 (optimized) | ₹12,000 | **₹5,500 – ₹9,000** (storage likely lower) |
| Compute | ₹13,000 | **₹12,000 – ₹18,000** |
| Misc | ₹9,500 | **₹8,000 – ₹12,000** |
| **Total** | **₹2,55,500** | **₹2,60,500 – ₹2,94,000** (list price) or **₹2,45,000 – ₹2,75,000** (with S3 correction and some discounts) |

**Summary:**

- **Architecture:** Realistic and cost-optimized; no change needed.
- **CloudFront:** Your **₹7/GB** is slightly low for India list price; **₹7.5–₹8/GB** or **₹2,35k–₹2,55k** for 30 TB is safer. Request cost slightly low; **₹15k** for 150M requests is closer.
- **S3:** Your **storage** is on the high side; **revise to ~₹5k–₹8k** for 5 TB unless you use a higher tier.
- **Compute & misc:** Reasonable; keep a buffer for scaling (e.g. **₹13k–₹18k** compute).

**Realistic band:** **₹2.45L – ₹2.85L/month** for 30 TB, India-heavy, 92% cache hit, with minor discount assumptions. Your **₹2.4L – ₹2.7L** is **within range** if you:
- Use slightly **conservative** CloudFront (₹2,35k–₹2,45k), and  
- **Reduce S3 storage** in the model to ~₹6k (so total S3 ~₹6.5k).

---

## 4. Assumptions to Rethink / Track

1. **Cache hit ratio (92%)**  
   - **Rethink:** Model **88%** and **92%**; at 88%, CloudFront stays 30 TB but S3 + Node requests grow (~18M to S3, more Node work). Adds roughly **₹5k–₹15k** to S3 + compute.  
   - **Track:** CloudFront cache hit in AWS console; tune TTL and cache key (e.g. ignore irrelevant query params).

2. **Origin when Optimized S3 returns 404**  
   - **Rethink:** Document how 404 triggers the Node Optimizer (failover origin vs Lambda@Edge vs API-as-single-origin). Affects latency and complexity, not monthly cost much.  
   - **Track:** 404 rate on Optimized S3; if high, check cache key and variant coverage.

3. **Whitelist and variant explosion**  
   - **Rethink:** Strict width whitelist (e.g. 280, 480, 670, 800) keeps variants and storage predictable. If you allow arbitrary widths, S3 and compute can grow.  
   - **Track:** Unique object count and storage growth in Optimized S3; new variants per day.

4. **India vs global**  
   - **Rethink:** If a non-trivial share goes to US/EU, CloudFront data transfer can be **lower** (cheaper regions). If 100% India, keep India pricing.  
   - **Track:** CloudFront report by region.

5. **Original S3 and internal transfer**  
   - **Rethink:** Node reads from Original S3 (same region as Node) → **no data transfer charge** for that. Only egress from CloudFront and S3→CloudFront matters in your current model.  
   - **Track:** Ensure Node and both S3 buckets are in the **same region** (e.g. ap-south-1).

---

## 5. One-Line Verdict

**Architecture:** Correct and cost-optimized; CDN → Optimized S3 → Node → Original S3 is realistic.  
**Costing:** In the right ballpark; **revise CloudFront up slightly** (₹2,35k–₹2,55k) and **S3 storage down** (₹5k–₹8k for 5 TB). 
**Realistic total: ₹2.45L – ₹2.85L/month** for 30 TB; your **₹2.4L – ₹2.7L** is achievable with the above tweaks and discount/commitment options.

---

## 6. High-Scale Scenario (79.36 TB, 1.59B Requests, 7.95M Transformations)

**Inputs (as shared):**

| Metric | Value | Note |
|--------|--------|------|
| Bandwidth consumed | 79.36 TB | Data served from CDN to internet (billable egress) |
| Bandwidth savings | 64.10% | vs. unoptimized; confirms optimization is effective |
| Requests | 1.59 B | Requests to CDN per month |
| Transformations | 7.95 M | Times the optimizer ran (new variants / on-demand optimizations) |

**Implied:**  
- ~92% cache hit (1.59B − 7.95M ≈ 1.582B from cache; 7.95M triggered origin/optimizer).  
- Average response size ≈ 79.36 TB / 1.59B ≈ **50 KB** (typical for WebP thumbnails).

### 6.1 Cost Estimate (India, list price; INR @ ~₹84/USD)

#### CloudFront (CDN)

| Component | Calculation | Amount (USD) | Amount (INR) |
|-----------|-------------|--------------|--------------|
| Data transfer out | 10 TB × $0.109 + 40 TB × $0.085 + 29.36 TB × $0.082 | $6,898 | **₹5,79,400** |
| HTTPS requests | 1.59B / 10,000 × $0.012 | $1,908 | **₹1,60,300** |
| **CloudFront total** | | | **₹7,39,700** |

#### S3 (Optimized)

| Component | Assumption | Amount (INR) |
|-----------|------------|--------------|
| Storage | 25–40 TB (7.95M variants × ~100 KB avg, steady state) | **₹25,000 – ₹40,000** |
| GET requests | ~8% of 1.59B ≈ 127M → S3 GET cost | **₹4,000 – ₹6,000** |
| **S3 total** | | **₹29,000 – ₹46,000** |

#### Compute (Node Optimizer)

| Component | Assumption | Amount (INR) |
|-----------|------------|--------------|
| EC2 | 7.95M transforms/month → ~3–4 req/s avg, peaks higher → 4–6 × t3.medium | **₹24,000 – ₹38,000** |
| ALB | | **₹4,000 – ₹5,000** |
| **Compute total** | | **₹28,000 – ₹43,000** |

#### Miscellaneous

| Component | Amount (INR) |
|-----------|--------------|
| CloudWatch, WAF, data transfer, Route53 | **₹15,000 – ₹25,000** |

### 6.2 Total Monthly Estimate (High-Scale)

| Component | Low | High |
|-----------|-----|------|
| CloudFront | ₹7,39,700 | ₹7,39,700 |
| S3 | ₹29,000 | ₹46,000 |
| Compute | ₹28,000 | ₹43,000 |
| Misc | ₹15,000 | ₹25,000 |
| **Total** | **₹8,11,700** | **₹8,53,700** |

**Summary:** **≈ ₹8.1L – ₹8.5L per month** for 79.36 TB bandwidth, 1.59B requests, 7.95M transformations (India, list price).
 CloudFront dominates (~₹7.4L) because of the 79 TB egress. Commitments or Security Savings Bundle can reduce the effective bill.
