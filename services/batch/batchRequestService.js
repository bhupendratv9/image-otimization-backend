import { createBatchJobId, getValidateWidth } from '../../utils/commonHelper.js';

export function normalizeBatchRequest(body) {
  const b = body || {};
  const chunkSize = b.chunkSize ?? b.chunk_size ?? 1000;
  const maxChunks = b.maxChunks ?? null;
  const maxRows = b.maxRows ?? null;
  const snapshot = b.snapshot !== false;

  const attachmentConcurrencyRaw = b.attachmentConcurrency ?? b.attachment_concurrency ?? process.env.BATCH_ATTACHMENT_CONCURRENCY ?? 3;
  const attachmentConcurrencyParsed = Math.floor(Number(attachmentConcurrencyRaw));
  const attachmentConcurrency = Number.isFinite(attachmentConcurrencyParsed)
    ? Math.min(10, Math.max(1, attachmentConcurrencyParsed))
    : 3;

  const jobId = (typeof b.jobId === 'string' && b.jobId.trim())
    ? b.jobId.trim()
    : createBatchJobId();

  const targetFormat = (typeof b.targetFormat === 'string' && b.targetFormat.trim())
    ? b.targetFormat.trim().toLowerCase()
    : 'source';

  return { body: b, jobId, chunkSize, maxChunks, maxRows, snapshot, targetFormat, attachmentConcurrency };
}

export function resolveBatchWidths(body) {
  const b = body || {};
  if (!b.widths && !b.width) return [200, 300, 1280];

  if (Array.isArray(b.widths)) {
    const ws = b.widths.map(Number).filter((w) => Number.isFinite(w) && w > 0);
    if (ws.length) return ws;
  }

  if (typeof b.width === 'string') {
    const ws = getValidateWidth(b.width);
    if (Array.isArray(ws) && ws.length) return ws;
  }

  if (typeof b.width === 'number' && Number.isFinite(b.width) && b.width > 0) {
    return [b.width];
  }

  // Fallback: if whitelist validation filtered everything out, allow raw numeric widths.
  if (Array.isArray(b.widths)) {
    return b.widths.map(Number).filter((w) => Number.isFinite(w) && w > 0);
  }

  return [];
}

