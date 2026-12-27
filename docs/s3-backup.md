# S3 backup and restore

Repo Workbench can back up selected files to a private S3-compatible bucket from the local app. Backups run on demand. Nothing in the setup creates a bucket, enables a schedule or configures Git LFS.

## Configure the local app

1. Provision and configure a private bucket in your own environment before using this feature. Check access, retention, encryption and any provider charges.
2. Copy `.localgit-studio.env.example` to `.localgit-studio.env` in the app checkout. The filename is retained for compatibility. Keep the resulting file out of Git. Process environment variables take precedence over values from this file.
3. Set `LOCAL_GIT_S3_BUCKET`, `LOCAL_GIT_S3_REGION` and, if desired, a dedicated `LOCAL_GIT_S3_PREFIX`. The default prefix is `localgit-studio/backups`. Leave the bucket unset to keep S3 disabled.
4. Use the local AWS SDK credential provider chain, such as a configured `AWS_PROFILE`. Keep access keys, session tokens and configuration secrets outside the app settings and repository. If you use a custom endpoint, set `LOCAL_GIT_S3_ENDPOINT` to an HTTPS origin. Plain HTTP is supported only on loopback. A custom endpoint uses path-style addressing. Leave the endpoint unset for ordinary AWS S3.
5. Restart the app. Start with a disposable repository and a non-sensitive file, then confirm you can verify and recover the bytes with the chosen provider before storing important data.

## Limit bucket permissions

Use a dedicated bucket or private prefix and a local identity with only the object operations this app needs. The object namespace starts at the configured prefix and then the repository ID.

| Permission | App usage |
| --- | --- |
| `s3:GetObject` | Read the current manifest and saved files. A server-side copy also reads the backup staging object. |
| `s3:PutObject` | Write staging and hash-keyed objects, snapshot manifests and the active manifest. |
| `s3:DeleteObject` | Clean up transient staging objects under the staging subpath. Keep this permission away from stored file objects and manifests if your provider supports the restriction. |

The app does not explicitly list the bucket. It must be able to distinguish a missing initial manifest from denied access. On AWS, a missing object may return access denied without bucket-level `s3:ListBucket` permission. If needed, evaluate that access in a dedicated bucket rather than broadening account-wide permissions. Bucket policy, versioning, retention and customer-managed encryption keys can add provider-specific requirements. If you use a custom endpoint, validate conditional writes using ETags, object copy and streamed reads and writes with that provider. Local mock and file transport checks do not exercise AWS IAM, KMS, service retries or endpoint-specific behavior.

## Back up or restore

In **S3 backup**, add explicit paths relative to the selected repository and create a preview. Review the file list and total bytes before starting a backup. The app caps an operation at 50 regular files, 2 GiB per file and 5 GiB per selection. Previews expire after 10 minutes or when the server restarts. Network time limits can make the practical maximum smaller for slow links. Only the files you select are transferred. File names and relative paths appear in the remote manifest. Review content and paths before uploading, even if a path is accepted.

Restore starts from the active snapshot manifest. Select files and preview. If a destination differs, confirm each exact overwrite. The app verifies the download's byte count and SHA-256 against the manifest before replacing local files. Do not edit the same paths during a transfer. See [restore recovery](recovery.md) for an interrupted operation.

## Integrity, retention and portability

- File objects use SHA-256-derived names. The app checks the preview and streamed bytes before publishing the active manifest. Conditional updates protect against replacing another writer's newer manifest. A failed attempt may leave verified or staging objects outside the current manifest.
- A restore checks the bytes against the manifest. This detects mismatch and corruption under a trusted manifest. It does not authenticate an untrusted destination or prevent a bucket administrator from replacing both object and manifest.
- App-level snapshot manifests and content objects can accumulate. Review your bucket's retention or cleanup policy and preserve everything referenced by the backups you need. The app makes a best-effort deletion of temporary upload objects and does not collect older saved objects.
- A local association file at `.git/localgit-studio/backup.json` maps the repository to its backup ID, bucket and prefix. A Git clone does not carry this association. Keep an independent trusted copy with your recovery records. Changing the bucket or prefix does not migrate an existing backup. The app does not recreate the association by discovering old objects.

## Large files and resumable uploads

Keep large-file editing in your local editor. Repo Workbench reads the same working tree, bounds each displayed diff to 512 KiB and offers an editor or Git fallback when the response is too large. Staging and status still work for the same path. This app does not buffer a full large file in the browser or provide an in-browser file editor.

Backup files at or above 64 MiB upload as sequential parts of 8 MiB by default (configurable from 8 to 32 MiB via LOCAL_GIT_S3_PART_MIB). Progress counts acknowledged multipart bytes and adds smaller files when they complete. At most two repositories may transfer at a time. Set LOCAL_GIT_S3_CONCURRENCY to 1 to reduce simultaneous work. Each upload has one part in flight. The existing 2 GiB file and 5 GiB selection limits still apply. Transient part failures receive a bounded retry. If those retries are exhausted, use **Resume backup** on the same preview to reuse acknowledged parts. The app re-reads the local bytes and validates both part and complete file checksums before completion. A changed file requires a new preview. The app also verifies that the repository and Git HEAD/branch stay consistent before publishing the manifest.

Resume uses the current app process and preview. The server drops the resume state after restart. Start a new preview after restarting, changing repositories in the interface, or letting the preview expire. Cancel an active upload from its preview or discard a paused preview to request S3 abort and cleanup. The app makes up to three cleanup attempts when an idle preview expires. A process kill, lost upload ID, or prolonged endpoint outage can prevent cleanup. Set a bucket lifecycle rule to abort incomplete multipart uploads and separately review retention of temporary objects. Do not remove objects referenced by snapshots you still need.

The configured identity also needs s3:AbortMultipartUpload on the upload staging keys. The endpoint must support multipart SHA-256 part checksums along with conditional manifest writes and server-side copy. The retry and restore checks use a disk-backed mock. Real AWS permissions, checksum interoperability and throughput require separate validation.

## Inspect and restore a saved snapshot

Choose **Load backup history**, then select a committed snapshot and the exact paths to restore. Completed snapshots include observed Git HEAD and branch (when available) and preserve the captured filesystem bytes independently of Git. The history lists snapshots reachable from the active manifest. An upload interrupted before publishing its manifest cannot appear in history. The active manifest anchors SHA-256 verification of the older manifest records. Restore independently checks the file size and SHA-256 before changing the worktree and preserves overwrite confirmation and recovery behavior. These checks assume the active manifest and bucket are trusted.

Existing backups still restore through **Latest backup**. The first successful upgraded backup records the previous active snapshot when present. Old orphan version objects are not automatically imported. History selection expires on server restart. Reload it before restoring.

AWS references: https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html and https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html
Restore separates the initial S3 response deadline from download progress. Each file has a 30-second inactivity limit after its response and an overall 30-minute body limit. A timeout leaves the existing file in place when staging fails.
