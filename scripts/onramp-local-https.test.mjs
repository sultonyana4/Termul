import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer as viteServer } from 'vite';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseSiweMessage } from 'viem/siwe';
import { createLocalWeb3 } from '../experiments/circle-wallet-poc/local-web3.js';
import { openAccountStore } from '../experiments/circle-wallet-poc/account-store.js';
import { createAccountSessions } from '../server/circle/account-session.js';
import { LOCAL_HTTP_ORIGIN, LOCAL_HTTPS_ORIGIN, allowedLocalProxyRequest, readLocalTls } from '../server/local-development.js';
import { authorizeOnramp, createLocalOnrampRate, createOnrampSessions, onrampConfig } from '../server/onramp/session.js';
import { onrampWidgetOrigin } from '../src/onramp-deposit.js';

const origin = LOCAL_HTTPS_ORIGIN;
const realWidget = 'https://onramp.arc.io';
const mockKey = 'LIVE_API_KEY:fixture-id:fixture-only-key';
const env = {
  TERMUL_ONRAMP_ENABLED: 'enabled',
  TERMUL_ONRAMP_MODE: 'local-mainnet',
  TERMUL_LOCAL_HTTPS: 'enabled',
  ONRAMP_BASE_URL: 'https://api.circle.com',
  ONRAMP_WIDGET_BASE_URL: realWidget,
  ONRAMP_REFERRER_DOMAIN: 'localhost',
  CIRCLE_API_KEY: mockKey,
};
const arc = { getChainId: () => 5042, getCode: () => undefined };
const signer = privateKeyToAccount(generatePrivateKey());
const wallet = { id: crypto.randomUUID(), address: signer.address, blockchain: 'ARC', accountType: 'EOA', state: 'LIVE' };
const other = '0x' + 'aa'.repeat(20);

test('local Mainnet needs explicit HTTPS, exact settings and a valid server-side key', () => {
  const settings = onrampConfig(env, { local: true });
  assert.equal(settings.apiKey, mockKey);
  assert.equal(settings.origin, origin);
  assert.equal(settings.referrerDomain, 'localhost');
  const replacement = 'LIVE_API_KEY:fixture-id:separate-key';
  assert.equal(onrampConfig({ ...env, ONRAMP_API_KEY: replacement }, { local: true }).apiKey, replacement);
  for (const patch of [
    { TERMUL_LOCAL_HTTPS: 'disabled' }, { TERMUL_ONRAMP_ENABLED: 'disabled' },
    { CIRCLE_API_KEY: undefined }, { ONRAMP_API_KEY: 'TEST_API_KEY:fake:key' }, { ONRAMP_API_KEY: ' ' },
    { ONRAMP_BASE_URL: 'https://api-test.circle.com' }, { ONRAMP_WIDGET_BASE_URL: 'https://onramp-sandbox.arc.io' },
    { ONRAMP_REFERRER_DOMAIN: 'termul.xyz' },
  ]) assert.equal(onrampConfig({ ...env, ...patch }, { local: true }), null);
  assert.equal(onrampConfig(env), null);
  assert.equal(onrampConfig({ ...env, TERMUL_ONRAMP_MODE: 'production', ONRAMP_REFERRER_DOMAIN: 'termul.xyz' }), null);
});

test('browser origin and environment pairs keep HTTP mock, sandbox and hosted behavior separate', () => {
  const httpEnv = { ...env, TERMUL_LOCAL_HTTPS: 'disabled' };
  assert.equal(onrampConfig({ ...httpEnv, TERMUL_ONRAMP_MODE: 'mock' }, { local: true }).origin, LOCAL_HTTP_ORIGIN);
  const sandbox = { ...httpEnv, TERMUL_ONRAMP_MODE: 'sandbox', ONRAMP_BASE_URL: 'https://api-test.circle.com',
    ONRAMP_WIDGET_BASE_URL: 'https://onramp-sandbox.arc.io' };
  assert.equal(onrampConfig(sandbox, { local: true }), null);
  assert.equal(onrampConfig({ ...sandbox, ONRAMP_API_KEY: 'TEST_API_KEY:fixture:key' }, { local: true }).origin, LOCAL_HTTP_ORIGIN);
  const hosted = onrampConfig({ ...env, TERMUL_ONRAMP_MODE: 'production', ONRAMP_REFERRER_DOMAIN: 'termul.xyz', ONRAMP_API_KEY: mockKey });
  assert.equal(hosted.origin, 'https://termul.xyz');
  assert.equal(hosted.referrerDomain, 'termul.xyz');
  assert.equal(onrampWidgetOrigin('local-mainnet', origin, origin), realWidget);
  assert.equal(onrampWidgetOrigin('local-mainnet', origin, LOCAL_HTTP_ORIGIN), undefined);
  assert.equal(onrampWidgetOrigin('local-mainnet', LOCAL_HTTP_ORIGIN, LOCAL_HTTP_ORIGIN), undefined);
  assert.equal(onrampWidgetOrigin('local-mainnet', 'https://127.0.0.1:5173', origin), undefined);
  assert.equal(onrampWidgetOrigin('production', origin, origin), undefined);
  assert.equal(onrampWidgetOrigin('production', hosted.origin, null), realWidget);
  assert.equal(onrampWidgetOrigin('mock', LOCAL_HTTP_ORIGIN, LOCAL_HTTP_ORIGIN), LOCAL_HTTP_ORIGIN);
  assert.equal(onrampWidgetOrigin('sandbox', LOCAL_HTTP_ORIGIN, LOCAL_HTTP_ORIGIN), sandbox.ONRAMP_WIDGET_BASE_URL);
});

