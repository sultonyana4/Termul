import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createAccountSessions } from './account-session.js';
import { createCircleLoginApi } from './login-api.js';
import { openAccountStore } from '../../experiments/circle-wallet-poc/account-store.js';

const origin = 'https://termul.xyz';
const key = 'bc'.repeat(32);
const appId = randomUUID();
const deviceId = randomUUID();
const day = 86_400_000;
const minute = 60_000;
const signer = privateKeyToAccount(generatePrivateKey());
const wallet = { id: randomUUID(), address: signer.address, blockchain: 'ARC', accountType: 'EOA', state: 'LIVE' };
const secondWallet = { ...wallet, id: randomUUID() };
const arc = { getCode: () => undefined, getChainId: () => 5042 };
const latch = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'termul-session-test-'));
  const file = join(folder, 'accounts.sqlite');
  let time = 1_800_000_000_000;
  const now = () => time;
  const stores = new Set();
  t.after(async () => {
    for (const store of stores) store.close();
    await rm(folder, { recursive: true, force: true });
  });
  const claims = new Map();
  const token = (owner = 'circle-user', chosen = wallet) => {
    const value = 'e30.' + Buffer.from(JSON.stringify({ exp: (now() + 60 * minute) / 1000, jti: randomUUID() })).toString('base64url') + '.fake';
    claims.set(value, { owner, chosen });
    return value;
  };
  let issueRefresh = async () => ({ data: { userToken: token(), encryptionKey: 'replacement-key', refreshToken: 'replacement-refresh' } });
  const refreshRequests = [];
  const circle = {
    getUserStatus: async ({ userToken }) => ({ data: { id: claims.get(userToken)?.owner } }),
    listWallets: async ({ userToken }) => ({ data: { wallets: [claims.get(userToken)?.chosen].filter(Boolean) } }),
    async refreshUserToken(input) { refreshRequests.push(input); return issueRefresh(input); },
    async signMessage() { return { data: { challengeId: randomUUID() } }; },
  };
  const handlers = () => {
    const store = openAccountStore(file, now);
    stores.add(store);
    return {
      store,
      api: createAccountSessions({
        key, store, circle, arc, origin, appId, now,
        read: (selected, action) => ({ address: selected.address, action }),
        metadata: async (_, __, terms, revalidate) => {
          await terms.wait?.promise;
          await revalidate();
          return { written: true };
        },
      }),
      close() { store.close(); stores.delete(store); },
    };
  };
  const first = handlers();
  const login = (api = first.api, userToken = token(), message = {}) => api.handle({
    action: 'account-login', userToken, encryptionKey: 'original-key', refreshToken: 'original-refresh', deviceId,
  }, message.cookie, message.csrf);
  const open = async (api, action, context, fields = {}) => api.handle({ action: 'account-' + action, ...fields }, context.cookie, context.csrf);
  const sign = async (api, context) => {
    const { body } = await open(api, 'sign', context);
    return { nonceId: body.nonceId, message: body.message, signature: await signer.signMessage({ message: body.message }) };
  };
  return {
    first, handlers, open, sign, login, now, token, refreshRequests, circle,
    travel: ms => { time += ms; }, refresh: handler => { issueRefresh = handler; },
  };
}
const contextOf = result => ({ cookie: result.cookie.split(';')[0], csrf: result.body.csrf });
const code = expected => error => error.code === expected;

test('opaque hosted cookie and SQLite account survive reopening without wallet initialization or credential disclosure', async t => {
  const f = await fixture(t);
  const started = await f.login();
  assert.match(started.cookie, /^__Host-termul_account=[a-f0-9]{64}; Max-Age=2592000; Path=\/; HttpOnly; SameSite=Strict; Secure$/);
  const context = contextOf(started);
  const stored = await f.first.api.account(context.cookie);
  assert.match(stored.state.sealed, /^1\./);
  assert.ok(!JSON.stringify(stored).includes('original-refresh'));
  assert.ok(!JSON.stringify(stored).includes(context.cookie.split('=')[1]));
  f.first.close();
  const revived = f.handlers();
  const result = await f.open(revived.api, 'restore', context);
  assert.equal(result.body.wallet.id, wallet.id);
  assert.equal(result.body.expiresAt, started.body.expiresAt);
  assert.equal(result.body.auth, undefined);
  assert.equal(f.refreshRequests.length, 0);
  assert.deepEqual(await f.open(revived.api, 'read', context, { query: 'history', terms: { walletAddress: secondWallet.address } }),
    { body: { address: wallet.address, action: 'history' } });
});

