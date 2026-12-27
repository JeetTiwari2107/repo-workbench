import { createHash } from 'node:crypto';
import { gitPathLengthMessage, runGit } from './git-runner.js';
import { resolveGitPath } from '../workspace/paths.js';

const maximumStatusFiles = 16_000;
const worktreeOutputLimit = 4 * 1024 * 1024;

function failureMessage(result, label) {
  if (result.timedOut) return `Git ${label} timed out. Check the repository or remote and try again.`;
  const pathLength = gitPathLengthMessage(result.stderr);
  if (pathLength) return pathLength;
  const detail = result.stderr.toLowerCase();
  if (detail.includes('terminal prompts disabled') || detail.includes('could not read username') || detail.includes('authentication failed')) {
    return 'Git needs credentials. Configure Git Credential Manager or an SSH key in your normal Git setup, then retry.';
  }
  if (detail.includes('not possible to fast-forward')) return 'The update is not a fast-forward. Your worktree was left intact; inspect the changes before integrating them.';
  if (detail.includes('conflict')) return 'Git reported a conflict. Resolve it in your editor, then retry the operation.';
  if (detail.includes('not a git repository')) return 'The selected directory is not a usable Git repository.';
  return `Git ${label} failed. Review the repository state and try again.`;
}

async function git(repoPath, args, options, label) {
  const result = await runGit(repoPath, args, options);
  if (result.truncated) throw Object.assign(new Error(`Git ${label} output is too large to display.`), { status: 413 });
  if (result.exitCode !== 0) throw Object.assign(new Error(failureMessage(result, label)), { status: result.timedOut ? 504 : 400 });
  return result.stdout;
}

function parseStatus(output) {
  const records = output.split('\0');
  const branchLine = records.shift()?.replace(/\r?\n$/, '') || '';
  const branchDetail = branchLine.startsWith('## ') ? branchLine.slice(3) : '';
  const branch = branchDetail === 'HEAD (no branch)'
    ? null
    : branchDetail.replace(/^No commits yet on /, '').split('...')[0].trim() || null;
  const ahead = Number(branchDetail.match(/\bahead (\d+)/)?.[1] || 0);
  const behind = Number(branchDetail.match(/\bbehind (\d+)/)?.[1] || 0);
  const upstreamMatch = branchDetail.match(/\.\.\.([^\s[]+)/);
  const files = [];

  for (let index = 0; index < records.length; index += 1) {
    const entry = records[index];
    if (!entry) continue;
    const indexStatus = entry[0] || ' ';
    const worktreeStatus = entry[1] || ' ';
    const filename = entry.slice(3);
    const renamed = indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C';
    const previousPath = renamed ? records[++index] || null : null;
    if (files.length >= maximumStatusFiles) {
      throw Object.assign(new Error('Git status exceeded the 16,000-change limit.'), { status: 413 });
    }
    files.push({
      path: filename,
      previousPath,
      index: indexStatus,
      worktree: worktreeStatus,
      staged: indexStatus !== ' ' && indexStatus !== '?',
      unstaged: worktreeStatus !== ' ' && worktreeStatus !== '?',
      untracked: indexStatus === '?' && worktreeStatus === '?',
      conflicted: ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(`${indexStatus}${worktreeStatus}`),
    });
  }
  return { branch, unborn: branchDetail.startsWith('No commits yet on '), upstream: upstreamMatch?.[1] || null, ahead, behind, files };
}

export async function getStatus(repoPath, literalPath) {
  const args = ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all'];
  if (literalPath) args.push('--', literalPath);
  const output = await git(repoPath, args, { outputLimit: worktreeOutputLimit }, 'status');
  return { ...parseStatus(output), outputBytes: Buffer.byteLength(output) };
}

export async function getWorkspaceStatus(repoPath) {
  let limit;
  try {
    return { ...await getStatus(repoPath), worktreeState: 'complete' };
  } catch (error) {
    if (error.status !== 413 && error.status !== 504) throw error;
    limit = error.status === 413 ? 'The worktree exceeded 16,000 changes or 4 MiB of Git status output.'
      : 'The full working tree took too long to read.';
  }
  const inspection = await getInspectionStatus(repoPath);
  try {
    const output = await git(repoPath, ['diff', '--cached', '--name-status', '-z', '--no-renames',
      '--no-ext-diff', '--no-textconv', '--'], {}, 'staged files');
    const records = output.split('\0');
    if ((records.length - 1) / 2 > maximumStatusFiles) {
      throw Object.assign(new Error('The staged file list exceeded its limit.'), { status: 413 });
    }
    const files = [];
    for (let i = 0; i + 1 < records.length - 1; i += 2) {
      const [index, filename] = [records[i], records[i + 1]];
      files.push({ path: filename, index, worktree: ' ', staged: true, unstaged: false,
        untracked: false, conflicted: index === 'U' });
    }
    return { ...inspection, files, outputBytes: Buffer.byteLength(output), worktreeState: 'staged-only',
      statusMessage: `${limit} Showing the staged list only. Git writes are paused. Reduce the changes or use native Git, then refresh.` };
  } catch (error) {
    if (error.status !== 413 && error.status !== 504) throw error;
    return { ...inspection, worktreeState: 'unavailable',
      statusMessage: `${limit} The staged list could not be read within its limits. Git writes are paused. Reduce the changes or use native Git, then refresh.` };
  }
}

export async function getStagedRevision(repoPath) {
  try {
    const entries = await git(repoPath, ['diff', '--cached', '--raw', '-z', '--no-abbrev',
      '--no-ext-diff', '--no-textconv', '--no-renames', '--'], { outputLimit: worktreeOutputLimit }, 'staged changes');
    return createHash('sha256').update(entries).digest('hex');
  } catch (error) {
    if (error.status === 413) throw Object.assign(new Error('The staged review exceeds 4 MiB of Git output. Review and commit smaller groups or use native Git.'), { status: 413 });
    throw error;
  }
}

export async function getInspectionStatus(repoPath) {
  const branch = (await git(repoPath, ['branch', '--show-current'], {}, 'current branch')).trim() || null;
  const head = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  return { branch, unborn: Boolean(branch && head.exitCode === 1), upstream: null, ahead: 0, behind: 0, files: [] };
}

export async function getDiff(repoPath, { path, staged = false } = {}) {
  const args = ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
  if (staged) args.push('--cached');
  if (path !== undefined) args.push('--', await resolveGitPath(repoPath, path));
  try {
    return await git(repoPath, args, { outputLimit: 512 * 1024 }, 'diff');
  } catch (error) {
    if (error.status === 413) throw Object.assign(new Error('This diff is too large to preview. Open the file in your local editor or review the diff with Git.'), { status: 413 });
    throw error;
  }
}

export async function getHistory(repoPath, limit = 30, { offset = 0, search = '' } = {}) {
  const count = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 30;
  const head = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head.exitCode === 1 && !head.timedOut && !head.truncated) {
    const symbolic = await runGit(repoPath, ['symbolic-ref', '--quiet', 'HEAD']);
    const branch = symbolic.stdout.trimEnd();
    if (symbolic.exitCode === 0 && branch.startsWith('refs/heads/')) {
      const refs = await runGit(repoPath, ['for-each-ref', '--format=%(refname)', branch]);
      if (refs.exitCode === 0 && !refs.truncated && !refs.stderr && !refs.stdout.split(/\r?\n/).includes(branch)) return [];
    }
  }
  const format = '--format=%H%x00%an%x00%aI%x00%s';
  const args = ['log', '-z', '-n', String(count), `--skip=${offset}`, format, '--no-color', '--no-show-signature'];
  if (search) args.push('--fixed-strings', '--regexp-ignore-case', `--grep=${search}`);
  args.push('HEAD', '--');
  const output = await git(repoPath, args, {}, 'history');
  const fields = output.endsWith('\0') ? output.slice(0, -1).split('\0') : output.split('\0');
  const commits = [];
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const [hash, author, date, subject] = fields.slice(index, index + 4);
    commits.push({ hash, author, date, subject });
  }
  return commits;
}

