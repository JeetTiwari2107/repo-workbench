import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { containsKnownCredential, isPrivatePath } from './file-policy.js';
import { resolveGitPath } from './paths.js';

const maximumBytes = 512 * 1024;
const literalPrefix = ':(literal)';
const extraPrivateNames = /(?:^|\/)(?:\.envrc|\.gitconfig(?:\.[^/]*)?|\.htpasswd|secrets(?:\.[^/]*)?)(?:\/|$)/i;
const nonTextControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const failure = (status, message) => Object.assign(new Error(message), { status });
const changed = () => failure(409, 'The file or checkout changed during preview. Refresh and select the file again.');

function sameVersion(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs
    && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
    && left.mode === right.mode && left.nlink === right.nlink;
}

async function fileVersion(root, selected, absolute) {
  try {
    // Resolve each parent without accepting links, then verify the final canonical spelling.
    if (await resolveGitPath(root, selected) !== literalPrefix + selected || path.relative(absolute, await realpath(absolute))) {
      throw failure(400, 'Select an exact regular file inside this working tree.');
    }
    const info = await lstat(absolute, { bigint: true });
    if (!info.isFile() || info.ino === 0n || info.nlink !== 1n) {
      throw failure(400, 'This file cannot be previewed. Choose a regular file without filesystem links.');
    }
    return info;
  } catch (error) {
    if (error.status) throw error;
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw changed();
    throw failure(400, 'This path cannot be previewed safely. Open the file in your editor.');
  }
}

export async function readUntrackedPreview(root, selected, { checkScope, checkEligibility, validateSelection, signal }) {
  if (typeof selected !== 'string' || !selected || Buffer.byteLength(selected) > 4096
    || /[\u0000-\u001f\u007f]/.test(selected)
    || path.isAbsolute(selected) || path.win32.isAbsolute(selected) || /^[A-Za-z]:/.test(selected)
    || selected.split('/').some(part => !part || part === '.' || part === '..')) {
    throw failure(400, 'Select a repository-relative file from Changes.');
  }
  if (isPrivatePath(selected) || extraPrivateNames.test(selected.replaceAll('\\', '/'))) {
    throw failure(403, 'This path may contain credentials or private settings. Open the file in your editor.');
  }

  const absolute = path.resolve(root, selected);
  // Enforce a separator boundary before every filesystem call, even on Windows.
  const base = path.resolve(root);
  if (!absolute.startsWith(base.endsWith(path.sep) ? base : base + path.sep) || absolute === base) {
    throw failure(400, 'Choose a file inside this working tree.');
  }
  const head = path.join(root, '.git', 'HEAD');
  await checkScope();
  const initial = await fileVersion(root, selected, absolute);
  const headVersion = await lstat(head, { bigint: true });
  if (!headVersion.isFile() || headVersion.ino === 0n) throw changed();
  await checkEligibility();
  await validateSelection();
  if (initial.size > BigInt(maximumBytes)) {
    throw failure(413, 'This file exceeds the 512 KiB preview limit. Open it in your editor.');
  }
  if (!sameVersion(initial, await fileVersion(root, selected, absolute))) throw changed();
  await checkScope();

  let handle;
  try {
    handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameVersion(initial, opened) || !sameVersion(initial, await fileVersion(root, selected, absolute))
      || !sameVersion(headVersion, await lstat(head, { bigint: true }))) throw changed();
    await checkScope();
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw changed();
      offset += bytesRead;
    }

    const afterRead = await handle.stat({ bigint: true });
    await handle.close();
    handle = null;
    await checkEligibility(literalPrefix + selected);
    await validateSelection();
    if (!sameVersion(opened, afterRead) || !sameVersion(opened, await fileVersion(root, selected, absolute))
      || !sameVersion(headVersion, await lstat(head, { bigint: true }))) throw changed();
    await checkScope();

    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw failure(415, 'This file is not UTF-8 text. Open it in your editor.'); }
    if (nonTextControls.test(text)) throw failure(415, 'Binary files and non-text control characters are unavailable in preview. Open the file in your editor.');
    if (containsKnownCredential(text)) throw failure(403, 'This file appears to contain a credential. Open it in your editor.');
    return { text, bytes: bytes.length };
  } catch (error) {
    if (signal.aborted || error.status) throw error;
    throw changed();
  } finally {
    if (handle) await handle.close();
  }
}
