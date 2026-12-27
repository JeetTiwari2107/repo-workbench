import path from 'node:path';

export function workspaceOperations() {
  const trusted = new Map();
  const busy = new Set();
  const statuses = new Map();
  const key = (root) => process.platform === 'win32' ? root.toLowerCase() : root;
  const changed = () => Object.assign(new Error('The repository status changed during refresh. Retry the refresh.'), { status: 409 });
  const matches = (entry, scope) => entry && entry.identity === scope.identity && entry.trusted === scope.trusted;

  function invalidate(id) {
    const entry = statuses.get(id);
    if (entry) entry.invalidated = true;
    statuses.delete(id);
  }

  async function status(root, read, fresh, scope) {
    const id = key(root);
    if (!scope || typeof scope.identity !== 'string' || typeof scope.trusted !== 'boolean') throw new TypeError('Status requires repository identity and trust scope.');
    if (busy.has(id)) throw Object.assign(new Error('A repository operation is still running.'), { status: 409 });
    const existing = statuses.get(id);
    if (!fresh && matches(existing, scope) && (existing.pending || existing.expires > Date.now())) return existing.result;
    if (existing) invalidate(id);
    if (statuses.size >= 32) {
      for (const [entryId, entry] of statuses) if (!entry.pending) statuses.delete(entryId);
      if (statuses.size >= 32) throw Object.assign(new Error('Too many simultaneous repository reads.'), { status: 429 });
    }
    const entry = { identity: scope.identity, trusted: scope.trusted, pending: true, expires: 0, invalidated: false };
    entry.result = Promise.resolve().then(read).then((value) => {
      if (entry.invalidated || busy.has(id)) throw changed();
      entry.value = value;
      entry.pending = false;
      entry.expires = Date.now() + 400;
      return value;
    }).catch((error) => {
      if (statuses.get(id) === entry) statuses.delete(id);
      throw error;
    });
    statuses.set(id, entry);
    return entry.result;
  }

  async function mutate(root, operation, identity = null) {
    const id = key(root);
    if (identity !== null && trusted.get(id) !== identity) throw Object.assign(new Error('Trust this repository for Git writes before continuing.'), { status: 403 });
    if (busy.has(id)) throw Object.assign(new Error('A repository operation is already running.'), { status: 409 });
    busy.add(id);
    invalidate(id);
    try { return await operation(); }
    finally {
      invalidate(id);
      busy.delete(id);
    }
  }

  return {
    trusted: (root, identity) => trusted.get(key(root)) === identity,
    setTrust(root, value, identity) {
      invalidate(key(root));
      if (!value) trusted.delete(key(root));
      else {
        if (!trusted.has(key(root)) && trusted.size >= 200) throw new Error('Too many repositories trusted in this session.');
        trusted.set(key(root), identity);
      }
    },
    status,
    statusIsCurrent(root, snapshot, scope) {
      const id = key(root);
      const entry = statuses.get(id);
      return !busy.has(id) && Boolean(matches(entry, scope) && !entry.invalidated && entry.value === snapshot);
    },
    mutate,
    serializeRoot: (root, run) => mutate(path.resolve(root), run),
  };
}
