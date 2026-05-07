import sharp from 'sharp';
import crypto from 'node:crypto';
import { uploadToS3, saveToPublicUploads } from './storageService.js';
import { insertImageStoreMetricsBatchAsync } from '../../models/clickhouseImageStoreModel.js';

function generateUInt64IdString() {
  const buf = crypto.randomBytes(8);
  const id = BigInt(`0x${buf.toString('hex')}`);
  return id.toString();
}

export async function uploadImage(fileBuffer, imageInfo) {
  const { extension, contentType, widths, originalFilename, path } = imageInfo;

  if (!Buffer.isBuffer(fileBuffer)) throw new Error('fileBuffer must be a Buffer');

  const normalizedWidths = Array.isArray(widths) ? widths.map(Number) : [Number(widths) || 800];
  const uploadDest = (process.env.UPLOAD_DEST).toLocaleLowerCase() || 'local';

  const variants = [];
  const originalBytes = fileBuffer.length;
  const uploadMetricsId = generateUInt64IdString();

  let originalImageFormat = '';
  let imageNameForMetrics = '';
  let compressedImageFormatForMetrics = '';
  const metricsRows = [];

  try {
    if (originalFilename) {
      const origName = originalFilename.toLowerCase();
      const origExt = origName.includes('.') ? origName.split('.').pop() : '';
      originalImageFormat = origExt ? origExt.toLowerCase() : '';
      imageNameForMetrics = origName;
      const filename = `${origName}`;

      if (uploadDest === 's3') {
        const s3Key = await uploadToS3(fileBuffer, filename, path);
        variants.push({
          width: 'original',
          s3Url: `https://${process.env.S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/${s3Key}`,
          contentType: origExt ? `image/${origExt.toLowerCase()}` : 'application/octet-stream',
        });
      } else {
        const localPath = await saveToPublicUploads(fileBuffer, filename);
        variants.push({
          width: 'original',
          localPath,
          contentType: origExt ? `image/${origExt.toLowerCase()}` : 'application/octet-stream',
        });
      }
    }

    const baseName = originalFilename ? originalFilename.replace(/\.[^/.]+$/, '') : '';
    const ext = (extension ? extension.toLowerCase() : 'webp');
    compressedImageFormatForMetrics = ext;

    for (const width of normalizedWidths) {
      let pipeline = sharp(fileBuffer, { sequentialRead: true }).resize(width);
      const imageConcat = width === 200 ? 'small' : width === 300 ? 'medium' : width === 1280 ? 'large' : `${width}`;

      if (ext === 'png') pipeline = pipeline.png({ compressionLevel: 6 });
      else if (ext === 'jpg' || ext === 'jpeg') pipeline = pipeline.jpeg({ quality: 85 });
      else if (ext === 'webp') pipeline = pipeline.webp({ quality: 85, effort: 0 });
      else if (ext === 'avif') pipeline = pipeline.avif({ quality: 85, effort: 0 });
      else throw new Error('Invalid extension');

      const optimized = await pipeline.toBuffer();
      const filename = `${baseName.toLowerCase()}-${imageConcat}.${ext}`;

      metricsRows.push({
        id: uploadMetricsId,
        imageName: filename || imageNameForMetrics || baseName?.toLowerCase() || 'unknown',
        originalImageFormat: originalImageFormat || ext,
        compressedImageFormat: compressedImageFormatForMetrics || ext,
        width: Number(width),
        originalBytes,
        compressedBytes: optimized.length,
      });

      if (uploadDest === 's3') {
        const s3Key = await uploadToS3(optimized, filename, path);
        variants.push({
          width,
          s3Url: `https://${process.env.S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/${s3Key}`,
          contentType,
        });
      } else {
        const localPath = await saveToPublicUploads(optimized, filename);
        variants.push({ width, localPath, contentType });
      }
    }

    if (metricsRows.length > 0) insertImageStoreMetricsBatchAsync(metricsRows);
    return { variants, contentType };
  } catch (err) {
    throw new Error(`Image upload processing failed: ${err.message}`);
  }
}

