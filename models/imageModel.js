import crypto from 'node:crypto';

import {
  insertImageStoreMetrics,
  insertImageStoreMetricsAsync,
  insertImageStoreMetricsBatch,
  insertImageStoreMetricsBatchAsync,
} from './clickhouseImageStoreModel.js';
import { getOptimizedBuffer } from '../services/image/optimizeService.js';
import { uploadImage } from '../services/image/uploadService.js';
import { getImageUrlsFromWp as getImageUrlsFromWpService } from '../services/image/wpBatchService.js';

/**
 * Model: Local image save and on-the-fly optimization
 */
class ImageModel {

  /**
   * Generate a UInt64-safe string for ClickHouse.
   * (JSON.stringify can't serialize BigInt reliably.)
   */
  generateUInt64IdString() {
    const buf = crypto.randomBytes(8); // 64-bit
    const id = BigInt(`0x${buf.toString('hex')}`);
    return id.toString();
  }

  /**
   * Insert a single row into `metrics.image_store`.
   * Kept separate so the caller can decide whether to `await` or fire-and-forget.
   */
  async insertImageStoreMetrics({
    id,
    imageName,
    width,
    originalImageFormat,
    compressedImageFormat,
    originalBytes,
    compressedBytes,
  }) {
    return insertImageStoreMetrics({
      id,
      imageName,
      width,
      originalImageFormat,
      compressedImageFormat,
      originalBytes,
      compressedBytes,
    });
  }

  /**
   * Fire-and-forget ClickHouse insert so upload endpoint isn't blocked by metrics write latency.
   * Any errors are logged and ignored.
   */
  insertImageStoreMetricsAsync(payload) {
    return insertImageStoreMetricsAsync(payload);
  }

  /**
   * Insert many rows into `metrics.image_store` in a single request.
   * Used to store metrics for all generated widths without per-width insert overhead.
   */
  async insertImageStoreMetricsBatch(rows) {
    return insertImageStoreMetricsBatch(rows);
  }

  /**
   * Fire-and-forget batch insert for all width variants.
   */
  insertImageStoreMetricsBatchAsync(rows) {
    return insertImageStoreMetricsBatchAsync(rows);
  }
  
  /**
   * Optimize image (fetch + resize + compress) and return buffer only. Does not save anywhere.
   * Use this to serve optimized images on-the-fly via a URL.
   * @param {string|Buffer} imageUrl - Image URL (http/https) or existing image buffer
   * @param {number|object} size - Target width (number) or { width, height } for resize
   * @returns {Promise<{ buffer: Buffer, contentType: string }>} Optimized image buffer and MIME type
   */
  async getOptimizedBuffer(imageUrl, size) {
    return getOptimizedBuffer(imageUrl, size);
  }


  /**
   * Upload image: compress an uploaded file buffer.
   * This is intended for multipart/form-data uploads like:
   * 
   * @param {Buffer} fileBuffer - Raw image data from the upload (e.g. req.file.buffer)
   * @param {number|object} size - Target width (number) or { width, height } for resize
   * @returns {Promise<{ buffer: Buffer, contentType: string }>} Optimized image buffer and MIME type
   */
  async uploadImage(fileBuffer, imageInfo) {
    return uploadImage(fileBuffer, imageInfo);
  }

  /**
   * Load WordPress media attachments from `wp_posts` in fixed-size chunks (keyset pagination by ID).
   * Optionally processes each attachment into width variants (Sharp) and stores the result in S3/local
   * while keeping per-variant status in ClickHouse (crash-safe resume).
   *
   * @param {object} [options]
   * @param {number} [options.chunkSize=500] Rows per batch
   * @param {number|null} [options.maxRows=null] Hard cap of total rows to fetch (across all chunks)
   * @param {number|null} [options.maxChunks=null] Hard cap of chunks to fetch
   * @param {boolean} [options.snapshot=false] If true, capture `MAX(ID)` once and paginate only up to that ID
   *
   * @param {boolean} [options.processVariants=false] If true, compress/resize and upload/save per width.
   * @param {string|null} [options.jobId=null] ClickHouse UUID job id. Required when processVariants=true.
   * @param {number[]} [options.widths=[]] Widths to generate. Required when processVariants=true.
   * @param {string} [options.targetFormat='webp'] Output format: 'webp'|'avif'|'png'|'jpg'|'jpeg'
   *
   * @param {(rows: object[], meta: { chunkIndex: number, lastId: number, totalRows: number }) => void|Promise<void>} [options.onChunk]
   *        Optional handler per chunk; when set, the method resolves to a summary instead of all rows.
   *
   * @returns {Promise<object[]|{ totalChunks: number, totalRows: number, lastId: number, snapshotMaxId: number|null, variantsDone?: number, variantsFail?: number }>}
   */
  async getImageUrlsFromWp(options = {}) {
    return getImageUrlsFromWpService(options);
  }
  

}

export default new ImageModel();
