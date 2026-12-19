import { useEffect, useState } from 'preact/hooks';
import { api, formatBytes, type Session } from '../api';
import { confirmCancel, SessionProgress } from './SessionProgress';

const isActive = (s: Session) => ['pending', 'confirmed', 'running'].includes(s.status);

export function Dashboard() {
  const [session, setSession] = useState<Session | null>(null);
  const [recent, setRecent] = useState<Session[]>([]);

  const refresh = () => {
    api.status().then((s) => setSession(s.session)).catch(() => undefined);
    api.sessions().then((s) => setRecent(s.sessions.slice(0, 8))).catch(() => undefined);
  };

  useEffect(() => {
    refresh();
    const source = new EventSource('/api/events');
    source.addEventListener('session', (event) => {
      const updated = JSON.parse((event as MessageEvent).data) as Session;
      setSession((current) => {
        if (isActive(updated)) return updated;
        return current?.id === updated.id ? null : current;
      });
      api.sessions().then((s) => setRecent(s.sessions.slice(0, 8))).catch(() => undefined);
    });
    source.onerror = () => {
      /* EventSource retries automatically; a 401 means the session expired */
    };
    return () => source.close();
  }, []);

  const confirm = async (id: number) => {
    await api.confirmSession(id);
    refresh();
  };
  const dismiss = async (id: number) => {
    await api.dismissSession(id);
    refresh();
  };
  const cancel = async (id: number) => {
    if (!confirmCancel()) return;
    await api.cancelSession(id);
    refresh();
  };

  return (
    <>
      {session?.status === 'pending' && (
        <div class="card prompt-banner">
          <div class="stack">
            <strong>
              Card "{session.cardLabel}" detected on {session.clientName}
            </strong>
            <span class="muted">
              {session.totalFiles} files, {formatBytes(session.totalBytes)} — back it up?
            </span>
          </div>
          <div class="actions">
            <button class="primary" onClick={() => confirm(session.id)}>
              Back up
            </button>
            <button class="ghost" onClick={() => dismiss(session.id)}>
              Dismiss
            </button>
          </div>
        </div>
      )}

      <div class="card">
        <h2>Current operation</h2>
        {!session && <div class="empty">Idle — waiting for a camera card.</div>}
        {session && (session.status === 'running' || session.status === 'confirmed') && (
          <SessionProgress session={session} onCancel={() => cancel(session.id)} />
        )}
        {session?.status === 'pending' && (
          <div class="empty">Waiting for confirmation above.</div>
        )}
      </div>

      <div class="card">
        <h2>Recent sessions</h2>
        {recent.length === 0 && <div class="empty">No backup sessions yet.</div>}
        {recent.length > 0 && (
          <table>
            <thead>
              <tr>
                <th>Card</th>
                <th>Client</th>
                <th>Files</th>
                <th>Size</th>
                <th>Status</th>
                <th>Started</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {recent.map((s) => (
                <tr key={s.id}>
                  <td>{s.cardLabel}</td>
                  <td>{s.clientName}</td>
                  <td>
                    {s.filesDone + s.filesSkipped}/{s.totalFiles}
                  </td>
                  <td>{formatBytes(s.totalBytes)}</td>
                  <td>
                    <span class={`badge ${s.status}`}>{s.status}</span>
                    {s.error && <span class="danger" title={s.error}> !</span>}
                  </td>
                  <td class="muted">{s.startedAt}</td>
                  <td>
                    {isActive(s) && (
                      <button class="ghost" onClick={() => cancel(s.id)}>
                        Cancel
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
