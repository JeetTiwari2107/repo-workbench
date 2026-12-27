import { createHash } from 'node:crypto';
import { Router } from 'express';
import { getBranches, getDiff, getHistory, getInspectionStatus, getRemotes, getStagedRevision, getStatus, getWorkspaceStatus } from '../git/repository.js';
import { commitChanges, createBranch, fetchRemote, pullFastForward, pushRemote, stagePaths, switchBranch, unstagePaths } from '../git/mutations.js';
import { listRepositories, initializeRepository } from '../workspace/repositories.js';
import { repositoryIdentity, resolveSelectedRepository } from '../workspace/paths.js';
import { readUntrackedPreview } from '../workspace/untracked-preview.js';

const changesPerPage = 100;
const repositoryVersion = identity => createHash('sha256').update(identity).digest('hex');

export function createWorkspaceRouter(workspace, operations) {
  const router = Router();
  async function repositoryPath(req) {
    const candidate = req.body?.repo ?? req.query.repo ?? '.';
    if (typeof candidate !== 'string') throw Object.assign(new Error('Repository selection is invalid.'), { status: 400 });
    return resolveSelectedRepository(workspace, candidate);
  }

  router.get('/', async (_req, res) => {
    res.json(await listRepositories(workspace));
  });
  async function mutate(req, action) {
    const root = await repositoryPath(req);
    const identity = await repositoryIdentity(root);
    return operations.mutate(root, async () => {
      if (req.body?.expectedRepository !== undefined && req.body.expectedRepository !== repositoryVersion(identity)) {
        throw Object.assign(new Error('The selected repository changed. Refresh before retrying.'), { status: 409 });
      }
      const currentStatus = await getStatus(root);
      const expected = req.body?.expectedBranch;
      if (expected !== undefined && currentStatus.branch !== expected) {
        throw Object.assign(new Error('The active branch changed. Refresh before retrying.'), { status: 409 });
      }
      const current = await repositoryPath(req);
      if (root !== current || identity !== await repositoryIdentity(current) || !operations.trusted(root, identity)) {
        throw Object.assign(new Error('The selected repository changed. Verify its location and trust it again.'), { status: 409 });
      }
      return action(root);
    }, identity);
  }

  async function sendStatus(req, res) {
    const { page = '0', fresh } = req.query;
    const selected = req.method === 'POST' ? req.body?.selected : [];
    if (typeof page !== 'string' || !/^\d{1,3}$/.test(page) || !Array.isArray(selected) || selected.length > 50
      || selected.some(name => typeof name !== 'string' || !name || name.includes('\0'))) {
      throw Object.assign(new Error('The changes page or selection is invalid.'), { status: 400 });
    }
    const root = await repositoryPath(req);
    const identity = await repositoryIdentity(root);
    const trusted = operations.trusted(root, identity);
    const read = () => trusted ? getWorkspaceStatus(root) : getInspectionStatus(root);
    const scope = { identity, trusted };
    const snapshot = await operations.status(root, read, fresh === '1', scope);
    if (identity !== await repositoryIdentity(root)) throw Object.assign(new Error('The repository changed during refresh.'), { status: 409 });
    const stillTrusted = operations.trusted(root, identity);
    if (trusted !== stillTrusted || !operations.statusIsCurrent(root, snapshot, scope)) {
      throw Object.assign(new Error('The repository status changed during refresh. Retry the refresh.'), { status: 409 });
    }
    const { files, outputBytes, worktreeState = 'untrusted', ...summary } = snapshot;
    const pages = Math.max(1, Math.ceil(files.length / changesPerPage));
    const currentPage = Math.min(Number(page), pages - 1);
    const offset = currentPage * changesPerPage;
    const wanted = new Set(selected);
    const complete = worktreeState === 'complete';
    const stagedAvailable = complete || worktreeState === 'staged-only';
    res.json({ ...summary, trusted, repositoryVersion: repositoryVersion(identity), worktreeState,
      page: currentPage, pages, offset, files: files.slice(offset, offset + changesPerPage),
      selectedFiles: wanted.size ? files.filter(file => wanted.has(file.path)) : [],
      totalFiles: complete ? files.length : null,
      stagedCount: stagedAvailable ? files.filter(file => file.staged).length : null,
      unstagedCount: complete ? files.filter(file => file.unstaged || file.untracked).length : null });
  }
  router.get('/status', sendStatus);
  router.post('/status', sendStatus);
  router.post('/trust', async (req, res) => {
    if (typeof req.body?.trusted !== 'boolean') throw new Error('Choose whether to trust this repository.');
    const root = await repositoryPath(req);
    const identity = await repositoryIdentity(root);
    if (req.body.expectedRepository !== undefined && req.body.expectedRepository !== repositoryVersion(identity)) {
      throw Object.assign(new Error('The selected repository changed. Refresh before trusting it.'), { status: 409 });
    }
    operations.setTrust(root, req.body.trusted, identity);
    res.json({ trusted: req.body.trusted });
  });
  router.get('/diff', async (req, res) => {
    const staged = req.query.staged === 'true' || req.query.staged === '1';
    const path = req.query.path;
    if (path !== undefined && typeof path !== 'string') throw Object.assign(new Error('File path is invalid.'), { status: 400 });
    const root = await repositoryPath(req);
    const identity = await repositoryIdentity(root);
    if (!operations.trusted(root, identity)) throw Object.assign(new Error('Trust this repository before inspecting working tree files.'), { status: 403 });
    if (req.query.expectedRepository !== undefined && req.query.expectedRepository !== repositoryVersion(identity)) {
      throw Object.assign(new Error('The selected repository changed. Refresh before inspecting the diff.'), { status: 409 });
    }
    const diff = await getDiff(root, { path, staged });
    if (identity !== await repositoryIdentity(root) || !operations.trusted(root, identity)) {
      throw Object.assign(new Error('The selected repository or its trust changed. Refresh before inspecting the diff.'), { status: 409 });
    }
    res.json({ diff });
  });
  router.post('/untracked-preview', async (req, res) => {
    const { path, expectedRepository, expectedBranch } = req.body ?? {};
    if (typeof expectedRepository !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRepository)
      || (expectedBranch !== null && typeof expectedBranch !== 'string')) {
      throw Object.assign(new Error('Refresh Changes before requesting a file preview.'), { status: 400 });
    }

    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    try {
      const root = await repositoryPath(req);
      const identity = await repositoryIdentity(root);
      const guard = operations.readGuard(root, identity);
      if (expectedRepository !== repositoryVersion(identity)) {
        throw Object.assign(new Error('The selected repository changed. Refresh before previewing the file.'), { status: 409 });
      }
      const checkScope = async () => {
        controller.signal.throwIfAborted();
        if (identity !== await repositoryIdentity(root)) {
          throw Object.assign(new Error('The selected repository changed. Refresh before previewing the file.'), { status: 409 });
        }
        guard();
        controller.signal.throwIfAborted();
      };
      const checkEligibility = async (literalPath) => {
        await checkScope();
        const state = await getStatus(root, literalPath);
        await checkScope();
        if (state.branch !== expectedBranch || !state.files.some(file => file.untracked && file.path === path)) {
          throw Object.assign(new Error('This selection is no longer an untracked file on the active branch. Refresh and select it again.'), { status: 409 });
        }
      };
      const preview = await readUntrackedPreview(root, path, { checkScope, checkEligibility, signal: controller.signal,
        validateSelection: async () => {
          if (root !== await repositoryPath(req)) {
            throw Object.assign(new Error('The selected repository changed. Refresh before previewing the file.'), { status: 409 });
          }
        } });
      res.json(preview);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      res.off('close', cancel);
    }
  });

  router.get('/commit-preview', async (req, res) => {
    const root = await repositoryPath(req);
    const identity = await repositoryIdentity(root);
    if (!operations.trusted(root, identity)) return res.status(403).json({ message: 'Trust the repository before reviewing staged changes.' });
    if (req.query.expectedRepository !== undefined && req.query.expectedRepository !== repositoryVersion(identity)) {
      return res.status(409).json({ message: 'The selected repository changed. Refresh before reviewing staged changes.' });
    }
    const revision = await getStagedRevision(root);
    const { files } = await getStatus(root);
    if (revision !== await getStagedRevision(root) || identity !== await repositoryIdentity(root) || !operations.trusted(root, identity)) {
      return res.status(409).json({ message: 'The repository or index changed while preparing the preview. Retry the review.' });
    }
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
    await operations.serializeRoot(workspace.root, async () => {
      const { repositories, incomplete } = await listRepositories(workspace);
      if (incomplete || repositories.length) {
        const message = incomplete ? 'Repository discovery is incomplete. Start with an explicit repository or a narrower workspace folder.'
          : 'The selected workspace already contains a Git repository.';
        throw Object.assign(new Error(message), { status: 409 });
      }
      await initializeRepository(workspace.root);
    });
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
