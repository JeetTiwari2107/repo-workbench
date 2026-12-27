import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand, UploadPartCommand,
} from '@aws-sdk/client-s3';
import { abortMultipart, multipartPartBytes, uploadMultipart } from '../src/storage/multipart-upload.js';
import { createTempDirectory } from './helpers/git-fixture.js';

function unavailable() {
  return Object.assign(new Error('private provider text'), { $metadata: { httpStatusCode: 503 } });
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

class DiskMultipart {
  parts = new Map();
  attempted = [];
  completed = 0;
  aborted = 0;
  largestPart = 0;
  failSecond = true;
  failComplete = false;
  failAbort = false;
  mismatch = false;
  active = false;

  constructor(directory) { this.directory = directory; }

  async send(command) {
    const input = command.input;
    assert.equal(input.Bucket, 'fixture-bucket');
    assert.equal(input.Key, 'fixture/staging/one');
    if (command instanceof CreateMultipartUploadCommand) {
      assert.equal(input.ChecksumAlgorithm, 'SHA256');
      assert.match(input.Metadata.sha256, /^[a-f0-9]{64}$/);
      assert.equal(this.active, false);
      this.active = true;
      return { UploadId: 'test-upload' };
    }
    assert.equal(input.UploadId, 'test-upload');
    assert.ok(this.active);
    if (command instanceof UploadPartCommand) {
      this.attempted.push(input.PartNumber);
      if (this.failSecond && input.PartNumber === 2) throw unavailable();
      const checksum = createHash('sha256').update(input.Body).digest('base64');
      assert.equal(input.ChecksumSHA256, checksum);
      assert.equal(input.ContentLength, input.Body.length);
      this.largestPart = Math.max(input.ContentLength, this.largestPart);
      const tag = '"mock-part-' + input.PartNumber + '"';
      const file = path.join(this.directory, 'part-' + input.PartNumber);
      await writeFile(file, input.Body, { flag: 'wx' });
      this.parts.set(input.PartNumber, { file, tag, checksum });
      return { ETag: tag, ChecksumSHA256: this.mismatch ? 'wrong' : checksum };
    }
    if (command instanceof CompleteMultipartUploadCommand) {
      if (this.failComplete) throw unavailable();
      const parts = input.MultipartUpload.Parts;
      assert.equal(parts.length, this.parts.size);
      for (const [index, part] of parts.entries()) {
        assert.equal(part.PartNumber, index + 1);
        assert.equal(part.ETag, this.parts.get(part.PartNumber).tag);
        assert.equal(part.ChecksumSHA256, this.parts.get(part.PartNumber).checksum);
      }
      const remote = this.parts;
      await pipeline((async function* () {
        for (const part of parts) yield* createReadStream(remote.get(part.PartNumber).file);
      })(), createWriteStream(path.join(this.directory, 'staged'), { flags: 'wx' }));
      await this.clearParts();
      this.completed++;
      return { ETag: '"staged"' };
    }
    assert.ok(command instanceof AbortMultipartUploadCommand);
    if (this.failAbort) throw unavailable();
    await this.clearParts();
    this.aborted++;
    return {};
  }

  async clearParts() {
    for (const { file } of this.parts.values()) await rm(file);
    this.parts.clear();
    this.active = false;
  }
}

async function fixture(t) {
  const root = await createTempDirectory(t, '.tmp-multipart-test-');
  const remote = path.join(root, 'remote');
  await mkdir(remote);
  const source = path.join(root, 'asset.bin');
  const size = 2 * multipartPartBytes + 3072;
  await pipeline((async function* () {
    for (let remaining = size, index = 0; remaining > 0; index++) {
      const bytes = Math.min(64 * 1024, remaining);
      yield Buffer.alloc(bytes, index % 251);
      remaining -= bytes;
    }
  })(), createWriteStream(source, { flags: 'wx' }));
  const fake = new DiskMultipart(remote);
  const state = {};
  const progress = [];
  const saved = [];
  const opts = {
    bucket: 'fixture-bucket', stagingKey: 'fixture/staging/one', state,
    item: { absolutePath: source, size, sha256: await hashFile(source) },
    send: fake.send.bind(fake), validate: async () => {},
    onProgress: (bytes, total) => progress.push([bytes, total]),
    checkpoint: current => { saved.push(structuredClone(current)); },
  };
  return { root, remote, source, fake, opts, state, progress, saved };
}

test('multipart resumes acknowledged disk parts after bounded transient retries', async t => {
  const { remote, fake, opts, state, progress, saved } = await fixture(t);
  await assert.rejects(uploadMultipart(opts), error => error.status === 503 && error.details?.resumable === true
    && !String(error.message).includes('private provider text'));
  assert.deepEqual(fake.attempted, [1, 2, 2]);
  assert.equal(fake.completed, 0);
  assert.equal(fake.aborted, 0);
  assert.equal(state.parts.length, 1);
  assert.deepEqual(await readdir(remote), ['part-1']);
  assert.deepEqual(progress, [[multipartPartBytes, opts.item.size]]);
  assert.equal(saved.at(-1).parts.length, 1);

  fake.failSecond = false;
  await uploadMultipart(opts);
  assert.deepEqual(fake.attempted, [1, 2, 2, 2, 3]);
  assert.equal(fake.completed, 1);
  assert.equal(fake.largestPart, multipartPartBytes);
  assert.deepEqual(await readdir(remote), ['staged']);
  assert.equal(await hashFile(path.join(remote, 'staged')), opts.item.sha256);
  assert.deepEqual(progress.at(-1), [opts.item.size, opts.item.size]);
  assert.deepEqual(state, {});
  assert.deepEqual(saved.at(-1), {});
});

test('same-size local mutation after interruption fails part validation and aborts', async t => {
  const { source, remote, fake, opts, state } = await fixture(t);
  await assert.rejects(uploadMultipart(opts), { status: 503 });
  const observed = await open(source, 'r+');
  try { await observed.write(Buffer.from([255]), 0, 1, 10); } finally { await observed.close(); }
  fake.failSecond = false;
  await assert.rejects(uploadMultipart(opts), { status: 409, message: /no longer matches/ });
  assert.deepEqual(fake.attempted, [1, 2, 2]);
  assert.equal(fake.completed, 0);
  assert.equal(fake.aborted, 1);
  assert.deepEqual(state, {});
  assert.deepEqual(await readdir(remote), []);
});

test('mismatched S3 checksum aborts before publishing a staging object', async t => {
  const { remote, fake, opts, state } = await fixture(t);
  fake.failSecond = false;
  fake.mismatch = true;
  await assert.rejects(uploadMultipart(opts), { status: 502, message: /intact upload part/ });
  assert.deepEqual(fake.attempted, [1]);
  assert.equal(fake.completed, 0);
  assert.deepEqual(await readdir(remote), []);
  assert.deepEqual(state, {});
});

test('unconfirmed completion keeps failed abort state available for explicit cleanup', async t => {
  const { remote, fake, opts, state, saved } = await fixture(t);
  fake.failSecond = false;
  fake.failComplete = true;
  fake.failAbort = true;
  await assert.rejects(uploadMultipart(opts), error => error.status === 502 && error.details?.cleanupPending === true
    && !error.details?.resumable && !String(error.message).includes('private provider text'));
  assert.equal(fake.completed, 0);
  assert.equal(state.pendingCleanup, true);
  assert.equal(saved.at(-1).pendingCleanup, true);
  assert.equal(state.uploadId, 'test-upload');
  assert.deepEqual(await readdir(remote), ['part-1', 'part-2', 'part-3']);
  fake.failAbort = false;
  await abortMultipart(opts);
  assert.equal(fake.aborted, 1);
  assert.deepEqual(state, {});
  assert.deepEqual(await readdir(remote), []);
});

test('cancellation after a part aborts and does not send more parts', async t => {
  const { remote, fake, opts, state } = await fixture(t);
  const controller = new AbortController();
  opts.signal = controller.signal;
  opts.onProgress = () => controller.abort();
  await assert.rejects(uploadMultipart(opts), { status: 409, message: /cancelled/ });
  assert.deepEqual(fake.attempted, [1]);
  assert.equal(fake.aborted, 1);
  assert.equal(fake.completed, 0);
  assert.deepEqual(state, {});
  assert.deepEqual(await readdir(remote), []);
});
