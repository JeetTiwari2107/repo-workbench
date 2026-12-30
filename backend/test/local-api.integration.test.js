import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { link, lstat, mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createGitFixture, createTempDirectory } from './helpers/git-fixture.js';

async function createServer(t, workspace, options = {}) {
  const server = createApp({ workspace, ...options }).listen(0, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
  } catch (error) {
    server.close();
    if (['EACCES', 'EPERM'].includes(error.code)) return t.skip('The sandbox blocks loopback HTTP sockets.');
    throw error;
  }
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

async function request(base, route, { method = 'GET', csrf, origin, body, host } = {}) {
  const headers = {};
  if (csrf) headers['x-localgit-csrf'] = csrf;
  if (origin) headers.origin = origin;
  if (host) headers.host = host;
  const url = new URL(route, base);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const client = httpRequest({ hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('end', () => {
        const data = Buffer.concat(chunks).toString('utf8');
        const headers = Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value]));
        try { resolve({ response: { status: response.statusCode, headers }, data: JSON.parse(data) }); }
        catch (error) { reject(error); }
      });
    });
    client.once('error', (error) => {
      if (['EACCES', 'EPERM'].includes(error.code)) {
        reject(Object.assign(new Error('The sandbox blocks loopback HTTP connections.'), { code: 'LOCAL_HTTP_BLOCKED' }));
      } else reject(error);
    });
    if (payload !== undefined) client.write(payload);
    client.end();
  });
}

async function runWithLocalHttpSkip(t, operation) {
  try { await operation(); }
  catch (error) {
    if (error.code === 'LOCAL_HTTP_BLOCKED') return t.skip('The sandbox blocks loopback HTTP connections.');
    throw error;
  }
}

