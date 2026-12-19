import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { matchesAnyPattern } from '@shared/patterns';
import { api, ApiError, type UploadProgress } from './api';

const HASH_CHUNK_BYTES = 4 * 1024 * 1024;
export const BROWSER_CLIENT_NAME = 'Browser';
const CARD_FOLDER = 'DCIM';

/** Thrown when the user cancels, here or from the Dashboard. Files already stored are kept. */
export class UploadCancelledError extends Error {
  constructor() {
    super('Cancelled by user');
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new UploadCancelledError();
}

/**
 * Incremental SHA-256 of a browser file, read in chunks so large videos are never
 * held in memory. Pure JS (not WebCrypto) so it also works over plain HTTP.
 */
export async function sha256Blob(blob: Blob, signal?: AbortSignal): Promise<string> {
  const hash = sha256.create();
  for (let offset = 0; offset < blob.size; offset += HASH_CHUNK_BYTES) {
    throwIfAborted(signal);
    hash.update(new Uint8Array(await blob.slice(offset, offset + HASH_CHUNK_BYTES).arrayBuffer()));
  }
  return bytesToHex(hash.digest());
}

/** A picked file with the name announced to the server (forward slashes, like the client). */
export interface SelectedFile {
  file: File;
  name: string;
}

export interface Selection {
  /** Shown as the session's card label. */
  label: string;
  files: SelectedFile[];
  /** Picked files left out because they sit outside the card's DCIM folder. */
  excluded: number;
}

/**
 * Maps picked files to what the Windows client would announce for the same card:
 * - card root picked (it contains DCIM/): only DCIM/ is backed up, named relative to the
 *   card root ("DCIM/100CANON/IMG_0001.CR3") and labelled with the folder name;
 * - DCIM itself or any other folder picked: every file, named from the picked folder;
 * - loose files picked: every file, by its bare name, labelled "Manual upload".
 */
export function prepareSelection(files: File[]): Selection {
  const paths = files.map((f) => f.webkitRelativePath || '');
  if (files.length === 0 || paths.some((p) => !p)) {
    return { label: 'Manual upload', files: files.map((file) => ({ file, name: file.name })), excluded: 0 };
  }

  const root = paths[0].split('/')[0];
  const inner = paths.map((p) => p.slice(root.length + 1));
  const inCardFolder = (p: string) => p.split('/')[0].toUpperCase() === CARD_FOLDER;
  if (root.toUpperCase() !== CARD_FOLDER && inner.some((p) => p.includes('/') && inCardFolder(p))) {
    const selected = files
      .map((file, i) => ({ file, name: inner[i] }))
      .filter((f) => f.name.includes('/') && inCardFolder(f.name));
    return { label: root, files: selected, excluded: files.length - selected.length };
  }
  return { label: root, files: files.map((file, i) => ({ file, name: paths[i] })), excluded: 0 };
}

/** Everything the Upload view needs to render the same progress as the Dashboard. */
export interface UploadState extends UploadProgress {
  sessionId: number;
  cardLabel: string;
  clientName: string;
  totalBytes: number;
  totalFiles: number;
}

/**
 * Same flow as the native client (`backup.ts`), for files the user picked: announce,
 * confirm (picking the files is the confirmation), apply server ignore patterns, then per
 * file hash -> digest check -> upload (server verifies before acknowledging) -> progress,
 * and finally complete.
 *
 * Throws on the first failure, after marking the session failed. Aborting `signal` cancels
 * the session exactly as the Dashboard's Cancel button does; a cancel from the Dashboard is
 * noticed at the next progress report (409). Both throw `UploadCancelledError`.
 */
export async function uploadFiles(
  selection: Selection,
  onProgress: (state: UploadState) => void = () => undefined,
  signal?: AbortSignal
): Promise<UploadState> {
  throwIfAborted(signal);
  const { sessionId, status, ignorePatterns } = await api.announce({
    clientName: BROWSER_CLIENT_NAME,
    cardLabel: selection.label,
    files: selection.files.map((f) => ({ name: f.name, size: f.file.size, mtimeMs: f.file.lastModified })),
  });

  const workList = selection.files.filter((f) => !matchesAnyPattern(f.name, ignorePatterns));
  const state: UploadState = {
    sessionId,
    cardLabel: selection.label,
    clientName: BROWSER_CLIENT_NAME,
    totalBytes: workList.reduce((sum, f) => sum + f.file.size, 0),
    totalFiles: workList.length,
    doneBytes: 0,
    filesDone: 0,
    filesSkipped: 0,
    currentFile: null,
  };
  const progress = (): UploadProgress => ({
    doneBytes: state.doneBytes,
    filesDone: state.filesDone,
    filesSkipped: state.filesSkipped,
    currentFile: state.currentFile,
  });

  try {
    if (status === 'pending') await api.confirmSession(sessionId);
    let failure: string | undefined;
    for (const { file, name } of workList) {
      throwIfAborted(signal);
      onProgress({ ...state, currentFile: name });
      try {
        const digest = await sha256Blob(file, signal);
        const { exists } = await api.digestExists(digest);
        if (exists) state.filesSkipped++;
        else {
          await api.uploadFile(sessionId, file, name, digest, file.lastModified, signal);
          state.filesDone++;
        }
      } catch (err) {
        throwIfAborted(signal);
        failure = `${name}: ${(err as Error).message}`;
        break;
      }
      state.doneBytes += file.size;
      state.currentFile = name;
      await api.reportProgress(sessionId, progress());
      onProgress({ ...state });
    }
    await api.completeSession(sessionId, failure);
    if (failure) throw new Error(failure);
    return state;
  } catch (err) {
    if (err instanceof UploadCancelledError) {
      // Same server-side outcome as the Dashboard's Cancel button.
      await api.cancelSession(sessionId).catch(() => undefined);
      throw err;
    }
    // 409: the session was cancelled elsewhere (e.g. from the Dashboard).
    if (err instanceof ApiError && err.status === 409) throw new UploadCancelledError();
    throw err;
  }
}
