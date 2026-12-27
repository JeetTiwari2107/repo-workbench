import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { runGit } from '../git/git-runner.js';

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function containsTraversal(candidate) {
  return candidate.split(/[\\/]+/).some((part) => part === '..');
}

function hasDrivePrefix(candidate) {
  return /^[A-Za-z]:/.test(candidate);
}

function hasWindowsAlias(parts) {
  return process.platform === 'win32' && parts.some((part) => /[:]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
}

export async function hasLocalGitDirectory(directory) {
  try {
    const marker = await lstat(path.join(directory, '.git'));
    return marker.isDirectory() && !marker.isSymbolicLink();
  } catch {
    return false;
  }
}

export async function repositoryIdentity(root) {
  const entries = await Promise.all([root, path.join(root, '.git')].map((entry) => lstat(entry, { bigint: true })));
  if (entries.some((entry) => !entry.isDirectory() || entry.isSymbolicLink() || entry.ino === 0n)) {
    throw Object.assign(new Error('The repository directory changed or cannot be identified.'), { status: 409 });
  }
  return entries.map(({ dev, ino, birthtimeNs }) => `${dev}:${ino}:${birthtimeNs}`).join('/');
}

export async function validateRepository(target) {
  if (!(await hasLocalGitDirectory(target))) throw new Error('Selected path is not a Git repository with local metadata.');
  const marker = path.join(target, '.git');
  if (path.relative(marker, await realpath(marker)) !== '') throw new Error('Linked Git metadata is unsupported.');
  const result = await runGit(target, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
  const paths = result.stdout.trimEnd().split(/\r?\n/);
  if (result.exitCode !== 0 || result.truncated || paths.length !== 3 || paths.some((entry) => !path.isAbsolute(entry))) {
    throw new Error('Git could not verify the selected worktree and metadata.');
  }
  const [top, gitDir, commonDir] = await Promise.all(paths.map((entry) => realpath(entry)));
  if (path.relative(target, top) || path.relative(marker, gitDir) || path.relative(marker, commonDir)) {
    throw new Error('Git worktree or metadata is outside the repository scope.');
  }
}

export function resolveSelectedRepository(workspace, candidate) {
  if (workspace.mode === 'repo' && candidate !== '.') throw new Error('Single repository mode only allows the selected repository.');
  return resolveRepoPath(workspace.root, candidate);
}

export async function resolveRepoPath(selectedRoot, candidate) {
  if (typeof selectedRoot !== 'string' || typeof candidate !== 'string' || candidate.length === 0 || candidate.includes('\0')) {
    throw new Error('A valid repository-relative path is required.');
  }
  if (path.isAbsolute(candidate) || path.win32.isAbsolute(candidate) || hasDrivePrefix(candidate)) throw new Error('Repository path must be relative to the selected root.');
  if (containsTraversal(candidate)) throw new Error('Repository path traversal is not allowed.');
  if (hasWindowsAlias(candidate.split(/[\\/]+/).filter((part) => part && part !== '.'))) throw new Error('Windows repository aliases are not supported.');

  const root = await realpath(selectedRoot);
  const unresolved = path.resolve(root, candidate);
  if (!isWithin(root, unresolved)) {
    throw new Error('Repository path is outside the selected root.');
  }

  let target;
  try {
    target = await realpath(unresolved);
  } catch {
    throw new Error('Repository path does not exist inside the selected root.');
  }
  if (!isWithin(root, target)) {
    throw new Error('Repository path resolves outside the selected root.');
  }
  const info = await lstat(target);
  if (!info.isDirectory()) throw new Error('Repository path must identify a directory.');
  await validateRepository(target);
  return target;
}

export async function resolveGitPath(selectedRoot, candidate) {
  if (typeof selectedRoot !== 'string' || typeof candidate !== 'string' || candidate.length === 0 || candidate.includes('\0')) {
    throw new Error('A valid repository-relative file path is required.');
  }
  if (path.isAbsolute(candidate) || path.win32.isAbsolute(candidate) || hasDrivePrefix(candidate)) throw new Error('File path must be relative to the repository.');
  const separator = process.platform === 'win32' ? /[\\/]+/ : '/';
  const parts = candidate.split(separator).filter((part) => part && part !== '.');
  if (parts.includes('..')) throw new Error('File path traversal is not allowed.');
  if (parts.length === 0 || parts.some((part) => part.toLowerCase() === '.git')) throw new Error('A working tree file path is required.');

  const root = await realpath(selectedRoot);
  if (hasWindowsAlias(parts)) {
    throw new Error('Windows file aliases are not supported.');
  }
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    if (!isWithin(root, current)) throw new Error('File path is outside the repository.');
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() && index !== parts.length - 1) throw new Error('File path cannot pass through a symbolic link.');
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') break;
      throw error;
    }
  }
  const relative = parts.join('/');
  return `:(literal)${relative}`;
}

export async function resolveWorkspaceFile(selectedRoot, candidate, { allowMissing = false } = {}) {
  if (typeof selectedRoot !== 'string' || typeof candidate !== 'string' || candidate.length === 0 || candidate.includes('\0')) {
    throw new Error('A valid repository-relative file path is required.');
  }
  if (path.isAbsolute(candidate) || path.win32.isAbsolute(candidate) || hasDrivePrefix(candidate)) throw new Error('File path must be relative to the repository.');
  if (containsTraversal(candidate)) throw new Error('File path traversal is not allowed.');
  const root = await realpath(selectedRoot);
  const parts = candidate.split(/[\\/]+/).filter((part) => part && part !== '.');
  if (parts.length === 0 || parts.some((part) => part.toLowerCase() === '.git')) throw new Error('This repository path is not available for file backup.');
  if (hasWindowsAlias(parts)) throw new Error('Windows file aliases are not supported.');
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    if (!isWithin(root, current)) throw new Error('File path is outside the repository.');
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error('File path cannot pass through a symbolic link.');
      if (index < parts.length - 1 && !info.isDirectory()) throw new Error('Parent path is not a directory.');
      if (index === parts.length - 1 && !info.isFile()) throw new Error('Selected path must be a regular file.');
    } catch (error) {
      if (error.code === 'ENOENT' && allowMissing) break;
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error('File or parent directory does not exist.');
      throw error;
    }
  }
  return { absolutePath: path.join(root, ...parts), relativePath: parts.join('/') };
}