test('seven idle days expire at the boundary and restore, reads and refresh never renew activity', async t => {
  const f = await fixture(t);
  const { api } = f.first;
  const started = await f.login();
  const context = contextOf(started);
  f.travel(7 * day - 2000);
  await f.open(api, 'restore', context);
  await f.open(api, 'read', context, { query: 'history' });
  await f.open(api, 'credentials', context);
  assert.equal((await f.open(api, 'restore', context)).body.expiresAt, started.body.expiresAt);
  f.travel(2000);
  assert.deepEqual((await f.open(api, 'restore', context)).body, {});
  await assert.rejects(f.open(api, 'touch', context), code('ACCOUNT_EXPIRED'));
});

test('eligible activity rolls inactivity and absolute day 30 still expires', async t => {
  const f = await fixture(t);
  const { api } = f.first;
  const issued = f.now();
  const context = contextOf(await f.login());
  for (let days = 6; days <= 24; days += 6) {
    f.travel(6 * day);
    const result = await f.open(api, 'touch', context);
    assert.equal(result.body.expiresAt, Math.min(issued + (days + 7) * day, issued + 30 * day));
  }
  f.travel(6 * day - 1);
  assert.equal((await f.open(api, 'restore', context)).body.expiresAt, issued + 30 * day);
  f.travel(1);
  assert.deepEqual((await f.open(api, 'restore', context)).body, {});
});

test('successful refresh is serialized across separate SQLite handles and rotated credentials stay server-side', async t => {
  const f = await fixture(t);
  const { api } = f.first;
  const other = f.handlers();
  const context = contextOf(await f.login());
  const entered = latch();
  const done = latch();
  f.travel(61 * minute);
  f.refresh(async () => {
    entered.resolve();
    await done.promise;
    return { data: { userToken: f.token(), encryptionKey: 'new-key', refreshToken: 'replacement' } };
  });
  const winner = f.open(api, 'credentials', context);
  await entered.promise;
  await assert.rejects(f.open(other.api, 'credentials', context), code('WALLET_REFRESH_BUSY'));
  done.resolve();
  const result = await winner;
  assert.equal(result.body.auth.encryptionKey, 'new-key');
  assert.equal(result.body.auth.refreshToken, undefined);
  assert.equal((await f.open(other.api, 'credentials', context)).body.auth.userToken, result.body.auth.userToken);
  assert.equal(f.refreshRequests.length, 1);
  assert.equal(f.refreshRequests[0].deviceId, deviceId);
  assert.equal(f.refreshRequests[0].refreshToken, 'original-refresh');
});

test('temporary failures preserve state and reuse provider idempotency key, missing replacement key gates wallet', async t => {
  const f = await fixture(t);
  const { api } = f.first;
  const context = contextOf(await f.login());
  f.travel(61 * minute);
  f.refresh(async () => { throw new Error('provider unavailable'); });
  await assert.rejects(f.open(api, 'credentials', context), code('WALLET_TEMPORARY'));
  await assert.rejects(f.open(api, 'credentials', context), code('WALLET_REFRESH_BUSY'));
  f.travel(1600);
  f.refresh(async () => ({ data: { userToken: f.token(), refreshToken: 'refresh-only' } }));
  await assert.rejects(f.open(api, 'credentials', context), code('WALLET_REAUTH'));
  assert.equal(f.refreshRequests[0].idempotencyKey, f.refreshRequests[1].idempotencyKey);
  assert.equal((await f.open(api, 'restore', context)).body.walletReauthRequired, true);
  assert.equal((await f.open(api, 'read', context, { query: 'history' })).body.address, wallet.address);
});

test('provider rejection maintains the Termul account and same-wallet OTP rotates its handle', async t => {
  const f = await fixture(t);
  const { api } = f.first;
  const started = await f.login();
  const context = contextOf(started);
  f.travel(61 * minute);
  f.refresh(async () => { throw Object.assign(new Error('expired'), { code: 155104 }); });
  await assert.rejects(f.open(api, 'credentials', context), code('WALLET_REAUTH'));
  await assert.rejects(f.login(api, f.token('someone-else', secondWallet), context), { status: 403 });
  const renewed = await f.login(api, f.token(), context);
  assert.equal(renewed.body.wallet.id, wallet.id);
  assert.equal(renewed.body.csrf, context.csrf);
  assert.notEqual(contextOf(renewed).cookie, context.cookie);
  assert.deepEqual((await f.open(api, 'restore', context)).body, {});
  assert.equal((await f.open(api, 'logout', context)).body.ok, true);
  assert.deepEqual((await f.open(api, 'restore', contextOf(renewed))).body, {});
});