test('local HTTP workspace flow protects the API and observes editor-style filesystem changes', async (t) => runWithLocalHttpSkip(t, async () => {
  const root = await createTempDirectory(t, '.tmp-localgit-api-');
  const repo = path.join(root, 'demo');
  await mkdir(repo);
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'LocalGit API Test']);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'api-test@example.invalid']);
  await writeFile(path.join(repo, 'README.md'), 'initial\n');
  execFileSync('git', ['-C', repo, 'add', '--', 'README.md']);
  execFileSync('git', ['-C', repo, 'commit', '--quiet', '-m', 'initial']);
  await writeFile(path.join(repo, 'README.md'), 'staged through the local API\n');
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://username:secret@example.invalid/owner/repo.git']);

  const base = await createServer(t, { root, mode: 'root' });
  if (typeof base !== 'string') return;
  const session = await request(base, '/api/session');
  assert.equal(session.response.status, 200);
  const health = await request(base, '/health');
  assert.equal(health.data.ok, true);
  assert.equal(health.response.headers['x-content-type-options'], 'nosniff');
  assert.match(health.response.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(health.response.headers['x-powered-by'], undefined);
  assert.match(session.data.csrfToken, /^[A-Za-z0-9_-]{40,}$/);
  assert.deepEqual((await request(base, '/api/workspace')).data.repositories.map(({ id }) => id), ['demo']);
  assert.equal((await request(base, '/api/workspace/status?repo=demo')).data.branch, 'main');
  assert.equal((await request(base, '/api/workspace/diff?repo=demo&path=README.md')).response.status, 403);

  const forbiddenOrigin = await request(base, '/api/session', { origin: 'http://attacker.example' });
  assert.equal(forbiddenOrigin.response.status, 403);
  const forbiddenHost = await request(base, '/api/session', { host: 'attacker.example' });
  assert.equal(forbiddenHost.response.status, 403);
  const noCsrf = await request(base, '/api/workspace/stage', { method: 'POST', body: { repo: 'demo', paths: ['README.md'] } });
  assert.equal(noCsrf.response.status, 403);
  for (const route of ['/API/Workspace/Stage/', '/api/WORKSPACE/stage', '/Api/Backups/restore']) {
    const denied = await request(base, route, { method: 'POST', body: {} });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.data.error, 'CSRF_TOKEN_REQUIRED');
  }
  const encoded = await request(base, '/api/workspace/%73tage', { method: 'POST', body: {} });
  assert.equal(encoded.response.status, 403);
  const oversized = await request(base, '/api/workspace/stage', { method: 'POST', csrf: session.data.csrfToken, body: { payload: 'x'.repeat(66 * 1024) } });
  assert.equal(oversized.response.status, 413);
  assert.equal(oversized.data.error, 'REQUEST_TOO_LARGE');

  const localOrigin = base;
  const auth = { method: 'POST', csrf: session.data.csrfToken, origin: localOrigin };
  const body = { repo: 'demo', paths: ['README.md'] };
  assert.equal((await request(base, '/api/workspace/stage', { ...auth, body })).response.status, 403);
  assert.equal((await request(base, '/api/workspace/trust', { ...auth, body: { repo: 'demo', trusted: true } })).response.status, 200);
  assert.match((await request(base, '/api/workspace/diff?repo=demo&path=README.md')).data.diff, /staged through the local API/);
  assert.equal((await request(base, '/api/workspace/stage', { ...auth, body: { ...body, expectedBranch: 'different' } })).response.status, 409);
  assert.equal((await request(base, '/api/workspace/stage', { ...auth, origin: 'https://other.example', body })).response.status, 403);
  const stage = await request(base, '/API/Workspace/Stage/', { ...auth, body });
  assert.equal(stage.response.status, 200);
  const preview = await request(base, '/api/workspace/commit-preview?repo=demo');
  assert.deepEqual(preview.data.paths, ['README.md']);
  await writeFile(path.join(repo, 'later.txt'), 'fictional change staged after review');
  execFileSync('git', ['-C', repo, 'add', '--', 'later.txt']);
  const reviewed = { ...auth, body: { repo: 'demo', message: 'reviewed through local API', revision: preview.data.revision } };
  assert.equal((await request(base, '/api/workspace/commit', reviewed)).response.status, 409);
  execFileSync('git', ['-C', repo, 'reset', '--quiet', '--', 'later.txt']);
  const commit = await request(base, '/api/workspace/commit', reviewed);
  assert.equal(commit.response.status, 200);
  const history = await request(base, '/api/workspace/history?repo=demo');
  assert.equal(history.data.commits[0].subject, 'reviewed through local API');
  const remotes = await request(base, '/api/workspace/remotes?repo=demo');
  assert.deepEqual(remotes.data.remotes[0].urls, ['https://example.invalid/owner/repo.git']);

  await writeFile(path.join(repo, 'README.md'), 'edited in an external editor\n');
  const changed = await request(base, '/api/workspace/status?repo=demo');
  assert.ok(changed.data.files.some((file) => file.path === 'README.md' && file.unstaged));
  const traversal = await request(base, '/api/workspace/status?repo=..%2F..');
  assert.equal(traversal.response.status, 400);
  assert.equal(await readFile(path.join(repo, 'README.md'), 'utf8'), 'edited in an external editor\n');
}));

