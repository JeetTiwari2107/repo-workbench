import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { repositoryIdentity, resolveWorkspaceFile } from '../workspace/paths.js';
import { isPrivatePath } from '../workspace/file-policy.js';
import { runGit } from '../git/git-runner.js';
import { createS3Client } from './s3-client.js';
import { uploadMultipart, abortMultipart } from './multipart-upload.js';
import { createBackupHistory } from './backup-history.js';

const manifestVersion = 1;
const maximumFileBytes = 2 * 1024 * 1024 * 1024;
const maximumBackupBytes = 5 * 1024 * 1024 * 1024;
const maximumSelectedFiles = 50;
const previewLifetimeMs = 10 * 60 * 1000;
const maximumManifestBytes = 2 * 1024 * 1024;
const multipartThresholdBytes = 64 * 1024 * 1024;

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function statusError(message, status = 400, details) {
  return Object.assign(new Error(message), { status, ...(details ? { details } : {}) });
}

function validateRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || path.isAbsolute(value) || path.win32.isAbsolute(value)) {
    throw statusError('Select a repository-relative file path.');
  }
  const parts = value.split(/[\\/]+/);
  if (parts.some((part) => part === '..')) throw statusError('File path traversal is not allowed.');
  const normalized = parts.filter((part) => part && part !== '.').join('/');
  if (!normalized) throw statusError('A file path is required.');
  if (isPrivatePath(normalized)) throw statusError('This path may contain credentials or local settings and cannot be backed up.');
  return normalized;
}

async function digestFile(filePath) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(filePath)) {
    size += chunk.length;
    if (size > maximumFileBytes) throw statusError('Files larger than 2 GiB cannot be backed up.', 413);
    hash.update(chunk);
  }
  return { size, sha256: hash.digest('hex') };
}

async function safeFileDetails(repoRoot, relativePath, allowMissing = false) {
  const normalized = validateRelativePath(relativePath);
  const file = await resolveWorkspaceFile(repoRoot, normalized, { allowMissing });
  try {
    const info = await lstat(file.absolutePath);
    if (info.isSymbolicLink() || !info.isFile()) throw statusError('Backup paths must identify regular files.');
    if (info.size > maximumFileBytes) throw statusError('Files larger than 2 GiB cannot be backed up.', 413);
    return { ...file, exists: true, size: info.size, mtimeMs: info.mtimeMs, mode: info.mode & 0o777 };
  } catch (error) {
    if (error.code === 'ENOENT' && allowMissing) return { ...file, exists: false, size: 0, mtimeMs: null, mode: 0o600 };
    throw error;
  }
}

async function ensureParentDirectories(repoRoot, relativePath, created) {
  const root = await realpath(repoRoot);
  const parts = relativePath.split('/').slice(0, -1);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    if (!isWithin(root, current)) throw statusError('Restore path escaped the selected repository.', 400);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) throw statusError('Restore parent paths must be regular directories.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try {
        await mkdir(current);
        created.push(current);
      } catch (mkdirError) {
        if (mkdirError.code !== 'EEXIST') throw mkdirError;
      }
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) throw statusError('Restore parent paths must be regular directories.');
    }
    const canonical = await realpath(current);
    if (!isWithin(root, canonical)) throw statusError('Restore path resolves outside the selected repository.', 400);
  }
}

