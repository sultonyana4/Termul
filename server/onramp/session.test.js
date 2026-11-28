import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createOnrampKit } from '@circle-fin/onramp-kit';
import { ONRAMP_EVENT_CODES } from '@circle-fin/onramp-kit/protocol';
import { createMockOnrampWidget } from '@circle-fin/onramp-kit/mocks';
import { authorizeOnramp, createLocalOnrampRate, createOnrampSessions, onrampConfig } from './session.js';

const origin = 'https://termul.xyz';
const address = '0x' + '12'.repeat(20);
const other = '0x' + '34'.repeat(20);
const now = 1_800_000_000_000;
const token = 'a'.repeat(64);
const liveEnv = {
  TERMUL_ONRAMP_ENABLED: 'enabled', TERMUL_ONRAMP_MODE: 'production',
  ONRAMP_API_KEY: 'LIVE_API_KEY:synthetic-id:synthetic-secret', ONRAMP_BASE_URL: 'https://api.circle.com',
  ONRAMP_WIDGET_BASE_URL: 'https://onramp.arc.io', ONRAMP_REFERRER_DOMAIN: 'termul.xyz',
};
const fields = { walletAddress: address, chainId: 5042, launch: 'iframe' };
const request = (body = fields, extras = {}, method = 'POST') => new Request(origin + '/api/onramp/sessions', {
  method, headers: { Origin: origin, 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, ...extras },
  ...(method === 'POST' && { body: JSON.stringify(body) }),
});
const upstream = (extra = {}) => Response.json({ data: {
  sessionId: 'fixture-session', sessionToken: 'short-lived-fixture-token', expiresAt: new Date(now + 60_000).toISOString(),
  metadata: { sensitive: 'never forward' }, ...extra,
} }, { status: 201 });

function fixture(options = {}) {
  const { rate, accounts, authenticate, fetcher, config, diagnose, requestTimeoutMs, clock = () => now } = options;
  return createOnrampSessions({
    config: config === undefined ? onrampConfig(liveEnv) : config, now: clock,
    rate: rate ?? createLocalOnrampRate(() => now),
    authenticate: authenticate ?? (headers => authorizeOnramp(headers, { accounts, external: value => value === token ? { wallet_address: address } : null })),
    fetcher: fetcher ?? (() => upstream()), diagnose, requestTimeoutMs,
  });
}

test('gating requires exact endpoints, key environment and referrer; mock is local only', async () => {
  const mock = { TERMUL_ONRAMP_ENABLED: 'enabled', TERMUL_ONRAMP_MODE: 'mock' };
  assert.equal(onrampConfig(mock), null);
  assert.equal(onrampConfig(mock, { local: true }).mode, 'mock');
  assert.equal(onrampConfig(liveEnv, { local: true }), null);
  for (const patch of [{ TERMUL_ONRAMP_ENABLED: '' }, { ONRAMP_API_KEY: undefined },
    { ONRAMP_API_KEY: 'TEST_API_KEY:x:y' }, { ONRAMP_BASE_URL: 'https://evil.invalid' },
    { ONRAMP_WIDGET_BASE_URL: 'https://onramp-sandbox.arc.io' }, { ONRAMP_REFERRER_DOMAIN: '*.xyz' }]) {
    assert.equal(onrampConfig({ ...liveEnv, ...patch }), null);
  }
  const sandbox = onrampConfig({ ...liveEnv, TERMUL_ONRAMP_MODE: 'sandbox', ONRAMP_API_KEY: 'TEST_API_KEY:x:y',
    ONRAMP_BASE_URL: 'https://api-test.circle.com', ONRAMP_WIDGET_BASE_URL: 'https://onramp-sandbox.arc.io',
    ONRAMP_REFERRER_DOMAIN: 'localhost' }, { local: true });
  assert.equal(sandbox.mode, 'sandbox');
  const disabled = fixture({ config: null });
  assert.deepEqual(await (await disabled.handle(request(null, {}, 'GET'))).json(), { enabled: false });
  assert.equal((await disabled.handle(request())).status, 503);
});

