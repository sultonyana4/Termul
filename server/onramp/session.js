import { createHash, randomUUID } from 'node:crypto';
import { isAddress, zeroAddress } from 'viem';
import { createOnrampServerKit, KitError } from '@circle-fin/onramp-kit/server';
import { serializeAssetSelection } from '@circle-fin/onramp-kit/protocol';
import { TERMUL_MAINNET } from '../../supabase/functions/_shared/termul-mainnet.js';

import { LOCAL_HTTP_ORIGIN, LOCAL_HTTPS_ORIGIN, localDevelopmentOrigin } from '../local-development.js';
// Arc documents a 30-minute session lifetime. Anchor the fallback at mint start.
const onrampLifetimeMs = 30 * 60_000;
const mockPath = '/__termul_circle/onramp-mock';
const assets = { pairs: [{ token: 'USDC', chain: 'arc' }] };
const headers = {
  'Cache-Control': 'private, no-store, max-age=0',
  'CDN-Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const reply = (status, body, extra) => Response.json(body, { status, headers: { ...headers, ...extra } });
const hash = value => createHash('sha256').update(value).digest('hex');
const validAddress = value => typeof value === 'string' && isAddress(value) && value.toLowerCase() !== zeroAddress;
const error = (status, code) => Object.assign(new Error(code), { status, onrampCode: code });

export function onrampConfig(env, { local = false } = {}) {
  if (env.TERMUL_ONRAMP_ENABLED !== 'enabled') return null;
  const mode = env.TERMUL_ONRAMP_MODE;
  const origin = local ? localDevelopmentOrigin(env) : TERMUL_MAINNET.origin;
  const localMainnet = local && mode === 'local-mainnet' && origin === LOCAL_HTTPS_ORIGIN;
  if (local && origin === LOCAL_HTTP_ORIGIN && mode === 'mock') {
    return { mode, origin, widgetBaseUrl: origin, referrerDomain: 'localhost' };
  }
  const sandbox = local && origin === LOCAL_HTTP_ORIGIN && mode === 'sandbox';
  if (!localMainnet && !sandbox && !(!local && mode === 'production')) return null;
  const baseUrl = sandbox ? 'https://api-test.circle.com' : 'https://api.circle.com';
  const widgetBaseUrl = sandbox ? 'https://onramp-sandbox.arc.io' : 'https://onramp.arc.io';
  const referrerDomain = new URL(origin).hostname;
  const apiKey = localMainnet ? env.ONRAMP_API_KEY || env.CIRCLE_API_KEY : env.ONRAMP_API_KEY;
  const prefix = sandbox ? 'TEST' : 'LIVE';
  if (env.ONRAMP_BASE_URL !== baseUrl || env.ONRAMP_WIDGET_BASE_URL !== widgetBaseUrl
      || env.ONRAMP_REFERRER_DOMAIN !== referrerDomain || typeof apiKey !== 'string'
      || !new RegExp(`^${prefix}_API_KEY:[^:\\s]+:[^:\\s]+$`).test(apiKey)) return null;
  return { mode, origin, apiKey, baseUrl, widgetBaseUrl, referrerDomain };
}

export function createLocalOnrampRate(now = Date.now) {
  const buckets = new Map();
  return (key, limit) => {
    const window = Math.floor(now() / 60_000);
    for (const [bucket, state] of buckets) if (state.window !== window) buckets.delete(bucket);
    const state = buckets.get(key) ?? { window, count: 0 };
    buckets.set(key, state);
    return ++state.count <= limit;
  };
}

export async function authorizeOnramp(headers, { accounts, external }) {
  const authorization = headers.get('Authorization');
  if (authorization !== null) {
    const bearer = /^Bearer ([a-f0-9]{64})$/.exec(authorization)?.[1];
    if (!bearer) throw error(401, 'WALLET_REQUIRED');
    const proof = await external?.(bearer);
    if (!proof) throw error(401, 'WALLET_REQUIRED');
    return { address: proof.wallet_address, subject: 'external:' + proof.wallet_address, binding: hash(bearer) };
  }
  if (!accounts) throw error(401, 'WALLET_REQUIRED');
  const { row, wallet } = await accounts.access(headers.get('Cookie'), headers.get('X-Termul-CSRF'));
  if (wallet.blockchain !== 'ARC' || wallet.accountType !== 'EOA' || !row.state.userId) throw error(403, 'WALLET_MISMATCH');
  return { address: wallet.address, subject: 'circle:' + row.state.userId, binding: row.id };
}

const messages = {
  INVALID_REQUEST: 'Confirm a valid Arc Mainnet wallet.',
  WALLET_REQUIRED: 'Sign in or verify the selected wallet to continue.',
  WALLET_MISMATCH: 'The destination does not match the authorized Arc wallet.',
  RATE_LIMIT: 'A session was requested recently. Wait a minute before trying again.',
  UNAVAILABLE: 'Fiat deposits are temporarily unavailable.',
};

async function readConfirmation(request) {
  if (request.headers.get('Content-Type')?.split(';', 1)[0] !== 'application/json') throw error(415, 'INVALID_REQUEST');
  const reader = request.body?.getReader();
  if (!reader) throw error(400, 'INVALID_REQUEST');
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 512) { void reader.cancel().catch(() => {}); throw error(413, 'INVALID_REQUEST'); }
    chunks.push(value);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw error(400, 'INVALID_REQUEST'); }
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 3
      || !validAddress(input.walletAddress) || input.chainId !== TERMUL_MAINNET.id
      || !['iframe', 'popup'].includes(input.launch)) throw error(400, 'INVALID_REQUEST');
  return input;
}

