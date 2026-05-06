import imageModel from '../../models/imageModel.js';
import batchJobModel from '../../models/batchJobModel.js';

export async function runBatchWorker({
  jobId,
  targetFormat,
  widths,
  chunkSize,
  maxChunks,
  maxRows,
  snapshot,
  attachmentConcurrency,
  fallback,
}) {
  const summary = await imageModel.getImageUrlsFromWp({
    processVariants: true,
    jobId,
    widths,
    targetFormat,
    chunkSize,
    maxChunks,
    maxRows,
    snapshot,
    attachmentConcurrency,
    startAfterId: fallback.initialLastId,
    shouldStop: () => batchJobModel.isCancelRequested(jobId),
    onChunk: async (_rows, meta) => {
      const inc = Array.isArray(_rows) ? _rows.length : 0;
      const nextLastId = meta?.lastId != null ? Number(meta.lastId) : 0;

      const latest = await batchJobModel.getLatest(jobId).catch(() => null);
      if (latest?.status === 'cancel_requested') {
        const processedRowsAtCancel = Number(latest?.processedRows ?? fallback.initialProcessedRows ?? 0) + inc;
        await batchJobModel.upsertUpdate({
          jobId,
          status: 'cancelled',
          error: '',
          chunkSize,
          maxChunks,
          maxRows,
          snapshot,
          lastId: nextLastId || latest?.lastId || fallback.initialLastId || 0,
          processedRows: processedRowsAtCancel,
          variantsDone: latest?.variantsDone ?? fallback.initialDone ?? 0,
          variantsFail: latest?.variantsFail ?? fallback.initialFail ?? 0,
          startedAt: latest?.startedAt || fallback.initialStartedAt,
          finishedAt: new Date().toISOString(),
        });
        throw new Error('Batch job cancelled');
      }

      const processedRows = Number(latest?.processedRows ?? fallback.initialProcessedRows ?? 0) + inc;
      await batchJobModel.upsertUpdate({
        jobId,
        status: 'running',
        error: '',
        chunkSize,
        maxChunks,
        maxRows,
        snapshot,
        lastId: nextLastId,
        processedRows,
        variantsDone: latest?.variantsDone ?? fallback.initialDone ?? 0,
        variantsFail: latest?.variantsFail ?? fallback.initialFail ?? 0,
        startedAt: latest?.startedAt || fallback.initialStartedAt,
        finishedAt: null,
      });
    },
  });

  await batchJobModel.upsertUpdate({
    jobId,
    status: 'completed',
    error: '',
    chunkSize,
    maxChunks,
    maxRows,
    snapshot,
    lastId: summary?.lastId ?? fallback.initialLastId ?? 0,
    processedRows: (await batchJobModel.getLatest(jobId).catch(() => null))?.processedRows
      ?? (fallback.initialProcessedRows + (summary?.totalRows ?? 0)),
    variantsDone: fallback.initialDone + (summary?.variantsDone ?? 0),
    variantsFail: fallback.initialFail + (summary?.variantsFail ?? 0),
    startedAt: fallback.initialStartedAt,
    finishedAt: new Date().toISOString(),
  });

  console.log(`Batch job ${jobId} completed`, summary);
}

