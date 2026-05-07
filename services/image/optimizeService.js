import sharp from 'sharp';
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
} from '../../utils/optimizerHelper.js';
import { getOptimizedVariantFromS3, uploadToS3 } from './storageService.js';

export async function getOptimizedBuffer(imageUrl, size) {
  const key = typeof imageUrl === 'string' ? cacheKey(imageUrl, size) : null;
  if (key) {
    const cached = getCached(key);
    if (cached) return cached;
    const inFlight = getInFlight(key);
    if (inFlight) return inFlight;
  }

  const width = typeof size === 'number'
    ? size
    : (size && typeof size.width === 'number' ? size.width : null);

  const s3Buffer = await getOptimizedVariantFromS3({ imageUrl, width });
  if (s3Buffer) {
    const result = { buffer: s3Buffer, contentType: 'image/webp' };
    if (key) setCache(key, result);
    return result;
  }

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
          if (!buffer || buffer.length === 0) throw new Error('Fetched image is empty');
        } catch (err) {
          clearTimeout(timeoutId);
          if (err?.name === 'AbortError') throw new Error('Source image request timed out');
          throw err;
        }
      } else {
        throw new Error('imageUrl must be a valid URL or a Buffer');
      }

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

      if ((process.env.UPLOAD_DEST || '').toLocaleLowerCase() === 's3' && typeof imageUrl === 'string') {
        try {
          const u = new URL(imageUrl);
          const lastSegment = u.pathname.split('/').pop() || '';
          const originalName = lastSegment.replace(/\.[^/.]+$/, '').trim();
          if (!originalName) throw new Error('No filename in URL');
          const w = sizeOption?.width ?? (typeof size === 'number' ? size : 800);
          const s3FileName = `${originalName}-${w}.webp`;
          const s3Key = await uploadToS3(optimized, s3FileName);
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

