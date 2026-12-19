import { createHash } from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  prepareSelection,
  sha256Blob,
  uploadFiles,
  UploadCancelledError,
  type Selection,
  type UploadState,
} from '../src/upload';

const hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

function makeFile(content: string, name: string, relativePath = ''): File {
  const file = new File([content], name, { lastModified: 1_700_000_000_000 });
  Object.defineProperty(file, 'webkitRelativePath', { value: relativePath });
  return file;
}

/** Folder pick: every path is relative to the picked folder, as browsers report it. */
const folder = (...paths: string[]) => paths.map((p) => makeFile(p, p.split('/').at(-1)!, p));
const loose = (...names: string[]) => names.map((n) => makeFile(n, n));

interface ServerStub {
  status?: string;
  ignorePatterns?: string[];
  known?: string[];
  uploadResponse?: { status: number; body: unknown };
  progressStatus?: number;
  /** Called on every request, e.g. to abort mid-run. */
  onRequest?: (url: string) => void;
}

function stubServer(options: ServerStub = {}) {
  const calls: { method: string; url: string; init: RequestInit }[] = [];
  const reply = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, init });
      options.onRequest?.(url);
      if (url === '/api/cards/announce')
        return reply(200, {
          sessionId: 7,
          status: options.status ?? 'confirmed',
          ignorePatterns: options.ignorePatterns ?? [],
        });
      if (url.startsWith('/api/digests/'))
        return reply(200, { exists: (options.known ?? []).includes(url.slice('/api/digests/'.length)) });
      if (url === '/api/files') {
        if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
        const r = options.uploadResponse ?? { status: 200, body: { ok: true, verified: true } };
        return reply(r.status, r.body);
      }
      if (url.endsWith('/progress') && options.progressStatus)
        return reply(options.progressStatus, { error: 'not_active' });
      return reply(200, { ok: true });
    })
  );
  return calls;
}

const urls = (calls: { url: string }[]) => calls.map((c) => c.url);

afterEach(() => vi.unstubAllGlobals());

describe('sha256Blob', () => {
  it('matches a one-shot digest, including across chunk boundaries', async () => {
    const big = new Uint8Array(9 * 1024 * 1024 + 123).map((_, i) => i % 251);
    expect(await sha256Blob(new Blob([big]))).toBe(hex(big));
    expect(await sha256Blob(new Blob([]))).toBe(hex(''));
  });

  it('stops between chunks once aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(sha256Blob(new Blob(['abc']), controller.signal)).rejects.toBeInstanceOf(
      UploadCancelledError
    );
  });
});

describe('prepareSelection', () => {
  const names = (s: Selection) => s.files.map((f) => f.name);

  it('backs up only DCIM when a card root is picked, named like the client does', () => {
    const s = prepareSelection(
      folder('EOS_DIGITAL/DCIM/100CANON/A.CR3', 'EOS_DIGITAL/DCIM/B.JPG', 'EOS_DIGITAL/MISC/x.dat', 'EOS_DIGITAL/DCIM.txt')
    );
    expect(s).toMatchObject({ label: 'EOS_DIGITAL', excluded: 2 });
    expect(names(s)).toEqual(['DCIM/100CANON/A.CR3', 'DCIM/B.JPG']);
  });

  it('recognizes the DCIM folder regardless of case', () => {
    expect(names(prepareSelection(folder('CARD/dcim/A.JPG', 'CARD/other.txt')))).toEqual(['dcim/A.JPG']);
  });

  it('keeps every file when DCIM itself is picked', () => {
    const s = prepareSelection(folder('DCIM/100CANON/A.CR3', 'DCIM/B.JPG'));
    expect(s).toMatchObject({ label: 'DCIM', excluded: 0 });
    expect(names(s)).toEqual(['DCIM/100CANON/A.CR3', 'DCIM/B.JPG']);
  });

  it('keeps every file of a folder that is not a card', () => {
    const s = prepareSelection(folder('Trip/A.JPG', 'Trip/day2/B.JPG'));
    expect(s).toMatchObject({ label: 'Trip', excluded: 0 });
    expect(names(s)).toEqual(['Trip/A.JPG', 'Trip/day2/B.JPG']);
  });

  it('uses bare names and a generic label for loose files', () => {
    const s = prepareSelection(loose('A.JPG', 'B.JPG'));
    expect(s).toMatchObject({ label: 'Manual upload', excluded: 0 });
    expect(names(s)).toEqual(['A.JPG', 'B.JPG']);
    expect(prepareSelection([])).toEqual({ label: 'Manual upload', files: [], excluded: 0 });
  });
});

