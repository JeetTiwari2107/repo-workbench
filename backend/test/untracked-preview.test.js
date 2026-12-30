import test from 'node:test';
import assert from 'node:assert/strict';
import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createGitFixture } from './helpers/git-fixture.js';
import { readUntrackedPreview } from '../src/workspace/untracked-preview.js';
import { repositoryIdentity } from '../src/workspace/paths.js';
import { workspaceOperations } from '../src/workspace/operations.js';

test('untracked reader rejects detected in-flight changes before releasing bytes', async t => {
  for (const scenario of ['edit', 'replacement', 'late edit', 'trust changed', 'write started', 'abort']) {
    await t.test(scenario, async sub => {
      const { root } = await createGitFixture(sub);
      const file = path.join(root, 'sample.txt');
      await writeFile(file, 'initial synthetic bytes');
      const controller = new AbortController();
      const operations = workspaceOperations();
      const identity = await repositoryIdentity(root);
      operations.setTrust(root, true, identity);
      const guard = operations.readGuard(root, identity);
      await assert.rejects(readUntrackedPreview(root, 'sample.txt', {
        signal: controller.signal,
        checkScope: async () => {
          controller.signal.throwIfAborted();
          guard();
        },
        validateSelection: async () => {},
        checkEligibility: async literal => {
          if (!literal && scenario === 'edit') await writeFile(file, 'edited text with a different size');
          if (!literal && scenario === 'replacement') {
            await rename(file, path.join(root, 'retained.txt'));
            await writeFile(file, 'initial synthetic bytes');
          }
          if (literal && scenario === 'late edit') await writeFile(file, 'edited after handle read');
          if (literal && scenario === 'trust changed') {
            operations.setTrust(root, false, identity);
            operations.setTrust(root, true, identity);
          }
          if (literal && scenario === 'write started') await operations.mutate(root, async () => {}, identity);
          if (!literal && scenario === 'abort') controller.abort();
        },
      }), scenario === 'abort' ? { name: 'AbortError' } : { status: 409 });
    });
  }
});
