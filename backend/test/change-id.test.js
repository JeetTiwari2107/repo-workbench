import test from 'node:test';
import assert from 'node:assert/strict';
import { changeId, refreshChecked } from '../../frontend/src/change-id.js';

test('staged deletion and untracked replacement stay distinct across pages', () => {
  const deleted = { path: 'report.md', staged: true };
  const added = { path: deleted.path, untracked: true };
  const both = [deleted, added];
  assert.notEqual(changeId(deleted), changeId(added));
  for (const files of [both, [added], [deleted], []]) {
    for (const selection of [[deleted], [added], both]) {
      const next = refreshChecked(selection, new Set([deleted.path]), { selectedFiles: both, files });
      assert.deepEqual(next, selection);
    }
  }
  assert.deepEqual(refreshChecked([deleted], new Set([deleted.path]), { selectedFiles: [added], files: [] }), []);
});