const transportTimeouts = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const transportErrors = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH',
  'EHOSTUNREACH', 'UND_ERR_SOCKET', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID']);

function oncePerMint(fetcher, signal, diagnostic) {
  let first;
  return async (url, options) => {
    if (first) diagnostic.suppressedRetries++;
    else {
      first = (async () => {
        try {
          const response = await fetcher(url, { ...options, redirect: 'error' });
          diagnostic.upstreamStatus = response.status;
          if (!response.ok) {
            // The SDK maps failures by status. Keep the provider body out of its diagnostics.
            void response.body?.cancel().catch(() => {});
            return { status: response.status, body: null };
          }
          return { status: response.status, body: (await response.text()) || null };
        } catch (failure) {
          const code = failure?.cause?.code ?? failure?.code;
          const timeout = options.signal?.aborted || transportTimeouts.has(code)
            || ['AbortError', 'TimeoutError'].includes(failure?.name);
          diagnostic.stage = signal.aborted ? 'request_aborted' : timeout ? 'upstream_timeout' : 'upstream_network';
          if (transportTimeouts.has(code) || transportErrors.has(code)) diagnostic.transportCode = code;
          // Preserve the SDK's network classification without forwarding raw errors.
          if (diagnostic.stage !== 'upstream_network') throw new DOMException('Onramp transport aborted.', 'AbortError');
          throw new Error('Onramp transport failed.');
        }
      })();
    }
    // A mint may already have reached Circle. SDK retries see the same outcome locally.
    const { status, body } = await first;
    return new Response(body, { status });
  };
}

function responseField(value) {
  if (value === undefined) return { present: false };
  return { present: true, type: typeof value, ...(typeof value === 'string' && { length: value.length }) };
}

function sessionForBrowser(session, config, address, mintStartedAt, now, diagnostic) {
  const invalid = reason => {
    diagnostic.validation = reason;
    throw error(503, 'UNAVAILABLE');
  };
  diagnostic.stage = 'termul_response_validation';
  diagnostic.responseShape = {
    sessionId: responseField(session.sessionId),
    expiresAt: responseField(session.expiresAt),
  };
  const { sessionId } = session;
  // SDK 1.0.11 may omit the opaque identifier; the widget launches with its bearer token.
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.trim())) invalid('session_id');
  if (typeof session.sessionToken !== 'string' || !session.sessionToken || session.sessionToken.length > 16_384) invalid('session_token');
  const expiry = session.expiresAt === undefined ? mintStartedAt + onrampLifetimeMs : Date.parse(session.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= now()) invalid('session_expiry');
  const expiresAt = session.expiresAt ?? new Date(expiry).toISOString();
  if (session.destinationWallet !== address) invalid('destination');
  diagnostic.validation = 'widget_url';
  const widgetUrl = new URL(session.widgetUrl);
  if (widgetUrl.origin !== config.widgetBaseUrl || widgetUrl.username || widgetUrl.password) invalid('widget_origin');
  if (config.apiKey && (session.sessionToken.includes(config.apiKey) || sessionId?.includes(config.apiKey)
      || decodeURIComponent(widgetUrl.href).includes(config.apiKey))) {
    invalid('credential_echo');
  }
  if (widgetUrl.searchParams.get('pairs') !== serializeAssetSelection(assets).pairs
      || widgetUrl.searchParams.has('chains') || widgetUrl.searchParams.has('tokens')) invalid('assets');
  return { ...(sessionId !== undefined && { sessionId }), sessionToken: session.sessionToken, widgetUrl: widgetUrl.href,
    destinationWallet: address, expiresAt };
}

