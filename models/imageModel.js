import sharp from 'sharp';
import crypto from 'node:crypto';
import {
  cacheKey,
  getCached,
  setCache,
  acquireSlot,
  releaseSlot,
  getInFlight,
  setInFlight,
  deleteInFlight,
  fetchAgent,
  FETCH_TIMEOUT_MS,
} from '../utils/optimizerHelper.js';
import fs from 'node:fs/promises';
import {
  S3Client,
  PutObjectCommand,
  HeadObjectCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';

import wordpressDb from '../config/mysqlClient.js';
import clickhouseClient from '../config/clickhouseClient.js';
import { formatLocalDateTime } from '../utils/commonHelper.js';

const CLICKHOUSE_DB = process.env.CLICKHOUSE_DATABASE || 'metrics';
const CLICKHOUSE_IMAGE_JOBS_TABLE = 'image_jobs_v3';
const CLICKHOUSE_IMAGE_STORE_TABLE = 'image_store_v3';

function truncateError(msg, maxLen = 2000) {
  if (!msg) return '';
  const s = String(msg);
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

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
    const safeOriginalBytes = Number(originalBytes || 0);
    const safeCompressedBytes = Number(compressedBytes || 0);

    const bytesSaved = safeOriginalBytes >= safeCompressedBytes
      ? safeOriginalBytes - safeCompressedBytes
      : 0;

    const compressionRatio = safeOriginalBytes === 0 ? 0 : safeCompressedBytes / safeOriginalBytes;
    const compressionPercent = safeOriginalBytes === 0 ? 0 : (bytesSaved / safeOriginalBytes) * 100;

    const when = formatLocalDateTime(new Date());

    await clickhouseClient.insert({
      table: `${CLICKHOUSE_DB}.${CLICKHOUSE_IMAGE_STORE_TABLE}`,
      values: [
        {
          id,
          imageName,
          width: Number(width),
          originalImageFormat,
          compressedImageFormat,
          originalBytes: safeOriginalBytes,
          compressedBytes: safeCompressedBytes,
          bytesSaved,
          compressionRatio,
          compressionPercent,
          createdAt: when,
          updatedAt: when,
        },
      ],
      format: 'JSONEachRow',
    });
  }

  /**
   * Fire-and-forget ClickHouse insert so upload endpoint isn't blocked by metrics write latency.
   * Any errors are logged and ignored.
   */
  insertImageStoreMetricsAsync(payload) {
    void this.insertImageStoreMetrics(payload).catch((err) => {
      console.error('image_store insert failed:', err?.message || err);
    });
  }

  /**
   * Insert many rows into `metrics.image_store` in a single request.
   * Used to store metrics for all generated widths without per-width insert overhead.
   */
  async insertImageStoreMetricsBatch(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return;

    const when = formatLocalDateTime(new Date());

    const values = rows.map((r) => {
      const safeOriginalBytes = Number(r.originalBytes || 0);
      const safeCompressedBytes = Number(r.compressedBytes || 0);

      const bytesSaved = safeOriginalBytes >= safeCompressedBytes
        ? safeOriginalBytes - safeCompressedBytes
        : 0;

      const compressionRatio = safeOriginalBytes === 0 ? 0 : safeCompressedBytes / safeOriginalBytes;
      const compressionPercent = safeOriginalBytes === 0 ? 0 : (bytesSaved / safeOriginalBytes) * 100;

      return {
        id: r.id,
        imageName: r.imageName,
        width: Number(r.width),
        originalImageFormat: r.originalImageFormat,
        compressedImageFormat: r.compressedImageFormat,
        originalBytes: safeOriginalBytes,
        compressedBytes: safeCompressedBytes,
        bytesSaved,
        compressionRatio,
        compressionPercent,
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

  /**
   * Fire-and-forget batch insert for all width variants.
   */
  insertImageStoreMetricsBatchAsync(rows) {
    void this.insertImageStoreMetricsBatch(rows).catch((err) => {
      console.error('image_store batch insert failed:', err?.message || err);
    });
  }
  
  /**
   * Try to return an already-optimized WebP variant from S3.
   * This makes S3 act like an optimization cache for resized variants.
   *
   * @param {string|Buffer} imageUrl
   * @param {number|object} size
   * @param {string|null} cacheKeyValue Local optimizer cache key
   * @returns {Promise<{ buffer: Buffer, contentType: string }|null>}
   */
  async tryGetOptimizedFromS3(imageUrl, size, cacheKeyValue) {
    console.log('imageUrl-tryGetOptimizedFromS3', imageUrl);
    const width = typeof size === 'number'
      ? size
      : (size && typeof size.width === 'number' ? size.width : null);
    console.log('width-tryGetOptimizedFromS3', width);
    const contentType = 'image/webp';
    if (typeof imageUrl !== 'string' || !width) return null;
    console.log('imageUrl-tryGetOptimizedFromS3', imageUrl);
    // Convert source URL -> deterministic S3 object key for the requested width.
    let s3Key;
    try {
      const urlObj = new URL(imageUrl);
      const pathname = urlObj.pathname;

      let base = pathname.split('/').pop() || 'image';
      base = base.replace(/[^a-zA-Z0-9._-]/g, '_');
      s3Key = `${base}-${width}.webp`;
    } catch {
      return null;
    }
    console.log('s3Key-tryGetOptimizedFromS3', s3Key);
    const s3 = new S3Client();
    try {
      // Fast existence check.
      await s3.send(new HeadObjectCommand({
        Bucket: process.env.AWS_S3_BUCKET,
        Key: s3Key,
      }));
      console.log('s3Key-tryGetOptimizedFromS3', s3Key);
      // Fetch object bytes.
      const s3Obj = await s3.send(new GetObjectCommand({
        Bucket: process.env.AWS_S3_BUCKET,
        Key: s3Key,
      }));
      if (!s3Obj?.Body) return null;
      console.log('s3Obj-tryGetOptimizedFromS3', s3Obj);
      const streamToBuffer = async (stream) => {
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        return Buffer.concat(chunks);
      };

      const buffer = await streamToBuffer(s3Obj.Body);
      const result = { buffer, contentType };
      console.log('result-tryGetOptimizedFromS3', result);
      // Optional local in-memory cache too.
      if (cacheKeyValue) setCache(cacheKeyValue, result);
      console.log('result-tryGetOptimizedFromS3', result);
      return result;
    } catch {
      return null; // Not found or S3/network error -> proceed with Sharp
    }
  }


  /**
   * Optimize image (fetch + resize + compress) and return buffer only. Does not save anywhere.
   * Use this to serve optimized images on-the-fly via a URL.
   * @param {string|Buffer} imageUrl - Image URL (http/https) or existing image buffer
   * @param {number|object} size - Target width (number) or { width, height } for resize
   * @returns {Promise<{ buffer: Buffer, contentType: string }>} Optimized image buffer and MIME type
   */
  async getOptimizedBuffer(imageUrl, size) {
    const key = typeof imageUrl === 'string' ? cacheKey(imageUrl, size) : null;
    if (key) {
      const cached = getCached(key);
      if (cached) return cached;
      // Coalesce: same url+size from multiple sites → one fetch+optimize, others wait
      const inFlight = getInFlight(key);
      if (inFlight) return inFlight;
    }

    // S3 read-through cache: if the resized WebP variant exists in S3, return it immediately.
    const s3Result = await this.tryGetOptimizedFromS3(imageUrl, size, key);
    if (s3Result) return s3Result;

    const doWork = async () => {
      await acquireSlot();
      try {
        let buffer;
        if (Buffer.isBuffer(imageUrl)) {
          buffer = imageUrl;
        } else if (typeof imageUrl === 'string' && (imageUrl.startsWith('http://') || imageUrl.startsWith('https://'))) {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
          try {
            const response = await fetch(imageUrl, {
              signal: controller.signal,
              dispatcher: fetchAgent,
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'image/*,*/*',
              },
            });
            clearTimeout(timeoutId);
            if (!response.ok) {
              const text = await response.text().catch(() => '');
              throw new Error(`Failed to fetch image: ${response.status} ${response.statusText}${text ? ` - ${text.slice(0, 100)}` : ''}`);
            }
            const arrayBuffer = await response.arrayBuffer();
            buffer = Buffer.from(arrayBuffer);
            if (!buffer || buffer.length === 0) {
              throw new Error('Fetched image is empty');
            }
          } catch (err) {
            clearTimeout(timeoutId);
            if (err.name === 'AbortError') throw new Error('Source image request timed out');
            throw err;
          }
        } else {
          throw new Error('imageUrl must be a valid URL or a Buffer');
        }
        // First-hit speed: faster resize kernel + fastest WebP encode (effort 0)
        const sizeOption = typeof size === 'number'
          ? { width: size, kernel: sharp.kernel.cubic }
          : { ...size, kernel: size.kernel ?? sharp.kernel.cubic };
        let optimized;
        try {
          optimized = await sharp(buffer, { sequentialRead: true })
            .resize(sizeOption)
            .webp({ quality: 85, effort: 0 })
            .toBuffer();
        } catch (err) {
          throw new Error(`Image processing failed: ${err.message}`);
        }
        const result = { buffer: optimized, contentType: 'image/webp' };
        if (key) setCache(key, optimized, 'image/webp');
        // If UPLOAD_DEST is 's3', save optimized image to S3 and update result contentType/url accordingly
        if ((process.env.UPLOAD_DEST || '').toLocaleLowerCase() === 's3' && typeof this.uploadToS3 === 'function' && typeof imageUrl === 'string') {
          try {
            const u = new URL(imageUrl);
            const lastSegment = u.pathname.split('/').pop() || '';
            const originalName = lastSegment.replace(/\.[^/.]+$/, '').trim();
            if (!originalName) throw new Error('No filename in URL');
            const width = sizeOption?.width ?? (typeof size === 'number' ? size : 800);
            const s3FileName = `${originalName}-${width}.webp`;
            const s3Key = await this.uploadToS3(optimized, s3FileName);
            result.s3Url = `https://${process.env.S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/${s3Key}`;
          } catch (err) {
            console.error('Failed to upload optimized image to S3', err.message);
          }
        }
        return result;
      } finally {
        releaseSlot();
      }
    };

    if (key) {
      const promise = doWork().finally(() => deleteInFlight(key));
      setInFlight(key, promise);
      return promise;
    }
    return doWork();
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
    const { extension, contentType, widths, originalFilename, path } = imageInfo;
  
    if (!Buffer.isBuffer(fileBuffer)) {
      throw new Error('fileBuffer must be a Buffer');
    }
    const normalizedWidths = Array.isArray(widths) ? widths.map(Number) : [Number(widths) || 800];
    const uploadDest = (process.env.UPLOAD_DEST).toLocaleLowerCase() || 'local';
    const variants = [];
    const originalBytes = fileBuffer.length;
    const uploadMetricsId = this.generateUInt64IdString();
    let originalImageFormat = '';
    let imageNameForMetrics = '';
    let compressedImageFormatForMetrics = '';
    const metricsRows = [];
    try {     
      // Save the original file as-is (unmodified)
      if (originalFilename) {
        let origName = originalFilename.toLowerCase();
        let origExt = origName.includes('.') ? origName.split('.').pop() : '';
        originalImageFormat = origExt ? origExt.toLowerCase() : '';
        imageNameForMetrics = origName;
        // Use the original extension; fallback to .jpg
        let filename = `${origName}`
        if (uploadDest === 's3') {
          const s3Key = await this.uploadToS3(fileBuffer, filename,path);  
          variants.push({
            width: 'original',
            s3Url: `https://${process.env.S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/${s3Key}`,
            contentType: origExt ? `image/${origExt.toLowerCase()}` : 'application/octet-stream',
          });
        } else {
          const localPath = await this.saveToPublicUploads(fileBuffer, filename);
          variants.push({
            width: 'original',
            localPath,
            contentType: origExt ? `image/${origExt.toLowerCase()}` : 'application/octet-stream',
          });
        }
      }

      // Base name for variants: fileName-width.ext (e.g. myimage-400.webp)
      const baseName = originalFilename ? originalFilename.replace(/\.[^/.]+$/, '') : '';
      const ext = (extension ? extension.toLowerCase() : 'webp');
      compressedImageFormatForMetrics = ext;

      for (const width of normalizedWidths) {
        let pipeline = sharp(fileBuffer, { sequentialRead: true }).resize(width);
       const imageConcat = width === 200 ? 'small' : width === 300 ? 'medium' : width === 1280 ? 'large' : `${width}`; 
        if (ext === 'png') {
          pipeline = pipeline.png({ compressionLevel: 6 });
        } else if (ext === 'jpg' || ext === 'jpeg') {
          pipeline = pipeline.jpeg({ quality: 85 });
        } else if (ext === 'webp') {
          pipeline = pipeline.webp({ quality: 85, effort: 0 });
        } else if (ext === 'avif') {  
          pipeline = pipeline.avif({ quality: 85, effort: 0 });
        } else {
          throw new Error('Invalid extension');
        }
        const optimized = await pipeline.toBuffer();
        //const filename = `${baseName.toLowerCase()}-${width}.${ext}`;
        const filename = `${baseName.toLowerCase()}-${imageConcat}.${ext}`;

        // Store metrics for each generated width.
        metricsRows.push({
          id: uploadMetricsId,
          // Store the generated+compressed variant filename (e.g. `myimage-small.webp`)
          imageName: filename || imageNameForMetrics || baseName?.toLowerCase() || 'unknown',
          originalImageFormat: originalImageFormat || ext,
          compressedImageFormat: compressedImageFormatForMetrics || ext,
          width: Number(width),
          originalBytes,
          compressedBytes: optimized.length,
        });

        if (uploadDest === 's3') {
          const s3Key = await this.uploadToS3(optimized, filename, path);
          variants.push({
            width,
            s3Url: `https://${process.env.S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/${s3Key}`,
            contentType: contentType,
          });
        } else {
          const localPath = await this.saveToPublicUploads(optimized, filename);
          variants.push({ width, localPath, contentType: contentType });
        }
      }

      if (metricsRows.length > 0) {
        // Fire-and-forget so it won't impact upload response time.
        this.insertImageStoreMetricsBatchAsync(metricsRows);
      }

      return { variants, contentType: contentType };
    } catch (err) {
      throw new Error(`Image upload processing failed: ${err.message}`);
    }
  }

  /**
   * Save image to public/uploads
   * @param {Buffer} buffer - Image buffer
   * @param {string} filename - Filename
   * @returns {Promise<string>} Local path
   */
  async saveToPublicUploads(buffer, filename) {
    // Ensure destination directory exists for long-running batch jobs.
    await fs.mkdir('public/uploads/png', { recursive: true });
    const localPath = `public/uploads/png/${filename}`;
    await fs.writeFile(localPath, buffer);
    return localPath;
  }

  /**
   * Upload image to S3
   * @param {Buffer} buffer - Image buffer
   * @param {string} filename - Filename
   * @returns {Promise<string>} S3 key
   */
  async uploadToS3(buffer, filename, path) {
    const s3 = new S3Client({
      region: process.env.AWS_REGION,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      },
    });
    const s3Key = `${process.env.S3_UPLOADS_FOLDER}${path}/${filename}`;
    // INSERT_YOUR_CODE
    const command = new PutObjectCommand({
      Bucket: process.env.S3_BUCKET_NAME,
      Key: s3Key,
      Body: buffer,
      ContentType: process.env.CONTENT_TYPE,
    });
    await s3.send(command);
    return s3Key;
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
    const chunkSize = Number(options.chunkSize) > 0 ? Math.floor(Number(options.chunkSize)) : 500;
    const onChunk = typeof options.onChunk === 'function' ? options.onChunk : null;
    const maxRows = options.maxRows == null ? null : (Number(options.maxRows) > 0 ? Math.floor(Number(options.maxRows)) : null);
    const maxChunks = options.maxChunks == null ? null : (Number(options.maxChunks) > 0 ? Math.floor(Number(options.maxChunks)) : null);
    const snapshot = options.snapshot === true;
    const startAfterId = options.startAfterId == null ? 0 : Number(options.startAfterId);
    const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : null;
    const attachmentConcurrencyRaw = options.attachmentConcurrency ?? process.env.BATCH_ATTACHMENT_CONCURRENCY ?? 3;
    const attachmentConcurrency = Math.max(1, Number(attachmentConcurrencyRaw) || 1);

    const processVariants = options.processVariants === true;
    const jobId = typeof options.jobId === 'string' && options.jobId ? options.jobId : null;
    const widths = Array.isArray(options.widths) ? options.widths.map((w) => Number(w)).filter((w) => Number.isFinite(w) && w > 0) : [];
     
    const targetFormatRaw = typeof options.targetFormat === 'string' && options.targetFormat.trim()
      ? options.targetFormat.trim().toLowerCase()
      : 'webp';

    const targetFormatMode = (targetFormatRaw === 'original' || targetFormatRaw === 'source') ? 'source' : 'fixed';
    const targetFormatFixed = targetFormatMode === 'fixed' ? targetFormatRaw : null;
    
    const uploadDest = (process.env.UPLOAD_DEST || 'local').toLocaleLowerCase();
    const isS3 = uploadDest === 's3';

    const accumulated = onChunk ? null : [];
    let lastId = Number.isFinite(startAfterId) && startAfterId > 0 ? Math.floor(startAfterId) : 0;
    let totalChunks = 0;
    let totalRows = 0;
    let snapshotMaxId = null;
    let variantsDone = 0;
    let variantsFail = 0;

    if (processVariants) {
      if (!jobId) throw new Error('jobId is required when processVariants=true');
      if (!widths.length) throw new Error('widths is required when processVariants=true');
    }

    // Reuse one S3 client for HEAD checks.
    let s3ClientForHead = null;
    if (isS3) {
      s3ClientForHead = new S3Client({
        region: process.env.AWS_REGION,
        credentials: {
          accessKeyId: process.env.AWS_ACCESS_KEY_ID,
          secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        },
      });
    }

    const fetchSourceBuffer = async (imageUrl) => {
      if (typeof imageUrl !== 'string' || !(imageUrl.startsWith('http://') || imageUrl.startsWith('https://'))) {
        throw new Error('imageUrl must be http/https for batch processing');
      }
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const response = await fetch(imageUrl, {
          signal: controller.signal,
          dispatcher: fetchAgent,
          headers: {
            'User-Agent': 'Mozilla/5.0',
            'Accept': 'image/*,*/*',
          },
        });
        clearTimeout(timeoutId);
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw new Error(`Failed to fetch image: ${response.status} ${response.statusText}${text ? ` - ${text.slice(0, 120)}` : ''}`);
        }
        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        if (!buffer || buffer.length === 0) throw new Error('Fetched image is empty');
        return buffer;
      } catch (err) {
        clearTimeout(timeoutId);
        if (err && err.name === 'AbortError') throw new Error('Source image request timed out');
        throw err;
      }
    };

    const normalizeFormat = (fmt) => {
      const f = String(fmt || '').trim().toLowerCase();
      if (f === 'jpg') return 'jpeg';
      return f;
    };

    const resolveSourceFormatFromWpRow = (row) => {
      const mime = String(row?.post_mime_type || '').toLowerCase();
      if (mime.includes('image/png')) return 'png';
      if (mime.includes('image/jpeg') || mime.includes('image/jpg')) return 'jpeg';
      if (mime.includes('image/webp')) return 'webp';
      if (mime.includes('image/avif')) return 'avif';

      // Fallback: infer from guid extension if mime is missing/unknown.
      try {
        const u = new URL(row?.guid);
        const p = u.pathname || '';
        const ext = (p.split('.').pop() || '').toLowerCase();
        if (ext === 'png') return 'png';
        if (ext === 'jpg' || ext === 'jpeg') return 'jpeg';
        if (ext === 'webp') return 'webp';
        if (ext === 'avif') return 'avif';
        return ext;
      } catch {
        console.log('error in resolveSourceFormatFromWpRow fallback to webp');
        // ignore
      }
      // Safe default when unknown.
      console.log('fallback to webp');
      return 'webp';
    };

    const buildOutputNamesFromGuid = (guid, width, outputFormat) => {
      let baseName = 'image';
      let pathForUpload = '';
      try {
        const urlObj = new URL(guid);
        const pathname = urlObj.pathname;
        const parts = pathname.split('/').filter(Boolean);
        const filenamePart = parts.pop() || '';
        pathForUpload = parts.join('/');
        console.log('pathForUpload', pathForUpload);
        baseName = filenamePart.replace(/\.[^/.]+$/, '').trim() || baseName;
      } catch {
        // If guid isn't a valid URL, still generate deterministic names from the raw string.
        const s = String(guid || '').split('/').pop() || '';
        baseName = s.replace(/\.[^/.]+$/, '').trim() || baseName;
      }

      const widthLabelByWidth = {
        200: 'small',
        300: 'medium',
        1280: 'large',
      };
      const imageConcat = widthLabelByWidth[width] ?? String(width);

      const ext = normalizeFormat(outputFormat); // webp/avif/png/jpeg
      const filename = `${baseName.toLowerCase()}-${imageConcat}.${ext}`;
      const s3Key = isS3
        ? `${process.env.S3_UPLOADS_FOLDER}${pathForUpload}/${filename}`
        : null;

      const localPath = !isS3
        ? `public/uploads/png/${filename}`
        : null;

      return { filename, s3Key, localPath, pathForUpload };
    };

    const doesVariantExist = async ({ s3Key, localPath }) => {
      if (isS3) {
        try {
          await s3ClientForHead.send(new HeadObjectCommand({
            Bucket: process.env.S3_BUCKET_NAME,
            Key: s3Key,
          }));
          return true;
        } catch (err) {
          const code = err?.$metadata?.httpStatusCode;
          if (code === 404 || err?.name === 'NotFound') return false;
          if (code === 403) return true; // If private and not allowed to check, treat as "exists" to avoid overwrite.
          throw err;
        }
      }
      try {
        await fs.stat(localPath);
        return true;
      } catch (err) {
        if (err?.code === 'ENOENT') return false;
        throw err;
      }
    };

    const encodeResize = async ({ buffer, width, outputFormat }) => {
      const fmt = normalizeFormat(outputFormat);
      let pipeline = sharp(buffer, { sequentialRead: true }).resize(width);
      if (fmt === 'png') {
        pipeline = pipeline.png({ compressionLevel: 6 });
      } else if (fmt === 'jpeg') {
        pipeline = pipeline.jpeg({ quality: 85 });
      } else if (fmt === 'webp') {
        pipeline = pipeline.webp({ quality: 85, effort: 0 });
      } else if (fmt === 'avif') {
        pipeline = pipeline.avif({ quality: 85, effort: 0 });
      } else {
        throw new Error(`Unsupported targetFormat: ${fmt}`);
      }
      return pipeline.toBuffer();
    };

    const insertJobStatus = async ({ attachmentId, width, status, attempt, error, targetFormatForRow }) => {
      const now = Date.now();
      const when = formatLocalDateTime(new Date(now));
      const tf = normalizeFormat(targetFormatForRow || targetFormatFixed || 'webp');

      await clickhouseClient.insert({
        table: `${CLICKHOUSE_DB}.${CLICKHOUSE_IMAGE_JOBS_TABLE}`,
        values: [
          {
            jobId,
            attachmentId: Number(attachmentId),
            width: Number(width),
            targetFormat: tf,
            status,
            attempt: Number(attempt || 0),
            error: truncateError(error || '', 2000),
            updatedAt: when,
            // Used by ReplacingMergeTree for deduplication and by argMax(version) for correctness.
            version: now,
          },
        ],
        format: 'JSONEachRow',
      });
    };

    const fetchLatestStatuses = async (attachmentIds) => {
      if (!attachmentIds.length) return new Map();
      const attachmentIdsSql = attachmentIds.map(Number).join(',');
      const widthsSql = widths.map(Number).join(',');

      const statusQuery = `
        SELECT
          attachmentId,
          width,
          argMax(status, version) AS status,
          argMax(attempt, version) AS attempt,
          argMax(error, version) AS error
        FROM ${CLICKHOUSE_DB}.${CLICKHOUSE_IMAGE_JOBS_TABLE}
        WHERE jobId = {jobId:UUID}
          AND attachmentId IN (${attachmentIdsSql})
          AND width IN (${widthsSql})
        GROUP BY attachmentId, width
      `;

      const result = await clickhouseClient.query({
        query: statusQuery,
        format: 'JSON',
        query_params: { jobId },
      });

      const rows = await result.json();
      const data = rows?.data || [];

      const map = new Map();
      for (const r of data) {
        const key = `${r.attachmentId}:${r.width}`;
        map.set(key, {
          status: r.status,
          attempt: Number(r.attempt ?? 0),
          error: r.error,
        });
      }
      return map;
    };

    const fetchWpAttachmentsPage = async ({ lastId, chunkSize, snapshotMaxId }) => {
      let query = `SELECT ID, post_title,guid, post_mime_type FROM wp_posts
        WHERE post_type = ? AND ID > ?`;
      const params = ['attachment', lastId];

      if (snapshotMaxId != null) {
        query += ' AND ID <= ?';
        params.push(snapshotMaxId);
      }

      query += ` ORDER BY ID ASC LIMIT ?`;
      params.push(chunkSize);

      const [rows] = await wordpressDb.query(query, params);
      return rows;
    };

    const processVariantsChunk = async (effectiveRows) => {
      const attachmentIds = effectiveRows.map((r) => r.ID);
      const latestStatusMap = await fetchLatestStatuses(attachmentIds);

      const processOneAttachment = async (row) => {
        if (shouldStop) {
          const stop = await shouldStop();
          if (stop) return;
        }

        const attachmentId = row.ID;
        const guid = row.guid;
        const outputFormatForAttachment = targetFormatMode === 'source'
          ? resolveSourceFormatFromWpRow(row)
          : targetFormatFixed;

        // Determine which widths actually need work for this attachment.
        const variantWork = [];
        for (const width of widths) {
          const key = `${attachmentId}:${width}`;
          const latest = latestStatusMap.get(key);
          if (latest?.status === 'done') continue;

          const output = buildOutputNamesFromGuid(guid, width, outputFormatForAttachment);
          const exists = await doesVariantExist({ s3Key: output.s3Key, localPath: output.localPath });
          if (exists) {
            await insertJobStatus({
              attachmentId,
              width,
              status: 'done',
              attempt: (latest?.attempt ?? 0),
              error: '',
              targetFormatForRow: outputFormatForAttachment,
            });
            variantsDone += 1;
            latestStatusMap.set(key, { status: 'done', attempt: latest?.attempt ?? 0 });
            continue;
          }

          variantWork.push({
            width,
            attempt: (latest?.attempt ?? 0) + 1,
            output,
          });
        }

        if (!variantWork.length) return;

        // Fetch the original source image once.
        let sourceBuffer = null;
        try {
          sourceBuffer = await fetchSourceBuffer(guid);
        } catch (err) {
          for (const w of variantWork) {
            await insertJobStatus({
              attachmentId,
              width: w.width,
              status: 'fail',
              attempt: w.attempt,
              error: err?.message || String(err),
              targetFormatForRow: outputFormatForAttachment,
            });
            variantsFail += 1;
          }
          return;
        }

        for (const w of variantWork) {
          try {
            await insertJobStatus({
              attachmentId,
              width: w.width,
              status: 'processing',
              attempt: w.attempt,
              error: '',
              targetFormatForRow: outputFormatForAttachment,
            });

            const optimizedBuffer = await encodeResize({ buffer: sourceBuffer, width: w.width, outputFormat: outputFormatForAttachment });

            if (isS3) {
              await this.uploadToS3(optimizedBuffer, w.output.filename, w.output.pathForUpload);
            } else {
              await this.saveToPublicUploads(optimizedBuffer, w.output.filename);
            }

            await insertJobStatus({
              attachmentId,
              width: w.width,
              status: 'done',
              attempt: w.attempt,
              error: '',
              targetFormatForRow: outputFormatForAttachment,
            });
            variantsDone += 1;
          } catch (err) {
            await insertJobStatus({
              attachmentId,
              width: w.width,
              status: 'fail',
              attempt: w.attempt,
              error: err?.message || String(err),
              targetFormatForRow: outputFormatForAttachment,
            });
            variantsFail += 1;
          }
        }
      };

      // Bounded concurrency across attachments (backpressure).
      // This keeps CPU/memory/network stable for very large batches (e.g. 5 lakh).
      const running = new Set();
      for (const row of effectiveRows) {
        const p = processOneAttachment(row)
          .catch((err) => {
            // Keep chunk processing resilient: record failures per variant inside processOneAttachment.
            // If something unexpected bubbles up, log and continue.
            console.error('processOneAttachment unexpected error:', err?.message || err);
          })
          .finally(() => running.delete(p));
        running.add(p);

        if (running.size >= attachmentConcurrency) {
          await Promise.race(running);
        }
      }
      await Promise.all(running);
    };

    // Snapshot consistency: prevents "moving target" if new attachments are inserted while we paginate.
    if (snapshot) {
      const [rows] = await wordpressDb.query(
        'SELECT MAX(ID) AS maxId FROM wp_posts WHERE post_type = ?',
        ['attachment'],
      );
      const maxId = rows?.[0]?.maxId;
      if (maxId === null || maxId === undefined) {
        snapshotMaxId = null;
        return onChunk
          ? { totalChunks: 0, totalRows: 0, lastId: 0, snapshotMaxId: null }
          : [];
      }
      snapshotMaxId = Number(maxId);
    }

    while (true) {
      if (shouldStop) {
        const stop = await shouldStop();
        if (stop) break;
      }

      const rows = await fetchWpAttachmentsPage({ lastId, chunkSize, snapshotMaxId });
      if (!rows?.length) break;

      // Enforce `maxRows` without overshooting.
      let effectiveRows = rows;
      if (maxRows != null && totalRows + rows.length > maxRows) {
        effectiveRows = rows.slice(0, Math.max(0, maxRows - totalRows));
      }
      if (!effectiveRows?.length) break;

      totalChunks += 1;
      totalRows += effectiveRows.length;
      lastId = effectiveRows[effectiveRows.length - 1].ID;

      if (processVariants) {
        await processVariantsChunk(effectiveRows);
      } else if (onChunk) {
        await onChunk(effectiveRows, { chunkIndex: totalChunks - 1, lastId, totalRows });
      } else {
        accumulated.push(...effectiveRows);
    }

      if (processVariants && onChunk) {
        await onChunk(effectiveRows, { chunkIndex: totalChunks - 1, lastId, totalRows });
      }

      // Stop conditions
      if (maxChunks != null && totalChunks >= maxChunks) break;
      if (maxRows != null && totalRows >= maxRows) break;
      if (rows.length < chunkSize) break;
    }

    if (processVariants) {
      return { totalChunks, totalRows, lastId, snapshotMaxId, variantsDone, variantsFail };
    }

    if (onChunk) {
      return { totalChunks, totalRows, lastId, snapshotMaxId };
    }
    return accumulated;
  }
  

}

export default new ImageModel();