test('requires compatible origin, validated body and a live proof for the exact wallet', async () => {
  const service = fixture({ fetcher: () => assert.fail('No provider calls expected') });
  assert.equal((await service.handle(request(fields, { Origin: 'https://wrong.invalid' }))).status, 403);
  assert.equal((await service.handle(request(fields, { Authorization: '' }))).status, 401);
  assert.equal((await service.handle(request(fields, { Authorization: 'Bearer ' + 'b'.repeat(64) }))).status, 401);
  assert.equal((await service.handle(request({ ...fields, walletAddress: other }))).status, 403);
  for (const input of [{ ...fields, chainId: 1 }, { ...fields, appUserId: 'forged' }, { ...fields, destinationAddress: other },
    { ...fields, referrerDomain: 'wrong.invalid' }, { ...fields, assets: {} }, { ...fields, walletAddress: '0x0' }]) {
    assert.equal((await service.handle(request(input))).status, 400);
  }
  assert.equal((await service.handle(request(fields, { 'Content-Type': 'text/plain' }))).status, 415);
  assert.equal((await service.handle(request({ ...fields, walletAddress: 'x'.repeat(550) }))).status, 413);
});

test('Circle uses account cookie and CSRF without wallet credentials; unauthorized Circle network is denied', async () => {
  const accounts = { access(cookie, csrf, ...extra) {
    assert.equal(cookie, 'fixture=1'); assert.deepEqual(extra, []);
    if (csrf !== 'trusted') throw Object.assign(new Error('private'), { status: 403 });
    return { row: { id: 'circle-row', state: { userId: 'private-circle-id' } },
      wallet: { address, blockchain: 'ARC', accountType: 'EOA' } };
  } };
  const service = fixture({ accounts });
  const browser = csrf => new Request(origin + '/api/onramp/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: 'fixture=1', 'X-Termul-CSRF': csrf },
    body: JSON.stringify(fields),
  });
  const denied = await service.handle(browser('wrong'));
  assert.equal(denied.status, 403);
  assert.doesNotMatch(await denied.text(), /private/);
  assert.equal((await service.handle(browser('trusted'))).status, 200);
  await assert.rejects(authorizeOnramp(new Headers(), { accounts: { access: () => ({
    row: { state: { userId: 'fixture' } }, wallet: { address, blockchain: 'ETH', accountType: 'EOA' },
  }) } }), { status: 403 });
});

test('official server SDK derives subject, pins destination and referrer, and only returns launch fields', async () => {
  for (const launch of ['iframe', 'popup']) {
    const service = fixture({ fetcher(url, options) {
      assert.equal(new URL(url).origin, 'https://api.circle.com');
      assert.equal(options.redirect, 'error');
      assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer ' + liveEnv.ONRAMP_API_KEY);
      const wire = JSON.parse(options.body);
      assert.match(wire.appUserId, /^[0-9a-f]{64}$/);
      assert.equal(wire.walletAddress, address);
      assert.equal(wire.destinationChain, 'Arc');
      assert.equal(wire.referrerDomain, launch === 'iframe' ? 'termul.xyz' : undefined);
      assert.equal(wire.assets, undefined);
      return upstream();
    } });
    const response = await service.handle(request({ ...fields, launch }));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Cache-Control'), /no-store/);
    const result = await response.json();
    assert.deepEqual(Object.keys(result).sort(), ['destinationWallet', 'expiresAt', 'sessionId', 'sessionToken', 'widgetUrl']);
    assert.equal(new URL(result.widgetUrl).searchParams.get('pairs'), 'USDC:arc');
    assert.doesNotMatch(JSON.stringify(result), /synthetic-secret|never forward/);
  }
});

test('local Mainnet uses the pinned SDK route and localhost referrer only for the iframe', async () => {
  const config = onrampConfig({ ...liveEnv, TERMUL_ONRAMP_MODE: 'local-mainnet', TERMUL_LOCAL_HTTPS: 'enabled',
    ONRAMP_API_KEY: undefined, CIRCLE_API_KEY: liveEnv.ONRAMP_API_KEY, ONRAMP_REFERRER_DOMAIN: 'localhost',
  }, { local: true });
  for (const launch of ['iframe', 'popup']) {
    const records = [];
    let sent = 0;
    const service = fixture({ config, diagnose: record => records.push(record), fetcher(url, options) {
      sent++;
      assert.equal(String(url), 'https://api.circle.com/v1/stablecoinKits/sessions');
      assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer ' + liveEnv.ONRAMP_API_KEY);
      const wire = JSON.parse(options.body);
      assert.equal(wire.walletAddress, address);
      assert.equal(wire.destinationChain, 'Arc');
      assert.equal(wire.referrerDomain, launch === 'iframe' ? 'localhost' : undefined);
      assert.match(wire.appUserId, /^[a-f0-9]{64}$/);
      return upstream();
    } });
    const response = await service.handle(new Request(config.origin + '/__termul_circle/onramp', {
      method: 'POST', headers: { Origin: config.origin, 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ ...fields, launch }),
    }));
    assert.equal(response.status, 200);
    assert.equal(sent, 1);
    assert.deepEqual(records, []);
  }
});

