import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { config } from '../config.js';

const s3cfg = config.storage.s3;

// No static credentials anywhere. The default provider chain picks up IRSA,
// EC2 instance role, SSO, or env vars depending on where this runs.
const client = new S3Client({
  region: s3cfg.region,
  endpoint: s3cfg.endpoint,
  forcePathStyle: s3cfg.forcePathStyle,
});

function encryption() {
  if (!s3cfg.sse) return {};
  return {
    ServerSideEncryption: s3cfg.sse,
    ...(s3cfg.kmsKeyId ? { SSEKMSKeyId: s3cfg.kmsKeyId } : {}),
  };
}

export const s3Storage = {
  name: 's3',
  location: `s3://${s3cfg.bucket}/${config.storage.prefix}`,

  async putFile(key, filePath, { contentType = 'application/octet-stream', metadata = {} } = {}) {
    const upload = new Upload({
      client,
      params: {
        Bucket: s3cfg.bucket,
        Key: key,
        Body: createReadStream(filePath),
        ContentType: contentType,
        Metadata: metadata,
        ...encryption(),
      },
      queueSize: 4,
      partSize: 16 * 1024 * 1024,
    });
    await upload.done();
    return key;
  },

  async putJson(key, obj) {
    await client.send(
      new PutObjectCommand({
        Bucket: s3cfg.bucket,
        Key: key,
        Body: JSON.stringify(obj, null, 2),
        ContentType: 'application/json',
        CacheControl: 'no-cache', // the pointer must never be served stale
        ...encryption(),
      }),
    );
    return key;
  },

  async getJson(key) {
    try {
      const res = await client.send(new GetObjectCommand({ Bucket: s3cfg.bucket, Key: key }));
      return JSON.parse(await res.Body.transformToString());
    } catch (err) {
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  },

  async getFile(key, destPath) {
    const res = await client.send(new GetObjectCommand({ Bucket: s3cfg.bucket, Key: key }));
    await pipeline(res.Body, createWriteStream(destPath));
    return destPath;
  },

  async head(key) {
    try {
      const res = await client.send(new HeadObjectCommand({ Bucket: s3cfg.bucket, Key: key }));
      return { size: res.ContentLength, etag: res.ETag, lastModified: res.LastModified };
    } catch (err) {
      if (err.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  },

  async list(prefix) {
    const out = [];
    let token;
    do {
      const res = await client.send(
        new ListObjectsV2Command({ Bucket: s3cfg.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const o of res.Contents || []) {
        out.push({ key: o.Key, size: o.Size, lastModified: o.LastModified });
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return out;
  },

  async deleteMany(keys) {
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      await client.send(
        new DeleteObjectsCommand({
          Bucket: s3cfg.bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
        }),
      );
    }
  },
};
