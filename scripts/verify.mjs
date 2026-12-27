import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { readdir } from 'node:fs/promises';

const options = new Set(process.argv.slice(2));
if ([...options].some((option) => option !== '--audit')) throw new Error('Usage: npm run verify -- [--audit]');

function git(args) {
  const result = spawnSync('git', args, { encoding: 'utf8', timeout: 30_000 });
  if (result.status !== 0) throw new Error('Could not identify the verification source.');
  return result.stdout.trimEnd();
}

const steps = [];
function command(id, file, args) {
  const started = performance.now();
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
  const output = (result.stdout || '') + (result.stderr || '');
  const counts = Object.fromEntries([...output.matchAll(/^ℹ (tests|pass|fail|skipped) (\d+)$/gm)].map((match) => [match[1], Number(match[2])]));
  steps.push({ id, exitCode: result.status, elapsedMs: Math.round(performance.now() - started),
    status: result.error ? 'BLOCKED' : result.status === 0 ? 'PASS' : 'FAIL', ...(id === 'tests' ? { counts } : {}) });
}

const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this verifier from npm run verify.');
const tracked = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean);
const source = createHash('sha256');
for (const file of tracked.sort()) {
  source.update(file).update('\0').update(createHash('sha256').update(await readFile(file)).digest()).update('\0');
}
command('build', process.execPath, [npm, 'run', 'build']);
command('tests', process.execPath, ['--test', 'backend/test/*.test.js']);
command('whitespace', 'git', ['diff', '--check', 'HEAD']);
if (options.has('--audit')) {
  for (const part of ['backend', 'frontend']) command(`audit-${part}`, process.execPath, [npm, 'audit', '--prefix', part, '--audit-level=moderate']);
} else {
  steps.push({ id: 'dependency-audits', status: 'NOT_RUN', reason: 'Online npm audit was not selected.' });
}
let assetGzipBytes = null;
if (steps[0].status === 'PASS') {
  const directory = 'frontend/dist/assets';
  const files = (await readdir(directory)).filter((file) => /\.(css|js)$/.test(file));
  assetGzipBytes = 0;
  for (const file of files) assetGzipBytes += gzipSync(await readFile(`${directory}/${file}`)).length;
}
const manifest = { createdAt: new Date().toISOString(), revision: git(['rev-parse', 'HEAD']),
  sourceSha256: source.digest('hex'), runtime: process.version, git: git(['--version']), platform: process.platform,
  sourceScope: 'Tracked and nonignored candidate files', fixtures: 'Disposable local repositories and fake S3',
  assetGzipBytes, steps };
await mkdir('artifacts', { recursive: true });
await writeFile('artifacts/verification.json', JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify(manifest, null, 2));
if (steps.some(({ status }) => status === 'FAIL' || status === 'BLOCKED')) process.exitCode = 1;