test('SDK-normalized HTTP 201 supports an absent ID and preserves an opaque ID verbatim', async () => {
  for (const [input, expected] of [[undefined, undefined], [123, undefined], ['correlation:' + 'v'.repeat(150) + '/part', 'correlation:' + 'v'.repeat(150) + '/part']]) {
    const records = [];
    const response = await fixture({ fetcher: () => upstream({ sessionId: input }),
      diagnose: record => records.push(record) }).handle(request());
    assert.equal(response.status, 200);
    const session = await response.json();
    assert.equal(Object.hasOwn(session, 'sessionId'), expected !== undefined);
    assert.equal(session.sessionId, expected);
    assert.equal(session.expiresAt, new Date(now + 60_000).toISOString());
    assert.deepEqual(records, []);
  }
});

test('missing expiry gets a bounded deadline at mint start and supplied invalid expiry stays rejected', async () => {
  let clock = now;
  function delayedService(delay) {
    return fixture({
      clock: () => clock, fetcher: () => { clock += delay; return upstream({ sessionId: undefined, expiresAt: undefined }); },
      diagnose: () => {},
    });
  }
  const accepted = await delayedService(500).handle(request());
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).expiresAt, new Date(now + 30 * 60_000).toISOString());
  clock = now;
  assert.equal((await delayedService(30 * 60_000).handle(request())).status, 503);
  assert.equal((await fixture({ fetcher: () => upstream({ expiresAt: 'invalid-expiry' }),
    diagnose: () => {} }).handle(request())).status, 503);
});

test('SDK mounts and opens a popup for a server session without a correlation ID', async () => {
  const dom = new JSDOM('<main></main>', { url: origin });
  const { window } = dom;
  try {
    const container = window.document.querySelector('main');
    const kit = createOnrampKit({ window });
    for (const launch of ['iframe', 'popup']) {
      const response = await fixture({ fetcher: () => upstream({ sessionId: undefined, expiresAt: undefined }), clock: Date.now })
        .handle(request({ ...fields, launch }));
      assert.equal(response.status, 200);
      const session = await response.json();
      assert.equal(Object.hasOwn(session, 'sessionId'), false);
      let source = { close() {}, closed: false };
      window.open = () => source;
      const widget = launch === 'iframe' ? kit.mountIframe({ session, container, loadTimeout: 0 })
        : kit.openWindow({ session, loadTimeout: 0 }).widget;
      try {
        if (launch === 'iframe') source = container.querySelector('iframe').contentWindow;
        window.dispatchEvent(new window.MessageEvent('message', { source, origin: 'https://onramp.arc.io',
          data: { event: 'INITIALIZATION_SUCCESS', code: 'INITIALIZATION_SUCCESS' } }));
        assert.equal(widget.state, 'ready');
      } finally { widget.close(); }
    }
  } finally { window.close(); }
});

test('concurrent and recent duplicate mints are blocked and revocation invalidates in-flight results', async () => {
  let binding = 'first';
  const started = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const service = fixture({
    authenticate: () => ({ address, subject: 'subject', binding }),
    fetcher() { started.resolve(); return complete.promise; },
  });
  const first = service.handle(request());
  await started.promise;
  const duplicate = await service.handle(request());
  assert.equal(duplicate.status, 429);
  assert.equal(duplicate.headers.get('Retry-After'), '60');
  binding = 'new';
  complete.resolve(upstream());
  assert.equal((await first).status, 401);
  assert.equal((await service.handle(request())).status, 429);
});

test('bad upstream URLs, expired sessions and provider diagnostics fail closed', async () => {
  for (const fetcher of [
    () => upstream({ widgetUrl: 'https://evil.invalid/' }),
    () => upstream({ sessionId: liveEnv.ONRAMP_API_KEY }),
    () => upstream({ sessionId: '  ' }),
    () => upstream({ sessionId: undefined, sessionToken: undefined, widgetUrl: 'https://onramp.arc.io/' }),
    () => upstream({ sessionToken: liveEnv.ONRAMP_API_KEY }),
    () => upstream({ expiresAt: new Date(now - 1).toISOString() }),
    () => { throw new Error(liveEnv.ONRAMP_API_KEY); },
  ]) {
    const response = await fixture({ fetcher }).handle(request());
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /synthetic-secret|evil\.invalid/);
  }
});