test('local HTTPS checks transport, loopback, host and browser origin independently', () => {
  const req = { method: 'POST', socket: { encrypted: true, remoteAddress: '127.0.0.1' },
    headers: { host: 'localhost:5173', origin } };
  assert.equal(allowedLocalProxyRequest(req, origin), true);
  for (const patch of [{ origin: undefined }, { origin: LOCAL_HTTP_ORIGIN }, { host: '127.0.0.1:5173' }]) {
    assert.equal(allowedLocalProxyRequest({ ...req, headers: { ...req.headers, ...patch } }, origin), false);
  }
  for (const patch of [{ encrypted: false }, { remoteAddress: '192.0.2.10' }]) {
    assert.equal(allowedLocalProxyRequest({ ...req, socket: { ...req.socket, ...patch } }, origin), false);
  }
});

async function temporaryAccountStore(t) {
  const directory = await mkdtemp(join(tmpdir(), 'termul-https-auth-'));
  const store = openAccountStore(join(directory, 'accounts.sqlite'));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return store;
}

function fixtureService(authenticate, { fetcher, rate } = {}) {
  const calls = [];
  const config = onrampConfig(env, { local: true });
  const service = createOnrampSessions({ config, authenticate, rate: rate ?? (() => true),
    fetcher(url, options) {
      assert.equal(new URL(url).origin, env.ONRAMP_BASE_URL);
      assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer ' + mockKey);
      calls.push(JSON.parse(options.body));
      return fetcher?.() ?? Response.json({ data: {
        sessionId: 'fixture-session', sessionToken: 'short-lived-fixture-token',
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      } });
    } });
  return { service, calls };
}

function mint(service, headers, launch = 'iframe', walletAddress = wallet.address) {
  return service.handle(new Request(origin + '/__termul_circle/onramp', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ walletAddress, chainId: 5042, launch }),
  }));
}

test('HTTPS Circle issues a separate Secure cookie and authorizes the iframe and popup without signing', async t => {
  const store = await temporaryAccountStore(t);
  const options = { local: true, appId: crypto.randomUUID(), key: 'ab'.repeat(32), arc, store,
    circle: {
      getUserStatus: () => ({ data: { id: 'fixture-circle-user' } }),
      listWallets: () => ({ data: { wallets: [wallet] } }),
    },
  };
  const https = createAccountSessions({ ...options, origin });
  const http = createAccountSessions({ ...options, origin: LOCAL_HTTP_ORIGIN });
  const enroll = api => api.handle({ action: 'account-login', deviceId: crypto.randomUUID(),
    userToken: 'e30.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600,
      jti: crypto.randomUUID() })).toString('base64url') + '.fixture',
    encryptionKey: 'fixture-key' });
  const httpsSession = await enroll(https);
  const httpSession = await enroll(http);
  assert.match(httpsSession.cookie, /^__Secure-termul_local_account=.*; Path=\/__termul_circle\/; HttpOnly; SameSite=Strict; Secure$/);
  assert.match(httpSession.cookie, /^termul_local_account=/);
  assert.doesNotMatch(httpSession.cookie, /; Secure/);
  const ctx = { Cookie: httpsSession.cookie.split(';')[0], 'X-Termul-CSRF': httpsSession.body.csrf };
  assert.equal((await http.handle({ action: 'account-restore' }, ctx.Cookie)).body.wallet, undefined);
  const { service, calls } = fixtureService(headers => authorizeOnramp(headers, { accounts: https }));
  assert.equal((await mint(service, { ...ctx, Origin: LOCAL_HTTP_ORIGIN })).status, 403);
  assert.equal((await mint(service, { ...ctx, Cookie: httpSession.cookie.split(';')[0] })).status, 401);
  assert.equal((await mint(service, { Cookie: ctx.Cookie })).status, 403);
  for (const launch of ['iframe', 'popup']) {
    const response = await mint(service, ctx, launch);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Cache-Control'), /no-store/);
    assert.doesNotMatch(await response.clone().text(), /fixture-only-key/);
    const session = await response.json();
    assert.equal(session.destinationWallet, wallet.address);
    assert.equal(new URL(session.widgetUrl).origin, realWidget);
    assert.equal(new URL(session.widgetUrl).searchParams.get('pairs'), 'USDC:arc');
    assert.equal(calls.at(-1).destinationChain, 'Arc');
    assert.equal(calls.at(-1).referrerDomain, launch === 'iframe' ? 'localhost' : undefined);
  }
});

