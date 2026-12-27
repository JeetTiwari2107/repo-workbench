# Repo Workbench tutorial

## Start from a provided checkout

Install Node.js 24.x, npm and Git 2.40 or newer. Open a terminal in the provided **Repo Workbench** directory:

```powershell
npm run setup
npm start -- --repo "C:\work\your-project"
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). The production server serves the built interface and API on loopback. To select repositories under a folder, use:

```powershell
npm start -- --root "D:\workspaces"
```

Use one of `--repo` or `--root` per launch and choose a directory you intend to work with. Open the same working tree in your editor to keep editing normally.

## Review and manage changes

1. Select a repository. Verify its folder before enabling trust. The current server session remembers the trust decision. Trusted Git configuration can run local programs.
2. Use **Changes** to inspect the working tree and open a file diff. Select files to stage or unstage.
3. Choose **Review staged files** to inspect the staged selection. Enter a commit message, then commit. If the staged index changed, review it again before retrying.
4. Use the branch picker or **Create** to work with branches. Use **History** to review commits.
5. Select a remote and verify its fetch and push destinations before using either. Pull accepts fast-forward changes only, and the app does not force-push.

If the working tree is stale, refresh it before writing. If the local server is unavailable, start or restart it and use **Retry**. Retry checks the connection and repository state. When a write was interrupted, verify whether it completed before repeating it.

## Develop and test locally

```powershell
npm run dev -- --repo "C:\work\your-project"
npm test
npm run build
```

Stop the development server before running checks that use the same port. See [README](../README.md) for the verification and benchmark commands, and [architecture](architecture.md) for process boundaries.

## Back up selected files

See [S3 backup and restore](s3-backup.md) for safe setup and a walkthrough. Backup is optional and separate from Git collaboration. If a restore reports manual recovery, follow the [recovery guide](recovery.md) before taking another action.
