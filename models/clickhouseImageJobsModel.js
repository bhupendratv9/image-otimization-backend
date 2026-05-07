import clickhouseClient from '../config/clickhouseClient.js';
import { formatLocalDateTime } from '../utils/commonHelper.js';

const CLICKHOUSE_DB = process.env.CLICKHOUSE_DATABASE || 'metrics';
const CLICKHOUSE_IMAGE_JOBS_TABLE = 'image_jobs_v3';

function truncateError(msg, maxLen = 2000) {
  if (!msg) return '';
  const s = String(msg);
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

export async function insertJobStatus({
  jobId,
  attachmentId,
  width,
  targetFormat,
  status,
  attempt,
  error,
}) {
  const now = Date.now();
  const when = formatLocalDateTime(new Date(now));

  await clickhouseClient.insert({
    table: `${CLICKHOUSE_DB}.${CLICKHOUSE_IMAGE_JOBS_TABLE}`,
    values: [
      {
        jobId,
        attachmentId: Number(attachmentId),
        width: Number(width),
        targetFormat,
        status,
        attempt: Number(attempt || 0),
        error: truncateError(error || '', 2000),
        updatedAt: when,
        version: now,
      },
    ],
    format: 'JSONEachRow',
  });
}

export async function fetchLatestStatuses({ jobId, attachmentIds, widths }) {
  if (!Array.isArray(attachmentIds) || attachmentIds.length === 0) return new Map();
  const attachmentIdsSql = attachmentIds.map(Number).join(',');
  const widthsSql = (Array.isArray(widths) ? widths : []).map(Number).join(',');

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
}

