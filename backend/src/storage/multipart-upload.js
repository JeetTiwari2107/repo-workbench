import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand, UploadPartCommand,
} from '@aws-sdk/client-s3';

export const multipartPartBytes = 8 * 1024 * 1024;
const maxParts = 10_000;
const transientCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
  'SlowDown', 'RequestTimeout', 'RequestTimeoutException', 'TimeoutError', 'Throttling', 'ThrottlingException',
]);

function transferError(message, status, details) {
  return Object.assign(new Error(message), { status, ...(details ? { details } : {}) });
}

function interrupted(error) {
  const status = error?.$metadata?.httpStatusCode;
  return [408, 429, 500, 502, 503, 504].includes(status)
    || [error?.name, error?.code, error?.cause?.code].some(code => transientCodes.has(code));
}

function assertActive(signal) {
  if (signal?.aborted) throw transferError('The multipart upload was cancelled.', 409);
}

function noSuchUpload(error) {
  return error?.name === 'NoSuchUpload' || error?.Code === 'NoSuchUpload';
}

export async function abortMultipart({ state, stagingKey, bucket, send, checkpoint }) {
  if (state.uploadId) {
    state.pendingCleanup = true;
    try {
      await send(new AbortMultipartUploadCommand({
        Bucket: bucket, Key: stagingKey, UploadId: state.uploadId,
      }));
    } catch (error) {
      if (!noSuchUpload(error)) {
        throw transferError('S3 could not confirm multipart cleanup.', 502, { cleanupPending: true });
      }
    }
  }
  delete state.uploadId;
  delete state.parts;
  delete state.pendingCleanup;
  await checkpoint?.(state);
}

async function readPart(file, buffer, offset, length) {
  for (let bytes = 0; bytes < length;) {
    const { bytesRead } = await file.read(buffer, bytes, length - bytes, offset + bytes);
    if (!bytesRead) throw transferError('A selected file changed during backup. Create a new backup preview.', 409);
    bytes += bytesRead;
  }
  return buffer.subarray(0, length);
}

async function putPart(send, params, signal) {
  for (let attempt = 0; attempt < 2; attempt++) {
    assertActive(signal);
    try {
      return await send(new UploadPartCommand(params), { signal });
    } catch (error) {
      assertActive(signal);
      if (!interrupted(error) || noSuchUpload(error)) throw error;
      if (attempt === 1) {
        throw transferError('The upload was interrupted. Retry this backup to resume the acknowledged parts.', 503, { resumable: true });
      }
    }
  }
}

function validatePart(record, partNumber, checksum) {
  if (record.PartNumber !== partNumber || !record.ETag || record.ChecksumSHA256 !== checksum) {
    throw transferError('The selected file no longer matches the saved parts. Create a new backup preview.', 409);
  }
}

export async function uploadMultipart({ item, state, stagingKey, bucket, send, validate, onProgress, signal, checkpoint, partBytes = multipartPartBytes }) {
  if (!Number.isSafeInteger(partBytes) || partBytes < multipartPartBytes || partBytes > 32 * 1024 * 1024) {
    throw transferError('Invalid multipart part size.', 400);
  }
  const partCount = Math.ceil(item.size / partBytes);
  if (!Number.isSafeInteger(item.size) || item.size < 1 || partCount > maxParts || !/^[a-f0-9]{64}$/.test(item.sha256)) {
    throw transferError('The backup preview has invalid multipart file metadata.', 400);
  }
  const cleanup = () => abortMultipart({ state, stagingKey, bucket, send, checkpoint });
  let file;
  try {
    assertActive(signal);
    if (state.pendingCleanup) await cleanup();
    await validate();
    file = await open(item.absolutePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const initial = await file.stat();
    if (!initial.isFile() || initial.size !== item.size) {
      throw transferError('A selected file changed after preview. Create a new backup preview.', 409);
    }

    if (!state.uploadId) {
      const started = await send(new CreateMultipartUploadCommand({
        Bucket: bucket, Key: stagingKey, ContentType: 'application/octet-stream',
        ChecksumAlgorithm: 'SHA256', Metadata: { sha256: item.sha256 },
      }), { signal });
      if (typeof started?.UploadId !== 'string' || !started.UploadId) {
        throw transferError('S3 did not return an upload identifier. Create a new backup preview.', 502, { cleanupPending: true });
      }
      state.uploadId = started.UploadId;
      state.parts = [];
      await checkpoint?.(state);
    }
    if (!Array.isArray(state.parts) || state.parts.length > partCount) {
      throw transferError('The saved multipart progress is invalid. Create a new backup preview.', 409);
    }

    const acknowledgedParts = state.parts.length;
    if (acknowledgedParts) onProgress?.(Math.min(item.size, acknowledgedParts * partBytes), item.size);
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(partBytes, item.size));
    for (let partNumber = 1, offset = 0; partNumber <= partCount; partNumber++) {
      assertActive(signal);
      const length = Math.min(partBytes, item.size - offset);
      const body = await readPart(file, buffer, offset, length);
      hash.update(body);
      const checksum = createHash('sha256').update(body).digest('base64');
      const acknowledged = state.parts[partNumber - 1];
      if (acknowledged) {
        validatePart(acknowledged, partNumber, checksum);
      } else {
        const response = await putPart(send, {
          Bucket: bucket, Key: stagingKey, UploadId: state.uploadId, PartNumber: partNumber,
          Body: body, ContentLength: length, ChecksumSHA256: checksum,
        }, signal);
        if (typeof response?.ETag !== 'string' || !response.ETag
          || (response.ChecksumSHA256 !== undefined && response.ChecksumSHA256 !== checksum)) {
          throw transferError('S3 did not acknowledge an intact upload part.', 502);
        }
        state.parts.push({ PartNumber: partNumber, ETag: response.ETag, ChecksumSHA256: checksum });
        await checkpoint?.(state);
      }
      offset += length;
      if (partNumber > acknowledgedParts) onProgress?.(offset, item.size);
    }

    assertActive(signal);
    const final = await file.stat();
    if (hash.digest('hex') !== item.sha256 || final.size !== item.size || final.mtimeMs !== initial.mtimeMs
      || state.parts.length !== partCount) {
      throw transferError('A selected file changed during backup. Create a new backup preview.', 409);
    }
    await validate();
    assertActive(signal);
    // Once completion was attempted, a lost response no longer permits reuse of this upload ID.
    state.pendingCleanup = true;
    await checkpoint?.(state);
    const completed = await send(new CompleteMultipartUploadCommand({
      Bucket: bucket, Key: stagingKey, UploadId: state.uploadId,
      MultipartUpload: { Parts: state.parts.map(part => ({ ...part })) },
    }), { signal });
    if (typeof completed?.ETag !== 'string' || !completed.ETag) {
      throw transferError('S3 could not confirm multipart completion.', 502);
    }
    delete state.uploadId;
    delete state.parts;
    delete state.pendingCleanup;
    await checkpoint?.(state);
  } catch (error) {
    if (error.details?.resumable && state.uploadId && !state.pendingCleanup && !signal?.aborted) throw error;
    let cleanupError;
    try { await cleanup(); } catch (failure) { cleanupError = failure; }
    const failure = signal?.aborted ? transferError('The multipart upload was cancelled.', 409)
      : Number.isInteger(error?.status) ? error
        : noSuchUpload(error) ? transferError('S3 no longer has this upload. Create a new backup preview.', 409)
          : transferError('The multipart upload failed. Check the bucket, endpoint, and credential profile.', 502);
    if (cleanupError) failure.details = { ...failure.details, cleanupPending: true };
    throw failure;
  } finally {
    await file?.close();
  }
}
