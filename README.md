# Repo Workbench

Repo Workbench is a local-first interface for real Git repositories. Review changes and operate on the same working tree you use in your editor. Personal backup to an S3-compatible bucket is optional and runs only when you select files and request a transfer.

## Run locally

Use **Node.js 24.x** (the CI target), npm, and **Git 2.40 or newer**. Start from the provided Repo Workbench checkout or an extracted source package. Run these commands in that directory:

```powershell
npm run setup
npm start -- --repo "C:\work\your-project"
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). To browse repositories under a folder, start with `--root` instead:

```powershell
npm start -- --root "D:\workspaces"
```

Use one selector per launch. `npm run setup` installs locked backend and frontend dependencies and builds the production interface. For development, run `npm run dev -- --repo <path>` or `npm run dev -- --root <path>`. See the [step-by-step tutorial](docs/tutorial.md).

## What you can do

- Review branches, history, staged and unstaged changes, and diffs.
- Stage and unstage files, review the staged selection, and commit.
- Create or switch branches, fetch, pull with fast-forward only, and push without force.
- Back up or restore explicitly selected files in personal S3-compatible storage. The app compares SHA-256 and size against its manifest before restoring data.

## Safety and limitations

- The API binds to loopback and checks the request host and origin. Keep it local and avoid exposing it through a reverse proxy or tunnel.
- Full working-tree inspection and Git writes require per-session repository trust. Trust a repository only if you are prepared to run its Git hooks, filters and other local Git configuration.
- The app expects an ordinary working tree with its own in-tree `.git` directory. Linked worktrees and externally stored Git metadata are unsupported.
- A failed connection check pauses Git writes until a successful refresh. **Retry** reloads workspace state. If a connection drops during a write, check the repository before deciding whether to repeat it.
- Git uses your configured local Git identity and remote authentication. S3 credentials stay in the local AWS SDK provider chain. Review the [backup setup and limits](docs/s3-backup.md), [restore recovery guide](docs/recovery.md) and [security policy](SECURITY.md).

## Verify and develop

```powershell
npm test
npm run build
npm run verify
```

`npm run verify` writes a sanitized local report to `artifacts/verification.json`. `npm run benchmark` runs a bounded synthetic local workload. To check current npm advisories against the lockfiles, run `npm run verify -- --audit` with access to the package registry. The test matrix includes disposable Git repositories, local file transport and mock storage. Those checks do not establish live AWS permissions, endpoint compatibility or transfer performance. CI definitions are in `.github/workflows/`.

To run the optional 288 MiB backup and restore fixture, set the environment variable REPO_WORKBENCH_LARGE_FILE_TEST to 1 for one run of node --test backend/test/s3-large-file.test.js. The test uses a disk-backed S3 mock and temporary Git repositories. Allow at least 1 GiB of temporary disk space.

The [architecture guide](docs/architecture.md) describes the frontend, API, Git and storage boundaries. The root `index.html` is a static project page. The installed app serves the built `frontend/` interface.

## License

[MIT](LICENSE). Dependencies retain their own license terms.

The static project page is available at [jeettiwari2107.github.io/repo-workbench](https://jeettiwari2107.github.io/repo-workbench/).
