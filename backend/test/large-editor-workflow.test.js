import test from 'node:test';
import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import path from 'node:path';
import { createGitFixture } from './helpers/git-fixture.js';
import { getDiff, getStatus } from '../src/git/repository.js';
import { stagePaths, unstagePaths } from '../src/git/mutations.js';

test('an externally edited large file remains usable when its textual diff exceeds the preview cap', async t => {
  const { root, git } = await createGitFixture(t);
  const name = 'large-editor-fixture.txt';
  const file = path.join(root, name);
  const prefix = Buffer.from('Initial text line in an ordinary editor.\n'.repeat(8192));
  await pipeline(Readable.from(Array.from({ length: 32 }, () => prefix)), createWriteStream(file, { flags: 'wx' }));
  git(['add','--',name]);
  git(['commit','-qm','Initial large text']);
  const additions = Buffer.from('Edited text with an ordinary editor.\n'.repeat(35000));
  await appendFile(file, additions);
  assert.ok((await getStatus(root)).files.some(f => f.path === name && f.unstaged));
  await assert.rejects(getDiff(root, {path:name}), { status: 413, message: /local editor/ });
  await stagePaths(root, [name]);
  assert.ok((await getStatus(root)).files.some(f => f.path === name && f.staged));
  await unstagePaths(root, [name]);
  assert.ok((await getStatus(root)).files.some(f => f.path === name && f.unstaged && !f.staged));
});
