// @vitest-environment happy-dom
import { createHash } from 'crypto';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/api';
import { App } from '../src/App';
import { Dashboard } from '../src/views/Dashboard';
import { progressPercent, SessionProgress } from '../src/views/SessionProgress';
import { Upload } from '../src/views/Upload';
import { button, click, FakeEventSource, mount, settle, stubFetch, unmountAll, type Route } from './dom';

const hex = (data: string) => createHash('sha256').update(data).digest('hex');

function makeFile(content: string, relativePath: string): File {
  const file = new File([content], relativePath.split('/').at(-1)!, { lastModified: 1_700_000_000_000 });
  Object.defineProperty(file, 'webkitRelativePath', { value: relativePath });
  return file;
}

async function pickFiles(root: Element, files: File[], folder = true): Promise<void> {
  const inputs = root.querySelectorAll<HTMLInputElement>('input[type="file"]');
  const input = folder ? inputs[1] : inputs[0];
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  await act(() => {
    input.dispatchEvent(new Event('change'));
  });
}

const session = (overrides: Partial<Session> = {}): Session => ({
  id: 3,
  clientName: 'studio-pc',
  cardLabel: 'EOS_DIGITAL',
  status: 'running',
  totalBytes: 4096,
  doneBytes: 1024,
  totalFiles: 4,
  filesDone: 1,
  filesSkipped: 0,
  currentFile: 'DCIM/A.CR3',
  error: null,
  startedAt: '2026-12-19 10:00:00',
  finishedAt: null,
  ...overrides,
});

/** Server behaving like the real one for the browser upload flow. */
function uploadServer(overrides: { upload?: Route; progressStatus?: number } = {}): Route {
  return (url, init) => {
    if (url === '/api/cards/announce') return { body: { sessionId: 9, status: 'confirmed', ignorePatterns: [] } };
    if (url.startsWith('/api/digests/')) return { body: { exists: url.endsWith(hex('known')) } };
    if (url === '/api/files') return overrides.upload?.(url, init) ?? { body: { ok: true, verified: true } };
    if (url.endsWith('/progress') && overrides.progressStatus)
      return { status: overrides.progressStatus, body: { error: 'not_active' } };
    return { body: { ok: true } };
  };
}

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('SessionProgress', () => {
  it('shows the same progress details the Dashboard always showed', () => {
    const root = mount(<SessionProgress session={session()} />);
    expect(root.textContent).toContain('Backing up EOS_DIGITAL from studio-pc');
    expect(root.textContent).toContain('25%');
    expect(root.textContent).toContain('DCIM/A.CR3');
    expect(root.textContent).toContain('1.0 KB / 4.0 KB — 1 copied, 0 already backed up');
    expect(root.querySelector<HTMLElement>('.progress-fill')!.style.width).toBe('25%');
    expect(button(root, 'Cancel')).toBeUndefined();
  });

  it('shows a Cancel button only when cancelling is possible', async () => {
    const onCancel = vi.fn();
    const root = mount(<SessionProgress session={session({ currentFile: null })} onCancel={onCancel} />);
    expect(root.textContent).toContain('starting…');
    await click(button(root, 'Cancel'));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('computes a bounded percentage', () => {
    expect(progressPercent({ totalBytes: 0, doneBytes: 0 })).toBe(0);
    expect(progressPercent({ totalBytes: 10, doneBytes: 20 })).toBe(100);
    expect(progressPercent({ totalBytes: 3, doneBytes: 1 })).toBe(33);
  });
});

describe('Upload view', () => {
  it('summarizes a picked card, keeping only DCIM like the client', async () => {
    stubFetch(uploadServer());
    const root = mount(<Upload />);
    expect(button(root, 'Upload')!.disabled).toBe(true);

    await pickFiles(root, [makeFile('aa', 'CARD/DCIM/A.JPG'), makeFile('bb', 'CARD/DCIM/B.JPG'), makeFile('x', 'CARD/MISC/x')]);

    expect(root.textContent).toContain('2 files selected, 4 B (1 outside DCIM ignored). Shown as CARD from Browser.');
    expect(button(root, 'Upload')!.disabled).toBe(false);
  });

  it('names a single picked file', async () => {
    stubFetch(uploadServer());
    const root = mount(<Upload />);
    await pickFiles(root, [new File(['a'], 'A.JPG')], false);
    expect(root.textContent).toContain('1 file selected, 1 B — A.JPG. Shown as Manual upload from Browser.');
  });

  it('uploads, shows the shared progress, then a summary', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const calls = stubFetch(
      uploadServer({ upload: async () => (await gate, { body: { ok: true, verified: true } }) })
    );
    const root = mount(<Upload />);
    await pickFiles(root, [makeFile('new', 'DCIM/A.JPG'), makeFile('known', 'DCIM/B.JPG')]);

    await click(button(root, 'Upload'));
    expect(root.textContent).toContain('Backing up DCIM from Browser');
    expect(root.textContent).toContain('DCIM/A.JPG');
    expect(root.textContent).toContain('0 copied, 0 already backed up');
    expect(button(root, 'Upload')!.disabled).toBe(true);
    expect(root.querySelectorAll<HTMLInputElement>('input[type="file"]')[0].disabled).toBe(true);

    release();
    await settle();
    expect(root.textContent).toContain('Done: 1 copied and verified, 1 already backed up.');
    expect(root.textContent).not.toContain('selected');
    expect(calls.at(-1)!.url).toBe('/api/sessions/9/complete');
  });

  it('reports failures', async () => {
    stubFetch(uploadServer({ upload: () => ({ status: 422, body: { error: 'digest_mismatch' } }) }));
    const root = mount(<Upload />);
    await pickFiles(root, [makeFile('a', 'DCIM/A.JPG')]);
    await click(button(root, 'Upload'));
    expect(root.textContent).toContain('Upload failed: DCIM/A.JPG: digest_mismatch');
  });

  it('cancels the session from the Upload page after confirmation', async () => {
    const calls = stubFetch(
      uploadServer({
        upload: (_url, init) =>
          new Promise((_, reject) =>
            init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
          ),
      })
    );
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('confirm', confirm);
    const root = mount(<Upload />);
    await pickFiles(root, [makeFile('a', 'DCIM/A.JPG')]);
    await click(button(root, 'Upload'));

    await click(button(root, 'Cancel'));
    expect(root.textContent).toContain('Backing up DCIM from Browser');

    await click(button(root, 'Cancel'));
    expect(confirm).toHaveBeenCalledWith('Cancel this session? Files already backed up are kept.');
    expect(root.textContent).toContain('Upload cancelled. Files already backed up are kept.');
    expect(calls.map((c) => c.url)).toContain('/api/sessions/9/cancel');
  });

  it('shows a Dashboard cancel as a cancellation, not an error', async () => {
    stubFetch(uploadServer({ progressStatus: 409 }));
    const root = mount(<Upload />);
    await pickFiles(root, [makeFile('a', 'DCIM/A.JPG')]);
    await click(button(root, 'Upload'));
    expect(root.textContent).toContain('Upload cancelled.');
  });

  it('warns before leaving the page only while uploading', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    stubFetch(uploadServer({ upload: async () => (await gate, { body: { ok: true, verified: true } }) }));
    const root = mount(<Upload />);
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    await pickFiles(root, [makeFile('a', 'DCIM/A.JPG')]);
    expect(leave()).toBe(false);

    await click(button(root, 'Upload'));
    expect(leave()).toBe(true);

    release();
    await settle();
    expect(leave()).toBe(false);
  });
});

