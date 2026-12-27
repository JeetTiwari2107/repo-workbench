import { Router } from 'express';
import { getBranches, getDiff, getHistory, getInspectionStatus, getRemotes, getStagedRevision, getStatus } from '../git/repository.js';
import { commitChanges, createBranch, fetchRemote, pullFastForward, pushRemote, stagePaths, switchBranch, unstagePaths } from '../git/mutations.js';
import { listRepositories, initializeRepository } from '../workspace/repositories.js';
import { repositoryIdentity, resolveSelectedRepository } from '../workspace/paths.js';

export function createWorkspaceRouter(workspace, operations) {
  const router = Router();
  async function repositoryPath(req) {
    const candidate = req.body?.repo ?? req.query.repo ?? '.';
    if (typeof candidate !== 'string') throw Object.assign(new Error('Repository selection is invalid.'), { status: 400 });
    return resolveSelectedRepository(workspace, candidate);
  }

  router.get('/', async (_req, res) => {
    res.json({ repositories: await listRepositories(workspace) });
  });
  async function mutate(req, action) {
    const root = await repositoryPath(req);
    const identity = await repositoryIdentity(root);
    return operations.mutate(root, async () => {
      const expected = req.body?.expectedBranch;
      if (expected !== undefined && (await getStatus(root)).branch !== expected) {
        throw Object.assign(new Error('The active branch changed. Refresh before retrying.'), { status: 409 });
      }
      const current = await repositoryPath(req);
      if (root !== current || identity !== await repositoryIdentity(current) || !operations.trusted(root, identity)) {
        throw Object.assign(new Error('The selected repository changed. Verify its location and trust it again.'), { status: 409 });
      }
      return action(root);
    }, identity);
  }

  router.get('/status', async (req, res) => {
    const root = await repositoryPath(req);
    const identity = await repositoryIdentity(root);
    const trusted = operations.trusted(root, identity);
    const read = () => trusted ? getStatus(root) : getInspectionStatus(root);
    const scope = { identity, trusted };
    const snapshot = await operations.status(root, read, req.query.fresh === '1', scope);
    if (identity !== await repositoryIdentity(root)) throw Object.assign(new Error('The repository changed during refresh.'), { status: 409 });
    const stillTrusted = operations.trusted(root, identity);
    if (trusted !== stillTrusted || !operations.statusIsCurrent(root, snapshot, scope)) {
      throw Object.assign(new Error('The repository status changed during refresh. Retry the refresh.'), { status: 409 });
    }
    res.json({ ...snapshot, trusted });
  });
  router.post('/trust', async (req, res) => {
    if (typeof req.body?.trusted !== 'boolean') throw new Error('Choose whether to trust this repository.');
    const root = await repositoryPath(req);
    operations.setTrust(root, req.body.trusted, await repositoryIdentity(root));
    res.json({ trusted: req.body.trusted });
  });
  router.get('/diff', async (req, res) => {
    const staged = req.query.staged === 'true' || req.query.staged === '1';
    const path = req.query.path;
    if (path !== undefined && typeof path !== 'string') throw Object.assign(new Error('File path is invalid.'), { status: 400 });
    const root = await repositoryPath(req);
    if (!operations.trusted(root, await repositoryIdentity(root))) throw Object.assign(new Error('Trust this repository before inspecting working tree files.'), { status: 403 });
    res.json({ diff: await getDiff(root, { path, staged }) });
  });
  router.get('/commit-preview', async (req, res) => {
    const root = await repositoryPath(req);
    if (!operations.trusted(root, await repositoryIdentity(root))) return res.status(403).json({ message: 'Trust the repository before reviewing staged changes.' });
    const revision = await getStagedRevision(root);
    const { files } = await getStatus(root);
    if (revision !== await getStagedRevision(root)) return res.status(409).json({ message: 'The index changed while preparing the preview. Retry the review.' });
    res.json({ revision, paths: files.filter((file) => file.staged).map((file) => file.path) });
  });
  router.get('/history', async (req, res) => {
    const { offset = '0', search = '' } = req.query;
    if (typeof offset !== 'string' || !/^\d{1,5}$/.test(offset)
      || typeof search !== 'string' || search.length > 100 || search.includes('\0')) {
      throw Object.assign(new Error('History page or search is invalid.'), { status: 400 });
    }
    const commits = await getHistory(await repositoryPath(req), 31, { offset: Number(offset), search });
    res.json({ commits: commits.slice(0, 30), nextOffset: commits.length > 30 ? Number(offset) + 30 : null });
  });
  router.get('/branches', async (req, res) => res.json({ branches: await getBranches(await repositoryPath(req)) }));
  router.get('/remotes', async (req, res) => res.json({ remotes: await getRemotes(await repositoryPath(req)) }));

  router.post('/init', async (_req, res) => {
    if (workspace.mode !== 'root') throw Object.assign(new Error('Initialize a repository from an explicitly selected root folder.'), { status: 400 });
    await operations.serializeRoot(workspace.root, () => initializeRepository(workspace.root));
    res.status(201).json({ initialized: true });
  });
  router.post('/stage', async (req, res) => {
    await mutate(req, (root) => stagePaths(root, req.body?.paths));
    res.json({ staged: true });
  });
  router.post('/unstage', async (req, res) => {
    await mutate(req, (root) => unstagePaths(root, req.body?.paths));
    res.json({ unstaged: true });
  });
  router.post('/commit', async (req, res) => {
    await mutate(req, (root) => commitChanges(root, req.body?.message, req.body?.revision));
    res.json({ committed: true });
  });
  router.post('/branch/create', async (req, res) => {
    await mutate(req, (root) => createBranch(root, req.body?.name));
    res.status(201).json({ created: true });
  });
  router.post('/branch/switch', async (req, res) => {
    await mutate(req, (root) => switchBranch(root, req.body?.name));
    res.json({ switched: true });
  });
  router.post('/remote/fetch', async (req, res) => {
    await mutate(req, (root) => fetchRemote(root, req.body?.name));
    res.json({ fetched: true });
  });
  router.post('/remote/pull', async (req, res) => {
    await mutate(req, (root) => pullFastForward(root, req.body?.name));
    res.json({ pulled: true });
  });
  router.post('/remote/push', async (req, res) => {
    await mutate(req, (root) => pushRemote(root, req.body?.name, req.body?.remoteRevision));
    res.json({ pushed: true });
  });

  return router;
}
