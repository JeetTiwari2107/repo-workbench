import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGitFixture } from './helpers/git-fixture.js';
import { getStatus } from '../src/git/repository.js';
import { commitChanges, createBranch, fetchRemote, pullFastForward, pushRemote, stagePaths, switchBranch, unstagePaths } from '../src/git/mutations.js';

test('stage, unstage, commit, and branch operations pass hostile text as data', async (t) => {
  const { root, git } = await createGitFixture(t);
  const filename = 'file ; echo should-not-run.txt';
  const marker = path.join(root, 'should-not-run.txt');
  await writeFile(path.join(root, filename), 'sample\n');
  await stagePaths(root, [filename]);
  assert.equal((await readFile(path.join(root, filename), 'utf8')), 'sample\n');
  await unstagePaths(root, [filename]);
  assert.equal(git(['status', '--porcelain']).trim(), `?? "${filename}"`);
  await stagePaths(root, [filename]);
  await commitChanges(root, 'commit & echo injected > should-not-run.txt');
  await assert.rejects(readFile(marker));
  await assert.rejects(createBranch(root, 'feature/$(no-shell)'), /branch/i);
  await createBranch(root, 'feature/safe_name');
  await switchBranch(root, 'feature/safe_name');
  assert.equal(git(['branch', '--show-current']).trim(), 'feature/safe_name');
  await assert.rejects(stagePaths(root, ['../outside']), /path/i);
  await assert.rejects(stagePaths(root, ['.env']), /credentials|settings/i);
  await assert.rejects(stagePaths(root, ['.npmrc']), /credentials|settings/i);
});

test('local bare remotes support push, fetch, and fast-forward pull without force', async (t) => {
  // The bare remote creates deep temporary object paths during receive-pack on Windows.
  const { root, git } = await createGitFixture(t, os.tmpdir());
  const remote = path.join(root, 'remote.git');
  execFileSync('git', ['init', '--quiet', '--bare', remote]);
  await writeFile(path.join(root, 'README.md'), 'first\n');
  git(['add', '--', 'README.md']);
  git(['commit', '-m', 'first']);
  git(['remote', 'add', 'origin', pathToFileURL(remote).href]);
  await pushRemote(root, 'origin');
  const remoteHead = () => execFileSync('git', ['-C', remote, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim();
  assert.equal(remoteHead(), git(['rev-parse', 'HEAD']).trim());

  const clone = path.join(root, 'clone');
  execFileSync('git', ['clone', '--quiet', '--branch', 'main', remote, clone]);
  execFileSync('git', ['-C', clone, 'config', 'user.name', 'Other']);
  execFileSync('git', ['-C', clone, 'config', 'user.email', 'other@example.invalid']);
  await writeFile(path.join(clone, 'README.md'), 'first\nsecond\n');
  execFileSync('git', ['-C', clone, 'commit', '-am', 'second']);
  execFileSync('git', ['-C', clone, 'push', 'origin', 'main']);
  await fetchRemote(root, 'origin');
  assert.equal(git(['rev-parse', 'origin/main']).trim(), remoteHead());
  await pullFastForward(root);
  assert.equal(git(['rev-parse', 'HEAD']).trim(), remoteHead());
  assert.equal((await readFile(path.join(root, 'README.md'), 'utf8')).replace(/\r\n/g, '\n'), 'first\nsecond\n');

  await writeFile(path.join(clone, 'README.md'), 'first\nsecond\nremote third\n');
  execFileSync('git', ['-C', clone, 'commit', '-am', 'remote third']);
  execFileSync('git', ['-C', clone, 'push', 'origin', 'main']);
  await writeFile(path.join(root, 'README.md'), 'first\nsecond\nlocal third\n');
  git(['commit', '-am', 'local third']);
  await fetchRemote(root, 'origin');
  const divergentRemote = remoteHead();
  await assert.rejects(pullFastForward(root), /not a fast-forward/i);
  await assert.rejects(pushRemote(root, 'origin'), /push failed|fast-forward/i);
  assert.equal(remoteHead(), divergentRemote);
  assert.equal((await readFile(path.join(root, 'README.md'), 'utf8')).replace(/\r\n/g, '\n'), 'first\nsecond\nlocal third\n');
});

test('remote protocol helpers are rejected before Git can launch them', async (t) => {
  const { root, git } = await createGitFixture(t);
  git(['remote', 'add', 'origin', 'ext::echo-not-allowed']);
  await assert.rejects(fetchRemote(root, 'origin'), /protocol/i);
});

test('file remotes cannot target a network authority or UNC share', async (t) => {
  const { root, git } = await createGitFixture(t);
  git(['remote', 'add', 'network-file', 'file://server/share/repo.git']);
  await assert.rejects(fetchRemote(root, 'network-file'), /protocol/i);
  git(['remote', 'add', 'unc-share', '\\\\server\\share\\repo.git']);
  await assert.rejects(fetchRemote(root, 'unc-share'), /protocol/i);
  git(['remote', 'add', 'slash-unc-share', '//server/share/repo.git']);
  await assert.rejects(fetchRemote(root, 'slash-unc-share'), /protocol/i);
});

test('commit refuses sensitive files that were staged outside the application', async (t) => {
  const { root, git } = await createGitFixture(t);
  await writeFile(path.join(root, '.env'), 'LOCAL_SECRET=do-not-commit\n');
  git(['add', '-f', '--', '.env']);
  await assert.rejects(commitChanges(root, 'accidental credentials'), /credentials|settings/i);
  assert.equal(git(['status', '--porcelain']).trimStart().startsWith('A  .env'), true);
});

test('unstage resets both sides of a rename but preserves independently staged copy source changes', async t => {
  const { root, git } = await createGitFixture(t);
  const original = Array.from({ length: 40 }, (_, index) => 'original synthetic line ' + index).join('\n') + '\n';
  await writeFile(path.join(root, 'source.txt'), original);
  git(['add', '--', 'source.txt']);
  git(['commit', '-qm', 'initial']);

  git(['mv', '--', 'source.txt', 'renamed.txt']);
  await unstagePaths(root, ['renamed.txt']);
  assert.equal(git(['diff', '--cached', '--name-only']), '');
  assert.equal(await readFile(path.join(root, 'renamed.txt'), 'utf8'), original);
  git(['restore', '--', 'source.txt']);

  git(['config', 'status.renames', 'copies']);
  await writeFile(path.join(root, 'copied.txt'), original);
  await writeFile(path.join(root, 'source.txt'), original + 'independently staged\n');
  git(['add', '--', 'source.txt', 'copied.txt']);
  const copy = (await getStatus(root)).files.find(file => file.path === 'copied.txt');
  assert.equal(copy?.index, 'C');
  assert.equal(copy.previousPath, 'source.txt');
  await unstagePaths(root, ['copied.txt']);
  assert.deepEqual(git(['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean), ['source.txt']);
});