describe('Dashboard', () => {
  function dashboardServer(active: Session | null, recent: Session[] = []): Route {
    return (url) => {
      if (url === '/api/status') return { body: { session: active } };
      if (url === '/api/sessions') return { body: { sessions: recent } };
      return { body: { ok: true } };
    };
  }

  it('shows a running backup with the shared progress and cancels it', async () => {
    const running = session({ clientName: 'Browser', cardLabel: 'CARD' });
    const calls = stubFetch(dashboardServer(running, [running]));
    vi.stubGlobal('confirm', () => true);
    const root = mount(<Dashboard />);
    await settle();

    expect(root.textContent).toContain('Backing up CARD from Browser');
    expect(root.textContent).toContain('1 copied, 0 already backed up');

    await click(root.querySelector('.card:first-child button'));
    expect(calls.map((c) => c.url)).toContain('/api/sessions/3/cancel');
  });

  it('prompts for a pending card and follows live updates', async () => {
    const pending = session({ status: 'pending', doneBytes: 0, filesDone: 0 });
    const calls = stubFetch(dashboardServer(pending));
    const root = mount(<Dashboard />);
    await settle();

    expect(root.textContent).toContain('Card "EOS_DIGITAL" detected on studio-pc');
    await click(button(root, 'Back up'));
    expect(calls.map((c) => c.url)).toContain('/api/sessions/3/confirm');

    await act(() => FakeEventSource.last!.emit('session', session({ status: 'done' })));
    await settle();
    expect(root.textContent).toContain('Idle — waiting for a camera card.');
  });

  it('dismisses a pending card', async () => {
    const calls = stubFetch(dashboardServer(session({ status: 'pending' })));
    const root = mount(<Dashboard />);
    await settle();
    await click(button(root, 'Dismiss'));
    expect(calls.map((c) => c.url)).toContain('/api/sessions/3/dismiss');
  });

  it('does not cancel unless confirmed', async () => {
    const calls = stubFetch(dashboardServer(null, [session()]));
    vi.stubGlobal('confirm', () => false);
    const root = mount(<Dashboard />);
    await settle();
    await click(button(root, 'Cancel'));
    expect(calls.map((c) => c.url)).not.toContain('/api/sessions/3/cancel');
  });
});

describe('App', () => {
  it('keeps a running upload alive while browsing other tabs', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    stubFetch((url, init) => {
      if (url === '/api/auth/me') return { body: { username: 'admin', mustChangePassword: false } };
      if (url === '/api/status') return { body: { session: null } };
      if (url === '/api/sessions') return { body: { sessions: [] } };
      if (url === '/api/files' && init.method === 'POST') return gate.then(() => ({ body: { ok: true, verified: true } }));
      return uploadServer()(url, init);
    });
    const root = mount(<App />);
    await settle();

    await click(button(root, 'Upload'));
    await pickFiles(root, [makeFile('a', 'DCIM/A.JPG')]);
    await click(root.querySelector('.card button.primary'));
    expect(root.textContent).toContain('Backing up DCIM from Browser');

    await click(button(root, 'Dashboard'));
    expect(root.querySelector('main > div[hidden]')).not.toBeNull();
    release();
    await settle();

    await click(button(root, 'Upload'));
    expect(root.querySelector('main > div[hidden]')).toBeNull();
    expect(root.textContent).toContain('Done: 1 copied and verified, 0 already backed up.');
  });
});
