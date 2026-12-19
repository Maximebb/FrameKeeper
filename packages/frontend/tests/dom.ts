import { render, type ComponentChild } from 'preact';
import { act } from 'preact/test-utils';
import { vi } from 'vitest';

/** Renders into a fresh container attached to the (happy-dom) document. */
export function mount(node: ComponentChild): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  act(() => render(node, container));
  return container;
}

export function unmountAll(): void {
  for (const el of Array.from(document.body.children)) {
    render(null, el);
    el.remove();
  }
}

/** Lets pending promises and the resulting re-renders run. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await act(() => new Promise<void>((r) => setTimeout(r, 0)));
}

export async function click(el: Element | null | undefined): Promise<void> {
  if (!el) throw new Error('element not found');
  await act(() => (el as HTMLElement).click());
  await settle();
}

export function button(root: Element, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.trim() === text);
}

export type Route = (url: string, init: RequestInit) => { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>;

/** Stubs fetch with a router; records every call. */
export function stubFetch(route: Route) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      const { status = 200, body } = await route(url, init);
      return { ok: status >= 200 && status < 300, status, json: async () => body };
    })
  );
  return calls;
}

/** Minimal EventSource that tests can push events through. */
export class FakeEventSource {
  static last: FakeEventSource | null = null;
  listeners: Record<string, ((e: MessageEvent) => void)[]> = {};
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  emit(type: string, data: unknown) {
    for (const fn of this.listeners[type] ?? []) fn({ data: JSON.stringify(data) } as MessageEvent);
  }
  close() {
    this.closed = true;
  }
}