test('HTTPS Web3 requires fresh 5042 SIWE, rejects another wallet, and discards an in-flight mint after logout', async t => {
  const store = await temporaryAccountStore(t);
  const opts = { arc, proofs: store.externalProofs };
  const https = createLocalWeb3({ ...opts, origin });
  const http = createLocalWeb3({ ...opts, origin: LOCAL_HTTP_ORIGIN });
  async function prove(api, expected) {
    const challenge = await api({ action: 'challenge', walletAddress: wallet.address });
    const parsed = parseSiweMessage(challenge.message);
    assert.equal(parsed.uri, expected);
    assert.equal(parsed.domain, 'localhost:5173');
    assert.equal(parsed.chainId, 5042);
    return (await api({ action: 'verify', ...challenge,
      signature: await signer.signMessage({ message: challenge.message }) })).sessionToken;
  }
  const start = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { service } = fixtureService(headers => authorizeOnramp(headers, { external: https.onrampIdentity }), {
    rate: createLocalOnrampRate(),
    async fetcher() { start.resolve(); await release.promise; return Response.json({ data: {
      sessionId: 'fixture-id', sessionToken: 'fixture-token', expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } }); },
  });
  const oldProof = await prove(http, LOCAL_HTTP_ORIGIN);
  assert.equal((await mint(service, { Authorization: 'Bearer ' + oldProof })).status, 401);
  const proof = await prove(https, origin);
  assert.equal(http.onrampIdentity(proof), null);
  const authorization = { Authorization: 'Bearer ' + proof };
  assert.equal((await mint(service, authorization, 'iframe', other)).status, 403);
  const pending = mint(service, authorization);
  await start.promise;
  assert.equal((await mint(service, authorization)).status, 429);
  await https({ action: 'logout', walletAddress: wallet.address }, authorization.Authorization);
  release.resolve();
  assert.equal((await pending).status, 401);
});

test('Vite serves actual loopback TLS and forwards only authorized requests to the HTTP sidecar', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'termul-local-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-addext', 'basicConstraints=critical,CA:FALSE', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const variables = { TERMUL_LOCAL_CIRCLE: 'enabled', TERMUL_LOCAL_HTTPS: 'enabled', TERMUL_LOCAL_TLS_CERT_FILE: cert,
    TERMUL_LOCAL_TLS_KEY_FILE: key, TERMUL_RELEASE_FEE_BPS: '10', TERMUL_RELEASE_FEE_VERSION: '1' };
  const old = Object.fromEntries(Object.keys(variables).map(name => [name, process.env[name]]));
  Object.assign(process.env, variables);
  t.after(() => { for (const [name, value] of Object.entries(old)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  } });
  assert.throws(() => readLocalTls({ ...variables, TERMUL_LOCAL_TLS_KEY_FILE: undefined }, process.cwd()), /matching key/);
  assert.throws(() => readLocalTls(variables, dir), /outside the repository/);
  const tls = readLocalTls(variables, process.cwd());
  const forwarded = [];
  const sidecar = httpServer((req, res) => {
    forwarded.push({ url: req.url, host: req.headers.host, origin: req.headers.origin, csrf: req.headers['x-termul-csrf'] });
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end('{"ok":true}');
  });
  sidecar.listen(4173, '127.0.0.1');
  await once(sidecar, 'listening');
  t.after(() => new Promise(resolve => sidecar.close(resolve)));
  const vite = await viteServer({ mode: 'circle-local', server: { hmr: false } });
  t.after(() => vite.close());
  await vite.listen();
  assert.equal(vite.httpServer.address().address, '127.0.0.1');
  function send(path, { method = 'GET', host = 'localhost:5173', from, ca = tls.cert } = {}) {
    return new Promise((resolve, reject) => {
      const request = httpsRequest({ hostname: '127.0.0.1', servername: 'localhost', port: 5173, path, method, ca,
        headers: { Host: host, ...(from && { Origin: from }), 'X-Termul-CSRF': 'fixture-csrf' } }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
      });
      request.on('error', reject).end();
    });
  }
  const route = '/__termul_circle/onramp';
  await assert.rejects(send(route, { ca: null }), /self.signed|certificate/i);
  assert.equal((await send(route, { method: 'POST', from: LOCAL_HTTP_ORIGIN })).status, 403);
  assert.equal((await send(route, { method: 'POST', from: origin, host: 'wrong.invalid:5173' })).status, 403);
  assert.equal((await send(route, { method: 'POST', from: origin })).status, 200);
  assert.deepEqual(forwarded, [{ url: '/termul-onramp', host: 'localhost:4173', origin, csrf: 'fixture-csrf' }]);
  assert.equal((await send('/')).status, 200);
  const fee = await send('/api/termul-fee-policy?check=' + crypto.randomUUID());
  assert.equal(fee.status, 200);
  assert.equal(JSON.parse(fee.body).policy.bps, 10);
});
