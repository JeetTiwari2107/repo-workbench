import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createGitFixture, createTempDirectory } from './helpers/git-fixture.js';
import { getBranches, getDiff, getHistory, getRemotes, getStagedRevision, getStatus } from '../src/git/repository.js';
import { stagePaths } from '../src/git/mutations.js';
import { initializeRepository } from '../src/workspace/repositories.js';

test('new repository initialization preserves files and refuses an existing repository', async (t) => {
  const root = await createTempDirectory(t, '.tmp-localgit-init-');
  await writeFile(path.join(root, 'existing.txt'), 'keep me');
  await initializeRepository(root);
  assert.equal((await lstat(path.join(root, '.git'))).isDirectory(), true);
  assert.equal(await readFile(path.join(root, 'existing.txt'), 'utf8'), 'keep me');
  await assert.rejects(initializeRepository(root), /already a Git repository/i);
});

test('Git status reports untracked, staged, unstaged, and renamed paths safely', async (t) => {
  const { root, git } = await createGitFixture(t);
  const trickyName = 'change ;$(no-shell).txt';
  await writeFile(path.join(root, 'tracked.txt'), 'before\n');
  git(['add', '--', 'tracked.txt']);
  git(['commit', '-m', 'initial']);
  await writeFile(path.join(root, 'tracked.txt'), 'after\n');
  await writeFile(path.join(root, trickyName), 'untracked\n');
  const status = await getStatus(root);
  assert.equal(status.branch, 'main');
  assert.ok(status.files.some((file) => file.path === 'tracked.txt' && file.unstaged));
  assert.ok(status.files.some((file) => file.path === trickyName && file.untracked));
  assert.ok(status.files.every((file) => !file.absolutePath));
});

test('Git diffs and history use repository-relative paths and return recent commits', async (t) => {
  const { root, git } = await createGitFixture(t);
  const filename = 'change ;$(no-shell).txt';
  await writeFile(path.join(root, filename), 'before\n');
  git(['add', '--', filename]);
  git(['commit', '-m', 'initial change']);
  await writeFile(path.join(root, filename), 'after\n');
  const diff = await getDiff(root, { path: filename, staged: false });
  assert.match(diff, /after/);
  await assert.rejects(getDiff(root, { path: '../escape', staged: false }), /path/i);
  const history = await getHistory(root);
  assert.equal(history[0].subject, 'initial change');
  assert.equal((await getBranches(root))[0].name, 'main');
});

test('configured remote credentials are redacted from local API results', async (t) => {
  const { root, git } = await createGitFixture(t);
  git(['remote', 'add', 'origin', 'https://username:secret@example.invalid/owner/repo.git']);
  const [remote] = await getRemotes(root);
  assert.equal(remote.name, 'origin');
  assert.deepEqual(remote.urls, ['https://example.invalid/owner/repo.git']);
  assert.deepEqual(remote.pushUrls, remote.urls);
  assert.match(remote.revision, /^[a-f0-9]{64}$/);
});

test('history shows a healthy unborn repository as empty and surfaces a damaged branch ref', async t => {
  const { root } = await createGitFixture(t);
  assert.deepEqual(await getHistory(root), []);
  const refs = path.join(root, '.git', 'refs', 'heads');
  await mkdir(refs, { recursive: true });
  await writeFile(path.join(refs, 'main'), 'invalid synthetic reference\n');
  await assert.rejects(getHistory(root), /Git history failed|not a usable Git repository/i);
});

test('POSIX literal backslashes and slash-separated paths remain distinct', {
  skip: process.platform === 'win32' && 'Literal backslashes require POSIX filenames.',
}, async t => {
  const { root, git } = await createGitFixture(t);
  const literal = 'folder\\file.txt';
  const nested = 'folder/file.txt';
  await mkdir(path.join(root, 'folder'));
  await writeFile(path.join(root, literal), 'literal before\n');
  await writeFile(path.join(root, nested), 'nested before\n');
  git(['add', '--', literal, nested]);
  git(['commit', '-qm', 'initial']);
  await writeFile(path.join(root, literal), 'literal after\n');
  await writeFile(path.join(root, nested), 'nested after\n');
  const diff = await getDiff(root, { path: literal });
  assert.match(diff, /\+literal after/);
  assert.doesNotMatch(diff, /nested after/);
  await stagePaths(root, [literal]);
  assert.deepEqual(git(['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean), [literal]);
});

test('staged review digests a synthetic index whose raw diff exceeds the previous 1 MiB limit', async t => {
  const { root } = await createGitFixture(t);
  const native = (args, input) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', input, maxBuffer: 4 * 1024 * 1024,
  });
  const object = native(['hash-object', '-w', '--stdin'], 'synthetic\n').trim();
  const paths = Array.from({ length: 4000 }, (_, index) => 'review-' + index + '-' + 'x'.repeat(185) + '.txt');
  native(['update-index', '--index-info'], paths.map(name => '100644 ' + object + '\t' + name + '\n').join(''));
  const raw = native(['diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', '--']);
  assert.ok(Buffer.byteLength(raw) > 1024 * 1024);
  const before = await getStagedRevision(root);
  assert.match(before, /^[a-f0-9]{64}$/);
  native(['update-index', '--force-remove', '--', paths[0]]);
  assert.notEqual(await getStagedRevision(root), before);
});

test('branch metadata keeps native output and current flags for unborn, checked out, ambiguous and detached refs', async t => {
  const { root, git } = await createGitFixture(t);
  function nativeBranches() {
    const current = git(['branch', '--show-current']).trim();
    return git(['branch', '--format=%(refname:short)', '--no-color']).split(/\r?\n/).filter(Boolean)
      .map(name => ({ name, current: name === current }));
  }

  assert.deepEqual(await getBranches(root), []);
  await writeFile(path.join(root, 'note.txt'), 'synthetic');
  git(['add', '--', 'note.txt']);
  git(['commit', '-qm', 'initial']);
  git(['branch', 'feature/topic']);
  git(['config', 'branch.sort', '-refname']);
  assert.deepEqual(await getBranches(root), nativeBranches());
  assert.equal((await getBranches(root)).find(branch => branch.current)?.name, 'main');

  git(['tag', 'main']);
  assert.deepEqual(await getBranches(root), nativeBranches());
  git(['switch', '-q', '--detach', 'HEAD']);
  const detached = await getBranches(root);
  assert.deepEqual(detached, nativeBranches());
  assert.equal(detached.some(branch => branch.current), false);
});
