import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CopyObjectCommand, CreateMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand, PutObjectCommand, UploadPartCommand } from '@aws-sdk/client-s3';
import { createBackupService } from '../src/storage/backup-service.js';
import { createGitFixture, createTempDirectory } from './helpers/git-fixture.js';

const MiB = 1024 * 1024;
const bucket = 'fixture-bucket';
const names = ['large.bin', 'secondary.bin'];
const sizes = new Map([[names[0], 256 * MiB], [names[1], 32 * MiB]]);

async function removeFile(file) {
  try {
    await unlink(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// This fake consumes the actual streams into temp files. No SDK client or endpoint is used.
class DiskS3 {
  #nextFile = 0;
  objects = new Map();
  failUpload = false;
  interruptedParts = 0;
  parts = new Map();
  sentParts = [];
  largestPartBytes = 0;
  corruptKey = null;
  failedUploadBytes = 0;
  largestPutChunk = 0;

  constructor(root) {
    this.root = root;
  }

  newFile() {
    return path.join(this.root, String(this.#nextFile++));
  }

  async send(command, { abortSignal } = {}) {
    const input = command.input;
    assert.equal(input.Bucket, bucket);
    const previous = this.objects.get(input.Key);

    if (command instanceof CreateMultipartUploadCommand) {
      assert.equal(input.ChecksumAlgorithm, 'SHA256');
      const uploadId = this.newFile();
      this.parts.set(uploadId, { key: input.Key, files: new Map() });
      return { UploadId: uploadId };
    }

    if (command instanceof UploadPartCommand) {
      const upload = this.parts.get(input.UploadId);
      assert.equal(upload?.key, input.Key);
      this.sentParts.push(input.PartNumber);
      this.largestPartBytes = Math.max(this.largestPartBytes, input.Body.length);
      if (input.PartNumber === 2 && this.interruptedParts > 0) {
        this.interruptedParts--;
        throw Object.assign(new Error('simulated S3 unavailable'), { $metadata: { httpStatusCode: 503 } });
      }
      assert.equal(input.ContentLength, input.Body.length);
      const checksum = createHash('sha256').update(input.Body).digest('base64');
      assert.equal(input.ChecksumSHA256, checksum);
      const file = this.newFile();
      await writeFile(file, input.Body, { flag: 'wx', signal: abortSignal });
      const old = upload.files.get(input.PartNumber);
      if (old) await removeFile(old.file);
      const etag = '"' + checksum + '"';
      upload.files.set(input.PartNumber, { file, etag, checksum });
      return { ETag: etag, ChecksumSHA256: checksum };
    }

    if (command instanceof CompleteMultipartUploadCommand) {
      const upload = this.parts.get(input.UploadId);
      assert.equal(upload?.key, input.Key);
      const parts = input.MultipartUpload.Parts;
      assert.equal(parts.length, upload.files.size);
      let bytes = 0;
      const hash = createHash('sha256');
      async function* chunks() {
        for (const [index, part] of parts.entries()) {
          assert.equal(part.PartNumber, index + 1);
          const saved = upload.files.get(part.PartNumber);
          assert.equal(part.ETag, saved.etag);
          assert.equal(part.ChecksumSHA256, saved.checksum);
          for await (const chunk of createReadStream(saved.file)) {
            hash.update(chunk);
            bytes += chunk.length;
            yield chunk;
          }
        }
      }
      const file = this.newFile();
      await pipeline(Readable.from(chunks()), createWriteStream(file, { flags: 'wx' }), { signal: abortSignal });
      for (const part of upload.files.values()) await removeFile(part.file);
      this.parts.delete(input.UploadId);
      const etag = '"' + hash.digest('hex') + '"';
      this.objects.set(input.Key, { file, bytes, etag });
      return { ETag: etag };
    }

    if (command instanceof AbortMultipartUploadCommand) {
      const upload = this.parts.get(input.UploadId);
      for (const part of upload?.files.values() ?? []) await removeFile(part.file);
      this.parts.delete(input.UploadId);
      return {};
    }

    if (command instanceof PutObjectCommand) {
      if ((input.IfMatch && previous?.etag !== input.IfMatch) || (input.IfNoneMatch === '*' && previous)) {
        throw Object.assign(new Error('simulated precondition failure'), { $metadata: { httpStatusCode: 412 } });
      }
      const file = this.newFile();
      const body = Buffer.isBuffer(input.Body) ? Readable.from([input.Body]) : input.Body;
      const hash = createHash('sha256');
      let bytes = 0;
      const breakTransfer = this.failUpload && input.Key.includes('/staging/');
      if (breakTransfer) this.failUpload = false;
      const monitor = new Transform({
        transform: (chunk, _encoding, done) => {
          bytes += chunk.length;
          this.largestPutChunk = Math.max(this.largestPutChunk, chunk.length);
          if (breakTransfer && bytes >= 8 * MiB) {
            this.failedUploadBytes = bytes;
            done(new Error('synthetic interrupted upload'));
            return;
          }
          hash.update(chunk);
          done(null, chunk);
        },
      });
      try {
        await pipeline(body, monitor, createWriteStream(file, { flags: 'wx' }), { signal: abortSignal });
        assert.equal(bytes, input.ContentLength);
      } catch (error) {
        await removeFile(file);
        throw error;
      }
      this.objects.set(input.Key, { file, bytes, etag: '"' + hash.digest('hex') + '"' });
      if (previous) await removeFile(previous.file);
      return {};
    }

    if (command instanceof GetObjectCommand) {
      if (!previous) throw Object.assign(new Error('synthetic missing object'), { name: 'NoSuchKey' });
      const stream = createReadStream(previous.file);
      const body = input.Key === this.corruptKey ? Readable.from(corruptBytes(stream)) : stream;
      return { Body: body, ContentLength: previous.bytes, ETag: previous.etag };
    }

    if (command instanceof CopyObjectCommand) {
      const [sourceBucket, ...parts] = input.CopySource.split('/');
      assert.equal(sourceBucket, bucket);
      const source = this.objects.get(parts.map(decodeURIComponent).join('/'));
      assert.ok(source, 'copy source must have completed');
      const file = this.newFile();
      await copyFile(source.file, file);
      this.objects.set(input.Key, { ...source, file });
      if (previous) await removeFile(previous.file);
      return {};
    }

    if (command instanceof DeleteObjectCommand) {
      if (previous) await removeFile(previous.file);
      this.objects.delete(input.Key);
      return {};
    }

    throw new Error('unexpected command in disk-backed fake');
  }
}

async function* corruptBytes(source) {
  let changed = false;
  for await (const chunk of source) {
    if (changed) {
      yield chunk;
      continue;
    }
    const corrupt = Buffer.from(chunk);
    corrupt[0] ^= 1;
    changed = true;
    yield corrupt;
  }
}

async function makeFixture(file, bytes, fill) {
  const block = Buffer.alloc(MiB / 4, fill);
  async function* chunks() {
    for (let left = bytes; left > 0; left -= block.length) {
      yield block.subarray(0, Math.min(left, block.length));
    }
  }
  await pipeline(Readable.from(chunks()), createWriteStream(file, { flags: 'wx' }));
}

async function checksum(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function assertNoRestoreTemps(root) {
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.localgit-restore-')), []);
}

test('large-file disk-backed backup and restore preserve data across transfer and integrity failures', {
  skip: process.env.REPO_WORKBENCH_LARGE_FILE_TEST !== '1' && 'set REPO_WORKBENCH_LARGE_FILE_TEST=1 for the 288 MiB fixture',
  timeout: 120_000,
}, async (t) => {
  const start = performance.now();
  const { root } = await createGitFixture(t);
  const storeRoot = await createTempDirectory(t);
  const client = new DiskS3(storeRoot);
  const storage = createBackupService({ config: { bucket, prefix: 'large-fixture', region: 'us-east-1' }, client });
  const localFile = name => path.join(root, name);
  const baseline = process.memoryUsage.rss();
  let sampledPeak = baseline;
  const sample = () => { sampledPeak = Math.max(sampledPeak, process.memoryUsage.rss()); };
  const timer = setInterval(sample, 20);
  try {
    await makeFixture(localFile(names[0]), sizes.get(names[0]), 0x41);
    await makeFixture(localFile(names[1]), sizes.get(names[1]), 0x62);
    const expected = new Map();
    for (const name of names) expected.set(name, await checksum(localFile(name)));

    const backup = await storage.createBackupPreview(root, names);
    client.interruptedParts = 2;
    await assert.rejects(storage.backup(backup.previewId, root), {
      status: 503, details: { resumable: true, completedBytes: 8 * MiB },
    });
    assert.deepEqual(await storage.backupProgress(backup.previewId, root), {
      phase: 'paused', completedBytes: 8 * MiB, totalBytes: 288 * MiB,
    });
    assert.equal(client.objects.size, 0, 'paused transfer exposes no manifest or object');
    assert.equal(client.parts.size, 1);
    assert.deepEqual(client.sentParts, [1, 2, 2]);

    await storage.backup(backup.previewId, root);
    assert.equal(client.sentParts.filter(n => n === 1).length, 1, 'acknowledged part was reused');
    assert.equal(client.parts.size, 0);
    const manifest = await storage.getManifest(root);
    assert.equal(manifest.files.length, names.length);
    assert.equal([...client.objects.keys()].filter(key => key.includes('/manifest-versions/')).length, 1);
    assert.equal([...client.objects.keys()].filter(key => key.endsWith('/manifest.json')).length, 1);
    assert.ok([...client.objects.keys()].every(key => !key.includes('/staging/')));
    const [manifestKey, manifestObject] = [...client.objects.entries()].find(([key]) => key.endsWith('/manifest.json'));
    const storedManifestText = await readFile(manifestObject.file, 'utf8');
    const storedFiles = JSON.parse(storedManifestText).files;
    const active = JSON.parse(storedManifestText);
    const version = [...client.objects.entries()].find(([key]) => key.includes('/manifest-versions/'))[1];
    assert.equal(await checksum(version.file), active.history.sha256);
    const initialHistory = await storage.getVersions(root);
    assert.equal(initialHistory.versions.length, 1);
    assert.equal(initialHistory.versions[0].context.branch, 'main');
    assert.equal(storedFiles.length, names.length);
    for (const entry of manifest.files) {
      assert.equal(entry.size, sizes.get(entry.path));
      assert.equal(entry.sha256, expected.get(entry.path));
      const storedEntry = storedFiles.find(file => file.path === entry.path);
      assert.equal(storedEntry?.objectKey, manifestKey.replace(/manifest\.json$/, 'objects/' + entry.sha256));
      const stored = client.objects.get(storedEntry.objectKey);
      assert.ok(stored);
      assert.equal(await checksum(stored.file), expected.get(entry.path));
    }

    const secondary = localFile(names[1]);
    await unlink(secondary);
    await makeFixture(secondary, sizes.get(names[1]), 0x63);
    const newDigest = await checksum(secondary);
    const next = await storage.createBackupPreview(root, [names[1]]);
    await storage.backup(next.previewId, root);
    const history = await storage.getVersions(root);
    assert.equal(history.versions.length, 2);
    assert.equal((await storage.getManifest(root)).files.find(f => f.path === names[1]).sha256, newDigest);
    const older = history.versions[1].selection;
    assert.equal((await storage.getVersionManifest(root, older)).files.find(f => f.path === names[1]).sha256, expected.get(names[1]));

    const marker = 'local edit that must survive a failed restore';
    const changed = localFile(names[0]);
    const missing = localFile(names[1]);
    await writeFile(changed, marker);
    await unlink(missing);
    const restore = await storage.createRestorePreview(root, names, older);
    assert.equal(restore.files.find(file => file.path === names[0]).overwriteRequired, true);
    assert.equal(restore.files.find(file => file.path === names[1]).exists, false);
    await assert.rejects(storage.restore(restore.previewId, root), { status: 409 });
    client.corruptKey = storedFiles.find(file => file.path === names[1]).objectKey;
    await assert.rejects(storage.restore(restore.previewId, root, [names[0]]), { message: /SHA-256 integrity/, status: 502 });
    assert.equal(await readFile(changed, 'utf8'), marker);
    await assert.rejects(stat(missing), { code: 'ENOENT' });
    await assertNoRestoreTemps(root);

    client.corruptKey = null;
    const retry = await storage.createRestorePreview(root, names, older);
    await storage.restore(retry.previewId, root, [names[0]]);
    for (const name of names) {
      assert.equal((await stat(localFile(name))).size, sizes.get(name));
      assert.equal(await checksum(localFile(name)), expected.get(name));
    }
    await assertNoRestoreTemps(root);
    const cancelled = await storage.createBackupPreview(root, [names[0]]);
    client.interruptedParts = 2;
    await assert.rejects(storage.backup(cancelled.previewId, root), { status: 503 });
    assert.equal(client.parts.size, 1);
    assert.deepEqual(await storage.cancelBackup(cancelled.previewId, root), { cancelled: true, pending: false });
    assert.equal(client.parts.size, 0);
    assert.equal((await storage.getVersions(root)).versions.length, 2);
    assert.ok([...client.objects.keys()].every(key => !key.includes('/staging/')));
    sample();
    const delta = sampledPeak - baseline;
    t.diagnostic(JSON.stringify({
      fixtureMiB: [...sizes.values()].map(bytes => bytes / MiB),
      reusedParts: 1,
      largestPartBytes: client.largestPartBytes,
      elapsedMs: Math.round(performance.now() - start),
      largestPutChunkBytes: client.largestPutChunk,
      rssBaselineMiB: +(baseline / MiB).toFixed(1),
      rssSampledPeakMiB: +(sampledPeak / MiB).toFixed(1),
      rssGrowthMiB: +(delta / MiB).toFixed(1),
      sampleIntervalMs: 20,
    }));
    assert.ok(client.largestPutChunk <= MiB && client.largestPartBytes <= 8 * MiB, 'fake must observe bounded upload chunks');
    assert.ok(delta < 128 * MiB, 'test process RSS growth must stay below half the largest file');
  } finally {
    clearInterval(timer);
  }
});
