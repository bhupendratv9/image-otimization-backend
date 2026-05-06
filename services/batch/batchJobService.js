import batchJobModel from '../../models/batchJobModel.js';

export async function initOrResumeBatchJob({ jobId, chunkSize, maxChunks, maxRows, snapshot }) {
  const startedAt = new Date().toISOString();
  const existing = await batchJobModel.getLatest(jobId).catch(() => null);

  const initialStartedAt = existing?.startedAt || startedAt;
  const initialLastId = existing?.lastId && existing.lastId > 0 ? Number(existing.lastId) : 0;
  const initialProcessedRows = existing?.processedRows && existing.processedRows > 0 ? Number(existing.processedRows) : 0;
  const initialDone = existing?.variantsDone && existing.variantsDone > 0 ? Number(existing.variantsDone) : 0;
  const initialFail = existing?.variantsFail && existing.variantsFail > 0 ? Number(existing.variantsFail) : 0;

  await batchJobModel.upsertUpdate({
    jobId,
    status: 'running',
    error: '',
    chunkSize,
    maxChunks,
    maxRows,
    snapshot,
    lastId: initialLastId,
    processedRows: initialProcessedRows,
    variantsDone: initialDone,
    variantsFail: initialFail,
    startedAt: initialStartedAt,
    finishedAt: null,
  });

  return {
    startedAt,
    existing,
    initialStartedAt,
    initialLastId,
    initialProcessedRows,
    initialDone,
    initialFail,
  };
}

export async function markJobCancelled({
  jobId,
  chunkSize,
  maxChunks,
  maxRows,
  snapshot,
  latest,
  fallback,
}) {
  await batchJobModel.upsertUpdate({
    jobId,
    status: 'cancelled',
    error: '',
    chunkSize,
    maxChunks,
    maxRows,
    snapshot,
    lastId: latest?.lastId ?? fallback.initialLastId ?? 0,
    processedRows: latest?.processedRows ?? fallback.initialProcessedRows ?? 0,
    variantsDone: latest?.variantsDone ?? fallback.initialDone ?? 0,
    variantsFail: latest?.variantsFail ?? fallback.initialFail ?? 0,
    startedAt: latest?.startedAt || fallback.initialStartedAt,
    finishedAt: new Date().toISOString(),
  });
}