test('logout is idempotent, prevents in-flight refresh from restoring credentials, and blocks credential replay', async t => {
  const f = await fixture(t);
  const { api } = f.first;
  const original = f.token();
  const context = contextOf(await f.login(api, original));
  await assert.rejects(f.login(api, original), { status: 409 });
  f.travel(61 * minute);
  const entered = latch();
  const release = latch();
  f.refresh(async () => { entered.resolve(); await release.promise; return { data: { userToken: f.token(), encryptionKey: 'new' } }; });
  const pending = f.open(api, 'credentials', context);
  const rejected = assert.rejects(pending, code('ACCOUNT_EXPIRED'));
  await entered.promise;
  const logout = await f.open(api, 'logout', context);
  assert.match(logout.cookie, /Max-Age=0/);
  release.resolve();
  await rejected;
  await f.open(api, 'logout', context);
  assert.deepEqual((await f.open(api, 'restore', context)).body, {});
});

test('five-minute SIWE nonce is single use and proof expires after 24 hours independently from account', async t => {
  const f = await fixture(t);
  const { api } = f.first;
  const context = contextOf(await f.login());
  const expired = await f.sign(api, context);
  f.travel(5 * minute);
  await assert.rejects(f.open(api, 'verify', context, expired), { status: 401 });
  const fresh = await f.sign(api, context);
  const responses = await Promise.allSettled([f.open(api, 'verify', context, fresh), f.open(api, 'verify', context, fresh)]);
  assert.equal(responses.filter(result => result.status === 'fulfilled').length, 1);
  await assert.rejects(f.open(api, 'verify', context, fresh), { status: 401 });
  await api.access(context.cookie, context.csrf, { wallet: true, fresh: true });
  f.travel(5 * minute);
  await assert.rejects(api.access(context.cookie, context.csrf, { wallet: true, fresh: true }), code('WALLET_PROOF_REQUIRED'));
  f.travel(day - 5 * minute - 1);
  assert.ok((await api.access(context.cookie, context.csrf)).proof);
  f.travel(1);
  assert.equal((await api.access(context.cookie, context.csrf)).proof, null);
  assert.equal((await f.open(api, 'restore', context)).body.wallet.id, wallet.id);
});

test('exact origin, CSRF, and session-to-account isolation reject requests before wallet access', async t => {
  const f = await fixture(t);
  const { api } = f.first;
  const a = contextOf(await f.login());
  const b = contextOf(await f.login(api, f.token('second', secondWallet)));
  const endpoint = createCircleLoginApi({ circle: f.circle, appId, accountSessions: api, enabled: true, store: { rate: async () => true } });
  const call = (source, csrf, action = 'account-touch') => endpoint(new Request(origin, {
    method: 'POST', headers: { Origin: source, 'Content-Type': 'application/json', Cookie: a.cookie, 'X-Termul-CSRF': csrf },
    body: JSON.stringify({ action }),
  }));
  assert.equal((await call('https://example.invalid', a.csrf)).status, 403);
  assert.equal((await call(origin, b.csrf)).status, 403);
  assert.equal((await call(origin, b.csrf, 'account-logout')).status, 403);
  assert.equal((await f.open(api, 'restore', a)).body.wallet.id, wallet.id);
  assert.equal((await f.open(api, 'restore', b)).body.wallet.id, secondWallet.id);
});

test('sensitive work checks validity again after an awaited step and rejects expiry or revocation', async t => {
  const f = await fixture(t);
  const { api } = f.first;
  let context = contextOf(await f.login());
  const wait = latch();
  await f.open(api, 'verify', context, await f.sign(api, context));
  const current = f.open(api, 'metadata', context, { operation: 'save_invoice', terms: { wait } });
  const rejected = assert.rejects(current, code('ACCOUNT_EXPIRED'));
  await new Promise(resolve => setImmediate(resolve));
  await f.open(api, 'logout', context);
  wait.resolve();
  await rejected;
  context = contextOf(await f.login());
  f.travel(7 * day - minute / 2);
  await f.open(api, 'verify', context, await f.sign(api, context));
  const pause = latch();
  const expiring = f.open(api, 'metadata', context, { operation: 'save_invoice', terms: { wait: pause } });
  const expiration = assert.rejects(expiring, code('ACCOUNT_EXPIRED'));
  await new Promise(resolve => setImmediate(resolve));
  f.travel(minute / 2);
  pause.resolve();
  await expiration;
});
