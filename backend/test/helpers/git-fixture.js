import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.dirname(fileURLToPath(import.meta.url));

export async function createTempDirectory(t, prefix = '.tmp-localgit-fixture-', parent = fixtureDirectory) {
  const root = await mkdtemp(path.join(parent, prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function createGitFixture(t, parent) {
  const root = await createTempDirectory(t, parent ? 'rw-' : '.tmp-localgit-fixture-', parent);
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '--quiet', '-b', 'main']);
  git(['config', 'user.name', 'LocalGit Test']);
  git(['config', 'user.email', 'test@example.invalid']);
  return { root, git };
}
