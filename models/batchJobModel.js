import clickhouseClient from '../config/clickhouseClient.js';

const CLICKHOUSE_DB = process.env.CLICKHOUSE_DATABASE || 'metrics';
const CLICKHOUSE_BATCH_JOBS_TABLE = 'image_batch_jobs';

function normalizeJobRow(row) {
  if (!row) return null;
  return {
    ...row,
    chunkSize: row.chunkSize == null ? null : Number(row.chunkSize),
    maxChunks: row.maxChunks == null ? null : Number(row.maxChunks),
    maxRows: row.maxRows == null ? null : Number(row.maxRows),
    snapshot: row.snapshot == null ? null : Number(row.snapshot),
    lastId: row.lastId == null ? null : Number(row.lastId),
    processedRows: row.processedRows == null ? null : Number(row.processedRows),
    variantsDone: row.variantsDone == null ? null : Number(row.variantsDone),
    variantsFail: row.variantsFail == null ? null : Number(row.variantsFail),
    // Selected as `latestVersion` to avoid alias collisions with `version` column used in argMax().
    latestVersion: row.latestVersion == null ? null : Number(row.latestVersion),
  };
}

class BatchJobModel {
  
  async getLatest(jobId) {
    const q = `
      SELECT
        jobId,
        argMax(status, version) AS status,
        argMax(error, version) AS error,
        argMax(chunkSize, version) AS chunkSize,
        argMax(maxChunks, version) AS maxChunks,
        argMax(maxRows, version) AS maxRows,
        argMax(snapshot, version) AS snapshot,
        argMax(lastId, version) AS lastId,
        argMax(processedRows, version) AS processedRows,
        argMax(variantsDone, version) AS variantsDone,
        argMax(variantsFail, version) AS variantsFail,
        argMax(startedAt, version) AS startedAt,
        argMax(finishedAt, version) AS finishedAt,
        argMax(updatedAt, version) AS updatedAt,
        max(version) AS latestVersion
      FROM ${CLICKHOUSE_DB}.${CLICKHOUSE_BATCH_JOBS_TABLE}
      WHERE jobId = {jobId:UUID}
      GROUP BY jobId
      LIMIT 1
    `;

    const result = await clickhouseClient.query({
      query: q,
      format: 'JSON',
      query_params: { jobId },
    });

    const rows = await result.json();
    return normalizeJobRow(rows?.data?.[0] || null);
  }

  async upsertUpdate({
    jobId,
    status,
    error = '',
    chunkSize,
    maxChunks,
    maxRows,
    snapshot,
    lastId = 0,
    processedRows = 0,
    variantsDone = 0,
    variantsFail = 0,
    startedAt,
    finishedAt = null,
  }) {
    const now = Date.now();
    // ClickHouse `DateTime` columns accept Unix timestamps (seconds) reliably in JSONEachRow.
    // This avoids any parsing issues around ISO strings / milliseconds / timezone suffixes.
    const nowSec = Math.floor(now / 1000);
    const startedAtSec = startedAt ? Math.floor(new Date(startedAt).getTime() / 1000) : nowSec;
    const finishedAtSec = finishedAt ? Math.floor(new Date(finishedAt).getTime() / 1000) : null;

    await clickhouseClient.insert({
      table: `${CLICKHOUSE_DB}.${CLICKHOUSE_BATCH_JOBS_TABLE}`,
      values: [
        {
          jobId,
          status,
          error: String(error || ''),
          chunkSize: Number(chunkSize),
          maxChunks: maxChunks == null ? null : Number(maxChunks),
          maxRows: maxRows == null ? null : Number(maxRows),
          snapshot: snapshot ? 1 : 0,
          lastId: Number(lastId || 0),
          processedRows: Number(processedRows || 0),
          variantsDone: Number(variantsDone || 0),
          variantsFail: Number(variantsFail || 0),
          startedAt: startedAtSec,
          finishedAt: finishedAtSec,
          updatedAt: nowSec,
          version: now,
        },
      ],
      format: 'JSONEachRow',
    });
  }

  async requestCancel(jobId) {
    const latest = await this.getLatest(jobId);
    if (!latest) return { ok: false, reason: 'not_found' };

    const current = String(latest.status || '');
    if (current === 'completed' || current === 'failed' || current === 'cancelled') {
      return { ok: false, reason: 'already_finished', status: current };
    }

    await this.upsertUpdate({
      jobId,
      status: 'cancel_requested',
      error: '',
      chunkSize: latest.chunkSize ?? 1000,
      maxChunks: latest.maxChunks ?? null,
      maxRows: latest.maxRows ?? null,
      snapshot: Number(latest.snapshot) === 1,
      lastId: latest.lastId ?? 0,
      processedRows: latest.processedRows ?? 0,
      variantsDone: latest.variantsDone ?? 0,
      variantsFail: latest.variantsFail ?? 0,
      startedAt: latest.startedAt || new Date().toISOString(),
      finishedAt: null,
    });

    return { ok: true };
  }

  async isCancelRequested(jobId) {
    const latest = await this.getLatest(jobId);
    return latest?.status === 'cancel_requested';
  }
}

export default new BatchJobModel();