test('the HTTP initialize action creates a Git repository without deleting existing files', async (t) => runWithLocalHttpSkip(t, async () => {
  const root = await createTempDirectory(t, '.tmp-localgit-init-api-');
  await writeFile(path.join(root, 'keep.txt'), 'preserve');
  const base = await createServer(t, { root, mode: 'root' });
  if (typeof base !== 'string') return;
  const session = await request(base, '/api/session');
  const initialized = await request(base, '/api/workspace/init', { method: 'POST', csrf: session.data.csrfToken, origin: base, body: {} });
  assert.equal(initialized.response.status, 201);
  assert.equal((await readFile(path.join(root, 'keep.txt'), 'utf8')), 'preserve');
  assert.equal((await request(base, '/api/workspace/status')).data.branch, 'main');
  assert.deepEqual((await request(base, '/api/workspace/history')).data.commits, []);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'LocalGit API Test']);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'api-test@example.invalid']);
  const auth = { method: 'POST', csrf: session.data.csrfToken, origin: base };
  assert.equal((await request(base, '/api/workspace/trust', { ...auth, body: { trusted: true } })).response.status, 200);
  for (const action of ['stage', 'unstage', 'stage']) {
    assert.equal((await request(base, `/api/workspace/${action}`, { ...auth, body: { paths: ['keep.txt'] } })).response.status, 200);
  }
  assert.equal((await request(base, '/api/workspace/commit', { ...auth, body: { message: 'first commit' } })).response.status, 200);
  assert.equal((await request(base, '/api/workspace/history?search=FIRST')).data.commits[0].subject, 'first commit');
}));
test('API rate limiter rejects excess requests from a local client', async (t) => runWithLocalHttpSkip(t, async () => {
  const root = await createTempDirectory(t, '.tmp-localgit-rate-limit-');
  const base = await createServer(t, { root, mode: 'root' }, { apiRateLimit: 1 });
  if (typeof base !== 'string') return;
  const accepted = await request(base, '/api/session');
  assert.equal(accepted.response.status, 200);
  const limited = await request(base, '/api/session');
  assert.equal(limited.response.status, 429);
  assert.equal(limited.data.error, 'LOCAL_REQUEST_RATE_LIMIT');
  assert.ok(limited.response.headers['retry-after']);
}));

test('status remains fresh after mutation and replaces trust with same-path repository identity', async (t) => runWithLocalHttpSkip(t, async () => {
  const root = await createTempDirectory(t, '.tmp-localgit-status-');
  const repo = path.join(root, 'active');
  const replacement = path.join(root, 'replacement');
  for (const [dir, branch, name] of [[repo, 'main', 'first.txt'], [replacement, 'second', 'second.txt']]) {
    await mkdir(dir);
    execFileSync('git', ['init', '--quiet', `--initial-branch=${branch}`, dir]);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'LocalGit API Test']);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'api-test@example.invalid']);
    await writeFile(path.join(dir, name), 'initial\n');
    execFileSync('git', ['-C', dir, 'add', '--', name]);
    execFileSync('git', ['-C', dir, 'commit', '--quiet', '-m', 'initial']);
    await writeFile(path.join(dir, name), 'external editor changed size\n');
  }
  const base = await createServer(t, { root, mode: 'root' });
  if (typeof base !== 'string') return;
  const session = await request(base, '/api/session');
  const auth = { method: 'POST', csrf: session.data.csrfToken, origin: base };
  const select = { repo: 'active' };
  const trust = (trusted) => request(base, '/api/workspace/trust', { ...auth, body: { ...select, trusted } });
  const status = (fresh = false) => request(base, `/api/workspace/status?repo=active${fresh ? '&fresh=1' : ''}`);
  assert.equal((await trust(true)).response.status, 200);
  assert.ok((await status()).data.files.some((file) => file.path === 'first.txt' && file.unstaged));
  assert.equal((await request(base, '/api/workspace/stage', { ...auth, body: { ...select, paths: ['first.txt'] } })).response.status, 200);
  const staged = await status(true);
  assert.equal(staged.response.status, 200);
  const native = execFileSync('git', ['-C', repo, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' });
  assert.match(native, /^M  first\.txt/m);
  assert.ok(staged.data.files.some((file) => file.path === 'first.txt' && file.staged && !file.unstaged));
  await rename(repo, path.join(root, 'old-active'));
  await rename(replacement, repo);
  const inspected = await status();
  assert.equal(inspected.response.status, 200);
  assert.equal(inspected.data.trusted, false);
  assert.notEqual(inspected.data.repositoryVersion, staged.data.repositoryVersion);
  assert.equal(inspected.data.branch, 'second');
  assert.deepEqual(inspected.data.files, []);
  assert.equal((await request(base, '/api/workspace/diff?repo=active&path=second.txt')).response.status, 403);
  assert.equal((await trust(true)).response.status, 200);
  const current = await status(true);
  assert.equal(current.data.trusted, true);
  assert.deepEqual(current.data.files.map((file) => file.path), ['second.txt']);
  await writeFile(path.join(repo, 'new.txt'), 'synthetic replacement repository file');
  assert.equal((await request(base, '/api/workspace/untracked-preview', { ...auth, body: {
    ...select, path: 'new.txt', expectedBranch: 'second', expectedRepository: staged.data.repositoryVersion,
  } })).response.status, 409);
  const oldVersion = staged.data.repositoryVersion;
  assert.equal((await request(base, `/api/workspace/diff?repo=active&path=second.txt&expectedRepository=${oldVersion}`)).response.status, 409);
  assert.equal((await request(base, '/api/workspace/stage', { ...auth, body: {
    ...select, paths: ['second.txt'], expectedRepository: oldVersion,
  } })).response.status, 409);
  assert.equal(execFileSync('git', ['-C', repo, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }), '');
}));

