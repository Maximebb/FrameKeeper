import { useEffect, useRef, useState } from 'preact/hooks';
import { formatBytes } from '../api';
import {
  BROWSER_CLIENT_NAME,
  prepareSelection,
  uploadFiles,
  UploadCancelledError,
  type Selection,
  type UploadState,
} from '../upload';
import { confirmCancel, SessionProgress, type SessionProgressData } from './SessionProgress';

type RunState =
  | { phase: 'idle' }
  | { phase: 'running'; progress: SessionProgressData }
  | { phase: 'done'; progress: UploadState }
  | { phase: 'cancelled' }
  | { phase: 'failed'; error: string };

const EMPTY: Selection = { label: '', files: [], excluded: 0 };

export function Upload() {
  const [selection, setSelection] = useState<Selection>(EMPTY);
  const [run, setRun] = useState<RunState>({ phase: 'idle' });
  const abort = useRef<AbortController | null>(null);
  const running = run.phase === 'running';
  const count = selection.files.length;
  const totalBytes = selection.files.reduce((sum, f) => sum + f.file.size, 0);

  // Like unplugging a card mid-backup: warn before the page (and the upload) goes away.
  useEffect(() => {
    if (!running) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [running]);

  const pick = (e: Event) => {
    const input = e.target as HTMLInputElement;
    setSelection(prepareSelection(Array.from(input.files ?? [])));
    setRun({ phase: 'idle' });
    input.value = '';
  };

  const start = async () => {
    const controller = new AbortController();
    abort.current = controller;
    setRun({
      phase: 'running',
      progress: {
        cardLabel: selection.label,
        clientName: BROWSER_CLIENT_NAME,
        totalBytes,
        doneBytes: 0,
        filesDone: 0,
        filesSkipped: 0,
        currentFile: null,
      },
    });
    try {
      const progress = await uploadFiles(
        selection,
        (p) => setRun({ phase: 'running', progress: p }),
        controller.signal
      );
      setRun({ phase: 'done', progress });
      setSelection(EMPTY);
    } catch (err) {
      setRun(
        err instanceof UploadCancelledError
          ? { phase: 'cancelled' }
          : { phase: 'failed', error: (err as Error).message }
      );
    } finally {
      abort.current = null;
    }
  };

  const cancel = () => {
    if (confirmCancel()) abort.current?.abort();
  };

  return (
    <div class="card">
      <h2>Upload files</h2>
      <p class="muted">
        Back up files from this browser without the Windows client. Pick a card (only its{' '}
        <code>DCIM</code> folder is backed up, as with the client), a folder, or individual files.
        Each file is hashed here, skipped if the server already has it, and otherwise uploaded and
        verified by the server. Nothing is deleted on your side.
      </p>
      <div class="row">
        <label class={`file-pick${running ? ' disabled' : ''}`}>
          Choose files
          <input type="file" multiple hidden disabled={running} onChange={pick} />
        </label>
        <label class={`file-pick${running ? ' disabled' : ''}`}>
          Choose folder
          <input type="file" hidden disabled={running} onChange={pick} {...{ webkitdirectory: true }} />
        </label>
        <button class="primary" disabled={running || count === 0} onClick={start}>
          Upload
        </button>
      </div>

      {count > 0 && !running && (
        <p class="muted">
          {count} file{count === 1 ? '' : 's'} selected, {formatBytes(totalBytes)}
          {count === 1 && ` — ${selection.files[0].name}`}
          {selection.excluded > 0 && ` (${selection.excluded} outside DCIM ignored)`}. Shown as{' '}
          <strong>{selection.label}</strong> from {BROWSER_CLIENT_NAME}.
        </p>
      )}

      {run.phase === 'running' && (
        <div style="margin-top:0.9rem">
          <SessionProgress session={run.progress} onCancel={cancel} />
        </div>
      )}
      {run.phase === 'done' && (
        <div class="success-msg">
          Done: {run.progress.filesDone} copied and verified, {run.progress.filesSkipped} already
          backed up.
        </div>
      )}
      {run.phase === 'cancelled' && (
        <div class="error-msg">Upload cancelled. Files already backed up are kept.</div>
      )}
      {run.phase === 'failed' && <div class="error-msg">Upload failed: {run.error}</div>}
    </div>
  );
}
