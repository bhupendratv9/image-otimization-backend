import fs from 'node:fs/promises';
import { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';

export async function saveToPublicUploads(buffer, filename) {
  await fs.mkdir('public/uploads/png', { recursive: true });
  const localPath = `public/uploads/png/${filename}`;
  await fs.writeFile(localPath, buffer);
  return localPath;
}

export async function uploadToS3(buffer, filename, path = '') {
  const s3 = new S3Client({
    region: process.env.AWS_REGION,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
  });
  const s3Key = `${process.env.S3_UPLOADS_FOLDER}${path}/${filename}`;
  const command = new PutObjectCommand({
    Bucket: process.env.S3_BUCKET_NAME,
    Key: s3Key,
    Body: buffer,
    ContentType: process.env.CONTENT_TYPE,
  });
  await s3.send(command);
  return s3Key;
}

export async function doesVariantExist({ isS3, s3ClientForHead, s3Key, localPath }) {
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
      if (code === 403) return true;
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
}

export async function getOptimizedVariantFromS3({ imageUrl, width }) {
  if (typeof imageUrl !== 'string' || !width) return null;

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

  const s3 = new S3Client();
  try {
    await s3.send(new HeadObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET,
      Key: s3Key,
    }));

    const s3Obj = await s3.send(new GetObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET,
      Key: s3Key,
    }));
    if (!s3Obj?.Body) return null;

    const chunks = [];
    for await (const chunk of s3Obj.Body) chunks.push(chunk);
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