describe('uploadFiles', () => {
  it('announces, uploads with digest headers, reports progress and completes', async () => {
    const calls = stubServer();
    const selection = prepareSelection(folder('CARD/DCIM/A.CR3', 'CARD/DCIM/B.MP4'));
    const updates: UploadState[] = [];

    const result = await uploadFiles(selection, (s) => updates.push(s));

    expect(result).toEqual({
      sessionId: 7,
      cardLabel: 'CARD',
      clientName: 'Browser',
      totalBytes: 'CARD/DCIM/A.CR3'.length + 'CARD/DCIM/B.MP4'.length,
      totalFiles: 2,
      doneBytes: 'CARD/DCIM/A.CR3'.length + 'CARD/DCIM/B.MP4'.length,
      filesDone: 2,
      filesSkipped: 0,
      currentFile: 'DCIM/B.MP4',
    });
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      clientName: 'Browser',
      cardLabel: 'CARD',
      files: [
        { name: 'DCIM/A.CR3', size: 15, mtimeMs: 1_700_000_000_000 },
        { name: 'DCIM/B.MP4', size: 15, mtimeMs: 1_700_000_000_000 },
      ],
    });
    const uploads = calls.filter((c) => c.url === '/api/files');
    expect(uploads).toHaveLength(2);
    expect(uploads[0].init.headers).toMatchObject({
      'X-FK-Sha256': hex('CARD/DCIM/A.CR3'),
      'X-FK-Name': encodeURIComponent('DCIM/A.CR3'),
      'X-FK-Mtime': '1700000000000',
      'X-FK-Session': '7',
    });
    expect(uploads[0].init.body).toBe(selection.files[0].file);
    const progress = calls.filter((c) => c.url === '/api/sessions/7/progress');
    expect(JSON.parse(progress[0].init.body as string)).toEqual({
      doneBytes: 15,
      filesDone: 1,
      filesSkipped: 0,
      currentFile: 'DCIM/A.CR3',
    });
    expect(calls.at(-1)).toMatchObject({ url: '/api/sessions/7/complete' });
    expect(JSON.parse(calls.at(-1)!.init.body as string)).toEqual({});
    // The file being worked on is shown before it finishes, then the running totals.
    expect(updates.map((u) => [u.currentFile, u.filesDone])).toEqual([
      ['DCIM/A.CR3', 0],
      ['DCIM/A.CR3', 1],
      ['DCIM/B.MP4', 1],
      ['DCIM/B.MP4', 2],
    ]);
  });

  it('confirms a pending session itself, since picking files is the confirmation', async () => {
    const calls = stubServer({ status: 'pending' });
    await uploadFiles(prepareSelection(loose('A.JPG')));
    expect(calls[1]).toMatchObject({ method: 'POST', url: '/api/sessions/7/confirm' });
  });

  it('skips digests the server already has and honors server ignore patterns', async () => {
    const calls = stubServer({ known: [hex('A.CR3')], ignorePatterns: ['*.THM'] });
    const result = await uploadFiles(prepareSelection(loose('A.CR3', 'A.THM', 'B.CR3')));

    expect(result).toMatchObject({ filesDone: 1, filesSkipped: 1, totalFiles: 2, totalBytes: 10 });
    expect(calls.filter((c) => c.url === '/api/files')).toHaveLength(1);
    expect(calls.some((c) => c.url === `/api/digests/${hex('A.THM')}`)).toBe(false);
  });

  it('stops at a verification failure and marks the session failed', async () => {
    const calls = stubServer({ uploadResponse: { status: 422, body: { error: 'digest_mismatch' } } });

    await expect(uploadFiles(prepareSelection(loose('A.JPG', 'B.JPG')))).rejects.toThrow(
      'A.JPG: digest_mismatch'
    );
    expect(calls.filter((c) => c.url === '/api/files')).toHaveLength(1);
    const complete = calls.find((c) => c.url === '/api/sessions/7/complete')!;
    expect(JSON.parse(complete.init.body as string)).toEqual({ error: 'A.JPG: digest_mismatch' });
  });

  it('treats an unverified acknowledgement as a failure', async () => {
    stubServer({ uploadResponse: { status: 200, body: { ok: true } } });
    await expect(uploadFiles(prepareSelection(loose('A.JPG')))).rejects.toThrow('not_verified');
  });

  it('does nothing when aborted before it starts', async () => {
    const calls = stubServer();
    const controller = new AbortController();
    controller.abort();
    await expect(uploadFiles(prepareSelection(loose('A.JPG')), undefined, controller.signal)).rejects.toBeInstanceOf(
      UploadCancelledError
    );
    expect(calls).toHaveLength(0);
  });

  it('cancels the session like the Dashboard does when aborted mid-run', async () => {
    const controller = new AbortController();
    const calls = stubServer({ onRequest: (url) => url.startsWith('/api/digests/') && controller.abort() });

    await expect(
      uploadFiles(prepareSelection(loose('A.JPG', 'B.JPG')), undefined, controller.signal)
    ).rejects.toBeInstanceOf(UploadCancelledError);

    expect(urls(calls)).toEqual([
      '/api/cards/announce',
      `/api/digests/${hex('A.JPG')}`,
      '/api/files',
      '/api/sessions/7/cancel',
    ]);
    expect(calls[2].init.signal).toBe(controller.signal);
  });

  it('stops quietly when the session was cancelled from the Dashboard', async () => {
    const calls = stubServer({ progressStatus: 409 });

    await expect(uploadFiles(prepareSelection(loose('A.JPG', 'B.JPG')))).rejects.toBeInstanceOf(
      UploadCancelledError
    );
    expect(calls.filter((c) => c.url === '/api/files')).toHaveLength(1);
    expect(urls(calls)).not.toContain('/api/sessions/7/complete');
    expect(urls(calls)).not.toContain('/api/sessions/7/cancel');
  });

  it('propagates other server errors', async () => {
    stubServer({ progressStatus: 500 });
    await expect(uploadFiles(prepareSelection(loose('A.JPG')))).rejects.toThrow('not_active');
  });
});
