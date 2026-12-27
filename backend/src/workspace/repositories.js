import { lstat, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { runGit } from '../git/git-runner.js';
import { validateRepository } from './paths.js';

const ignoredDirectories = new Set(['.git', 'node_modules', '.local', '.cache', '.codex', 'dist', 'build', 'coverage', 'vendor']);
const maximumRepositories = 200;
const maximumDirectories = 2000;
const maximumEntries = 10_000;
const maximumDepth = 3;

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function hasGitMarker(directory) {
  try {
    await lstat(path.join(directory, '.git'));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function listRepositories(workspace) {
  const root = await realpath(workspace.root);
  if (path.relative(workspace.root, root) !== '') throw Object.assign(new Error('The selected workspace root moved.'), { status: 409 });
  if (workspace.mode === 'repo' || await hasGitMarker(root)) {
    await validateRepository(root);
    return { repositories: [{ id: '.', name: path.basename(root), path: '.' }], incomplete: false };
  }

  const repositories = [];
  const queue = [{ directory: root, relative: '.', depth: 0 }];
  let examined = 0;
  let incomplete = false;
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    if (repositories.length === maximumRepositories) {
      incomplete = true;
      break;
    }
    const current = queue[cursor];
    try {
      const info = await lstat(current.directory);
      const canonical = await realpath(current.directory);
      if (!info.isDirectory() || info.isSymbolicLink() || !isWithin(root, canonical)
        || path.relative(current.directory, canonical) !== '') {
        incomplete = true;
        continue;
      }
      if (current.relative !== '.' && await hasGitMarker(canonical)) {
        await validateRepository(canonical);
        repositories.push({ id: current.relative, name: path.basename(canonical), path: current.relative });
        continue;
      }
      if (examined === maximumEntries) {
        incomplete = true;
        continue;
      }
      for await (const entry of await opendir(canonical)) {
        if (examined === maximumEntries) {
          incomplete = true;
          break;
        }
        examined += 1;
        if (!entry.isDirectory() || entry.isSymbolicLink() || ignoredDirectories.has(entry.name.toLowerCase())) continue;
        if (current.depth === maximumDepth || queue.length > maximumDirectories) {
          incomplete = true;
          break;
        }
        const relative = current.relative === '.' ? entry.name : path.posix.join(current.relative, entry.name);
        queue.push({ directory: path.join(canonical, entry.name), relative, depth: current.depth + 1 });
      }
    } catch {
      incomplete = true;
    }
  }
  repositories.sort((a, b) => a.id.split('/').length - b.id.split('/').length || a.id.localeCompare(b.id));
  return { repositories, incomplete };
}

export async function initializeRepository(root) {
  if (path.relative(root, await realpath(root)) !== '') throw Object.assign(new Error('The selected workspace root moved.'), { status: 409 });
  if (await hasGitMarker(root)) throw Object.assign(new Error('The selected directory is already a Git repository.'), { status: 409 });
  const result = await runGit(root, ['init', '--initial-branch=main']);
  if (result.exitCode !== 0 || result.timedOut) throw Object.assign(new Error('Git could not initialize this directory.'), { status: 400 });
}
