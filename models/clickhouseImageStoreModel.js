import clickhouseClient from '../config/clickhouseClient.js';
import { formatLocalDateTime } from '../utils/commonHelper.js';

const CLICKHOUSE_DB = process.env.CLICKHOUSE_DATABASE || 'metrics';
const CLICKHOUSE_IMAGE_STORE_TABLE = 'image_store_v3';

function toNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function computeDerived(originalBytes, compressedBytes) {
  const safeOriginalBytes = toNumber(originalBytes);
  const safeCompressedBytes = toNumber(compressedBytes);

  const bytesSaved = safeOriginalBytes >= safeCompressedBytes
    ? safeOriginalBytes - safeCompressedBytes
    : 0;
  const compressionRatio = safeOriginalBytes === 0 ? 0 : safeCompressedBytes / safeOriginalBytes;
  const compressionPercent = safeOriginalBytes === 0 ? 0 : (bytesSaved / safeOriginalBytes) * 100;

  return {
    safeOriginalBytes,
    safeCompressedBytes,
    bytesSaved,
    compressionRatio,
    compressionPercent,
  };
}

export async function insertImageStoreMetrics({
  id,
  imageName,
  width,
  originalImageFormat,
  compressedImageFormat,
  originalBytes,
  compressedBytes,
}) {
  const when = formatLocalDateTime(new Date());
  const derived = computeDerived(originalBytes, compressedBytes);

  await clickhouseClient.insert({
    table: `${CLICKHOUSE_DB}.${CLICKHOUSE_IMAGE_STORE_TABLE}`,
    values: [
      {
        id,
        imageName,
        width: toNumber(width),
        originalImageFormat,
        compressedImageFormat,
        originalBytes: derived.safeOriginalBytes,
        compressedBytes: derived.safeCompressedBytes,
        bytesSaved: derived.bytesSaved,
        compressionRatio: derived.compressionRatio,
        compressionPercent: derived.compressionPercent,
        createdAt: when,
        updatedAt: when,
      },
    ],
    format: 'JSONEachRow',
  });
}

export function insertImageStoreMetricsAsync(payload) {
  void insertImageStoreMetrics(payload).catch((err) => {
    console.error('image_store insert failed:', err?.message || err);
  });
}

export async function insertImageStoreMetricsBatch(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const when = formatLocalDateTime(new Date());

  const values = rows.map((r) => {
    const derived = computeDerived(r.originalBytes, r.compressedBytes);
    return {
      id: r.id,
      imageName: r.imageName,
      width: toNumber(r.width),
      originalImageFormat: r.originalImageFormat,
      compressedImageFormat: r.compressedImageFormat,
      originalBytes: derived.safeOriginalBytes,
      compressedBytes: derived.safeCompressedBytes,
      bytesSaved: derived.bytesSaved,
      compressionRatio: derived.compressionRatio,
      compressionPercent: derived.compressionPercent,
      createdAt: when,
      updatedAt: when,
    };
  });

  await clickhouseClient.insert({
    table: `${CLICKHOUSE_DB}.${CLICKHOUSE_IMAGE_STORE_TABLE}`,
    values,
    format: 'JSONEachRow',
  });
}

export function insertImageStoreMetricsBatchAsync(rows) {
  void insertImageStoreMetricsBatch(rows).catch((err) => {
    console.error('image_store batch insert failed:', err?.message || err);
  });
}

