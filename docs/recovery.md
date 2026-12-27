# Restore recovery

If Repo Workbench reports **manual recovery** or **temporary files need cleanup**, stop additional restores and pause editor saves on the affected paths. Keep the reported recovery directories and the current local files. A failed multi-file restore may have installed some files before attempting rollback. After an abrupt shutdown, look for `.localgit-restore-*` directories next to the affected files. The app does not replay unfinished restores.

1. Copy the reported recovery directory and the current target to a separate recovery location before changing either. Treat the copies as sensitive if the source files were sensitive.
2. Read `restore.json` from the recovery copy. It names the intended repository-relative path and records whether a local file previously existed, plus the original and incoming SHA-256 hashes. When present, `original` holds the retained local copy. `incoming` may hold a downloaded, verified copy that was still being staged.
3. Compare each available copy with its recorded SHA-256. For example, in PowerShell run `Get-FileHash -Algorithm SHA256 -LiteralPath .\original` from the recovery copy's folder. Compare the hex digest without regard to letter case. If any expected data is missing or the digest differs, stop and use an independent trusted copy or consult the repository owner.
4. Verify the intended repository and path, then choose the correct version deliberately. If the target was originally absent and now exists, inspect and preserve it before deciding on cleanup. If another editor changed the target, retain its version while resolving the conflict.
5. Confirm the final bytes and working-tree state before removing recovery directories. Keep the local Git metadata and remote backup manifest separate from these journals.

For setup and retention details, see [S3 backup and restore](s3-backup.md).