async function repositoryMetadataPaths(repoPath, create) {
  const root = await realpath(repoPath);
  const markerPath = path.join(root, '.git');
  let marker;
  try { marker = await lstat(markerPath); } catch { throw statusError('S3 backup requires a standard Git repository.'); }
  if (!marker.isDirectory() || marker.isSymbolicLink()) {
    throw statusError('S3 backup is unavailable for linked worktrees because their Git metadata is outside this folder.');
  }
  const gitDirectory = await realpath(markerPath);
  if (!isWithin(root, gitDirectory)) throw statusError('Git metadata resolves outside the selected repository.');
  const metadataDirectory = path.join(gitDirectory, 'localgit-studio');
  try {
    const details = await lstat(metadataDirectory);
    if (details.isSymbolicLink() || !details.isDirectory()) throw statusError('Local backup metadata path is not a directory.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (create) await mkdir(metadataDirectory).catch((mkdirError) => { if (mkdirError.code !== 'EEXIST') throw mkdirError; });
    else return { root, metadataDirectory, sidecar: path.join(metadataDirectory, 'backup.json'), exists: false };
  }
  const canonicalMetadata = await realpath(metadataDirectory);
  if (!isWithin(gitDirectory, canonicalMetadata)) throw statusError('Local backup metadata resolves outside Git metadata.');
  return { root, metadataDirectory: canonicalMetadata, sidecar: path.join(canonicalMetadata, 'backup.json'), exists: true };
}

async function readRepositoryMetadata(repoPath, config, create = false) {
  const paths = await repositoryMetadataPaths(repoPath, create);
  if (!paths.exists) return null;
  try {
    const sidecarStat = await lstat(paths.sidecar);
    if (sidecarStat.isSymbolicLink() || !sidecarStat.isFile() || sidecarStat.size > 4096) throw statusError('Local backup metadata is invalid.');
    const metadata = JSON.parse(await readFile(paths.sidecar, 'utf8'));
    if (metadata.version !== manifestVersion || typeof metadata.repositoryId !== 'string' || !/^[0-9a-f-]{36}$/i.test(metadata.repositoryId)) {
      throw statusError('Local backup metadata is invalid.');
    }
    if (metadata.bucket !== config.bucket || metadata.prefix !== config.prefix) {
      throw statusError('The configured S3 bucket or prefix changed. Restore the original settings to access this repository backup.');
    }
    return { ...paths, repositoryId: metadata.repositoryId };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!create) return null;
    const metadata = { version: manifestVersion, repositoryId: randomUUID(), bucket: config.bucket, prefix: config.prefix };
    const temporary = `${paths.sidecar}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(metadata), { flag: 'wx', mode: 0o600 });
    try {
      await link(temporary, paths.sidecar);
    } catch (linkError) {
      if (linkError.code !== 'EEXIST') throw linkError;
      return readRepositoryMetadata(repoPath, config);
    } finally {
      await unlink(temporary);
    }
    return { ...paths, repositoryId: metadata.repositoryId };
  }
}

function repositoryPrefix(config, repositoryId) {
  return `${config.prefix}/${repositoryId}`;
}

function isMissingObject(error) {
  return error?.name === 'NoSuchKey' || error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404;
}

function safeS3Error(error) {
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return statusError('S3 request timed out. Check the endpoint and try again.', 504);
  if (error?.name === 'AccessDenied' || error?.$metadata?.httpStatusCode === 403) return statusError('S3 access was denied. Check the bucket permissions and credential profile.', 502);
  if ([409, 412].includes(error?.$metadata?.httpStatusCode)) return statusError('The remote manifest changed. Refresh the backup list and preview again.', 409);
  return statusError('S3 backup failed. Check the bucket, endpoint, and credential profile.', 502);
}

async function send(client, command, { allowMissing = false, signal } = {}) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new DOMException('S3 request timed out.', 'TimeoutError')), 30_000);
  timer.unref();
  try {
    const abortSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    return await client.send(command, { abortSignal });
  } catch (error) {
    if (allowMissing && isMissingObject(error)) return null;
    throw safeS3Error(timeout.signal.aborted ? timeout.signal.reason : error);
  } finally {
    clearTimeout(timer);
  }
}

async function streamToBuffer(body, maximumBytes) {
  const chunks = [];
  let length = 0;
  if (!body) return Buffer.alloc(0);
  const stream = body instanceof Readable || typeof body[Symbol.asyncIterator] === 'function' ? body : Readable.from([body]);
  await pipeline(stream, async (source) => {
    for await (const chunk of source) {
      length += chunk.length;
      if (length > maximumBytes) throw statusError('S3 manifest is too large or malformed.', 502);
      chunks.push(Buffer.from(chunk));
    }
  }, { signal: AbortSignal.timeout(30_000) });
  return Buffer.concat(chunks);
}

function safeManifestPath(value) {
  try { return validateRelativePath(value) === value && value.split('/').every((part) => part && part !== '.' && part !== '..'); }
  catch { return false; }
}

function validateManifest(manifest, repositoryId, prefix) {
  if (!manifest || manifest.version !== manifestVersion || manifest.repositoryId !== repositoryId || !Array.isArray(manifest.files) || manifest.files.length > 5000) {
    throw statusError('S3 manifest is invalid. It was not applied.', 502);
  }
  const seen = new Set();
  const files = manifest.files.map((file) => {
    if (!file || !safeManifestPath(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256)
      || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > maximumFileBytes
      || !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777
      || file.objectKey !== `${prefix}/objects/${file.sha256}` || seen.has(file.path)
      || typeof file.updatedAt !== 'string' || file.updatedAt.length > 64) {
      throw statusError('S3 manifest is invalid. It was not applied.', 502);
    }
    seen.add(file.path);
    return { path: file.path, size: file.size, sha256: file.sha256, mode: file.mode, objectKey: file.objectKey, updatedAt: file.updatedAt };
  });
  return { version: manifestVersion, repositoryId, updatedAt: String(manifest.updatedAt || ''), files };
}

export function createBackupService({ config, client = createS3Client(config), configError = false,
  restoreFiles = { copyFile, link, rename, unlink }, restoreDeadline = { idleMs: 30_000, maximumMs: 30 * 60_000 } }) {
  const previews = new Map();
  let activeTransfers = 0;
  const activeRepositories = new Set();
  const maxTransfers = config?.maxTransfers ?? 2;
  const rawSend = async (command, { signal } = {}) => {
    const timeout = AbortSignal.timeout(30_000);
    try {
      return await client.send(command, { abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (error) {
      if (timeout.aborted && !signal?.aborted) throw timeout.reason;
      throw error;
    }
  };
  const history = createBackupHistory({
    validateManifest,
    readVersion: async (key) => {
      const response = await send(client, new GetObjectCommand({ Bucket: config.bucket, Key: key }));
      if (response.ContentLength > maximumManifestBytes) {
        response.Body?.destroy?.();
        throw statusError('S3 backup history is too large.', 502);
      }
      return streamToBuffer(response.Body, maximumManifestBytes);
    },
  });

  function beginTransfer(root) {
    if (activeRepositories.has(root)) throw statusError('An S3 transfer is already running for this repository.', 409);
    if (activeTransfers >= maxTransfers) throw statusError('The S3 transfer limit is in use. Try again when a transfer finishes.', 429);
    activeTransfers += 1;
    activeRepositories.add(root);
    return () => {
      activeTransfers = Math.max(0, activeTransfers - 1);
      activeRepositories.delete(root);
    };
  }

  function requireConfigured() {
    if (configError) throw statusError('S3 configuration is invalid. Review LOCAL_GIT_S3_BUCKET, LOCAL_GIT_S3_PREFIX, and LOCAL_GIT_S3_ENDPOINT.', 503);
    if (!config?.bucket) throw statusError('S3 backup is disabled. Configure LOCAL_GIT_S3_BUCKET to enable it.', 503);
  }

  async function cleanMultipart(preview) {
    let clean = true;
    for (const [key, state] of preview.multipart?.entries() ?? []) {
      try {
        await abortMultipart({ state, stagingKey: key, send: rawSend, bucket: config.bucket });
        await send(client, new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
        preview.multipart.delete(key);
      } catch {
        clean = false;
      }
    }
    return clean;
  }

  function forgetPreview(id, record) {
    clearTimeout(record.timer);
    previews.delete(id);
  }

  function expirePreview(id, record, attempts = 3, delay = previewLifetimeMs) {
    record.timer = setTimeout(async () => {
      if (record.inProgress) { expirePreview(id, record, attempts, 30_000); return; }
      record.inProgress = true;
      try {
        const cleaned = await cleanMultipart(record);
        if (cleaned || attempts === 1) forgetPreview(id, record);
        else {
          record.phase = 'cleanup-pending';
          expirePreview(id, record, attempts - 1, 30_000);
        }
      } finally { record.inProgress = false; }
    }, delay);
    record.timer.unref();
  }

  function savePreview(record) {
    if (previews.size >= 50) throw statusError('Too many backup previews. Cancel an unused preview or wait for it to expire.', 429);
    const previewId = randomUUID();
    const saved = { ...record, createdAt: Date.now() };
    previews.set(previewId, saved);
    expirePreview(previewId, saved);
    return previewId;
  }

  async function cancelBackup(previewId, repoPath) {
    requireConfigured();
    const root = await realpath(repoPath);
    const preview = getPreview(previewId, root, 'backup', true);
    if (preview.identity !== await repositoryIdentity(root)) throw statusError('The repository changed after preview.', 409);
    if (preview.inProgress && !preview.controller) throw statusError('This preview is being cleaned. Try again shortly.', 409);
    if (preview.inProgress) {
      if (preview.phase !== 'uploading') throw statusError('The manifest is being finalized. Wait for its result.', 409);
      preview.controller.abort();
      return { cancelled: true, pending: true };
    }
    preview.inProgress = true;
    try {
      if (!await cleanMultipart(preview)) throw statusError('S3 cleanup is still pending. Retry cancellation or check the bucket lifecycle policy.', 502);
      forgetPreview(previewId, preview);
      return { cancelled: true, pending: false };
    } finally { preview.inProgress = false; }
  }

  async function backupProgress(previewId, repoPath) {
    const root = await realpath(repoPath);
    const preview = getPreview(previewId, root, 'backup', true);
    if (preview.identity !== await repositoryIdentity(root)) throw statusError('The repository changed after preview.', 409);
    return { phase: preview.phase, completedBytes: preview.completedBytes, totalBytes: preview.totalBytes };
  }

  function getPreview(previewId, root, type, allowExpired = false) {
    const preview = previews.get(previewId);
    if (!preview || (!allowExpired && Date.now() - preview.createdAt > previewLifetimeMs) || preview.type !== type || path.resolve(preview.root) !== path.resolve(root)) {
      throw statusError('This preview expired or no longer matches the selected repository. Create a new preview.', 409);
    }
    return preview;
  }

  async function readManifestRecords(repoPath, metadata) {
    if (!metadata) return { version: manifestVersion, repositoryId: null, updatedAt: '', files: [], etag: null };
    const prefix = repositoryPrefix(config, metadata.repositoryId);
    const key = `${prefix}/manifest.json`;
    const response = await send(client, new GetObjectCommand({ Bucket: config.bucket, Key: key }), { allowMissing: true });
    if (!response) return { version: manifestVersion, repositoryId: metadata.repositoryId, updatedAt: '', files: [], etag: null };
    if (response.ContentLength > maximumManifestBytes) {
      response.Body?.destroy?.();
      throw statusError('S3 manifest is too large or malformed.', 502);
    }
    try {
      const json = JSON.parse((await streamToBuffer(response.Body, maximumManifestBytes)).toString('utf8'));
      return { ...validateManifest(json, metadata.repositoryId, prefix), history: history.validateReference(json.history ?? null), etag: response.ETag || '' };
    } catch (error) {
      if (error.status) throw error;
      throw statusError('S3 manifest could not be read. It was not applied.', 502);
    }
  }

  const publicManifest = manifest => ({ files: manifest.files.map(({ path: filePath, size, sha256, updatedAt }) => ({ path: filePath, size, sha256, updatedAt })) });

  async function getVersions(repoPath, cursor) {
    requireConfigured();
    const metadata = await readRepositoryMetadata(repoPath, config);
    if (!metadata) return { versions: [], nextCursor: null };
    const current = await readManifestRecords(repoPath, metadata);
    return history.list({ prefix: repositoryPrefix(config, metadata.repositoryId), repositoryId: metadata.repositoryId, head: current.history ?? null, cursor });
  }

  async function selectedManifest(repoPath, metadata, selection) {
    if (selection === undefined) return readManifestRecords(repoPath, metadata);
    return history.readSelection({ prefix: repositoryPrefix(config, metadata.repositoryId), repositoryId: metadata.repositoryId, selection });
  }

  async function getVersionManifest(repoPath, selection) {
    requireConfigured();
    const metadata = await readRepositoryMetadata(repoPath, config);
    if (!metadata) throw statusError('No S3 backup is registered for this repository.', 404);
    if (typeof selection !== 'string' || !selection) throw statusError('Choose a backup snapshot.', 400);
    return publicManifest(await selectedManifest(repoPath, metadata, selection));
  }

  async function getManifest(repoPath) {
    if (!config?.bucket) return { files: [] };
    const metadata = await readRepositoryMetadata(repoPath, config);
    const manifest = await readManifestRecords(repoPath, metadata);
    return publicManifest(manifest);
  }

  async function createBackupPreview(repoPath, selectedPaths) {
    requireConfigured();
    if (!Array.isArray(selectedPaths) || selectedPaths.length === 0 || selectedPaths.length > maximumSelectedFiles) {
      throw statusError(`Select between 1 and ${maximumSelectedFiles} files.`);
    }
    const root = await realpath(repoPath);
    const names = selectedPaths.map(validateRelativePath);
    if (new Set(names).size !== names.length) throw statusError('A file was selected more than once.');
    const items = [];
    let totalBytes = 0;
    for (const name of names) {
      const details = await safeFileDetails(root, name);
      const before = await lstat(details.absolutePath);
      const digest = await digestFile(details.absolutePath);
      const after = await lstat(details.absolutePath);
      if (digest.size !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
        throw statusError('A selected file changed while the preview was being created. Preview again.', 409);
      }
      totalBytes += digest.size;
      if (totalBytes > maximumBackupBytes) throw statusError('A single backup selection is limited to 5 GiB.', 413);
      items.push({ ...details, size: digest.size, sha256: digest.sha256, mode: details.mode });
    }
    const previewId = savePreview({ type: 'backup', root, items, identity: await repositoryIdentity(root), multipart: new Map(),
      totalBytes, completedBytes: 0, phase: 'ready' });
    return { previewId, files: items.map(({ relativePath, size, sha256 }) => ({ path: relativePath, size, sha256 })), totalBytes };
  }

  async function uploadVerifiedObject(repoPath, item, key, preview, onProgress) {
    const signal = preview.controller.signal;
    const validate = async () => {
      signal.throwIfAborted();
      const now = await safeFileDetails(repoPath, item.relativePath);
      if (preview.identity !== await repositoryIdentity(repoPath) || now.absolutePath !== item.absolutePath
        || now.size !== item.size || now.mtimeMs !== item.mtimeMs) {
        throw statusError('A selected file changed during backup. Preview it again.', 409);
      }
    };
    await validate();
    if (item.promoted) {
      const current = await digestFile(item.absolutePath);
      await validate();
      if (current.size !== item.size || current.sha256 !== item.sha256)
        throw statusError('A selected file changed since upload. Preview again.', 409);
      onProgress(item.size);
      return;
    }
    const bucket = config.bucket;
    if (item.size >= multipartThresholdBytes) {
      const stagingKey = item.stagingKey ??= key.slice(0, key.lastIndexOf('/')) + '/staging/' + randomUUID();
      const state = preview.multipart.get(stagingKey) ?? {};
      preview.multipart.set(stagingKey, state);
      await uploadMultipart({ item, stagingKey, state, send: rawSend, validate, onProgress, bucket, signal, partBytes: config?.partBytes });
      try {
        const copySource = bucket + '/' + stagingKey.split('/').map(encodeURIComponent).join('/');
        await send(client, new CopyObjectCommand({ Bucket: bucket, Key: key, CopySource: copySource,
          MetadataDirective: 'REPLACE', ContentType: 'application/octet-stream', Metadata: { sha256: item.sha256 } }), { signal });
        item.promoted = true;
      } finally {
        try {
          await send(client, new DeleteObjectCommand({ Bucket: bucket, Key: stagingKey }));
          preview.multipart.delete(stagingKey);
        } catch { /* Expiry or explicit cancellation retries staging cleanup. */ }
      }
      return;
    }
    await uploadSingleObject(repoPath, item, key, signal, onProgress);
    item.promoted = true;
  }

  async function uploadSingleObject(repoPath, item, key, signal, onProgress) {
    const before = await safeFileDetails(repoPath, item.relativePath);
    const firstDigest = await digestFile(item.absolutePath);
    if (firstDigest.sha256 !== item.sha256 || firstDigest.size !== item.size || before.mtimeMs !== item.mtimeMs) {
      throw statusError('A selected file changed after preview. Create a new backup preview.', 409);
    }
    const stagingKey = `${key.slice(0, key.lastIndexOf('/'))}/staging/${randomUUID()}`;
    const hash = createHash('sha256');
    let uploadedBytes = 0;
    const transform = new Transform({
      transform(chunk, _encoding, callback) {
        uploadedBytes += chunk.length;
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    const source = createReadStream(item.absolutePath);
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    const stream = pipeline(source, transform, { signal: combined });
    const upload = send(client, new PutObjectCommand({
        Bucket: config.bucket,
        Key: stagingKey,
        Body: transform,
        ContentLength: item.size,
        ContentType: 'application/octet-stream',
        Metadata: { sha256: item.sha256 },
    }), { signal: combined });
    try {
      try {
        await Promise.all([stream, upload]);
      } catch (error) {
        // A downstream upload failure can destroy the source pipeline first.
        if (Number.isInteger(error?.status)) throw error;
        throw safeS3Error(error);
      }
      const digest = hash.digest('hex');
      const after = await safeFileDetails(repoPath, item.relativePath);
      if (uploadedBytes !== item.size || digest !== item.sha256 || after.size !== item.size || after.mtimeMs !== item.mtimeMs) {
        throw statusError('A selected file changed during backup. No manifest entry was published. Preview again.', 409);
      }
      const copySource = `${config.bucket}/${stagingKey.split('/').map(encodeURIComponent).join('/')}`;
      await send(client, new CopyObjectCommand({
        Bucket: config.bucket,
        Key: key,
        CopySource: copySource,
        MetadataDirective: 'REPLACE',
        ContentType: 'application/octet-stream',
        Metadata: { sha256: item.sha256 },
      }), { signal });
      onProgress(item.size);
    } finally {
      controller.abort();
      await Promise.allSettled([stream, upload]);
      await send(client, new DeleteObjectCommand({ Bucket: config.bucket, Key: stagingKey })).catch(() => {});
    }
  }

  function prepareManifest(metadata, current, replacements) {
    const files = new Map(current.files.map((file) => [file.path, file]));
    for (const file of replacements) files.set(file.path, file);
    const manifest = {
      version: manifestVersion,
      repositoryId: metadata.repositoryId,
      updatedAt: new Date().toISOString(),
      files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
    };
    const body = Buffer.from(JSON.stringify(manifest));
    if (manifest.files.length > 5000 || body.length > maximumManifestBytes) throw statusError('The backup manifest would exceed its storage limit.', 413);
    return manifest;
  }

  async function captureGitContext(root) {
    const head = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { outputLimit: 1024 });
    const branch = await runGit(root, ['branch', '--show-current'], { outputLimit: 2048 });
    if (head.truncated || head.timedOut || ![0, 1].includes(head.exitCode) || branch.exitCode !== 0
      || branch.truncated || branch.timedOut) throw statusError('Git could not identify the backup context.', 409);
    const commit = head.stdout.trim() || null;
    if (commit && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw statusError('Git returned an invalid backup context.', 409);
    return { commit, branch: branch.stdout.trim() || null };
  }

  async function publishManifest(metadata, current, manifest, context) {
    const prefix = repositoryPrefix(config, metadata.repositoryId);
    const putVersion = async (manifestValue, previous, snapshotContext) => {
      const { ref, body } = history.prepareVersion({ manifest: manifestValue, previous, context: snapshotContext });
      if (body.length > maximumManifestBytes) throw statusError('The backup snapshot exceeds its storage limit.', 413);
      await send(client, new PutObjectCommand({ Bucket: config.bucket, Key: history.versionKey(prefix, ref),
        Body: body, ContentLength: body.length, ContentType: 'application/json', IfNoneMatch: '*' }));
      return ref;
    };
    let previous = current.history ?? null;
    if (!previous && current.etag && current.files.length) {
      const { etag: _etag, history: _history, ...legacy } = current;
      previous = await putVersion(legacy, null, null);
    }
    const ref = await putVersion(manifest, previous, context);
    const body = Buffer.from(JSON.stringify({ ...manifest, history: ref }));
    if (body.length > maximumManifestBytes) throw statusError('The backup manifest exceeds its storage limit.', 413);
    await send(client, new PutObjectCommand({ Bucket: config.bucket, Key: prefix + '/manifest.json',
      Body: body, ContentLength: body.length, ContentType: 'application/json',
      ...(current.etag ? { IfMatch: current.etag } : { IfNoneMatch: '*' }) }));
  }

  async function backup(previewId, repoPath) {
    requireConfigured();
    const root = await realpath(repoPath);
    const preview = getPreview(previewId, root, 'backup');
    if (preview.identity !== await repositoryIdentity(root)) throw statusError('The repository changed after preview. Create a new preview.', 409);
    if (preview.inProgress) throw statusError('This backup preview is already being used.', 409);
    if (preview.phase === 'completed') throw statusError('This backup preview already completed.', 409);
    if (preview.phase === 'cleanup-pending') throw statusError('Cancel this preview to retry S3 cleanup.', 502, { cleanupPending: true });
    const releaseTransfer = beginTransfer(root);
    preview.inProgress = true;
    preview.phase = 'uploading';
    clearTimeout(preview.timer);
    preview.controller = new AbortController();
    try {
      const context = await captureGitContext(root);
      const metadata = await readRepositoryMetadata(root, config, true);
      const current = await readManifestRecords(root, metadata);
      if (current.etag === '') throw statusError('The S3 endpoint did not provide an ETag for conditional backup writes.', 502);
      const prefix = repositoryPrefix(config, metadata.repositoryId);
      const updatedAt = new Date().toISOString();
      const changes = preview.items.map((item) => ({ path: item.relativePath, size: item.size, sha256: item.sha256,
        mode: item.mode, objectKey: `${prefix}/objects/${item.sha256}`, updatedAt }));
      const manifest = prepareManifest(metadata, current, changes);
      let prefixBytes = 0;
      for (const [index, item] of preview.items.entries()) {
        const report = bytes => { preview.completedBytes = Math.min(preview.totalBytes, prefixBytes + bytes); };
        await uploadVerifiedObject(root, item, changes[index].objectKey, preview, report);
        prefixBytes += item.size;
        report(0);
      }
      if (JSON.stringify(context) !== JSON.stringify(await captureGitContext(root))
        || preview.identity !== await repositoryIdentity(root)) {
        throw statusError('Git HEAD or the repository changed during backup. Preview again.', 409);
      }
      preview.controller.signal.throwIfAborted();
      preview.phase = 'finalizing';
      await publishManifest(metadata, current, manifest, context);
      const cleaned = await cleanMultipart(preview);
      preview.phase = 'completed';
      if (cleaned) forgetPreview(previewId, preview);
      return { backedUp: changes.map(({ path: filePath }) => filePath), ...(cleaned ? {} : { cleanupPending: true }) };
    } catch (error) {
      const cancelled = preview.controller.signal.aborted;
      const resumable = !cancelled && error.details?.resumable === true;
      preview.phase = resumable ? 'paused' : 'failed';
      if (resumable) {
        throw statusError(error.message, error.status, { ...error.details, completedBytes: preview.completedBytes });
      }
      const cleaned = await cleanMultipart(preview);
      if (cancelled && cleaned) forgetPreview(previewId, preview);
      if (cancelled) {
        if (!cleaned) {
          preview.phase = 'cleanup-pending';
          throw statusError('Backup cancelled. Retry cancellation to finish S3 cleanup.', 502, { cleanupPending: true });
        }
        throw statusError('Backup cancelled.', 409);
      }
      throw error;
    } finally {
      preview.controller = null;
      preview.inProgress = false;
      if (previews.get(previewId) === preview) {
        preview.createdAt = Date.now();
        expirePreview(previewId, preview);
      }
      releaseTransfer();
    }
  }

  async function createRestorePreview(repoPath, selectedPaths, selection) {
    requireConfigured();
    if (!Array.isArray(selectedPaths) || selectedPaths.length === 0 || selectedPaths.length > maximumSelectedFiles) {
      throw statusError(`Select between 1 and ${maximumSelectedFiles} files.`);
    }
    const root = await realpath(repoPath);
    const names = selectedPaths.map(validateRelativePath);
    if (new Set(names).size !== names.length) throw statusError('A file was selected more than once.');
    const metadata = await readRepositoryMetadata(root, config);
    if (!metadata) throw statusError('No S3 backup is registered for this repository.', 404);
    const manifest = await selectedManifest(root, metadata, selection);
    const items = [];
    const selected = names.map((name) => {
      const stored = manifest.files.find((file) => file.path === name);
      if (!stored) throw statusError('The selected file is not present in the S3 manifest.', 404);
      return { name, stored };
    });
    const totalBytes = selected.reduce((total, { stored }) => total + stored.size, 0);
    if (totalBytes > maximumBackupBytes) throw statusError('A single restore selection is limited to 5 GiB.', 413);
    for (const { name, stored } of selected) {
      const details = await safeFileDetails(root, name, true);
      let currentSha256 = null;
      if (details.exists) {
        const digest = await digestFile(details.absolutePath);
        if (digest.size !== details.size) throw statusError('A local file changed while restore was being previewed. Preview again.', 409);
        currentSha256 = digest.sha256;
      }
      items.push({ ...details, stored, currentSha256, overwriteRequired: details.exists && currentSha256 !== stored.sha256 });
    }
    const previewId = savePreview({ type: 'restore', root, items, identity: await repositoryIdentity(root) });
    return { previewId, files: items.map((item) => ({ path: item.relativePath, size: item.stored.size, sha256: item.stored.sha256, exists: item.exists, overwriteRequired: item.overwriteRequired })) };
  }

  async function downloadVerifiedFile(item, temporaryPath) {
    const response = await send(client, new GetObjectCommand({ Bucket: config.bucket, Key: item.stored.objectKey }));
    if (response.ContentLength !== undefined && response.ContentLength !== item.stored.size) {
      response.Body?.destroy?.();
      throw statusError('S3 object size does not match its manifest.', 502);
    }
    const hash = createHash('sha256');
    const controller = new AbortController();
    const timeout = () => controller.abort();
    const idle = setTimeout(timeout, restoreDeadline.idleMs);
    const maximum = setTimeout(timeout, restoreDeadline.maximumMs);
    idle.unref(); maximum.unref();
    let size = 0;
    const body = response.Body instanceof Readable || typeof response.Body?.[Symbol.asyncIterator] === 'function' ? response.Body : Readable.from([response.Body]);
    const verifier = new Transform({
      transform(chunk, _encoding, callback) {
        size += chunk.length;
        if (size > item.stored.size) return callback(statusError('S3 object exceeded its manifest size.', 502));
        idle.refresh();
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(body, verifier, createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 }), { signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) throw statusError('The restore download stalled or reached its time limit. Preview and retry.', 504);
      throw error;
    } finally {
      clearTimeout(idle);
      clearTimeout(maximum);
    }
    if (size !== item.stored.size || hash.digest('hex') !== item.stored.sha256) throw statusError('S3 object failed its SHA-256 integrity check.', 502);
    await chmod(temporaryPath, item.stored.mode);
  }

  async function verifyRestoreSnapshot(root, item) {
    const current = await safeFileDetails(root, item.relativePath, true).catch(() => null);
    if (!current) throw statusError('A restore path changed after preview. Create a new preview.', 409);
    if (current.exists !== item.exists) throw statusError('A local file appeared or disappeared after preview. Create a new preview.', 409);
    if (current.exists) {
      const digest = await digestFile(current.absolutePath);
      if (digest.sha256 !== item.currentSha256 || current.mode !== item.mode) throw statusError('A local file changed after preview. Create a new preview.', 409);
    }
  }

  async function restore(previewId, repoPath, confirmedOverwritePaths = []) {
    requireConfigured();
    const root = await realpath(repoPath);
    const preview = getPreview(previewId, root, 'restore');
    if (preview.identity !== await repositoryIdentity(root)) throw statusError('The repository changed after preview. Create a new preview.', 409);
    if (preview.inProgress) throw statusError('This restore preview is already being used.', 409);
    if (!Array.isArray(confirmedOverwritePaths) || confirmedOverwritePaths.some((value) => typeof value !== 'string')) throw statusError('Overwrite confirmation is invalid.');
    const confirmed = new Set(confirmedOverwritePaths);
    if ([...confirmed].some((value) => !preview.items.some((item) => item.relativePath === value))) throw statusError('Confirm only files shown in this restore preview.');
    const required = preview.items.filter((item) => item.overwriteRequired && !confirmed.has(item.relativePath)).map((item) => item.relativePath);
    if (required.length) throw statusError('Confirm overwriting these exact local files before restoring.', 409, { confirmPaths: required });
    for (const item of preview.items) await verifyRestoreSnapshot(root, item);

    const releaseTransfer = beginTransfer(root);
    preview.inProgress = true;

    const staged = [];
    const committed = [];
    const createdDirectories = [];
    const recovery = [];
    let failure;
    try {
      for (const item of preview.items) {
        if (item.exists && item.currentSha256 === item.stored.sha256) continue;
        await ensureParentDirectories(root, item.relativePath, createdDirectories);
        const directory = await mkdtemp(path.join(path.dirname(item.absolutePath), '.localgit-restore-'));
        const entry = { item, directory, incoming: path.join(directory, 'incoming'), original: path.join(directory, 'original'),
          journal: path.join(directory, 'restore.json'), keep: false };
        staged.push(entry);
        await downloadVerifiedFile(item, entry.incoming);
      }
      for (const entry of staged) {
        const { item } = entry;
        await verifyRestoreSnapshot(root, item);
        if (item.exists) {
          await restoreFiles.copyFile(item.absolutePath, entry.original, constants.COPYFILE_EXCL);
          await chmod(entry.original, item.mode);
          if ((await digestFile(entry.original)).sha256 !== item.currentSha256) {
            throw statusError('A local file changed while preparing recovery. Create a new preview.', 409);
          }
        }
        await writeFile(entry.journal, JSON.stringify({ path: item.relativePath, existed: item.exists,
          originalSha256: item.currentSha256, incomingSha256: item.stored.sha256 }), { flag: 'wx', mode: 0o600 });
        await verifyRestoreSnapshot(root, item);
        if (item.exists) {
          await restoreFiles.rename(entry.incoming, item.absolutePath);
        } else {
          try { await (restoreFiles.link ?? link)(entry.incoming, item.absolutePath); }
          catch (error) {
            if (error.code === 'EEXIST') throw statusError('A local file appeared during restore. Create a new preview.', 409);
            throw error;
          }
        }
        committed.push(entry);
      }
    } catch (error) {
      failure = error.status ? error : statusError('Restore failed before all files could be written.', 500);
      for (const entry of committed.reverse()) {
        const { item } = entry;
        try {
          const current = await safeFileDetails(root, item.relativePath, true);
          if (!current.exists || (await digestFile(current.absolutePath)).sha256 !== item.stored.sha256) throw new Error('Target changed');
          if (item.exists) {
            const rollback = path.join(entry.directory, 'rollback');
            await restoreFiles.copyFile(entry.original, rollback, constants.COPYFILE_EXCL);
            await chmod(rollback, item.mode);
            const latest = await safeFileDetails(root, item.relativePath);
            if ((await digestFile(latest.absolutePath)).sha256 !== item.stored.sha256) throw new Error('Target changed during rollback');
            await restoreFiles.rename(rollback, item.absolutePath);
          } else {
            await restoreFiles.unlink(item.absolutePath);
          }
          await verifyRestoreSnapshot(root, item);
        } catch {
          entry.keep = true;
          recovery.push(path.relative(root, entry.directory).split(path.sep).join('/'));
        }
      }
    } finally {
      const cleanup = [];
      try {
        for (const entry of staged) {
          if (entry.keep) continue;
          try {
            for (const file of [entry.incoming, entry.original, path.join(entry.directory, 'rollback'), entry.journal]) {
              await unlink(file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
            }
            await rmdir(entry.directory);
          } catch {
            cleanup.push(path.relative(root, entry.directory).split(path.sep).join('/'));
          }
        }
        if (failure) {
          for (const directory of createdDirectories.reverse()) await rmdir(directory).catch(() => {});
        }
      } finally {
        forgetPreview(previewId, preview);
        releaseTransfer();
      }
      if (recovery.length) throw statusError('Restore needs manual recovery. Keep the recovery directories and see the recovery guide.', 409, { recovery, cleanup });
      if (cleanup.length) throw statusError(failure ? 'Restore failed and temporary files need cleanup.' : 'Files were restored, but temporary files need cleanup.', 409, { cleanup });
    }
    if (failure) throw failure;
    return { restored: preview.items.map(({ relativePath }) => relativePath) };
  }

  return Object.freeze({
    configuration: () => ({ enabled: !configError && Boolean(config?.bucket), configured: !configError, endpointConfigured: Boolean(config?.endpoint), region: config?.region || 'us-east-1' }),
    getManifest,
    getVersions,
    getVersionManifest,
    backupProgress,
    cancelBackup,
    createBackupPreview,
    backup,
    createRestorePreview,
    restore,
  });
}