export async function getBranches(repoPath) {
  const format = '--format=%(if)%(HEAD)%(then)%(refname)%(end)%00%(refname:short)';
  const output = await git(repoPath, ['branch', format, '--no-color'], {}, 'branch list');
  const rows = output.split(/\r?\n/).filter(Boolean).map(line => line.split('\0'));
  const checkedOut = rows.find(([ref]) => ref.startsWith('refs/heads/'))?.[0].slice('refs/heads/'.length);
  return rows.map(([, name]) => ({ name, current: name === checkedOut }));
}

function redactRemoteUrl(value) {
  if (/^(?:https?|ssh|git):\/\//i.test(value)) {
    try {
      const url = new URL(value);
      url.username = '';
      url.password = '';
      url.search = '';
      url.hash = '';
      return url.toString().replace(/\/$/, '');
    } catch {
      return '[configured remote]';
    }
  }
  if (/^file:/i.test(value)) return 'file://[local path]';
  if (/^(?:[A-Za-z]:[\\/]|\\\\|\/|\.\.?[\\/])/.test(value)) return '[local path]';
  const scp = value.match(/^(?:[^@/]+@)?([^:]+):(.+)$/);
  if (scp) return `${scp[1]}:${scp[2]}`;
  return '[local path]';
}

export async function getRemotes(repoPath) {
  const namesOutput = await git(repoPath, ['remote'], {}, 'remote list');
  const names = namesOutput.split(/\r?\n/).filter(Boolean);
  if (names.length > 40) throw Object.assign(new Error('Too many remotes to display. Manage them in Git.'), { status: 413 });
  const remotes = [];
  for (const name of names) {
    const urls = await git(repoPath, ['remote', 'get-url', '--all', name], {}, 'fetch destinations');
    const pushUrls = await git(repoPath, ['remote', 'get-url', '--push', '--all', name], {}, 'push destinations');
    const clean = (value) => value.split(/\r?\n/).filter(Boolean).map(redactRemoteUrl);
    remotes.push({ name, urls: clean(urls), pushUrls: clean(pushUrls),
      revision: createHash('sha256').update(JSON.stringify([urls, pushUrls])).digest('hex') });
  }
  return remotes;
}