test('original upstream statuses survive SDK retry suppression, including a genuine provider 409', async () => {
  for (const status of [429, 503, 409]) {
    let sent = 0;
    const records = [];
    let upstreamTrace;
    const service = fixture({ diagnose: record => records.push(record), fetcher(_url, options) {
      sent++;
      upstreamTrace = JSON.parse(options.body).traceId;
      return new Response('private provider body and synthetic-secret', { status });
    } });
    const response = await service.handle(request());
    assert.equal(response.status, 503);
    assert.match(response.headers.get('Cache-Control'), /no-store/);
    assert.deepEqual(await response.json(), { error: 'Fiat deposits are temporarily unavailable.', code: 'UNAVAILABLE' });
    assert.equal(sent, 1);
    assert.equal(records.length, 1);
    const [record] = records;
    assert.equal(record.traceId, upstreamTrace);
    assert.equal(record.stage, 'upstream_http');
    assert.equal(record.upstreamStatus, status);
    assert.equal(record.suppressedRetries, status === 409 ? 0 : 3);
    assert.equal(record.launch, 'iframe');
    assert.equal(record.sdkCode === 1901, status === 409);
    assert.doesNotMatch(JSON.stringify(record), /private provider|synthetic-secret/);
  }
});

test('SDK timeout and network rejection are classified without a duplicate provider request or raw error', async () => {
  for (const [stage, reject] of [
    ['upstream_timeout', signal => new Promise((_, fail) => {
      signal.addEventListener('abort', () => fail(new DOMException('private timeout trace', 'AbortError')), { once: true });
    })],
    ['upstream_network', () => { throw new Error('raw authorization and private widget URL', { cause: { code: 'ENOTFOUND' } }); }],
    ['upstream_timeout', () => { throw new Error('private connection timeout', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }); }],
  ]) {
    let sent = 0;
    const records = [];
    const service = fixture({ requestTimeoutMs: 10, diagnose: record => records.push(record),
      fetcher(_url, { signal }) { sent++; return reject(signal); },
    });
    assert.equal((await service.handle(request())).status, 503);
    assert.equal(sent, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].stage, stage);
    assert.equal(records[0].upstreamStatus, undefined);
    assert.equal(records[0].suppressedRetries, 3);
    assert.ok(Number.isSafeInteger(records[0].sdkCode));
    assert.doesNotMatch(JSON.stringify(records), /private|authorization|widget URL/);
  }
});

test('201 parsing and Termul validation failures emit different sanitized diagnostics', async () => {
  for (const [outcome, stage, validation, retryCount] of [
    [() => new Response('private provider body with cookie=secret', { status: 201 }), 'sdk_response_parsing', undefined, 3],
    [() => Response.json({ data: {} }, { status: 201 }), 'sdk_response_parsing', undefined, 3],
    [() => upstream({ sessionId: undefined, sessionToken: 'private-session-token', expiresAt: 'private-expiry' }),
      'termul_response_validation', 'session_expiry', 0],
  ]) {
    const records = [];
    let sent = 0;
    const service = fixture({ fetcher() { sent++; return outcome(); }, diagnose: record => records.push(record) });
    const response = await service.handle(request({ ...fields, launch: 'popup' }));
    assert.equal(response.status, 503);
    assert.equal(sent, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].launch, 'popup');
    assert.equal(records[0].upstreamStatus, 201);
    assert.equal(records[0].stage, stage);
    assert.equal(records[0].validation, validation);
    if (validation) assert.deepEqual(records[0].responseShape, {
      sessionId: { present: false }, expiresAt: { present: true, type: 'string', length: 14 },
    });
    assert.equal(records[0].suppressedRetries, retryCount);
    assert.doesNotMatch(JSON.stringify(records), /private|cookie=secret/);
    assert.doesNotMatch(await response.text(), /private|cookie=secret/);
  }
});

test('official mock controller recognizes the documented cancellation and expiry codes', () => {
  const mock = createMockOnrampWidget();
  const seen = [];
  const unsubscribe = mock.on('*', event => seen.push(event.code));
  mock.emit({ event: 'DEPOSIT_NOT_COMPLETED', code: ONRAMP_EVENT_CODES.SESSION_TIMEOUT, payload: {} });
  unsubscribe();
  mock.close();
  assert.deepEqual(seen, [ONRAMP_EVENT_CODES.SESSION_TIMEOUT]);
});
