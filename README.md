# Repo Workbench

Repo Workbench is an open-source, local-first Git workspace that runs in your browser and works with the same files you edit in VS Code or another editor. Use it to review changes, stage files, make commits, and manage branches and remotes. Optional personal S3 backups capture selected files, including uncommitted changes and large files, independently of Git history.

[Project website](https://jeettiwari2107.github.io/repo-workbench/) · [Step-by-step tutorial](docs/tutorial.md) · [MIT license](LICENSE)

## Install and run

Install **Node.js 24.x** with npm and **Git 2.40 or newer**. Node.js 24 is the version used in GitHub CI. In a terminal, check that `node --version`, `npm --version`, and `git --version` work.

```sh
git clone https://github.com/JeetTiwari2107/repo-workbench.git
cd repo-workbench
npm run setup
```

`npm run setup` installs the locked backend and frontend dependencies and builds the browser interface. It needs access to the npm registry. Basic local Git features need no Repo Workbench account or S3 credentials.

Start the app from the checkout. Replace the example with the path to your own Git repository.

**Windows (PowerShell)**

```powershell
npm start -- --repo "C:\work\your-project"
```

**macOS or Linux**

```sh
npm start -- --repo "$HOME/work/your-project"
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000) and keep the terminal running. Stop it with **Ctrl+C**. You can use `npm start -- --repo .` to explore the Repo Workbench checkout itself.

| Launch option | What opens |
| --- | --- |
| `--repo <path>` | One existing Git working tree. Point it to the repository directory containing `.git/`. |
| `--root <path>` | A workspace folder in which Repo Workbench looks for repositories. If a complete scan finds none, **Initialize Git here** can create a repository in that folder. For incomplete discovery, use an explicit repository or a narrower workspace folder. |

Use one option per launch. The [project website](https://jeettiwari2107.github.io/repo-workbench/) introduces the project. The Git workspace opens at the local address printed by your terminal.

## Your first Git workflow

1. Open the same repository in your editor and make a change. Branch and history inspection are available before you enable trust. Choose **Trust repository for Git writes** to inspect working-tree changes and make Git operations available for that repository in this server session.
2. In **Changes**, select a file to inspect the diff. Stage only the files that belong in your commit. You can unstage them without undoing the edits on disk.
3. Choose **Review staged files**. Check the selection, enter a commit message, and commit. If the Git index changes after the review, review the staged files again.
4. Use **History** to find commits. Use the branch controls to create or switch branches.
5. For a configured Git remote, check the displayed destination before fetching, pulling, or pushing. The app uses your Git identity and remote authentication. Pull requires a fast-forward, and push uses Git's normal non-force behavior.

The Changes list shows 100 paths per page and keeps checked files selected across pages. If status reaches its working-tree limit (16,000 changes, 4 MiB of Git output, or the command deadline), Git writes pause. You can still inspect the branch and, when available, the staged list and diffs. Reduce the changes or use native Git and refresh the workspace.

Select an untracked file in **Changes** to open a read-only preview once the repository is trusted. From the initial selection, choose **Preview text**. The preview supports UTF-8 text up to 512 KiB and displays text without running or formatting it. Reload explicitly to read a newer version. Previewing leaves the file, Git index and history alone. Use your editor for files outside the limit, unsupported formats or private paths.

Keep editing large and binary files in your usual editor. The app limits each diff preview to 512 KiB. You can still use status and staging when a diff exceeds the preview limit. Remote hosting limits and Git LFS workflows are managed through your own Git setup.

## Optional S3 backup and restore

1. Copy [`.localgit-studio.env.example`](.localgit-studio.env.example) to `.localgit-studio.env` in the Repo Workbench checkout. Set `LOCAL_GIT_S3_BUCKET` and `LOCAL_GIT_S3_REGION`. Supply credentials through a local AWS profile or the AWS SDK credential provider chain. Restart the app so it loads the settings.
2. Open **S3 backup**, add exact paths relative to the repository, and choose **Preview selected files**. Review the paths, sizes, and checksums, then choose **Back up these files**.
3. Open **Load backup history** to see completed snapshots. Choose a snapshot, select files, and click **Preview restore**. Confirm each differing destination you intend to overwrite, then choose **Restore selected files**. The server checks each downloaded file's byte count and SHA-256 before changing the working tree.

A selection can include up to 50 regular files, **2 GiB per file**, and **5 GiB total**. Files of 64 MiB or more use multipart upload, with one part in flight per upload and an 8 MiB default part size. Progress counts parts the endpoint has acknowledged. After a transient interruption, the same preview and running process can reuse acknowledged parts. Cancellation requests cleanup. An app restart ends that resume session.

Snapshots record the branch and commit when available, along with the selected files' captured bytes. A snapshot can include edits that Git has never committed. Preserve the repository's backup association file, `.git/localgit-studio/backup.json`, separately if you need recovery after losing the local repository. See the [S3 setup, permissions, compatibility, and limits](docs/s3-backup.md) and the [restore recovery guide](docs/recovery.md). The automated storage tests use mock S3. Validate permissions and endpoint behavior before relying on a live bucket.

## How it works

| Layer | What it does |
| --- | --- |
| [React and Vite](frontend/) | Renders the Git workspace and backup screens. In normal use the built interface and API share one loopback address. |
| [Express API](backend/src/app.js) | Handles workspace requests, validates local request origins, and requires a per-process token for mutations. |
| [Workspace handling](backend/src/workspace/) | Restricts filesystem access to the selected scope, tracks repository trust, and invalidates stale working-tree reads. |
| [Native Git integration](backend/src/git/) | Runs the installed Git executable against the working tree on disk. Git remains the source of truth for branches, commits, the index, and remotes. |
| [Optional S3 storage](backend/src/storage/) | Streams selected files from the local process, publishes verified snapshots, and stages and checks restored files before installing them. |

The server binds to `127.0.0.1`. Keep it on loopback. Trust only repositories whose Git hooks, filters, and other configuration you are willing to run. Trust is scoped to the running server session. Repo Workbench supports ordinary working trees with an in-tree `.git/` directory. Linked worktrees and externally stored Git directories are unsupported. See the [architecture guide](docs/architecture.md) and [security policy](SECURITY.md).

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| The browser cannot reach the app | Check the terminal for a successful startup message. Open the address it prints, then use **Retry connection**. If a Git write was interrupted, verify its result before repeating it. |
| Port 3000 is already in use | Set `LOCAL_GIT_PORT` to a free port in `.localgit-studio.env` for `npm start`, then restart and open the new address. |
| The app cannot find the repository | Check the path and use `--repo` for the actual Git repository directory or `--root` for a folder containing repositories. |
| Git writes are paused | Refresh the workspace status with the refresh button next to **Working tree**. Check the trust prompt and verify the selected repository. |
| Git cannot commit or authenticate to a remote | Configure `user.name` and `user.email` for the repository and check the remote credentials in your normal terminal. |
| S3 backup is disabled or restore requires recovery | Check local settings and restart. Follow the [S3 guide](docs/s3-backup.md) or the [recovery guide](docs/recovery.md) before repeating a failed transfer. |

## Develop and contribute

After setup, run `npm run dev -- --repo <path>` or `npm run dev -- --root <path>` for the development server. Open `http://127.0.0.1:3000`. The dev frontend proxies API requests to port 5000. Stop any production instance using port 3000 first.

```sh
npm test
npm run build
npm run verify
```

`npm run verify` writes a sanitized report to `artifacts/verification.json`. Use `npm run verify -- --audit` to check npm advisories with registry access, or `npm run benchmark` for a bounded synthetic workload. Add `-- --large-dirty` to also measure a 5,700-change fixture. The optional 288 MiB backup fixture runs with `REPO_WORKBENCH_LARGE_FILE_TEST=1` and `node --test backend/test/s3-large-file.test.js`. Allow at least 1 GiB of temporary disk space for that fixture.

See [Contributing](CONTRIBUTING.md), the [code of conduct](CODE_OF_CONDUCT.md), and the [project index](projects/README.md). To report a vulnerability privately, follow [SECURITY.md](SECURITY.md).

## License

Repo Workbench is open source under the [MIT License](LICENSE). Dependencies retain their own license terms.
