import { safeStorage } from '@/utils/safeStorage';
import { modelTransport } from './modelQueue';

export const DEFAULT_ACCOUNT_SERVER = 'https://api.geiit.online/api/v1';
const SERVER_KEY = 'kb_account_server';
const listeners = new Set<() => void>();
export function normalizeAccountServer(value: string): string {
  let url: URL;
  try { url = value.trim().startsWith('/') && !value.trim().startsWith('//') ? new URL(value.trim(), window.location.origin) : new URL(value.trim()); } catch { throw new Error('请输入有效的账号服务器地址。'); }
  if (url.username || url.password || url.search || url.hash || /[\s\\]/.test(value.trim())) throw new Error('服务器地址不能包含凭据、查询参数或片段。');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('账号服务器必须使用 HTTPS；本机开发地址可使用 HTTP。');
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/api/v1') ? path : `${path}/api/v1`;
  return url.href.replace(/\/$/, '');
}
const configured = import.meta.env.VITE_API_BASE_URL || DEFAULT_ACCOUNT_SERVER;
let server = normalizeAccountServer(configured);
try { const saved = safeStorage.getItem(SERVER_KEY); if (saved) server = normalizeAccountServer(saved); } catch { /* Ignore invalid saved addresses. */ }
if (!safeStorage.getItem('kb_auth_server') && ('__TAURI_INTERNALS__' in window || safeStorage.getItem(SERVER_KEY) || !import.meta.env.VITE_API_BASE_URL)) {
  safeStorage.removeItem('kb_auth_tokens'); safeStorage.removeItem('kb_auth_user');
}
let generation = 0;
let lifetime = new AbortController();
export const getAccountServer = () => server;
export const getAccountGeneration = () => generation;
export const getAccountSignal = () => lifetime.signal;
export function subscribeAccountServer(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function setAccountServer(value: string): void {
  const next = normalizeAccountServer(value);
  if (next === server) return;
  lifetime.abort(); lifetime = new AbortController(); generation++;
  server = next;
  safeStorage.setItem(SERVER_KEY, server);
  safeStorage.removeItem('kb_auth_tokens'); safeStorage.removeItem('kb_auth_user');
  listeners.forEach(listener => listener());
}

// A server change aborts account requests; redirects must never forward credentials.
export async function accountFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const address = input instanceof Request ? input.url : String(input);
  if (!address.startsWith(`${server}/`)) throw new DOMException('账号服务器已切换或请求地址无效', 'AbortError');
  const version = generation;
  const signal = init.signal ? AbortSignal.any([init.signal, lifetime.signal]) : lifetime.signal;
  const model = init.method === 'POST' && address.startsWith(server + '/private-models/') ? modelTransport(init.signal) : undefined;
  const config = { ...init, signal, redirect: 'error', credentials: 'omit' } as RequestInit;
  let response: Response;
  if (model) {
    const headers = new Headers(init.headers);
    headers.set('X-Request-ID', model.id);
    const url = new URL(address);
    if (model.background) url.searchParams.set('background', '1');
    const stop = new AbortController();
    const auth = headers.get('Authorization');
    const statusUrl = server + '/private-models/requests/' + model.id + '?action=' + model.action;
    // A read-only probe carries only the account token. Older servers or a
    // failed probe must never cause the original POST to be sent again.
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function check() {
      if (!auth || signal.aborted || stop.signal.aborted) return;
      try {
        const res = await fetch(statusUrl, { signal: AbortSignal.any([signal, stop.signal]), headers: { Authorization: auth },
          cache: 'no-store', redirect: 'error', credentials: 'omit' });
        if (!res.ok) return;
        const { phase } = await res.json();
        if (stop.signal.aborted || signal.aborted || !['queued', 'executing'].includes(phase)) return;
        model?.remote(phase);
        if (phase === 'queued') timer = setTimeout(check, 2000);
      } catch { /* Server status is advisory. */ }
    }
    timer = setTimeout(check, 800);
    try {
      response = await fetch(url.href, { ...config, headers });
      if (response.ok) model.remote('executing');
    } finally { clearTimeout(timer); stop.abort(); }
  } else response = await fetch(input, config);
  if (version !== generation) { await response.body?.cancel(); throw new DOMException('账号服务器已切换', 'AbortError'); }
  return response;
}
