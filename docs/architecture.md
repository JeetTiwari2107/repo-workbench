# Architecture

Repo Workbench runs as a single-machine Git interface. The repository remains an ordinary working tree. The root project page is static and does not load the API or process repository files.

| Layer | Responsibility |
| --- | --- |
| `frontend/` | React interface, built with Vite. It shows repository and branch controls, status, diffs, history, and optional S3 flows. |
| `backend/src/app.js` | Express API and production static serving. It listens on `127.0.0.1`, checks local Host and Origin headers, rate-limits API traffic, and uses a per-process CSRF token for mutations. |
| `backend/src/workspace/` | Resolves the explicit repository or root selection, validates project-relative paths, manages trust and mutation serialization, and scopes status snapshots by repository identity and trust. |
| `backend/src/git/` | Runs bounded Git subprocesses with argument lists. Git provides repository state and carries out approved Git actions. |
| `backend/src/storage/` | Streams manual backups and restores. Stores per-repository association metadata locally and file manifests and objects in the configured bucket. |

## Git flow

In repository mode, one selected repository is available. In root mode, choose a repository discovered beneath the selected folder. Repository paths and Git metadata are revalidated. The app supports ordinary in-tree Git metadata and rejects paths that escape the selected scope.

Trust is held in memory for the active server session and scoped to repository identity. Before trust, the interface can show inspection metadata such as branch and history. Full working-tree status, diffs and Git mutations require trust. Trusted Git configuration can run local programs. Git writes are serialized per repository. The commit preview binds the reviewed staged state, and the push controls show the configured destination. Pull accepts fast-forward updates only.

Status refreshes are advisory snapshots of the working tree. The server checks repository identity and trust before returning a status result. Concurrent writes or invalidated reads can produce a conflict instead of returning stale data. The interface pauses writes when status is stale and offers another read. A connection retry does not replay an interrupted mutation.

Untracked text preview uses a token-protected local request tied to the active repository and branch. The server checks a fresh full status and rechecks the selected path's eligibility before releasing bytes. It opens one regular file read-only, validates the handle and path before and after the bounded read, and rejects links, private paths and unsupported text. A trust change or app mutation invalidates an in-flight preview. The frontend renders the UTF-8 result as text and discards it when the selection or scope changes.

## Optional backup flow

The browser sends user-selected relative paths to the loopback API. The backend reads files and accesses the bucket through the AWS SDK. The browser receives configuration status and preview or manifest information. Bucket credentials and provider tokens remain with the local process.

Backup streams selected files into staging objects, verifies byte count and SHA-256 against the preview, then copies verified data into hash-keyed objects. The app conditionally updates the current snapshot manifest using the prior ETag or an absence condition. Restore first stages and checks the selected objects against that manifest. It revalidates destination files, requires precise overwrite confirmation, and attempts rollback if an installation step fails.

See [S3 backup and restore](s3-backup.md) for provider assumptions and [restore recovery](recovery.md) for manual recovery steps.
