import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, bootstrapSession, get, isConnectionError, post } from './lib/api.js';
import { UntrackedPreview } from './UntrackedPreview.jsx';

function errorText(error) {
  return error?.message || 'The local operation failed.';
}

function fileState(file) {
  if (file.conflicted) return 'Conflict';
  if (file.untracked) return 'Untracked';
  if (file.staged && file.unstaged) return 'Staged + modified';
  if (file.staged) return 'Staged';
  if (file.unstaged) return 'Modified';
  return 'Changed';
}

function formatBytes(value) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function App() {
  const [session, setSession] = useState(null);
  const [repositories, setRepositories] = useState([]);
  const [discoveryIncomplete, setDiscoveryIncomplete] = useState(false);
  const [repo, setRepo] = useState(null);
  const [status, setStatus] = useState(null);
  const statusRef = useRef(null);
  const fileList = useRef(null);
  const [loadingChangesPage, setLoadingChangesPage] = useState(false);
  const [branches, setBranches] = useState([]);
  const [remotes, setRemotes] = useState([]);
  const [history, setHistory] = useState([]);
  const [historySearch, setHistorySearch] = useState('');
  const [historyOffset, setHistoryOffset] = useState(0);
  const [nextHistory, setNextHistory] = useState(null);
  const [historyState, setHistoryState] = useState('Loading history…');
  const [remoteName, setRemoteName] = useState('');
  const [repoSearch, setRepoSearch] = useState('');
  const [diffChoice, setDiffChoice] = useState(null);
  const [checkedFiles, setCheckedFiles] = useState([]);
  const checkedRef = useRef([]);
  const [activeTab, setActiveTab] = useState('changes');
  const [selectedFile, setSelectedFile] = useState(null);
  const [diff, setDiff] = useState('');
  const [diffLoading, setDiffLoading] = useState(false);
  const [previewRequest, setPreviewRequest] = useState(null);
  const [previewResult, setPreviewResult] = useState(null);
  const [commitMessage, setCommitMessage] = useState('');
  const [commitPreview, setCommitPreview] = useState(null);
  const drafts = useRef(new Map());
  const [branchName, setBranchName] = useState('');
  const [backupConfig, setBackupConfig] = useState(null);
  const [backupManifest, setBackupManifest] = useState([]);
  const [backupPathInput, setBackupPathInput] = useState('');
  const [backupPaths, setBackupPaths] = useState([]);
  const [backupPreview, setBackupPreview] = useState(null);
  const [backupProgress, setBackupProgress] = useState(null);
  const [backupRunning, setBackupRunning] = useState(false);
  const [backupCancelling, setBackupCancelling] = useState(false);
  const [versions, setVersions] = useState([]);
  const [nextVersion, setNextVersion] = useState(null);
  const [restoreSelection, setRestoreSelection] = useState('');
  const [restorePaths, setRestorePaths] = useState([]);
  const [restorePreview, setRestorePreview] = useState(null);
  const [overwritePaths, setOverwritePaths] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [startupError, setStartupError] = useState(null);
  const [statusOffline, setStatusOffline] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const workspaceHeading = useRef(null);
  const focusAfterRetry = useRef(false);
  const connectionInterrupted = useRef(false);
  const [notice, setNotice] = useState('');
  const [lastRefresh, setLastRefresh] = useState(null);
  const [stale, setStale] = useState('');
  const [panelError, setPanelError] = useState('');
  const [diffError, setDiffError] = useState('');
  const [backupError, setBackupError] = useState('');
  const [startupAttempt, setStartupAttempt] = useState(0);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [diffVersion, setDiffVersion] = useState(0);
  const refreshRequest = useRef(null);
  const metadataRequest = useRef(null);
  const operation = useRef(false);
  const backupRequest = useRef(null);
  const retryAt = useRef(0);

  const selectedRepository = useMemo(() => repositories.find((item) => item.id === repo), [repositories, repo]);

  const updateCheckedFiles = useCallback((files) => {
    checkedRef.current = files;
    setCheckedFiles(files);
  }, []);

  const refresh = useCallback(async (quiet = false, force = false, page) => {
    if (repo === null || (quiet && page === undefined && (operation.current || document.hidden || Date.now() < retryAt.current))) return;
    if (refreshRequest.current && !force && page === undefined) return;
    if (page !== undefined) setLoadingChangesPage(true);
    refreshRequest.current?.abort();
    const controller = new AbortController();
    refreshRequest.current = controller;
    const options = { signal: controller.signal };
    const query = `?repo=${encodeURIComponent(repo)}`;
    if (!quiet) {
      metadataRequest.current?.abort();
      const metadataController = new AbortController();
      metadataRequest.current = metadataController;
      const metadataOptions = { signal: metadataController.signal };
      const reads = [
        [get(`/api/workspace/branches${query}`, metadataOptions), (value) => setBranches(value.branches)],
        [get(`/api/workspace/remotes${query}`, metadataOptions), (value) => setRemotes(value.remotes)],
      ];
      setPanelError('');
      for (const [request, apply] of reads) {
        request.then((value) => { if (!metadataController.signal.aborted) apply(value); })
          .catch((failure) => { if (!metadataController.signal.aborted && !isConnectionError(failure)) setPanelError(errorText(failure)); });
      }
    }
    try {
      if (connectionInterrupted.current) await bootstrapSession(controller.signal);
      const previous = statusRef.current;
      const selected = checkedRef.current.map(file => file.path);
      const statusPath = `/api/workspace/status${query}&page=${page ?? previous?.page ?? 0}${force ? '&fresh=1' : ''}`;
      const nextStatus = selected.length
        ? await get(statusPath, { ...options, method: 'POST', body: JSON.stringify({ selected }) })
        : await get(statusPath, options);
      if (controller.signal.aborted) return;
      const changedScope = previous && (previous.repositoryVersion !== nextStatus.repositoryVersion || previous.branch !== nextStatus.branch);
      statusRef.current = nextStatus;
      setStatus(nextStatus);
      if (changedScope || nextStatus.worktreeState !== 'complete') {
        updateCheckedFiles([]);
        setCommitPreview(null);
        setDiffChoice(null);
      } else if (checkedRef.current.length) {
        const requested = new Set(selected);
        const latest = new Map([...nextStatus.selectedFiles, ...nextStatus.files].map(file => [file.path, file]));
        updateCheckedFiles(checkedRef.current.flatMap(file => latest.get(file.path) ?? (requested.has(file.path) ? [] : file)));
      }
      setLastRefresh(new Date());
      connectionInterrupted.current = false;
      setStatusOffline(false);
      setStale('');
      if (force || changedScope) setDiffVersion((version) => version + 1);
      setSelectedFile((current) => !changedScope && current && nextStatus.files.some((item) => item.path === current)
        ? current : nextStatus.files[0]?.path ?? null);
    } catch (failure) {
      if (controller.signal.aborted) return;
      retryAt.current = Date.now() + Math.max(5, failure.retryAfter || 0) * 1000;
      if (isConnectionError(failure)) connectionInterrupted.current = true;
      setStatusOffline(isConnectionError(failure));
      setStale(errorText(failure));
    } finally {
      if (refreshRequest.current === controller) {
        refreshRequest.current = null;
        setLoadingChangesPage(false);
      }
    }
  }, [repo, updateCheckedFiles]);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const initialSession = await bootstrapSession(controller.signal);
        const workspace = await get('/api/workspace', { signal: controller.signal });
        if (controller.signal.aborted) return;
        setStartupError(null);
        connectionInterrupted.current = false;
        setStatusOffline(false);
        setStale('');
        setSession(initialSession);
        setRepositories(workspace.repositories);
        setDiscoveryIncomplete(workspace.incomplete);
        if (workspace.repositories.length) setRepo(workspace.repositories[0].id);
      } catch (failure) {
        if (!controller.signal.aborted) setStartupError(failure);
      } finally {
        if (!controller.signal.aborted) setRetrying(false);
      }
    })();
    return () => controller.abort();
  }, [startupAttempt]);

  useEffect(() => {
    if (retrying || !focusAfterRetry.current) return;
    focusAfterRetry.current = false;
    if (!statusOffline && !startupError) workspaceHeading.current?.focus({ preventScroll: true });
  }, [retrying, statusOffline, startupError]);

  useEffect(() => {
    if (repo === null) return undefined;
    void refresh();
    const timer = setInterval(() => void refresh(true), 5000);
    const visible = () => { if (!document.hidden) void refresh(true); };
    document.addEventListener('visibilitychange', visible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
      refreshRequest.current?.abort();
      metadataRequest.current?.abort();
      refreshRequest.current = null;
    };
  }, [repo, refresh]);

  useEffect(() => {
    if (fileList.current) fileList.current.scrollTop = 0;
  }, [repo, status?.page]);

  const selectedChange = status?.files.find((file) => file.path === selectedFile);
  const selectedChangeKind = selectedChange ? `${selectedChange.index}${selectedChange.worktree}` : '';
  const repositoryVersion = status?.repositoryVersion;
  const previewScope = activeTab === 'changes' && status?.trusted && status.worktreeState === 'complete'
    && !busy && !stale && !statusOffline && !loadingChangesPage
    ? JSON.stringify([repo, repositoryVersion, status.branch]) : null;
  const untrackedFile = selectedChange?.untracked && !selectedChange.staged;
  const previewKey = previewScope && untrackedFile ? JSON.stringify([previewScope, selectedFile]) : null;
  const previewRequested = Boolean(previewRequest && previewRequest.key === previewKey);
  const currentPreview = previewRequested && previewResult?.request === previewRequest ? previewResult : null;

  function requestUntrackedPreview(file) {
    if (!previewScope || !file?.untracked || file.staged) {
      setPreviewRequest(null);
      return;
    }
    setPreviewRequest({
      key: JSON.stringify([previewScope, file.path]),
      params: { repo, path: file.path, expectedRepository: repositoryVersion, expectedBranch: status.branch },
    });
  }

  useEffect(() => {
    const disconnect = () => setPreviewRequest(null);
    window.addEventListener('offline', disconnect);
    return () => window.removeEventListener('offline', disconnect);
  }, []);

  useEffect(() => {
    setPreviewResult(null);
    if (!previewRequest) return undefined;
    if (previewRequest.key !== previewKey) {
      setPreviewRequest(null);
      return undefined;
    }
    const controller = new AbortController();
    api('/api/workspace/untracked-preview', {
      method: 'POST', body: JSON.stringify(previewRequest.params), signal: controller.signal,
    }).then(data => {
      if (!controller.signal.aborted) setPreviewResult({ request: previewRequest, data });
    }).catch(error => {
      if (!controller.signal.aborted) setPreviewResult({ request: previewRequest, error: errorText(error) });
    });
    return () => controller.abort();
  }, [previewRequest, previewKey]);
  const diffKind = diffChoice?.path === selectedFile ? diffChoice.kind : null;
  const showStagedDiff = Boolean(selectedChange?.staged && (!selectedChange.unstaged || diffKind === 'staged'));
  useEffect(() => {
    setDiff('');
    setDiffLoading(false);
    setDiffError('');
    if (activeTab !== 'changes' || !selectedFile || !selectedChangeKind || selectedChangeKind === '??' || repo === null) return undefined;
    const controller = new AbortController();
    setDiffLoading(true);
    const query = new URLSearchParams({ repo, path: selectedFile, staged: showStagedDiff ? 'true' : 'false',
      expectedRepository: repositoryVersion });
    get(`/api/workspace/diff?${query}`, { signal: controller.signal })
      .then((payload) => { if (!controller.signal.aborted) setDiff(payload.diff); })
      .catch((failure) => { if (!controller.signal.aborted) setDiffError(errorText(failure)); })
      .finally(() => { if (!controller.signal.aborted) setDiffLoading(false); });
    return () => controller.abort();
  }, [selectedFile, repo, selectedChangeKind, showStagedDiff, activeTab, diffVersion, repositoryVersion]);

  useEffect(() => {
    if (activeTab !== 'changes' || !selectedFile || !selectedChangeKind || selectedChangeKind === '??') return undefined;
    const timer = setInterval(() => {
      if (!document.hidden && !operation.current && Date.now() >= retryAt.current) setDiffVersion((version) => version + 1);
    }, 15_000);
    return () => clearInterval(timer);
  }, [activeTab, selectedFile, selectedChangeKind]);

  useEffect(() => {
    if (activeTab !== 'history' || repo === null) return undefined;
    const controller = new AbortController();
    setHistoryState('Loading history…');
    const query = new URLSearchParams({ repo, offset: historyOffset, search: historySearch });
    get(`/api/workspace/history?${query}`, { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted) return;
        setHistory(value.commits); setNextHistory(value.nextOffset); setHistoryState('');
      })
      .catch((failure) => { if (!controller.signal.aborted) setHistoryState(errorText(failure)); });
    return () => controller.abort();
  }, [activeTab, repo, historyOffset, historySearch, historyVersion]);

  useEffect(() => {
    if (activeTab !== 'backup' || repo === null) return undefined;
    const controller = new AbortController();
    backupRequest.current = controller;
    setBackupError('');
    const query = new URLSearchParams({ repo });
    if (restoreSelection) query.set('selection', restoreSelection);
    const route = restoreSelection ? '/api/backups/versions/manifest?' : '/api/backups/manifest?';
    const options = { signal: controller.signal };
    for (const [request, apply] of [
      [get('/api/backups/config', options), setBackupConfig],
      [get(route + query, options), (value) => setBackupManifest(value.files)],
    ]) {
      request.then((value) => { if (!controller.signal.aborted) apply(value); })
        .catch((failure) => { if (!controller.signal.aborted) setBackupError(errorText(failure)); });
    }
    return () => controller.abort();
  }, [activeTab, repo, restoreSelection]);

  useEffect(() => {
    if (!backupRunning || !backupPreview) return undefined;
    const controller = new AbortController();
    let timer;
    const query = new URLSearchParams({ repo, previewId: backupPreview.previewId });
    async function poll() {
      try {
        const current = await get('/api/backups/progress?' + query, { signal: controller.signal });
        if (!controller.signal.aborted) setBackupProgress(current);
      } catch { /* The submission response reports terminal errors. */ }
      if (!controller.signal.aborted) timer = setTimeout(poll, 1500);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [backupRunning, backupPreview, repo]);

  async function loadVersions(cursor) {
    if (!beginOperation()) return;
    const query = new URLSearchParams({ repo });
    if (cursor) query.set('cursor', cursor);
    try {
      const history = await get('/api/backups/versions?' + query);
      if (!cursor && restoreSelection) {
        const latest = await get('/api/backups/manifest?repo=' + encodeURIComponent(repo));
        setBackupManifest(latest.files);
        setRestoreSelection('');
        setRestorePaths([]); setRestorePreview(null); setOverwritePaths([]);
      }
      setVersions(current => cursor ? [...current, ...history.versions] : history.versions);
      setNextVersion(history.nextCursor);
      if (!history.versions.length && !cursor) setNotice('No verified backup snapshots are available yet.');
    } catch (failure) { operationFailure(failure); }
    finally { endOperation(); }
  }

  async function selectSnapshot(selection) {
    if (!beginOperation()) return;
    try {
      const query = new URLSearchParams({ repo });
      if (selection) query.set('selection', selection);
      const route = selection ? '/api/backups/versions/manifest?' : '/api/backups/manifest?';
      const manifest = await get(route + query);
      setBackupManifest(manifest.files);
      setRestoreSelection(selection);
      setRestorePaths([]); setRestorePreview(null); setOverwritePaths([]);
    } catch (failure) { operationFailure(failure); }
    finally { endOperation(); }
  }

  function selectRepository(id) {
    if (operation.current || id === repo) return;
    refreshRequest.current?.abort();
    metadataRequest.current?.abort();
    backupRequest.current?.abort();
    retryAt.current = 0;
    drafts.current.set(repo, { commitMessage, branchName });
    const draft = drafts.current.get(id);
    statusRef.current = null;
    setLoadingChangesPage(false);
    setRepo(id); setStatus(null); setBranches([]); setRemotes([]); setHistory([]); setNextHistory(null);
    setHistorySearch(''); setHistoryOffset(0); setHistoryState('Loading history…'); setRemoteName('');
    setSelectedFile(null); setPreviewRequest(null); updateCheckedFiles([]); setDiff(''); setDiffChoice(null); setCommitPreview(null); setCommitMessage(draft?.commitMessage || ''); setBranchName(draft?.branchName || '');
    setBackupConfig(null); setBackupManifest([]); setBackupPathInput(''); setBackupPaths([]); setBackupPreview(null);
    setBackupProgress(null); setVersions([]); setNextVersion(null); setRestoreSelection('');
    setRestorePaths([]); setRestorePreview(null); setOverwritePaths([]);
    setNotice(''); setError(''); setPanelError(''); setStale(''); setStatusOffline(false); setLastRefresh(null);
    setDiffError(''); setBackupError('');
    setActiveTab('changes');
  }

  function beginOperation() {
    if (operation.current || stale) return false;
    operation.current = true;
    setBusy(true); setError(''); setNotice('');
    return true;
  }

  function endOperation() {
    operation.current = false;
    setBusy(false);
  }

  function operationFailure(failure, message = errorText(failure), mayHaveWritten = false) {
    if (isConnectionError(failure)) {
      refreshRequest.current?.abort();
      connectionInterrupted.current = true;
      setStatusOffline(true);
      setStale(errorText(failure));
      if (mayHaveWritten) setError('The connection dropped during the operation. Check whether it completed before trying again.');
      return;
    }
    setError(message);
  }

  async function perform(path, body, successMessage) {
    if (!beginOperation()) return false;
    try {
      await post(path, { repo, expectedBranch: status?.branch, expectedRepository: repositoryVersion, ...body });
      setNotice(successMessage);
      setHistoryVersion((version) => version + 1);
      await refresh(false, true);
      return true;
    } catch (failure) {
      operationFailure(failure, errorText(failure), true);
      if (failure.status === 409) await refresh(false, true);
      return false;
    } finally {
      endOperation();
    }
  }

  async function initializeRepository() {
    if (!beginOperation()) return;
    try {
      await post('/api/workspace/init', {});
      const workspace = await get('/api/workspace');
      setRepositories(workspace.repositories);
      setDiscoveryIncomplete(workspace.incomplete);
      setRepo(workspace.repositories[0]?.id ?? null);
      setNotice('Git repository initialized in the selected folder.');
    } catch (failure) {
      operationFailure(failure, errorText(failure), true);
      if (failure.status === 409) {
        try {
          const workspace = await get('/api/workspace');
          setRepositories(workspace.repositories);
          setDiscoveryIncomplete(workspace.incomplete);
          setRepo(workspace.repositories[0]?.id ?? null);
        } catch {
          setDiscoveryIncomplete(true);
        }
      }
    } finally {
      endOperation();
    }
  }

  function addBackupPath(event) {
    event.preventDefault();
    if (operation.current || backupPreview) return;
    const value = backupPathInput.trim().replaceAll('\\', '/');
    if (!value || backupPaths.includes(value)) return;
    setBackupPaths((items) => [...items, value]);
    setBackupPathInput('');
    setBackupPreview(null);
  }

  async function previewBackup() {
    if (!beginOperation()) return;
    try {
      const preview = await post('/api/backups/preview', { repo, paths: backupPaths });
      setBackupPreview(preview); setBackupProgress(null);
    } catch (failure) { operationFailure(failure); }
    finally { endOperation(); }
  }

  async function startBackup() {
    if (!beginOperation()) return;
    setBackupRunning(true);
    try {
      const result = await post('/api/backups/backup', { repo, previewId: backupPreview.previewId });
      setNotice(result.cleanupPending ? 'Backup saved. Temporary S3 cleanup is pending.' : 'Selected files were backed up to your S3 bucket.');
      setBackupPreview(null); setBackupPaths([]); setBackupProgress(null);
      setRestoreSelection(''); setRestorePaths([]); setRestorePreview(null); setOverwritePaths([]);
      const manifest = await get('/api/backups/manifest?repo=' + encodeURIComponent(repo));
      setBackupManifest(manifest.files);
    } catch (failure) {
      if (failure.payload?.details?.resumable) {
        setBackupProgress({
          phase: 'paused',
          completedBytes: failure.payload.details.completedBytes,
          totalBytes: backupPreview.totalBytes,
        });
      }
      if (failure.status === 409 && !failure.payload?.details?.resumable) {
        setBackupPreview(null); setBackupProgress(null);
      }
      operationFailure(failure, errorText(failure), true);
    } finally {
      setBackupRunning(false);
      endOperation();
    }
  }

  async function cancelBackup() {
    if (backupCancelling || !backupPreview) return;
    setBackupCancelling(true);
    try {
      const result = await post('/api/backups/cancel', { repo, previewId: backupPreview.previewId });
      setNotice(result.pending ? 'Cancelling backup…' : 'Backup preview cancelled.');
      if (!result.pending) { setBackupPreview(null); setBackupProgress(null); }
    } catch (failure) {
      if (failure.status === 409 && /expired/.test(errorText(failure))) {
        setBackupPreview(null); setBackupProgress(null);
      }
      operationFailure(failure);
    } finally { setBackupCancelling(false); }
  }

  async function previewRestore() {
    if (!beginOperation()) return;
    try {
      const preview = await post('/api/backups/restore/preview', { repo, paths: restorePaths, ...(restoreSelection ? { selection: restoreSelection } : {}) });
      setRestorePreview(preview); setOverwritePaths([]);
    } catch (failure) { operationFailure(failure); }
    finally { endOperation(); }
  }

  async function startRestore() {
    if (!beginOperation()) return;
    try {
      await post('/api/backups/restore', { repo, previewId: restorePreview.previewId, confirmOverwritePaths: overwritePaths });
      setNotice('Selected files were restored and verified.');
      setRestorePreview(null); setRestorePaths([]); setOverwritePaths([]);
      setRestoreSelection('');
      const manifest = await get(`/api/backups/manifest?repo=${encodeURIComponent(repo)}`);
      setBackupManifest(manifest.files);
      await refresh(false, true);
    } catch (failure) {
      if (failure.status || isConnectionError(failure)) { setRestorePreview(null); setOverwritePaths([]); }
      const recovery = failure.payload?.details?.recovery;
      operationFailure(failure, recovery?.length ? `${errorText(failure)} ${recovery.join(', ')}` : errorText(failure), true);
    }
    finally { endOperation(); }
  }

  async function retryConnection() {
    if (retrying || busy) return;
    focusAfterRetry.current = true;
    setRetrying(true);
    if (!session || repo === null) {
      setStartupAttempt((value) => value + 1);
      return;
    }
    try { await refresh(false, true); }
    finally { setRetrying(false); }
  }

  const totalFiles = status?.totalFiles;
  const currentBranch = status?.branch || 'Detached HEAD';
  const writesPaused = busy || Boolean(stale);
  const readOnly = writesPaused || loadingChangesPage || status?.worktreeState !== 'complete';
  const selectedRemote = remotes.find((item) => item.name === remoteName);
  const canPull = Boolean(selectedRemote && status?.upstream?.startsWith(`${remoteName}/`));
  const selectedPaths = new Set(checkedFiles.map(file => file.path));
  const stageSelection = checkedFiles.filter(file => file.unstaged || file.untracked || file.conflicted).map(file => file.path);
  const unstageSelection = checkedFiles.filter(file => file.staged).map(file => file.path);

  function toggleFile(file, checked) {
    const next = checked ? [...checkedRef.current, file] : checkedRef.current.filter(item => item.path !== file.path);
    if (checked && new TextEncoder().encode(JSON.stringify(next.map(item => item.path))).length > 48 * 1024) {
      setError('The selected paths are too long to submit together. Select fewer files.');
      return;
    }
    updateCheckedFiles(next);
  }
  const repoFilter = repoSearch.trim().toLowerCase();
  const visibleRepos = repositories.filter((item) => item.id === repo || `${item.name} ${item.path}`.toLowerCase().includes(repoFilter));

  return <div className="shell">
    <header className="topbar">
      <a className="brand" href="/" aria-label="Repo Workbench home"><img className="brand-mark" src="/workbench-mark.png" width="32" height="32" alt="" />Repo Workbench</a>
      <div className="topbar-right"><span className="local-indicator"><i /> Local workspace</span><span className="workspace-label">{session?.workspace?.name || 'Starting…'}</span></div>
    </header>
    <main className="main">
      <section className="intro">
        <div><p className="eyebrow">Your files, your Git</p><h1 ref={workspaceHeading} tabIndex={-1}>Work with your local repository.</h1><p className="lede">Edit the same files in VS Code or another editor. This workspace reads Git directly from disk.</p></div>
        <div className="intro-note"><strong>VS Code</strong><span>Open the folder you selected with <code>--root</code> or <code>--repo</code>. Changes refresh here automatically.</span></div>
      </section>

      {error && <div className="banner error" role="alert">{error}</div>}
      {(startupError || statusOffline) && (
        <section className="connection-notice" aria-busy={retrying}>
          <div className="connection-copy" role="status">
            <strong>{isConnectionError(startupError) || statusOffline ? 'Local server unavailable' : 'Could not open the workspace'}</strong>
            <p>{isConnectionError(startupError) || statusOffline
              ? 'Start or restart the Repo Workbench server, then retry.'
              : errorText(startupError)}</p>
          </div>
          <button type="button" className="button subtle" onClick={retryConnection} disabled={retrying || busy}>
            {retrying ? 'Connecting…' : 'Retry connection'}
          </button>
        </section>
      )}
      {stale && !statusOffline && <div className="banner error" role="status">Working tree may be out of date. {stale}</div>}
      {status?.statusMessage && <div className="banner error" role="status">{status.statusMessage}</div>}
      {panelError && <div className="banner error" role="status">{panelError}</div>}
      {notice && !error && <div className="banner success" role="status">{notice}</div>}

      {!session && !startupError && <div className="loading-card" role="status">Connecting to the local workspace…</div>}
      {discoveryIncomplete && repositories.length > 0 && <p role="status" className="banner">Repository discovery is incomplete. Open a specific repository with <code>--repo</code>, or use a narrower workspace folder.</p>}
      {session && repositories.length === 0 && (discoveryIncomplete
        ? <section className="empty-workspace"><h2>Repository discovery incomplete</h2><p>Some folders could not be inspected within the workspace scan limits. Open a specific repository with <code>--repo</code>, or use a narrower workspace folder.</p></section>
        : <section className="empty-workspace"><div className="empty-icon">⌘</div><h2>No Git repository found</h2><p>Create a Git repository in this selected folder to begin. Existing files stay in place.</p><button className="button primary" onClick={initializeRepository} disabled={writesPaused || session.workspace.mode !== 'root'}>Initialize Git here</button>{session.workspace.mode === 'repo' && <p className="hint">This launch mode expects an existing repository. Restart with <code>--root &lt;directory&gt;</code> to initialize an empty folder.</p>}</section>)}

      {selectedRepository && <>
        <section className="toolbar panel">
          <div className="repository-select"><span className="repo-icon" aria-hidden="true">⌁</span>{repositories.length > 1 ? <div><input type="search" aria-label="Search repositories" placeholder="Search repositories" value={repoSearch} onChange={(event) => setRepoSearch(event.target.value)} /><select aria-label="Repository" value={repo} disabled={busy} onChange={(event) => selectRepository(event.target.value)}>{visibleRepos.map((item) => <option value={item.id} key={item.id}>{item.name} · {item.path}</option>)}</select></div> : <div><strong>{selectedRepository.name}</strong><small>{selectedRepository.path === '.' ? 'Selected repository' : selectedRepository.path}</small></div>}</div>
          <div className="branch-control"><span className="branch-mark" aria-hidden="true">⑂</span><select aria-label="Current branch" value={currentBranch} onChange={(event) => perform('/api/workspace/branch/switch', { name: event.target.value }, `Switched to ${event.target.value}.`)} disabled={!branches.length || readOnly}>{!branches.some((branch) => branch.name === currentBranch) && <option value={currentBranch} disabled>{status?.unborn ? `${currentBranch} (no commits)` : status ? currentBranch : 'Loading branch…'}</option>}{branches.map((branch) => <option key={branch.name} value={branch.name}>{branch.name}</option>)}</select></div>
          <form className="new-branch" onSubmit={async (event) => { event.preventDefault(); if (await perform('/api/workspace/branch/create', { name: branchName }, `Created branch ${branchName}.`)) setBranchName(''); }}><input aria-label="New branch name" placeholder="New branch" value={branchName} onChange={(event) => setBranchName(event.target.value)} disabled={busy} /><button className="button subtle" type="submit" disabled={readOnly || !branchName.trim()}>Create</button></form>
          <div className="remote-actions">{remotes.length > 0 && <><select aria-label="Git remote" value={selectedRemote?.name || ''} disabled={busy} onChange={(event) => setRemoteName(event.target.value)}><option value="">Choose remote</option>{remotes.map((remote) => <option key={remote.name}>{remote.name}</option>)}</select><button className="button subtle" onClick={() => perform('/api/workspace/remote/fetch', { name: remoteName }, `Fetched from ${remoteName}.`)} disabled={readOnly || !selectedRemote}>Fetch</button><button className="button subtle" onClick={() => perform('/api/workspace/remote/pull', { name: remoteName }, `Pulled from ${remoteName}.`)} disabled={readOnly || !canPull}>Pull</button><button className="button primary" onClick={() => perform('/api/workspace/remote/push', { name: remoteName, remoteRevision: selectedRemote.revision }, `Pushed ${currentBranch} to ${remoteName}.`)} disabled={readOnly || !selectedRemote || !status?.branch || status.unborn}>Push</button></>}</div>
          {selectedRemote && <p className="toolbar-note">{selectedRemote.name} · Fetch: {selectedRemote.urls.join(', ')} · Push: {selectedRemote.pushUrls.join(', ')}{!canPull && ' · Pull requires this branch’s upstream remote'}</p>}
        </section>
        {status && !status.trusted && <section className="banner" aria-label="Repository trust"><p>History and branches are available for inspection. Working tree changes and Git writes require trust because repository hooks and filters can run local programs.</p><button className="button subtle" disabled={writesPaused} onClick={() => perform('/api/workspace/trust', { trusted: true }, 'Repository trusted for this server session.')}>Trust repository for Git writes</button></section>}

        <nav className="tabs" aria-label="Workspace sections"><button className={activeTab === 'changes' ? 'active' : ''} aria-pressed={activeTab === 'changes'} onClick={() => setActiveTab('changes')}>Changes{totalFiles != null && <> <span>{totalFiles}</span></>}</button><button className={activeTab === 'history' ? 'active' : ''} aria-pressed={activeTab === 'history'} onClick={() => setActiveTab('history')}>History</button><button className={activeTab === 'backup' ? 'active' : ''} aria-pressed={activeTab === 'backup'} onClick={() => setActiveTab('backup')}>S3 backup</button></nav>

        {activeTab === 'changes' && <section className="change-layout">
          <aside className="file-panel panel">
            <div className="panel-heading working-tree-heading"><div><h2>Working tree</h2><span>{totalFiles != null ? `${totalFiles} changed ${totalFiles === 1 ? 'file' : 'files'}` : status ? 'Change count unavailable' : 'Loading changes…'}</span></div><button className="icon-button" title="Refresh" onClick={() => refresh(false, true)} disabled={busy} aria-label="Refresh status">↻</button></div>
            <div className="file-list" ref={fileList} aria-busy={loadingChangesPage}>
              {status?.files.map((file) => <div className="file-row" key={file.path}><input type="checkbox" aria-label={`Select ${file.path}`} checked={selectedPaths.has(file.path)} disabled={readOnly || (!selectedPaths.has(file.path) && checkedFiles.length >= 50)} onChange={(event) => toggleFile(file, event.target.checked)} /><button className={`file-item ${selectedFile === file.path ? 'selected' : ''}`} onClick={() => { setSelectedFile(file.path); setDiffChoice(null); requestUntrackedPreview(file); }}><span className={`file-status ${file.conflicted ? 'conflict' : file.untracked ? 'new' : file.staged ? 'staged' : ''}`}>{file.conflicted ? '!' : file.untracked ? 'U' : file.staged ? 'S' : 'M'}</span><span className="file-name" title={file.path}>{file.path}</span><span className="file-kind">{fileState(file)}</span></button></div>)}
              {status && status.files.length === 0 && <div className="file-empty"><strong>{
                status.worktreeState === 'complete' ? 'Working tree clean' : status.worktreeState === 'untrusted'
                  ? 'Working tree inspection needs trust' : status.worktreeState === 'staged-only' ? 'No staged changes' : 'Staged changes unavailable'
              }</strong></div>}
            </div>
            {status?.pages > 1 && <nav className="changes-pages" aria-label="Changed file pages">
              <button className="button subtle" disabled={busy || status.page === 0}
                onClick={() => refresh(true, false, status.page - 1)}>Previous files</button>
              <select aria-label="Changes page" value={status.page} disabled={busy}
                onChange={event => refresh(true, false, Number(event.target.value))}>
                {Array.from({ length: status.pages }, (_, page) => <option key={page} value={page}>{page + 1} of {status.pages}</option>)}
              </select>
              <button className="button subtle" disabled={busy || status.page + 1 === status.pages}
                onClick={() => refresh(true, false, status.page + 1)}>Next files</button>
            </nav>}
            <div className="stage-controls">
              {checkedFiles.length > 0 && <p className="hint change-selection" role="status">{checkedFiles.length} selected across all pages</p>}
              <div className="group-title"><span>Unstaged changes</span><span>{status?.unstagedCount ?? 'Unavailable'}</span></div>
              <button className="button subtle full" disabled={!stageSelection.length || readOnly} onClick={() => perform('/api/workspace/stage', { paths: stageSelection }, 'Selected files staged.')}>Stage selected</button>
              <div className="group-title staged-title"><span>Staged changes</span><span>{status?.stagedCount ?? 'Unavailable'}</span></div>
              <button className="button subtle full" disabled={!unstageSelection.length || readOnly} onClick={() => perform('/api/workspace/unstage', { paths: unstageSelection }, 'Selected files unstaged.')}>Unstage selected</button>
              <form className="commit-form" onSubmit={async (event) => { event.preventDefault(); if (!commitPreview || operation.current) return; if (await perform('/api/workspace/commit', { message: commitMessage, revision: commitPreview.revision }, 'Commit created.')) setCommitMessage(''); setCommitPreview(null); }}>
                <label htmlFor="commit-message">Commit message</label><input id="commit-message" value={commitMessage} onChange={(event) => setCommitMessage(event.target.value)} placeholder="Describe your changes" maxLength={4000} disabled={busy} />
                <button className="button subtle" type="button" disabled={readOnly || !status?.stagedCount} onClick={async () => {
                  if (!beginOperation()) return;
                  setCommitPreview(null);
                  try { setCommitPreview(await get(`/api/workspace/commit-preview?${new URLSearchParams({ repo, expectedRepository: repositoryVersion })}`)); }
                  catch (failure) { setError(errorText(failure)); }
                  finally { endOperation(); }
                }}>Review staged files</button>
                {commitPreview && <div className="preview-box"><strong>Commit preview ({commitPreview.paths.length})</strong><ul>{commitPreview.paths.map((file) => <li key={file}>{file}</li>)}</ul></div>}
                <button className="button primary full" type="submit" disabled={readOnly || !commitPreview?.paths.length || !commitMessage.trim()}>Commit {commitPreview ? `(${commitPreview.paths.length})` : ''}</button>
              </form>
            </div>
          </aside>
          <section className="diff-panel panel">
            <div className="panel-heading diff-heading"><div><strong>{selectedFile || 'Diff preview'}</strong><span>{selectedFile ? `${selectedChange ? fileState(selectedChange) : ''} · ${status?.branch || 'detached'}` : 'Select a changed file'}</span></div></div>
            {selectedChange?.staged && selectedChange.unstaged && <div className="diff-switch"><button className="button subtle" aria-pressed={diffKind === 'staged'} onClick={() => setDiffChoice({ path: selectedFile, kind: 'staged' })}>Staged diff</button><button className="button subtle" aria-pressed={diffKind !== 'staged'} onClick={() => setDiffChoice({ path: selectedFile, kind: 'unstaged' })}>Unstaged diff</button></div>}
            <div className="diff-content">{diffError ? <p role="status" className="hint">{diffError}</p> : diffLoading ? <div className="center-muted">Loading diff…</div> : !selectedFile ? <div className="center-muted">Choose a file to inspect its diff.</div> : untrackedFile ? (
              <UntrackedPreview available={Boolean(previewKey)} requested={previewRequested} result={currentPreview}
                onPreview={() => requestUntrackedPreview(selectedChange)} onClose={() => setPreviewRequest(null)}
                formatBytes={formatBytes} />
            ) : diff ? <pre className="diff-code">{diff.split('\n').map((line, index) => <span className={line.startsWith('+') && !line.startsWith('+++') ? 'diff-add' : line.startsWith('-') && !line.startsWith('---') ? 'diff-remove' : line.startsWith('@@') ? 'diff-hunk' : ''} key={index}>{line}{'\n'}</span>)}</pre> : <div className="center-muted">No text diff is available for this file.</div>}</div>
          </section>
        </section>}

        {activeTab === 'history' && <section className="history-panel panel"><div className="panel-heading"><div><strong>Commit history</strong><input type="search" aria-label="Search commit messages" placeholder="Search commit messages" maxLength={100} value={historySearch} onChange={(event) => { setHistorySearch(event.target.value); setHistoryOffset(0); }} /></div><button className="icon-button" onClick={() => setHistoryVersion((version) => version + 1)} aria-label="Refresh history">↻</button></div>{historyState && <p className="hint" role="status">{historyState}</p>}{history.length ? <div className="history-list">{history.map((commit) => <article className="history-item" key={commit.hash}><span className="timeline-dot" /><div><strong>{commit.subject}</strong><p>{commit.author} · {new Date(commit.date).toLocaleString()}</p></div><code>{commit.hash.slice(0, 8)}</code></article>)}</div> : !historyState && <div className="file-empty"><strong>{historySearch ? 'No matching commits' : 'No commits yet'}</strong></div>}<div className="diff-switch"><button className="button subtle" disabled={!!historyState || historyOffset === 0} onClick={() => setHistoryOffset((offset) => Math.max(0, offset - 30))}>Newer</button><button className="button subtle" disabled={!!historyState || nextHistory === null} onClick={() => setHistoryOffset(nextHistory)}>Older</button></div></section>}

        {activeTab === 'backup' && <section className="backup-workspace">
          {backupError && <p role="status" className="hint">{backupError}</p>}
          <div className="backup-panel panel"><div className="backup-icon">☁</div><div className="backup-intro"><p className="eyebrow">Personal storage</p><h2>S3 backups</h2><p>Back up only files you select to your S3-compatible bucket. Git remains the shared history; these personal backups are private to your bucket.</p>{backupConfig?.configured && backupConfig.enabled ? <p className="config-state"><i className="green-dot" /> S3 enabled · {backupConfig.region} · credentials stay on this machine</p> : <p className="config-state muted">S3 is optional and currently disabled. Set <code>LOCAL_GIT_S3_BUCKET</code> and your AWS profile or environment credentials, then restart Repo Workbench.</p>}</div></div>
          <div className="backup-columns">
            <section className="panel backup-card"><div className="panel-heading"><div><strong>Back up files</strong><span>Choose repository-relative paths</span></div></div><div className="backup-card-body">
              <form className="backup-path-form" onSubmit={addBackupPath}><input aria-label="File path to back up" placeholder="assets/video.mp4" value={backupPathInput} onChange={(event) => setBackupPathInput(event.target.value)} disabled={busy || Boolean(backupPreview) || !backupConfig?.enabled} /><button className="button subtle" type="submit" disabled={busy || Boolean(backupPreview) || !backupConfig?.enabled || !backupPathInput.trim()}>Add</button></form>
              {backupPaths.length > 0 && <div className="selected-paths">{backupPaths.map((item) => <div className="selected-path" key={item}><code>{item}</code><button aria-label={`Remove ${item}`} disabled={busy || Boolean(backupPreview)} onClick={() => { setBackupPaths((paths) => paths.filter((path) => path !== item)); setBackupPreview(null); }}>×</button></div>)}</div>}
              <button className="button primary" onClick={previewBackup} disabled={!backupConfig?.enabled || !backupPaths.length || Boolean(backupPreview) || writesPaused}>Preview selected files</button>
              {backupPreview && <div className="preview-box"><strong>Ready to upload · {formatBytes(backupPreview.totalBytes)}</strong>{backupPreview.files.map((item) => <div className="preview-file" key={item.path}><code>{item.path}</code><span>{formatBytes(item.size)} · SHA-256 {item.sha256.slice(0, 12)}…</span></div>)}<button className="button primary" onClick={startBackup} disabled={writesPaused || backupCancelling}>{backupProgress?.phase === 'paused' ? 'Resume backup' : 'Back up these files'}</button>
                <button className="button subtle" onClick={cancelBackup} disabled={backupCancelling || statusOffline || (busy && !backupRunning)}>{backupCancelling ? 'Cancelling…' : 'Cancel backup'}</button>
                {(backupRunning || backupProgress?.phase === 'paused') && <div className="backup-progress" role="status">
                  <progress aria-label="Backup upload progress" value={backupProgress?.completedBytes || 0} max={backupPreview.totalBytes || 1} />
                  <span>{formatBytes(backupProgress?.completedBytes || 0)} of {formatBytes(backupPreview.totalBytes)} uploaded{backupProgress?.phase === 'paused' && ' · Upload paused. Resume with this preview.'}</span>
                </div>}
              </div>}
              <p className="hint small-hint">Credentials, .env files, .git, SSH keys, and local settings are blocked. Files up to 2 GiB each are streamed and hash-checked.</p>
            </div></section>
            <section className="panel backup-card"><div className="panel-heading"><div><strong>Restore files</strong><span>{backupManifest.length} files in the remote manifest</span></div><button className="icon-button" aria-label="Refresh manifest" disabled={writesPaused || !backupConfig?.enabled} onClick={() => selectSnapshot(restoreSelection)}>↻</button></div><div className="backup-card-body">
              {backupConfig?.enabled && <div className="backup-history">
                <button className="button subtle" disabled={busy} onClick={() => loadVersions()}>{restoreSelection ? 'Reload history and show latest' : 'Load backup history'}</button>
                {versions.length > 0 && <label>Backup snapshot <select value={restoreSelection} disabled={busy} onChange={event => selectSnapshot(event.target.value)}>
                  <option value="">Latest backup</option>
                  {versions.map(version => <option key={version.id} value={version.selection}>{new Date(version.updatedAt).toLocaleString()} · {version.context?.branch || 'No recorded branch'}{version.context?.commit ? ' · ' + version.context.commit.slice(0, 8) : ''}</option>)}
                </select></label>}
                {nextVersion && <button className="button subtle" disabled={busy} onClick={() => loadVersions(nextVersion)}>Older snapshots</button>}
              </div>}
              {backupManifest.length ? <div className="manifest-list">{backupManifest.map((item) => <label className="manifest-item" key={item.path}><input type="checkbox" checked={restorePaths.includes(item.path)} disabled={busy} onChange={(event) => { setRestorePaths((paths) => event.target.checked ? [...paths, item.path] : paths.filter((path) => path !== item.path)); setRestorePreview(null); }} /><span><code>{item.path}</code><small>{formatBytes(item.size)} · SHA-256 {item.sha256.slice(0, 12)}…</small></span></label>)}</div> : <p className="center-muted compact">No backup manifest found for this repository.</p>}
              <button className="button subtle" onClick={previewRestore} disabled={!restorePaths.length || writesPaused}>Preview restore</button>
              {restorePreview && <div className="preview-box"><strong>Restore preview</strong>{restorePreview.files.map((item) => <div className="restore-file" key={item.path}><div><code>{item.path}</code><span>{item.exists ? item.overwriteRequired ? 'Local file differs' : 'Local file matches' : 'File will be created'}</span></div>{item.overwriteRequired && <label className="overwrite-confirm"><input type="checkbox" checked={overwritePaths.includes(item.path)} disabled={busy} onChange={(event) => setOverwritePaths((paths) => event.target.checked ? [...paths, item.path] : paths.filter((path) => path !== item.path))} /> Confirm overwrite of this exact file</label>}</div>)}<button className="button primary" onClick={startRestore} disabled={writesPaused || restorePreview.files.some((item) => item.overwriteRequired && !overwritePaths.includes(item.path))}>Restore selected files</button></div>}
            </div></section>
          </div>
          <p className="hint s3-footnote">Restores are streamed to temporary files, checked against the manifest SHA-256, then written into this repository. Changed files require individual confirmation.</p>
        </section>}

        <footer className="workspace-footer"><span>{lastRefresh ? `Working tree refreshed at ${lastRefresh.toLocaleTimeString()}` : 'Waiting for working tree status'}</span><span>{stale ? 'Git writes paused until refresh' : status?.worktreeState === 'complete' ? 'Git writes enabled' : 'Read-only Git inspection'}</span></footer>
      </>}
    </main>
  </div>;
}

export default App;