test('pages a large worktree, revalidates off-page selections and keeps staged inspection at the limit', { timeout: 90_000 }, async (t) => runWithLocalHttpSkip(t, async () => {
  const { root, git } = await createGitFixture(t);
  const tracked = 'tracked.txt';
  await writeFile(path.join(root, tracked), 'initial\n');
  git(['add', '--', tracked]);
  git(['commit', '-qm', 'initial']);
  const base = await createServer(t, { root, mode: 'repo' });
  if (typeof base !== 'string') return;
  const session = await request(base, '/api/session');
  const auth = { method: 'POST', csrf: session.data.csrfToken };
  const post = (route, body) => request(base, '/api/workspace/' + route, { ...auth, body });
  const status = (page = 0, selected = null) => {
    const route = '/api/workspace/status?fresh=1&page=' + page;
    return selected ? request(base, route, { ...auth, body: { selected } }) : request(base, route);
  };

  const name = index => 'change-' + String(index).padStart(5, '0') + (index <= 501 ? '' : '-' + 'x'.repeat(200)) + '.txt';
  const first = name(1);
  const fixtureFiles = async (directory, start, end, filename) => {
    for (let i = start; i <= end; i += 48) {
      await Promise.all(Array.from({ length: Math.min(48, end - i + 1) }, (_, offset) =>
        writeFile(path.join(directory, filename(i + offset)), 'synthetic\n')));
    }
  };
  await fixtureFiles(root, 1, 501, name);

  const beforeTrust = (await status()).data;
  assert.equal(beforeTrust.worktreeState, 'untrusted');
  assert.equal(beforeTrust.totalFiles, null);
  assert.equal((await post('trust', { trusted: true })).response.status, 200);
  const initial = (await status()).data;
  assert.equal(initial.totalFiles, 501);
  assert.equal(initial.files.length, 100);
  assert.equal(initial.pages, 6);
  assert.equal(initial.files[0].path, first);
  const last = name(501);
  const tail = (await status(5, [first])).data;
  assert.equal(tail.offset, 500);
  assert.deepEqual(tail.files.map(file => file.path), [last]);
  assert.deepEqual(tail.selectedFiles.map(file => file.path), [first]);

  const paths = [first, last];
  const expectedRepository = tail.repositoryVersion;
  const expectedBranch = tail.branch;
  const stageResult = await post('stage', { paths, expectedRepository, expectedBranch });
  assert.equal(stageResult.response.status, 200, stageResult.data.message);
  assert.deepEqual(git(['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean), paths);
  const staged = (await status(5, paths)).data;
  assert.equal(staged.stagedCount, 2);
  assert.deepEqual(staged.selectedFiles.map(file => file.staged), [true, true]);

  await writeFile(path.join(root, first), 'externally edited after staging\n');
  const query = new URLSearchParams({ path: first, expectedRepository });
  const preview = await request(base, '/api/workspace/diff?' + query);
  assert.match(preview.data.diff, /\+externally edited after staging/);
  const edited = (await status(5, paths)).data;
  assert.ok(edited.selectedFiles.find(file => file.path === first).unstaged);
  assert.equal((await post('unstage', { paths, expectedRepository, expectedBranch })).response.status, 200);
  assert.equal(git(['diff', '--cached', '--name-only']), '');
  assert.match(await readFile(path.join(root, first), 'utf8'), /externally edited/);

  await fixtureFiles(root, 502, 5700, name);
  const native = execFileSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all'],
    { cwd: root, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
  assert.ok(Buffer.byteLength(native) > 1024 * 1024);
  const nativePaths = native.split('\0').slice(1, -1).map(line => line.slice(3));
  const broad = (await status(56, [first])).data;
  assert.equal(broad.totalFiles, nativePaths.length);
  assert.equal(broad.totalFiles, 5700);
  assert.deepEqual(broad.files.map(file => file.path), nativePaths.slice(-100));
  assert.equal(broad.selectedFiles[0].path, first);

  const extra = path.join(root, 'extra');
  await mkdir(extra);
  await fixtureFiles(extra, 1, 10_301, index => String(index).padStart(5, '0') + '.txt');
  await writeFile(path.join(root, tracked), 'staged before reading the limit\n');
  git(['add', '--', tracked]);
  const limited = await status(56);
  assert.equal(limited.response.status, 200);
  assert.equal(limited.data.branch, 'main');
  assert.equal(limited.data.worktreeState, 'staged-only');
  assert.equal(limited.data.totalFiles, null);
  assert.equal(limited.data.unstagedCount, null);
  assert.equal(limited.data.stagedCount, 1);
  assert.deepEqual(limited.data.files.map(file => file.path), [tracked]);
  assert.match(limited.data.statusMessage, /Git writes are paused/);
  const stagedQuery = new URLSearchParams({ path: tracked, expectedRepository, staged: 'true' });
  const limitedDiff = await request(base, '/api/workspace/diff?' + stagedQuery);
  assert.match(limitedDiff.data.diff, /\+staged before reading the limit/);
  assert.equal((await post('untracked-preview', { path: first, expectedRepository, expectedBranch })).response.status, 413);
  assert.equal((await post('unstage', { paths: [tracked], expectedRepository, expectedBranch })).response.status, 413);
  assert.equal((await post('branch/create', { name: 'blocked' })).response.status, 413);
  assert.equal(git(['diff', '--cached', '--name-only']).trim(), tracked);
  assert.equal(git(['branch', '--list', 'blocked']).trim(), '');
  await rename(extra, path.join(root, '.git', 'synthetic-extra'));
  const recovered = (await status()).data;
  assert.equal(recovered.worktreeState, 'complete');
  assert.equal(recovered.totalFiles, 5701);
  assert.equal((await post('unstage', { paths: [tracked], expectedRepository, expectedBranch })).response.status, 200);
}));

test('discovery drains the admitted directories and refuses initialization when the scan is incomplete', { timeout: 60_000 }, async (t) => runWithLocalHttpSkip(t, async () => {
  const root = await createTempDirectory(t, '.tmp-discovery-');
  const base = await createServer(t, { root, mode: 'root' });
  if (typeof base !== 'string') return;
  const auth = { method: 'POST', csrf: (await request(base, '/api/session')).data.csrfToken };
  const discover = async () => (await request(base, '/api/workspace')).data;
  const init = () => request(base, '/api/workspace/init', { ...auth, body: {} });
  const create = dir => execFileSync('git', ['init', '-q', '-b', 'main', dir]);

  assert.deepEqual(await discover(), { repositories: [], incomplete: false });
  const repo = path.join(root, '000-repo');
  create(repo);
  const expected = { repositories: [{ id: '000-repo', name: '000-repo', path: '000-repo' }], incomplete: false };
  assert.deepEqual(await discover(), expected);
  for (let start = 1; start <= 1998; start += 40) {
    await Promise.all(Array.from({ length: Math.min(40, 1999 - start) }, (_, i) =>
      mkdir(path.join(root, 'padding-' + (start + i)))));
  }
  assert.deepEqual(await discover(), expected);
  await mkdir(path.join(root, 'padding-1999'));
  assert.deepEqual(await discover(), expected);
  await mkdir(path.join(root, 'padding-2000'));
  const bounded = await discover();
  assert.equal(bounded.incomplete, true);
  assert.equal((await init()).response.status, 409);
  await assert.rejects(lstat(path.join(root, '.git')), { code: 'ENOENT' });
}));

test('discovery shows supported nested repositories and identifies unscanned deeper folders', async (t) => runWithLocalHttpSkip(t, async () => {
  const root = await createTempDirectory(t, '.tmp-discovery-depth-');
  const base = await createServer(t, { root, mode: 'root' });
  if (typeof base !== 'string') return;
  const auth = { method: 'POST', csrf: (await request(base, '/api/session')).data.csrfToken };
  const hidden = path.join(root, 'a', 'b', 'c', 'deep');
  await mkdir(hidden, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', hidden]);
  assert.deepEqual((await request(base, '/api/workspace')).data, { repositories: [], incomplete: true });
  assert.equal((await request(base, '/api/workspace/init', { ...auth, body: {} })).response.status, 409);
  await assert.rejects(lstat(path.join(root, '.git')), { code: 'ENOENT' });

  await rename(hidden, path.join(root, 'a', 'visible'));
  assert.deepEqual((await request(base, '/api/workspace')).data, {
    repositories: [{ id: 'a/visible', name: 'visible', path: 'a/visible' }], incomplete: false,
  });
  assert.equal((await request(base, '/api/workspace/init', { ...auth, body: {} })).response.status, 409);
}));

async function previewFixture(t) {
  const { root, git } = await createGitFixture(t);
  await writeFile(path.join(root, '.gitignore'), 'ignored.txt\n');
  git(['add', '--', '.gitignore']);
  git(['commit', '-qm', 'fixture']);
  const base = await createServer(t, { root, mode: 'repo' });
  if (typeof base !== 'string') return null;
  const csrf = (await request(base, '/api/session')).data.csrfToken;
  const post = (route, body, options = {}) => request(base, '/api/workspace/' + route, {
    method: 'POST', csrf, body, ...options,
  });
  const status = (page = 0) => request(base, '/api/workspace/status?fresh=1&page=' + page);
  const selection = async () => {
    const { data } = await status();
    return { expectedRepository: data.repositoryVersion, expectedBranch: data.branch };
  };
  return { root, git, base, post, status, selection };
}

test('untracked preview reads explicitly selected UTF-8 and empty files without changing the worktree, index or HEAD', async t => runWithLocalHttpSkip(t, async () => {
  const fixture = await previewFixture(t);
  if (!fixture) return;
  const { root, git, base, post, status, selection } = fixture;
  const name = 'zz-later.txt';
  const text = '# Unicode नमस्ते café 日本語\n<b>literal HTML</b>\nThere is no Markdown renderer.\n';
  await writeFile(path.join(root, name), text);
  await writeFile(path.join(root, 'empty.txt'), '');
  await writeFile(path.join(root, 'bom.txt'), '\uFEFF');
  await writeFile(path.join(root, 'plain.txt'), 'ordinary text\n');
  for (let i = 0; i < 100; i += 10) {
    await Promise.all(Array.from({ length: 10 }, (_, j) =>
      writeFile(path.join(root, 'row-' + String(i + j).padStart(3, '0') + '.txt'), 'synthetic')));
  }
  const beforeTrust = await selection();
  assert.equal((await post('untracked-preview', { path: name, ...beforeTrust })).response.status, 403);
  assert.equal((await post('trust', { trusted: true })).response.status, 200);
  const later = (await status(1)).data;
  assert.equal(later.totalFiles, 104);
  assert.equal(later.files.at(-1).path, name);
  assert.equal((await status()).data.files.some(file => file.path === name), false);
  const expected = await selection();
  const index = await readFile(path.join(root, '.git', 'index'));
  const original = await readFile(path.join(root, name));
  const head = git(['rev-parse', 'HEAD']);
  const working = git(['status', '--porcelain=v1', '-z']);
  assert.equal((await post('untracked-preview', { path: name, ...expected }, { csrf: undefined })).response.status, 403);
  assert.equal((await post('untracked-preview', { path: name, ...expected }, { origin: 'https://example.invalid' })).response.status, 403);
  const preview = await post('untracked-preview', { path: name, ...expected });
  assert.equal(preview.response.status, 200, preview.data.message);
  assert.equal(preview.response.headers['cache-control'], 'no-store');
  assert.match(preview.response.headers['content-type'], /application\/json/);
  assert.deepEqual(preview.data, { text, bytes: Buffer.byteLength(text) });
  assert.deepEqual((await post('untracked-preview', { path: 'empty.txt', ...expected })).data, { text: '', bytes: 0 });
  assert.deepEqual((await post('untracked-preview', { path: 'bom.txt', ...expected })).data, { text: '', bytes: 3 });
  assert.deepEqual((await post('untracked-preview', { path: 'plain.txt', ...expected })).data, { text: 'ordinary text\n', bytes: 14 });
  assert.deepEqual(await readFile(path.join(root, '.git', 'index')), index);
  assert.deepEqual(await readFile(path.join(root, name)), original);
  assert.equal(git(['rev-parse', 'HEAD']), head);
  assert.equal(git(['status', '--porcelain=v1', '-z']), working);

  assert.equal((await post('stage', { paths: [name], ...expected })).response.status, 200);
  assert.equal((await post('untracked-preview', { path: name, ...expected })).response.status, 409);
  const diff = await request(base, '/api/workspace/diff?staged=1&path=' + name);
  assert.match(diff.data.diff, /\+<b>literal HTML<\/b>/);
  assert.equal((await post('unstage', { paths: [name], ...expected })).response.status, 200);
  assert.equal((await post('untracked-preview', { path: name, ...expected })).data.text, text);
  assert.equal((await post('stage', { paths: [name], ...expected })).response.status, 200);
  const review = await request(base, '/api/workspace/commit-preview');
  assert.deepEqual(review.data.paths, [name]);
  assert.equal((await post('commit', { message: 'reviewed synthetic preview', revision: review.data.revision, ...expected })).response.status, 200);
  assert.equal((await request(base, '/api/workspace/history')).data.commits[0].subject, 'reviewed synthetic preview');
}));

test('untracked preview rejects disallowed paths and bounded unsupported content', async t => runWithLocalHttpSkip(t, async () => {
  const fixture = await previewFixture(t);
  if (!fixture) return;
  const { root, post, selection } = fixture;
  const files = {
    'large.txt': Buffer.alloc(512 * 1024 + 1, 97),
    'limit.txt': Buffer.alloc(512 * 1024, 97),
    'binary.bin': Buffer.from([0, 1, 0, 2]),
    'utf16.txt': Buffer.from([255, 254, 65, 0]),
    'control.txt': '\u001b[31mplain',
    '.env': 'fictional restricted file',
    'secrets.txt': 'fictional restricted file',
    'marker.txt': '-----BEGIN PRIVATE KEY-----\nfictional marker only',
    'ignored.txt': 'ignored synthetic file',
  };
  for (const [name, value] of Object.entries(files)) await writeFile(path.join(root, name), value);
  await mkdir(path.join(root, 'directory'));
  await writeFile(path.join(root, 'directory', 'child.txt'), 'nested');
  await post('trust', { trusted: true });
  const expected = await selection();
  const cases = [
    [12, 400], ['', 400], [path.join(root, 'limit.txt'), 400], ['../outside.txt', 400],
    ['directory/../limit.txt', 400], ['directory//child.txt', 400], ['.git/config', 403],
    ['.env', 403], ['secrets.txt', 403], ['marker.txt', 403], ['directory', 400],
    ['ignored.txt', 409], ['.gitignore', 409], ['large.txt', 413], ['binary.bin', 415],
    ['utf16.txt', 415], ['control.txt', 415],
  ];
  for (const [name, code] of cases) {
    const rejected = await post('untracked-preview', { path: name, ...expected });
    assert.equal(rejected.response.status, code, String(name) + ': ' + rejected.data.message);
    assert.equal(Object.hasOwn(rejected.data, 'text'), false);
  }
  assert.equal((await post('untracked-preview', { path: 'limit.txt', ...expected })).data.bytes, 512 * 1024);
  assert.equal((await post('untracked-preview', { path: 'limit.txt', ...expected, repo: '..' })).response.status, 400);
  assert.equal((await post('untracked-preview', { path: 'limit.txt' })).response.status, 400);
}));

test('untracked preview refuses links to a synthetic sibling and multiple-link files', async t => runWithLocalHttpSkip(t, async () => {
  const fixture = await previewFixture(t);
  if (!fixture) return;
  const { root, post, selection } = fixture;
  const sibling = await createTempDirectory(t, '.tmp-preview-sibling-');
  const outside = path.join(sibling, 'outside.txt');
  await writeFile(outside, 'Synthetic sibling text');
  await post('trust', { trusted: true });
  const expected = await selection();
  const links = [
    ['directory link', 'folder-link/outside.txt', () => symlink(sibling, path.join(root, 'folder-link'), process.platform === 'win32' ? 'junction' : 'dir')],
    ['hard link', 'hard-link.txt', () => link(outside, path.join(root, 'hard-link.txt'))],
    ['file symlink', 'file-link.txt', () => symlink(outside, path.join(root, 'file-link.txt'), 'file')],
  ];
  for (const [description, candidate, create] of links) {
    await t.test(description, async sub => {
      try { await create(); }
      catch (error) {
        if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return sub.skip('This filesystem link type is unavailable in this host context.');
        throw error;
      }
      const rejected = await post('untracked-preview', { path: candidate, ...expected });
      assert.ok([400, 409].includes(rejected.response.status), candidate);
      assert.equal(Object.hasOwn(rejected.data, 'text'), false);
    });
  }
}));

test('untracked preview validates branch, repository identity, deletion and trust at request time', async t => runWithLocalHttpSkip(t, async () => {
  const fixture = await previewFixture(t);
  if (!fixture) return;
  const { root, git, post, selection } = fixture;
  await writeFile(path.join(root, 'file.txt'), 'before external changes');
  await post('trust', { trusted: true });
  const expected = await selection();
  await writeFile(path.join(root, 'file.txt'), 'current stable external edit');
  assert.equal((await post('untracked-preview', { path: 'file.txt', ...expected })).data.text, 'current stable external edit');
  git(['switch', '-qc', 'other']);
  assert.equal((await post('untracked-preview', { path: 'file.txt', ...expected })).response.status, 409);
  const current = await selection();
  assert.equal((await post('untracked-preview', { path: 'file.txt', ...current, expectedRepository: '0'.repeat(64) })).response.status, 409);
  await rename(path.join(root, 'file.txt'), path.join(root, '.git', 'synthetic-file'));
  assert.equal((await post('untracked-preview', { path: 'file.txt', ...current })).response.status, 409);
  await post('trust', { trusted: false });
  assert.equal((await post('untracked-preview', { path: 'file.txt', ...current })).response.status, 403);
}));
