import sharp from 'sharp';
import { S3Client } from '@aws-sdk/client-s3';

import { fetchAgent, FETCH_TIMEOUT_MS } from '../../utils/optimizerHelper.js';
import { insertJobStatus, fetchLatestStatuses } from '../../models/clickhouseImageJobsModel.js';
import { fetchWpAttachmentsPage, fetchWpAttachmentsSnapshotMaxId } from '../../models/wpAttachmentModel.js';
import { doesVariantExist, uploadToS3, saveToPublicUploads } from './storageService.js';

function normalizeFormat(fmt) {
  const f = String(fmt || '').trim().toLowerCase();
  if (f === 'jpg') return 'jpeg';
  return f;
}

function resolveSourceFormatFromWpRow(row) {
  const mime = String(row?.post_mime_type || '').toLowerCase();
  if (mime.includes('image/png')) return 'png';
  if (mime.includes('image/jpeg') || mime.includes('image/jpg')) return 'jpeg';
  if (mime.includes('image/webp')) return 'webp';
  if (mime.includes('image/avif')) return 'avif';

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
    // ignore
  }
  return 'webp';
}

function buildOutputNamesFromGuid({ guid, width, outputFormat, isS3 }) {
  let baseName = 'image';
  let pathForUpload = '';
  try {
    const urlObj = new URL(guid);
    const pathname = urlObj.pathname;
    const parts = pathname.split('/').filter(Boolean);
    const filenamePart = parts.pop() || '';
    pathForUpload = parts.join('/');
    baseName = filenamePart.replace(/\.[^/.]+$/, '').trim() || baseName;
  } catch {
    const s = String(guid || '').split('/').pop() || '';
    baseName = s.replace(/\.[^/.]+$/, '').trim() || baseName;
  }

  const widthLabelByWidth = { 200: 'small', 300: 'medium', 1280: 'large' };
  const imageConcat = widthLabelByWidth[width] ?? String(width);

  const ext = normalizeFormat(outputFormat);
  const filename = `${baseName.toLowerCase()}-${imageConcat}.${ext}`;
  const s3Key = isS3 ? `${process.env.S3_UPLOADS_FOLDER}${pathForUpload}/${filename}` : null;
  const localPath = !isS3 ? `public/uploads/png/${filename}` : null;
  return { filename, s3Key, localPath, pathForUpload };
}

async function fetchSourceBuffer(imageUrl) {
  if (typeof imageUrl !== 'string' || !(imageUrl.startsWith('http://') || imageUrl.startsWith('https://'))) {
    throw new Error('imageUrl must be http/https for batch processing');
  }
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(imageUrl, {
      signal: controller.signal,
      dispatcher: fetchAgent,
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'image/*,*/*' },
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
    if (err?.name === 'AbortError') throw new Error('Source image request timed out');
    throw err;
  }
}

async function encodeResize({ buffer, width, outputFormat }) {
  const fmt = normalizeFormat(outputFormat);
  let pipeline = sharp(buffer, { sequentialRead: true }).resize(width);
  if (fmt === 'png') pipeline = pipeline.png({ compressionLevel: 6 });
  else if (fmt === 'jpeg') pipeline = pipeline.jpeg({ quality: 85 });
  else if (fmt === 'webp') pipeline = pipeline.webp({ quality: 85, effort: 0 });
  else if (fmt === 'avif') pipeline = pipeline.avif({ quality: 85, effort: 0 });
  else throw new Error(`Unsupported targetFormat: ${fmt}`);
  return pipeline.toBuffer();
}

