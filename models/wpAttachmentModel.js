import wordpressDb from '../config/mysqlClient.js';

export async function fetchWpAttachmentsPage({ lastId, chunkSize, snapshotMaxId }) {
  let query = `SELECT ID, post_title,guid, post_mime_type FROM wp_posts
    WHERE post_type = ? AND ID > ?`;
  const params = ['attachment', lastId];

  if (snapshotMaxId != null) {
    query += ' AND ID <= ?';
    params.push(snapshotMaxId);
  }

  query += ' ORDER BY ID ASC LIMIT ?';
  params.push(chunkSize);

  const [rows] = await wordpressDb.query(query, params);
  return rows;
}

export async function fetchWpAttachmentsSnapshotMaxId() {
  const [rows] = await wordpressDb.query(
    'SELECT MAX(ID) AS maxId FROM wp_posts WHERE post_type = ?',
    ['attachment'],
  );
  const maxId = rows?.[0]?.maxId;
  if (maxId === null || maxId === undefined) return null;
  return Number(maxId);
}

