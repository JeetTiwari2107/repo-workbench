import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createTempDirectory } from './helpers/git-fixture.js';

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
  assert.equal(inspected.data.branch, 'second');
  assert.deepEqual(inspected.data.files, []);
  assert.equal((await request(base, '/api/workspace/diff?repo=active&path=second.txt')).response.status, 403);
  assert.equal((await trust(true)).response.status, 200);
  const current = await status(true);
  assert.equal(current.data.trusted, true);
  assert.deepEqual(current.data.files.map((file) => file.path), ['second.txt']);
}));