export async function getImageUrlsFromWp(options = {}) {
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

  const processVariantsChunk = async (effectiveRows) => {
    const attachmentIds = effectiveRows.map((r) => r.ID);
    const latestStatusMap = await fetchLatestStatuses({ jobId, attachmentIds, widths });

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

      const variantWork = [];
      for (const width of widths) {
        const key = `${attachmentId}:${width}`;
        const latest = latestStatusMap.get(key);
        if (latest?.status === 'done') continue;

        const output = buildOutputNamesFromGuid({ guid, width, outputFormat: outputFormatForAttachment, isS3 });
        const exists = await doesVariantExist({ isS3, s3ClientForHead, s3Key: output.s3Key, localPath: output.localPath });
        if (exists) {
          await insertJobStatus({
            jobId,
            attachmentId,
            width,
            targetFormat: normalizeFormat(outputFormatForAttachment || targetFormatFixed || 'webp'),
            status: 'done',
            attempt: (latest?.attempt ?? 0),
            error: '',
          });
          variantsDone += 1;
          latestStatusMap.set(key, { status: 'done', attempt: latest?.attempt ?? 0 });
          continue;
        }

        variantWork.push({
          width,
          attempt: (latest?.attempt ?? 0) + 1,
          output,
          outputFormatForAttachment,
        });
      }

      if (!variantWork.length) return;

      let sourceBuffer = null;
      try {
        sourceBuffer = await fetchSourceBuffer(guid);
      } catch (err) {
        for (const w of variantWork) {
          await insertJobStatus({
            jobId,
            attachmentId,
            width: w.width,
            targetFormat: normalizeFormat(w.outputFormatForAttachment || targetFormatFixed || 'webp'),
            status: 'fail',
            attempt: w.attempt,
            error: err?.message || String(err),
          });
          variantsFail += 1;
        }
        return;
      }

      for (const w of variantWork) {
        try {
          await insertJobStatus({
            jobId,
            attachmentId,
            width: w.width,
            targetFormat: normalizeFormat(w.outputFormatForAttachment || targetFormatFixed || 'webp'),
            status: 'processing',
            attempt: w.attempt,
            error: '',
          });

          const optimizedBuffer = await encodeResize({ buffer: sourceBuffer, width: w.width, outputFormat: w.outputFormatForAttachment });
          if (isS3) await uploadToS3(optimizedBuffer, w.output.filename, w.output.pathForUpload);
          else await saveToPublicUploads(optimizedBuffer, w.output.filename);

          await insertJobStatus({
            jobId,
            attachmentId,
            width: w.width,
            targetFormat: normalizeFormat(w.outputFormatForAttachment || targetFormatFixed || 'webp'),
            status: 'done',
            attempt: w.attempt,
            error: '',
          });
          variantsDone += 1;
        } catch (err) {
          await insertJobStatus({
            jobId,
            attachmentId,
            width: w.width,
            targetFormat: normalizeFormat(w.outputFormatForAttachment || targetFormatFixed || 'webp'),
            status: 'fail',
            attempt: w.attempt,
            error: err?.message || String(err),
          });
          variantsFail += 1;
        }
      }
    };

    const running = new Set();
    for (const row of effectiveRows) {
      const p = processOneAttachment(row)
        .catch((err) => console.error('processOneAttachment unexpected error:', err?.message || err))
        .finally(() => running.delete(p));
      running.add(p);
      if (running.size >= attachmentConcurrency) await Promise.race(running);
    }
    await Promise.all(running);
  };

  if (snapshot) {
    const maxId = await fetchWpAttachmentsSnapshotMaxId();
    if (maxId === null) {
      snapshotMaxId = null;
      return onChunk ? { totalChunks: 0, totalRows: 0, lastId: 0, snapshotMaxId: null } : [];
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

    let effectiveRows = rows;
    if (maxRows != null && totalRows + rows.length > maxRows) {
      effectiveRows = rows.slice(0, Math.max(0, maxRows - totalRows));
    }
    if (!effectiveRows?.length) break;

    totalChunks += 1;
    totalRows += effectiveRows.length;
    lastId = effectiveRows[effectiveRows.length - 1].ID;

    if (processVariants) await processVariantsChunk(effectiveRows);
    else if (onChunk) await onChunk(effectiveRows, { chunkIndex: totalChunks - 1, lastId, totalRows });
    else accumulated.push(...effectiveRows);

    if (processVariants && onChunk) {
      await onChunk(effectiveRows, { chunkIndex: totalChunks - 1, lastId, totalRows });
    }

    if (maxChunks != null && totalChunks >= maxChunks) break;
    if (maxRows != null && totalRows >= maxRows) break;
    if (rows.length < chunkSize) break;
  }

  if (processVariants) return { totalChunks, totalRows, lastId, snapshotMaxId, variantsDone, variantsFail };
  if (onChunk) return { totalChunks, totalRows, lastId, snapshotMaxId };
  return accumulated;
}

