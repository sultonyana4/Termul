import { TERMUL_MAINNET } from './termul-mainnet.js';

export const arcReadMethods = new Set([
  'eth_chainId', 'eth_getBalance', 'eth_getCode', 'eth_getStorageAt', 'eth_call', 'eth_estimateGas',
  'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_feeHistory', 'eth_blockNumber', 'eth_getBlockByNumber',
  'eth_getBlockByHash', 'eth_getLogs', 'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_getTransactionCount',
]);

export function alchemyArcUrl(value) {
  if (!value) return null;
  if (!/^https:\/\/arc-mainnet\.g\.alchemy\.com\/v2\/[\w-]{1,256}$/.test(value)) {
    throw new Error('Invalid server Arc RPC configuration.');
  }
  return value;
}

export function rpcError(message, properties = {}) {
  return Object.assign(new Error(message), properties);
}

function retryAfter(value, now) {
  if (!value) return 0;
  return Math.max(0, /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now) || 0;
}

async function responseJson(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) throw rpcError('Arc RPC returned an invalid response.', { status: 502 });
  const decoder = new TextDecoder();
  let size = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw rpcError('Arc RPC response exceeded its size limit.', { status: 502 });
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } finally { void reader.cancel().catch(() => {}); }
}

function wideLogQuery(method, [filter]) {
  const hex = value => typeof value === 'string' && /^0x[\da-f]+$/i.test(value);
  return method === 'eth_getLogs' && (!hex(filter?.fromBlock) || !hex(filter?.toBlock)
    || BigInt(filter.toBlock) - BigInt(filter.fromBlock) >= 10n);
}