export function createOnrampSessions({
  config, authenticate, rate, fetcher = fetch, now = Date.now, requestTimeoutMs,
  diagnose = event => console.warn('onramp_session_failed', JSON.stringify(event)),
}) {
  const inFlight = new Set();
  const settings = { enabled: Boolean(config), ...(config && { mode: config.mode }) };
  function serverKit(launch, signal, diagnostic) {
    const { apiKey, baseUrl, widgetBaseUrl, referrerDomain } = config;
    const mock = config.mode === 'mock';
    return createOnrampServerKit({
      apiKey: mock ? 'TEST_API_KEY:local-fixture:local-fixture' : apiKey,
      baseUrl: mock ? config.origin : baseUrl,
      widgetBaseUrl,
      referrerDomain: launch === 'iframe' ? referrerDomain : undefined,
      requestTimeoutMs,
      fetch: mock ? async () => Response.json({ data: {
        sessionId: randomUUID(), sessionToken: randomUUID(), expiresAt: new Date(now() + 300_000).toISOString(),
        widgetUrl: new URL(mockPath, config.origin).href,
      } }) : oncePerMint(fetcher, signal, diagnostic),
    });
  }
  return {
    config: settings,
    async handle(request) {
      if (request.method === 'GET') {
        if (new URL(request.url).origin !== (config?.origin ?? TERMUL_MAINNET.origin) && config) return reply(403, { enabled: false });
        return reply(200, settings);
      }
      if (request.method !== 'POST') return reply(405, { error: 'Method rejected.' }, { Allow: 'GET, POST' });
      if (!config) return reply(503, { error: messages.UNAVAILABLE, code: 'UNAVAILABLE' });
      if (new URL(request.url).origin !== config.origin || request.headers.get('Origin') !== config.origin) {
        return reply(403, { error: 'Origin rejected.' });
      }
      let release, diagnostic, started;
      try {
        const input = await readConfirmation(request);
        const current = await authenticate(request.headers);
        if (!validAddress(current?.address) || current.address.toLowerCase() !== input.walletAddress.toLowerCase()
            || !current.subject || !current.binding) throw error(403, 'WALLET_MISMATCH');
        const walletKey = hash(current.address.toLowerCase());
        if (inFlight.has(walletKey)) throw error(429, 'RATE_LIMIT');
        inFlight.add(walletKey);
        release = () => inFlight.delete(walletKey);
        if (!await rate('onramp:global', 60) || !await rate('onramp:wallet:' + walletKey, 1)) throw error(429, 'RATE_LIMIT');
        const traceId = randomUUID().replaceAll('-', '');
        started = performance.now();
        const mintStartedAt = now();
        diagnostic = { traceId, mode: config.mode, launch: input.launch, stage: 'sdk_request', suppressedRetries: 0 };
        const session = await serverKit(input.launch, request.signal, diagnostic).createSession({
          appUserId: hash(`termul:onramp:${config.mode}:${current.subject}`),
          destinationAddress: current.address,
          destinationChain: 'Arc',
          assets,
        }, { signal: request.signal, traceId });
        diagnostic.stage = 'authorization_recheck';
        const latest = await authenticate(request.headers);
        if (latest?.binding !== current.binding || latest.subject !== current.subject || latest.address !== current.address) {
          throw error(401, 'WALLET_REQUIRED');
        }
        return reply(200, sessionForBrowser(session, config, current.address, mintStartedAt, now, diagnostic));
      } catch (failure) {
        if (diagnostic && diagnostic.stage !== 'authorization_recheck') {
          if (diagnostic.stage === 'sdk_request' && diagnostic.upstreamStatus !== undefined) {
            diagnostic.stage = diagnostic.upstreamStatus >= 200 && diagnostic.upstreamStatus < 300
              ? 'sdk_response_parsing' : 'upstream_http';
          }
          if (failure instanceof KitError && Number.isSafeInteger(failure.code)) diagnostic.sdkCode = failure.code;
          diagnose({ ...diagnostic, elapsedMs: Math.round(performance.now() - started) });
        }
        const status = failure.onrampCode ? failure.status : [401, 403].includes(failure.status) ? failure.status : 503;
        const code = failure.onrampCode ?? (status === 401 ? 'WALLET_REQUIRED' : status === 403 ? 'WALLET_MISMATCH' : 'UNAVAILABLE');
        return reply(status, { error: messages[code], code }, status === 429 ? { 'Retry-After': '60' } : undefined);
      } finally { release?.(); }
    },
  };
}
