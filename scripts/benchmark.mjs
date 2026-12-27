import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../backend/src/app.js';

const args = process.argv.slice(2);
const largeDirty = args.includes('--large-dirty');
const fileArgs = args.filter(arg => arg !== '--large-dirty');
if (fileArgs.some(arg => !['500', '10000', '100000'].includes(arg))) {
  throw new Error('Choose fixture sizes 500, 10000 or 100000, optionally with --large-dirty.');
}
const sizes = fileArgs.length ? [...new Set(fileArgs.map(Number))] : [500, 10000];
const supportedEnvironment = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'OS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'NUMBER_OF_PROCESSORS'];
for (const name of Object.keys(process.env)) if (!supportedEnvironment.includes(name.toUpperCase())) delete process.env[name];
process.env.GIT_CONFIG_NOSYSTEM = '1';


function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 120_000 });
  if (result.status !== 0) throw new Error(`Synthetic Git setup failed (${args[0]}): ${result.error?.code || result.status || 'unknown'}; ${String(result.stderr || '').split(/\r?\n/)[0].replaceAll(root, '[fixture]')}`);
}
function percentile(times, fraction) {
  return Math.round(times.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(times.length * fraction) - 1)] * 10) / 10;
}

async function measure(root, files, tabs, { dirtyPaths = 40, page = 0 } = {}) {
  const server = createApp({ workspace: { root, mode: 'repo' } }).listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const times = [];
  const failures = {};
  const cpu = process.cpuUsage();
  let peakRss = process.memoryUsage.rss();
  const rss = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage.rss()); }, 50);
  async function request(route, expected, options) {
    const start = performance.now();
    try {
      const response = await fetch(base + route, { signal: AbortSignal.timeout(15_000), ...options });
      const value = await response.json();
      if (!response.ok || !expected(value)) {
        const reason = response.ok ? 'invalid-response' : `HTTP ${response.status}`;
        failures[reason] = (failures[reason] || 0) + 1;
        return null;
      }
      if (route.startsWith('/api/workspace/status')) times.push(performance.now() - start);
      return value;
    } catch (error) {
      failures[error.name] = (failures[error.name] || 0) + 1;
      return null;
    }
  }
  try {
    const session = await request('/api/session', (value) => Boolean(value.csrfToken));
    if (!session) throw new Error('Synthetic session failed.');
    const trust = await request('/api/workspace/trust', (value) => value.trusted, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-localgit-csrf': session.csrfToken },
      body: JSON.stringify({ repo: '.', trusted: true }),
    });
    if (!trust) throw new Error('Synthetic trust failed.');
    const route = '/api/workspace/status';
    const pageQuery = page ? `?page=${page}` : '';
    const expectedPageRows = Math.min(100, dirtyPaths - page * 100);
    const check = value => value.branch === 'main' && value.trusted && value.worktreeState === 'complete'
      && value.totalFiles === dirtyPaths && value.page === page && value.files.length === expectedPageRows;
    await request(`${route}${pageQuery}${pageQuery ? '&' : '?'}fresh=1`, check);
    const coldMs = times.shift() ?? null;
    let successfulJourneys = 0;
    for (let cycle = 0; cycle < 4; cycle++) {
      if (cycle > 0) await new Promise((resolve) => setTimeout(resolve, 5000));
      const results = await Promise.all(Array.from({ length: tabs }, () => request(route + pageQuery, check)));
      if (results.every(Boolean)) successfulJourneys++;
    }
    const cpuElapsed = process.cpuUsage(cpu);
    return { files, dirtyPaths, page, tabs, attemptedStatusRequests: 1 + 4 * tabs, coldMs: coldMs === null ? null : Math.round(coldMs * 10) / 10,
      successfulStatusRequests: times.length + Number(coldMs !== null), successfulCycles: successfulJourneys,
      cycles: 4, failures, warmMs: times.length ? { p50: percentile(times, .5), p95: percentile(times, .95), p99: percentile(times, .99) } : null,
      sampledNodePeakRssMiB: Math.round(peakRss / 1024 / 1024), nodeCpuMs: Math.round((cpuElapsed.user + cpuElapsed.system) / 1000) };
  } finally {
    clearInterval(rss);
    await new Promise((resolve) => server.close(resolve));
  }
}

const results = [];
await mkdir('artifacts', { recursive: true });
const scratch = await mkdtemp(path.resolve('artifacts', 'benchmark-fixture-'));
process.env.HOME = scratch;
process.env.USERPROFILE = scratch;
process.env.GIT_CONFIG_GLOBAL = path.join(scratch, 'empty.gitconfig');
await writeFile(process.env.GIT_CONFIG_GLOBAL, '');
try {
  for (const size of sizes) {
    const root = path.join(scratch, String(size));
    await mkdir(root);
    git(root, ['init', '-q', '-b', 'main']);
    const name = (index) => path.join(root, `set-${Math.floor(index / 500)}`, `item-${index}.txt`);
    for (let start = 0; start < size; start += 500) {
      await mkdir(path.dirname(name(start)));
      for (let index = start; index < Math.min(start + 500, size); index += 50) {
        await Promise.all(Array.from({ length: Math.min(50, size - index) }, (_, offset) => writeFile(name(index + offset), 'Fictional revision\n')));
      }
    }
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture']);
    for (let index = 0; index < 30; index++) await writeFile(name(index), 'Fictional change with new size\n');
    for (let index = 0; index < 10; index++) await writeFile(path.join(root, `untracked-${index}.txt`), 'Fictional content\n');
    for (const tabs of [1, 3, 5]) {
      const result = await measure(root, size, tabs);
      results.push(result);
      console.log(JSON.stringify(result));
    }
  }
  if (largeDirty) {
    const root = path.join(scratch, 'large-dirty');
    const count = 5700;
    await mkdir(root);
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'Fixture']);
    for (let start = 0; start < count; start += 50) {
      await Promise.all(Array.from({ length: Math.min(50, count - start) }, (_, offset) => {
        const name = `${String(start + offset).padStart(5, '0')}-${'x'.repeat(180)}.txt`;
        return writeFile(path.join(root, name), 'Fictional changes\n');
      }));
    }
    for (const tabs of [1, 3, 5]) {
      const result = await measure(root, 0, tabs, { dirtyPaths: count, page: 56 });
      results.push(result);
      console.log(JSON.stringify(result));
    }
  }
  const report = { platform: process.platform, runtime: process.version, cpuModel: os.cpus()[0]?.model, logicalCpus: os.cpus().length,
    conditions: 'Loopback status API after trust, synthetic files, groups of simultaneous requests every five seconds. CPU/RSS exclude Git children. Tabs are request schedules.',
    results };
  await mkdir('artifacts', { recursive: true });
  await writeFile('artifacts/benchmark.json', JSON.stringify(report, null, 2) + '\n');
  if (results.some((result) => Object.keys(result.failures).length)) process.exitCode = 1;
} finally {
  await rm(scratch, { recursive: true, force: true });
}