export function createArcRpc({
  primary, fallback, history, fetcher = (...args) => fetch(...args), now = Date.now, random = Math.random,
  concurrency = 3, maxQueue = 24, queueTimeout = 3500, timeout = 7000, maxBytes = 4 * 1024 * 1024,
  validateUpstream = false,
} = {}) {
  const providers = new Map();
  const provider = url => {
    if (!url) return null;
    if (!providers.has(url)) providers.set(url, { url, failures: 0, until: 0, checkedUntil: 0 });
    return providers.get(url);
  };
  const preferred = provider(primary);
  const backup = provider(fallback);
  const archive = provider(history);
  const queues = [[], []];
  const pending = new Map();
  const cache = new Map();
  let running = 0;
  let backgroundRunning = false;

  async function exchange(state, method, params, signal) {
    let response;
    let payload;
    try {
      response = await fetcher(state.url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        redirect: 'error', cache: 'no-store', signal,
      });
      if (!response.ok) throw rpcError('Arc RPC request unavailable.', { status: response.status });
      payload = await responseJson(response, maxBytes);
    } catch (cause) {
      const status = response && !response.ok ? response.status : 502;
      throw rpcError(status === 429 ? 'Arc RPC is rate-limiting requests.' : 'Arc RPC request unavailable.', {
        status, providerLimited: status === 429, retryAfterMs: retryAfter(response?.headers.get('retry-after'), now()),
        ...(cause.name === 'AbortError' && signal.aborted && { cancelled: true }),
      });
    }
    if (payload?.jsonrpc !== '2.0' || payload.id !== 1 || (!('result' in payload) && !payload.error)) {
      throw rpcError('Arc RPC returned an invalid response.', { status: 502 });
    }
    if (payload.error) {
      const { code, data, message } = payload.error;
      const range = code === -32012 || /block range|requested range|response size|too many (?:logs|results)/i.test(message ?? '');
      const limited = !range && (code === 429 || code === -32005 || /rate limit|request limit|too many requests|compute units per second|quota exceeded/i.test(message ?? ''));
      const reverted = code === 3 || /execution reverted/i.test(message ?? '');
      const insufficient = /insufficient funds|insufficient balance/i.test(message ?? '');
      throw rpcError(range ? 'Arc RPC requested range too large.' : limited ? 'Arc RPC is rate-limiting requests.'
        : reverted ? 'execution reverted' : insufficient ? 'insufficient funds' : 'Arc RPC rejected the read.', {
        code: range ? -32012 : limited ? -32005 : reverted ? 3 : Number.isInteger(code) ? code : -32000,
        ...(limited && { status: 429, providerLimited: true, retryAfterMs: retryAfter(response.headers.get('retry-after'), now()) }),
        ...(reverted && typeof data === 'string' && /^0x[\da-f]{0,4096}$/i.test(data) && { data }),
      });
    }
    return payload.result;
  }

  async function use(state, method, params, signal) {
    if (state.until > now()) throw rpcError('Arc RPC is cooling down.', { status: 429, retryAfterMs: state.until - now() });
    const probe = state.failures > 0;
    if (probe && state.probing) throw rpcError('Arc RPC is checking provider recovery.', { status: 429, retryAfterMs: 1000 });
    if (probe) state.probing = true;
    const scope = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
    try {
      if (validateUpstream && method !== 'eth_chainId' && state.checkedUntil <= now()) {
        state.check ??= exchange(state, 'eth_chainId', [], AbortSignal.timeout(timeout)).then(id => {
          if (id !== '0x13b2') throw rpcError('Arc RPC returned the wrong Arc Mainnet chain ID.', { code: -32098 });
          state.checkedUntil = now() + 60_000;
        }).finally(() => { state.check = null; });
        await state.check;
      }
      const value = await exchange(state, method, params, scope);
      if (validateUpstream && method === 'eth_chainId') {
        if (value !== '0x13b2') {
          state.checkedUntil = 0;
          throw rpcError('Arc RPC returned the wrong Arc Mainnet chain ID.', { code: -32098 });
        }
        state.checkedUntil = now() + 60_000;
      }
      if (state.until <= now()) state.failures = 0;
      return value;
    } catch (error) {
      if (!signal?.aborted && (error.status === 429 || error.status >= 500 || error.code === -32098)) {
        state.failures++;
        const delay = Math.min(60_000, (error.status === 429 ? 2000 : 1000) * 2 ** Math.min(state.failures - 1, 6));
        state.until = Math.max(state.until, now() + Math.max(error.retryAfterMs ?? 0, delay + Math.floor(random() * 500)));
        error.retryAfterMs = state.until - now();
      }
      throw error;
    } finally {
      if (probe) state.probing = false;
    }
  }

  async function route(method, params, { background, useArchive, signal }) {
    const first = useArchive ? archive ?? preferred : preferred;
    if (!first) throw rpcError('Arc RPC configuration is unavailable.', { status: 503 });
    try { return await use(first, method, params, signal); }
    catch (error) {
      // Rate limits, malformed requests and wrong-chain responses do not spill into fallback traffic.
      if (background || signal?.aborted || !backup || first === backup || !(error.status >= 500)) throw error;
      return use(backup, method, params, signal);
    }
  }

  function drain() {
    while (running < concurrency) {
      const job = queues[0].shift() ?? (!backgroundRunning && queues[1].shift());
      if (!job) return;
      job.cleanup();
      running++;
      if (job.background) backgroundRunning = true;
      void job.run().then(job.resolve, job.reject).finally(() => {
        running--;
        if (job.background) backgroundRunning = false;
        drain();
      });
    }
  }

  function request(method, params = [], options = {}) {
    const { cacheMs = 0, signal } = options;
    const useArchive = options.archive || (Array.isArray(params) && wideLogQuery(method, params));
    const background = Boolean(options.background || useArchive);
    if (!arcReadMethods.has(method)) return Promise.reject(rpcError('This RPC method is not supported for Arc reads.', { code: -32601 }));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const key = JSON.stringify([background, Boolean(useArchive), method, params]);
    const cached = cacheMs && cache.get(key);
    if (cached && cached.until > now()) return Promise.resolve(cached.value);
    const share = !signal;
    if (share && pending.has(key)) return pending.get(key);
    if (queues[0].length + queues[1].length >= maxQueue) {
      return Promise.reject(rpcError('The Arc RPC queue is full.', { status: 429, retryAfterMs: 2000 }));
    }
    const queue = queues[Number(background)];
    const promise = new Promise((resolve, reject) => {
      const discard = error => {
        queue.splice(queue.indexOf(job), 1);
        job.cleanup();
        reject(error);
      };
      const abort = () => discard(signal.reason);
      const timer = setTimeout(() => discard(rpcError('The Arc RPC queue timed out.', { status: 429, retryAfterMs: 2000 })), queueTimeout);
      const job = { background, resolve, reject, run: () => route(method, params, { background, useArchive, signal }),
        cleanup() { clearTimeout(timer); signal?.removeEventListener('abort', abort); } };
      signal?.addEventListener('abort', abort, { once: true });
      queue.push(job);
      drain();
    }).then(value => {
      if (cacheMs && value != null) {
        if (cache.size >= 128) cache.delete(cache.keys().next().value);
        cache.set(key, { value, until: now() + cacheMs });
      }
      return value;
    });
    if (share) {
      pending.set(key, promise);
      const clear = () => { if (pending.get(key) === promise) pending.delete(key); };
      void promise.then(clear, clear);
    }
    return promise;
  }
  return { request };
}

export function createServerArcRpc(value, options) {
  return createArcRpc({ primary: alchemyArcUrl(value) ?? TERMUL_MAINNET.rpcUrl, fallback: TERMUL_MAINNET.rpcUrl,
    history: TERMUL_MAINNET.rpcUrl, validateUpstream: true, ...options });
}

export function arcTransport(custom, rpc, options = {}) {
  return custom({ request: ({ method, params }) => rpc.request(method, params, options) }, { retryCount: 0 });
}
