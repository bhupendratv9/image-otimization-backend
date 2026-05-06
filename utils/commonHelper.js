/**
 * Returns an array of allowed image widths.
 * This is useful for image upload/processing variants.
 * You can configure allowed values here or load from ENV/config if needed.
 * @returns {number[]}
 */
import crypto from 'node:crypto';

export function getAllowedWidths() {
  // Default allowed widths. Update as needed.  You can configure allowed values here or load from ENV/config if needed.
  //return [96,768,640,150,1024,300,200,1200];
  return [200,300,1280];
  // 1280 (1000 - 13000),300 { 50 - 300 },640 { 301 - 600}
}

export function getValidateWidth(widthStr) {
  // Accepts comma-separated string, returns array of allowed widths (numbers)
  const allowedWidths = getAllowedWidths();
  if (typeof widthStr !== 'string') return [];
  return widthStr
    .split(',')
    .map(w => Number(w.trim()))
    .filter(w => allowedWidths.includes(w));
}
 
export function getAllowedExtensionWithContentType(extensionType) {
  // Default allowed extensions. Update as needed.  You can configure allowed values here or load from ENV/config if needed.
  const allowedExtensionsWithContentTypes = {
    'jpg': 'image/jpg',
    'jpeg': 'image/jpeg',
    'png': 'image/png',
    'webp': 'image/webp',
    'avif': 'image/avif',
  };
  return allowedExtensionsWithContentTypes[extensionType] || null;
}

/**
 * `YYYY-MM-DD HH:MM:SS` in local time (no ms, no timezone suffix).
 * @param {Date|string|number} date
 * @returns {string}
 */
export function formatLocalDateTime(date) {
  const d = date instanceof Date ? date : new Date(date);
  const pad2 = (n) => String(n).padStart(2, '0');
  return [
    d.getFullYear(),
    '-',
    pad2(d.getMonth() + 1),
    '-',
    pad2(d.getDate()),
    ' ',
    pad2(d.getHours()),
    ':',
    pad2(d.getMinutes()),
    ':',
    pad2(d.getSeconds()),
  ].join('');
}

// --- Common request/utility helpers (controller-safe) ---

export function createBatchJobId() {
  // ClickHouse schema expects UUID, so use a real UUID.
  return crypto.randomUUID();
}

export function decodeMaybeEncodedUrl(url) {
  if (typeof url !== 'string') return url;
  if (url.includes('%3A') === false && url.includes('%2F') === false) return url;
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

export function resolveRequestedSize(imageUrl, sizeParam) {
  const explicit = sizeParam != null ? Number(sizeParam) : null;
  if (explicit != null && !Number.isNaN(explicit)) return explicit;

  try {
    const u = new URL(imageUrl);
    const w = u.searchParams.get('w') || u.searchParams.get('width');
    const n = w ? Number(w) : Number.NaN;
    return Number.isFinite(n) ? n : 800;
  } catch {
    return 800;
  }
}

export function capSizeForMobile(size, userAgent) {
  const ua = String(userAgent || '').toLowerCase();
  const isMobile = /mobile|android|iphone|ipod|ipad|webos|blackberry|iemobile|opera mini/i.test(ua);
  if (!isMobile) return size;
  return Math.min(480, size);
}