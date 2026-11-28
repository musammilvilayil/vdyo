import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { stat } from 'node:fs/promises';
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env, hasStorage } from '../config/env.js';

const client = hasStorage ? new S3Client({
  region: env.OBJECT_STORAGE_REGION,
  endpoint: env.OBJECT_STORAGE_ENDPOINT,
  forcePathStyle: true,
  credentials: { accessKeyId: env.OBJECT_STORAGE_ACCESS_KEY, secretAccessKey: env.OBJECT_STORAGE_SECRET_KEY }
}) : null;

export function assertStorageReady() {
  if (!client) throw Object.assign(new Error('Private object storage is not configured.'), { status: 503, code: 'STORAGE_NOT_CONFIGURED' });
}

export async function createUploadUrl({ projectId, fileName, mimeType, size }) {
  assertStorageReady();
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
  const key = 'projects/' + projectId + '/sources/' + randomUUID() + '-' + safeName;
  const command = new PutObjectCommand({ Bucket: env.OBJECT_STORAGE_BUCKET, Key: key, ContentType: mimeType, ContentLength: size });
  const url = await getSignedUrl(client, command, { expiresIn: 600 });
  return { key, url, expiresIn: 600 };
}

export async function verifyUploadedObject(key, expectedSize, expectedMimeType) {
  assertStorageReady();
  const head = await client.send(new HeadObjectCommand({ Bucket: env.OBJECT_STORAGE_BUCKET, Key: key }));
  if (Number(head.ContentLength) !== Number(expectedSize)) throw Object.assign(new Error('Uploaded file size did not match the upload request.'), { status: 400, code: 'UPLOAD_SIZE_MISMATCH' });
  if (expectedMimeType && head.ContentType && head.ContentType !== expectedMimeType) throw Object.assign(new Error('Uploaded content type did not match the upload request.'), { status: 400, code: 'UPLOAD_TYPE_MISMATCH' });
  return head;
}

export async function deleteObject(key) { assertStorageReady(); await client.send(new DeleteObjectCommand({ Bucket: env.OBJECT_STORAGE_BUCKET, Key: key })); }

export async function createDownloadUrl(key, expiresIn = 900) {
  assertStorageReady();
  return getSignedUrl(client, new GetObjectCommand({ Bucket: env.OBJECT_STORAGE_BUCKET, Key: key }), { expiresIn });
}

export async function downloadObjectToFile(key, destination, maxBytes = env.MAX_UPLOAD_BYTES) {
  assertStorageReady();
  const response = await client.send(new GetObjectCommand({ Bucket: env.OBJECT_STORAGE_BUCKET, Key: key }));
  if (!response.Body) throw new Error('Object storage returned an empty media object.');
  if (Number(response.ContentLength || 0) > maxBytes) throw Object.assign(new Error('Stored media exceeds the configured processing limit.'), { code: 'MEDIA_TOO_LARGE' });
  await pipeline(response.Body, createWriteStream(destination, { flags: 'wx' }));
  return Number(response.ContentLength || 0);
}

export async function uploadFile(key, filePath, contentType = 'video/mp4') {
  assertStorageReady();
  const file = await stat(filePath);
  await client.send(new PutObjectCommand({
    Bucket: env.OBJECT_STORAGE_BUCKET, Key: key, Body: createReadStream(filePath),
    ContentLength: file.size, ContentType: contentType
  }));
  return { size: file.size, key };
}
