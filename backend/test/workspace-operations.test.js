import test from 'node:test';
import assert from 'node:assert/strict';
import { workspaceOperations } from '../src/workspace/operations.js';

const root = 'C:/synthetic/workspace/repo';
const other = 'C:/synthetic/workspace/other';
const oldScope = { identity: 'old', trusted: true };
const replacement = { identity: 'new', trusted: false };
const gate = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const denied = (error) => error.status === 409;

test('same-path repository replacement cannot inherit old trusted status', async () => {
  const operations = workspaceOperations();
  operations.setTrust(root, true, oldScope.identity);
  const cached = await operations.status(root, () => ({ files: ['fictional-private-name'] }), false, oldScope);
  assert.equal(operations.trusted(root, replacement.identity), false);
  const current = await operations.status(root, () => ({ files: [] }), false, replacement);
  assert.deepEqual(current.files, []);
  assert.equal(operations.statusIsCurrent(root, cached, oldScope), false);
  assert.equal(operations.statusIsCurrent(root, current, replacement), true);
});

test('matching ordinary requests share one pending read, isolate other roots, and reuse warm data', async () => {
  const operations = workspaceOperations();
  let reads = 0;
  const pending = gate();
  const read = () => { reads++; return pending.promise; };
  const first = operations.status(root, read, false, oldScope);
  const second = operations.status(root, read, false, oldScope);
  const separate = await operations.status(other, () => ({ files: ['other'] }), false, oldScope);
  pending.resolve({ files: ['same'] });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.equal(reads, 1);
  assert.equal(await operations.status(root, read, false, oldScope), a);
  assert.deepEqual(separate.files, ['other']);
});

test('forced refresh never reuses an older in-flight or cached read', async () => {
  const operations = workspaceOperations();
  const pending = gate();
  const old = operations.status(root, () => pending.promise, false, oldScope);
  const oldRejected = assert.rejects(old, denied);
  await Promise.resolve();
  const freshRequest = operations.status(root, () => ({ files: ['new'] }), true, oldScope);
  pending.resolve({ files: ['old'] });
  const fresh = await freshRequest;
  await oldRejected;
  assert.deepEqual(fresh.files, ['new']);
  assert.equal(operations.statusIsCurrent(root, fresh, oldScope), true);
});

test('mutation and trust revocation invalidate outstanding reads; busy and failed reads recover', async () => {
  const operations = workspaceOperations();
  operations.setTrust(root, true, oldScope.identity);
  const pending = gate();
  const old = operations.status(root, () => pending.promise, false, oldScope);
  const oldRejected = assert.rejects(old, denied);
  await Promise.resolve();
  const work = gate();
  const mutation = operations.mutate(root, () => work.promise, oldScope.identity);
  await assert.rejects(operations.status(root, () => ({}), false, oldScope), denied);
  work.resolve();
  await mutation;
  pending.resolve({ files: ['pre-mutation'] });
  await oldRejected;
  await assert.rejects(operations.status(root, () => { throw new Error('fixture failure'); }, true, oldScope), /fixture failure/);
  const current = await operations.status(root, () => ({ files: ['post-mutation'] }), true, oldScope);
  assert.equal(operations.statusIsCurrent(root, current, oldScope), true);
  operations.setTrust(root, false, oldScope.identity);
  assert.equal(operations.statusIsCurrent(root, current, oldScope), false);
  const revoked = await operations.status(root, () => ({ files: [] }), false, { identity: oldScope.identity, trusted: false });
  assert.deepEqual(revoked.files, []);
});
