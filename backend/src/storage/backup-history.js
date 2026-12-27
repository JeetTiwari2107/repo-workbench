import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const versionIdPattern = /^\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const revisionPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const maximumHistoryTokenBytes = 256;
const maximumSnapshotBytes = 2 * 1024 * 1024;

function failure(message, status) {
  return Object.assign(new Error(message), { status });
}

function invalidHistory() {
  return failure('The backup version history is invalid. It was not applied.', 502);
}

function invalidToken() {
  return failure('The backup history selection expired or is invalid. Refresh the backup history.', 400);
}

function snapshotContext(context) {
  if (context == null) return null;
  if (Array.isArray(context) || typeof context !== 'object'
    || !(context.commit === null || (typeof context.commit === 'string' && revisionPattern.test(context.commit)))
    || !(context.branch === null || (typeof context.branch === 'string' && context.branch.length > 0
      && context.branch.length <= 256 && !/[\x00-\x1f\x7f]/.test(context.branch)))) {
    throw invalidHistory();
  }
  return { commit: context.commit, branch: context.branch };
}

function digest(body) {
  return createHash('sha256').update(body).digest('hex');
}

export function createBackupHistory({ readVersion, validateManifest, pageSize = 8 }) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 10) throw new RangeError('Invalid history page size.');
  const secret = randomBytes(32);

  function validateReference(ref) {
    if (ref == null) return null;
    if (typeof ref !== 'object' || Array.isArray(ref)
      || typeof ref.id !== 'string' || !versionIdPattern.test(ref.id)
      || typeof ref.sha256 !== 'string' || !digestPattern.test(ref.sha256)) {
      throw invalidHistory();
    }
    return { id: ref.id, sha256: ref.sha256 };
  }

  function versionKey(prefix, ref) {
    const verified = validateReference(ref);
    if (!verified) throw invalidHistory();
    return [prefix, 'manifest-versions', verified.id + '.json'].join('/');
  }

  function prepareVersion({ manifest, previous = null, context = null }) {
    const { version, repositoryId, updatedAt, files } = manifest;
    const value = {
      version, repositoryId, updatedAt, files,
      previous: validateReference(previous),
      context: snapshotContext(context),
    };
    const body = Buffer.from(JSON.stringify(value));
    if (body.length > maximumSnapshotBytes) throw failure('The backup version would exceed its storage limit.', 413);
    return { ref: { id: Date.now() + '-' + randomUUID(), sha256: digest(body) }, body };
  }

  function signature(prefix, repositoryId, purpose, encodedRef) {
    return createHmac('sha256', secret).update(JSON.stringify([prefix, repositoryId, purpose, encodedRef])).digest();
  }

  function seal(prefix, repositoryId, purpose, ref) {
    const encodedRef = Buffer.from(JSON.stringify([ref.id, ref.sha256])).toString('base64url');
    return encodedRef + '.' + signature(prefix, repositoryId, purpose, encodedRef).toString('base64url');
  }

  function unseal(prefix, repositoryId, purpose, token) {
    if (typeof token !== 'string' || token.length > maximumHistoryTokenBytes || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) {
      throw invalidToken();
    }
    const [encodedRef, encodedSignature] = token.split('.');
    const provided = Buffer.from(encodedSignature, 'base64url');
    const expected = signature(prefix, repositoryId, purpose, encodedRef);
    if (provided.length !== expected.length || provided.toString('base64url') !== encodedSignature
      || !timingSafeEqual(provided, expected)) {
      throw invalidToken();
    }
    const [id, sha256] = JSON.parse(Buffer.from(encodedRef, 'base64url').toString('utf8'));
    return validateReference({ id, sha256 });
  }

  async function read(prefix, repositoryId, ref) {
    const body = await readVersion(versionKey(prefix, ref));
    if (!Buffer.isBuffer(body) || body.length > maximumSnapshotBytes || digest(body) !== ref.sha256) {
      throw failure('A saved backup version failed its SHA-256 integrity check. It was not applied.', 502);
    }
    let raw;
    try {
      raw = JSON.parse(body.toString('utf8'));
    } catch {
      throw invalidHistory();
    }
    const manifest = validateManifest(raw, repositoryId, prefix);
    return { ...manifest, previous: validateReference(raw.previous), context: snapshotContext(raw.context) };
  }

  // Tokens are issued only for reachable versions and are valid for this
  // process and repository. A later successful backup may advance the head
  // while leaving the previously issued snapshot selection usable.
  async function list({ prefix, repositoryId, head, cursor }) {
    const first = validateReference(head);
    let ref = cursor == null ? first : unseal(prefix, repositoryId, 'cursor', cursor);
    const versions = [];
    const seen = new Set();
    if (!first && ref) throw invalidToken();
    for (let index = 0; ref && index < pageSize; index++) {
      if (seen.has(ref.id)) throw invalidHistory();
      seen.add(ref.id);
      const snapshot = await read(prefix, repositoryId, ref);
      versions.push({
        id: ref.id, updatedAt: snapshot.updatedAt, fileCount: snapshot.files.length,
        context: snapshot.context, selection: seal(prefix, repositoryId, 'selection', ref),
      });
      ref = snapshot.previous;
    }
    return { versions, nextCursor: ref ? seal(prefix, repositoryId, 'cursor', ref) : null };
  }

  async function readSelection({ prefix, repositoryId, selection }) {
    const ref = unseal(prefix, repositoryId, 'selection', selection);
    const { previous, ...snapshot } = await read(prefix, repositoryId, ref);
    return snapshot;
  }

  return { list, prepareVersion, readSelection, validateReference, versionKey };
}
