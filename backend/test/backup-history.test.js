import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createBackupHistory } from '../src/storage/backup-history.js';

const repositoryId = '00000000-0000-4000-8000-000000000001';
const prefix = 'fictional/backups/' + repositoryId;
const sha256 = 'a'.repeat(64);
const context = { commit: 'b'.repeat(40), branch: 'main' };

function fixture(pageSize = 2) {
  const objects = new Map();
  const requested = [];
  const configured = {
    pageSize,
    readVersion: async (key) => {
      requested.push(key);
      return objects.get(key);
    },
    validateManifest: (data, expectedRepository, expectedPrefix) => {
      assert.equal(data.version, 1);
      if (data.repositoryId !== expectedRepository) {
        throw Object.assign(new Error('Fixture repository mismatch'), { status: 502 });
      }
      assert.ok(Array.isArray(data.files));
      for (const file of data.files) assert.equal(file.objectKey, expectedPrefix + '/objects/' + file.sha256);
      return { repositoryId: data.repositoryId, updatedAt: data.updatedAt, files: data.files };
    },
  };
  const history = createBackupHistory(configured);
  const save = ({ previous = null, path = 'manual.txt', gitContext = context } = {}) => {
    const manifest = {
      version: 1,
      repositoryId,
      updatedAt: '2025-01-01T12:00:00.000Z',
      files: [{ path, size: 16, mode: 0o600, sha256, objectKey: prefix + '/objects/' + sha256 }],
    };
    const snapshot = history.prepareVersion({ manifest, previous, context: gitContext });
    objects.set(history.versionKey(prefix, snapshot.ref), snapshot.body);
    return snapshot;
  };
  return { history, save, requested, objects, configured };
}

test('lists only snapshots reachable from the committed active head, with bounded pages and no object keys', async () => {
  const { history, save, requested } = fixture();
  const legacy = save({ path: 'legacy.bin', gitContext: null });
  const middle = save({ path: 'middle.bin', previous: legacy.ref });
  const latest = save({ path: 'current.bin', previous: middle.ref });
  const unpublished = save({ path: 'unpublished.bin', previous: middle.ref });
  const page = await history.list({ prefix, repositoryId, head: latest.ref });
  assert.deepEqual(requested, [latest.ref, middle.ref].map(ref => history.versionKey(prefix, ref)));
  assert.deepEqual(page.versions.map(({ id }) => id), [latest.ref.id, middle.ref.id]);
  assert.equal(page.versions[0].fileCount, 1);
  assert.deepEqual(page.versions[0].context, context);
  assert.ok(page.nextCursor.length <= 256);
  assert.ok(!JSON.stringify(page).includes('/objects/'));
  assert.ok(!JSON.stringify(page).includes(unpublished.ref.id));
  const next = await history.list({ prefix, repositoryId, head: latest.ref, cursor: page.nextCursor });
  assert.deepEqual(next.versions.map(({ id }) => id), [legacy.ref.id]);
  assert.equal(next.versions[0].context, null);
  assert.equal(next.nextCursor, null);
});

test('an issued restore selection opens the exact old manifest rather than the current head', async () => {
  const { history, save } = fixture();
  const old = save({ path: 'old.bin' });
  const issued = await history.list({ prefix, repositoryId, head: old.ref });
  const newHead = save({ path: 'new.bin', previous: old.ref });
  const advanced = await history.list({ prefix, repositoryId, head: newHead.ref });
  assert.equal(advanced.versions[0].id, newHead.ref.id);
  const restored = await history.readSelection({ prefix, repositoryId, selection: issued.versions[0].selection });
  assert.deepEqual(restored.files.map(file => file.path), ['old.bin']);
  assert.deepEqual(restored.context, context);
});

test('rejects tampered, cross-repository, wrong-purpose and prior-process tokens before object reads', async () => {
  const { history, save, requested, configured } = fixture(1);
  const old = save();
  const head = save({ previous: old.ref });
  const { versions, nextCursor } = await history.list({ prefix, repositoryId, head: head.ref });
  const selection = versions[0].selection;
  const requestCount = requested.length;
  const tampered = (selection.startsWith('A') ? 'B' : 'A') + selection.slice(1);
  await assert.rejects(history.readSelection({ prefix, repositoryId, selection: tampered }), { status: 400 });
  await assert.rejects(history.readSelection({ prefix: prefix + '-other', repositoryId, selection }), { status: 400 });
  await assert.rejects(history.readSelection({ prefix, repositoryId: repositoryId + '-other', selection }), { status: 400 });
  await assert.rejects(history.readSelection({ prefix, repositoryId, selection: nextCursor }), { status: 400 });
  await assert.rejects(history.list({ prefix, repositoryId, head: head.ref, cursor: selection }), { status: 400 });
  await assert.rejects(createBackupHistory(configured).readSelection({ prefix, repositoryId, selection }), { status: 400 });
  await assert.rejects(history.readSelection({ prefix, repositoryId, selection: 'A'.repeat(257) }), { status: 400 });
  assert.equal(requested.length, requestCount);
});

test('rejects namespace escapes, damaged version bytes and a missing committed history link', async () => {
  const { history, save, requested, objects } = fixture();
  const old = save();
  const head = save({ previous: old.ref });
  const badRef = { id: '../manifest.json', sha256 };
  assert.throws(() => history.versionKey(prefix, badRef), { status: 502 });
  await assert.rejects(history.list({ prefix, repositoryId, head: badRef }), { status: 502 });
  assert.equal(requested.length, 0);
  const issued = (await history.list({ prefix, repositoryId, head: head.ref })).versions;
  const key = history.versionKey(prefix, head.ref);
  const modified = Buffer.from(head.body);
  modified[0] ^= 1;
  objects.set(key, modified);
  await assert.rejects(history.readSelection({ prefix, repositoryId, selection: issued[0].selection }),
    { status: 502, message: /SHA-256/ });

  objects.set(key, head.body);
  objects.delete(history.versionKey(prefix, old.ref));
  await assert.rejects(history.list({ prefix, repositoryId, head: head.ref }), { status: 502 });
});

test('allows an empty legacy history and rejects forged metadata even if its own digest matches', async () => {
  const { history, save, requested, objects } = fixture();
  const legacy = await history.list({ prefix, repositoryId, head: null });
  assert.deepEqual(legacy, { versions: [], nextCursor: null });
  assert.equal(requested.length, 0);
  const head = save();
  const invalid = Buffer.from(JSON.stringify({ ...JSON.parse(head.body), context: { commit: 'bad', branch: 'main' } }));
  const invalidRef = { ...head.ref, sha256: createHash('sha256').update(invalid).digest('hex') };
  objects.set(history.versionKey(prefix, invalidRef), invalid);
  await assert.rejects(history.list({ prefix, repositoryId, head: invalidRef }), { status: 502 });
});
