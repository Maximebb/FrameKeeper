import { formatBytes, type Session } from '../api';

export type SessionProgressData = Pick<
  Session,
  'cardLabel' | 'clientName' | 'totalBytes' | 'doneBytes' | 'filesDone' | 'filesSkipped' | 'currentFile'
>;

/** Same wording wherever a backup can be cancelled (Dashboard, Upload). */
export const confirmCancel = () =>
  window.confirm('Cancel this session? Files already backed up are kept.');

export function progressPercent(session: Pick<Session, 'totalBytes' | 'doneBytes'>): number {
  return session.totalBytes > 0
    ? Math.min(100, Math.round((session.doneBytes / session.totalBytes) * 100))
    : 0;
}

/** Live progress of one backup, shared by the Dashboard and the Upload page. */
export function SessionProgress({
  session,
  onCancel,
}: {
  session: SessionProgressData;
  onCancel?: () => void;
}) {
  const pct = progressPercent(session);
  return (
    <>
      <div class="row spread">
        <span>
          Backing up <strong>{session.cardLabel}</strong> from {session.clientName}
        </span>
        <div class="row">
          <strong>{pct}%</strong>
          {onCancel && (
            <button class="ghost" onClick={onCancel}>
              Cancel
            </button>
          )}
        </div>
      </div>
      <div class="progress-track">
        <div class="progress-fill" style={`width:${pct}%`} />
      </div>
      <div class="row spread muted" style="font-size:0.88rem">
        <span>{session.currentFile ?? 'starting…'}</span>
        <span>
          {formatBytes(session.doneBytes)} / {formatBytes(session.totalBytes)} —{' '}
          {session.filesDone} copied, {session.filesSkipped} already backed up
        </span>
      </div>
    </>
  );
}
