import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { createServer as createVite } from 'vite';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createAccountSessions } from '../server/circle/account-session.js';
import { localAccountKey, openAccountStore } from '../experiments/circle-wallet-poc/account-store.js';

const origin = 'http://localhost:5173';
const prefix = '/__termul_circle';
const appId = '11111111-1111-4111-8111-111111111111';
const walletId = '22222222-2222-4222-8222-222222222222';
const deviceId = '33333333-3333-4333-8333-333333333333';
const testPrivateKey = process.argv[2] === '--sidecar' ? process.env.TERMUL_FIXTURE_SIGNER : generatePrivateKey();
const signer = privateKeyToAccount(testPrivateKey);
const testWallet = { address: signer.address, id: walletId, blockchain: 'ARC', accountType: 'EOA', state: 'LIVE' };
const actor = { data: { id: 'isolated-test-user' } };
const wallets = { data: { wallets: [testWallet] } };
const attemptHash = '0x' + 'cd'.repeat(32);

function testSdk(auth) {
  return `export class W3SSdk {
    setThemeColor() {}
    setOnResendOtpEmail() {}
    setAuthentication() {}
    updateConfigs(_, callback) { this.callback = callback; }
    getDeviceId() { return ${JSON.stringify(deviceId)}; }
    async execute(challengeId, callback) {
      const response = await fetch('/__termul_circle/api', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'fixture-approval', challengeId }),
      });
      const { signature } = await response.json();
      callback(undefined, { status: 'COMPLETE', data: { signature } });
    }
    verifyOtp() {
      const fixture = ${JSON.stringify(auth)};
      const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, jti: crypto.randomUUID() }))
        .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
      this.callback(undefined, { ...fixture, userToken: 'e30.' + payload + '.mock' });
    }
  }`;
}

async function sidecar(folder, restarted) {
  const token = 'e30.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, jti: randomUUID() })).toString('base64url') + '.mock';
  const auth = { userToken: token, encryptionKey: 'fixture-key', refreshToken: 'fixture-refresh' };
  const arc = { getChainId: () => 5042, getCode: () => undefined };
  const signatures = new Map();
  const attempt = { attemptId: 'prior-attempt', walletId, walletAddress: testWallet.address, kind: 'payment',
    status: restarted ? 'verified' : 'receipt-pending', transactionHash: attemptHash };
  const circle = {
    getUserStatus: async () => actor,
    listWallets: async () => wallets,
    async signMessage({ message }) {
      const challengeId = randomUUID();
      signatures.set(challengeId, await signer.signMessage({ message }));
      return { data: { challengeId } };
    },
  };
  const store = openAccountStore(join(folder, 'accounts.sqlite'));
  const sessions = createAccountSessions({
    key: localAccountKey(join(folder, 'accounts.key')), store, circle, arc, origin, appId, local: true,
    read: (_, action) => action === 'get_profile' ? { profile: { display_name: 'Persistent fixture profile' } } :
      action === 'history' ? { attempts: [attempt] } : { invoices: [] },
  });
  const backend = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const json = (body, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      return response.end(JSON.stringify(body));
    };
    if (request.url === '/termul-config') return json({ appId, persistentAccounts: true });
    if (request.url === '/circle-sdk.js') {
      response.setHeader('Content-Type', 'text/javascript');
      return response.end(testSdk(auth));
    }
    if (request.headers.origin !== origin || request.method !== 'POST') return json({}, 403);
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const input = JSON.parse(raw);
    process.send(input.action);
    try {
      if (request.url === '/termul-session') {
        const result = await sessions.handle(input, request.headers.cookie, request.headers['x-termul-csrf']);
        if (result.cookie) response.setHeader('Set-Cookie', result.cookie);
        return json(result.body);
      }
      if (input.action === 'otp') return json({ otpToken: 'mock', deviceToken: 'mock', deviceEncryptionKey: 'mock' });
      if (input.action === 'initialization-status') return json({ wallet: testWallet });
      if (input.action === 'fixture-approval') return json({ signature: signatures.get(input.challengeId) });
      if (input.action === 'pilot-status') return json({ attempt });
      if (request.url === '/termul-history') return json({ available: true, invoices: [] });
      return json({}, 404);
    } catch (error) {
      return json({ error: error.message, code: error.code }, error.status || 500);
    }
  });
  backend.listen(4173, '127.0.0.1', () => process.send('fixture-ready'));
  process.on('SIGTERM', () => backend.close(() => { store.close(); process.exit(0); }));
}

if (process.argv[2] === '--sidecar') {
  await sidecar(process.argv[3], process.argv[4] === 'restart');
} else {
  test('persistent Chrome profile restores dashboard, SIWE and history after tab, browser and backend closure, then syncs logout', { timeout: 90_000 }, async () => {
    const folder = await mkdtemp(join(tmpdir(), 'termul-browser-session-'));
    const profile = join(folder, 'chrome');
    const actions = [];
    let backend, vite, browser;
    async function startBackend(restarted = false) {
      backend = fork(fileURLToPath(import.meta.url), ['--sidecar', folder, restarted ? 'restart' : 'first'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        env: { ...process.env, TERMUL_FIXTURE_SIGNER: testPrivateKey } });
      await new Promise((resolve, reject) => {
        backend.on('message', action => action === 'fixture-ready' ? resolve() : actions.push(action));
        backend.once('error', reject);
        backend.once('exit', code => reject(new Error('Fixture backend exited with ' + code)));
      });
    }
    async function stopBackend() {
      if (!backend || backend.exitCode !== null) return;
      const stopped = once(backend, 'exit');
      backend.kill('SIGTERM');
      await stopped;
    }
    async function startBrowser() {
      browser = await chromium.launchPersistentContext(profile, {
        executablePath: process.env.TERMUL_CHROMIUM, headless: true, serviceWorkers: 'block',
        args: ['--disable-background-networking'],
      });
      await browser.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    }
    const ready = page => page.waitForFunction(address => window.termulWallet?.getSelection()?.address === address &&
      window.termulWallet.session.hasAccountAccess(), testWallet.address);
    const open = async page => { await page.goto(origin); await ready(page); };
    try {
      await startBackend();
      process.env.TERMUL_LOCAL_CIRCLE = 'enabled';
      vite = await createVite({ mode: 'circle-local' });
      await vite.listen();
      await startBrowser();
      let page = browser.pages()[0];
      await page.goto(origin);
      await page.locator('#connect-wallet').click();
      await page.getByRole('button', { name: 'Continue with Email' }).click();
      await page.locator('#circle-email').fill('fixture@example.invalid');
      await page.locator('#circle-email-form button[type=submit]').click();
      await page.locator('#circle-otp-continue').click();
      await ready(page);
      await page.waitForFunction(() => document.querySelector('#profile-name')?.textContent === 'Persistent fixture profile');
      assert.ok((await browser.cookies()).some(cookie => cookie.name === 'termul_local_account' && cookie.httpOnly && cookie.expires > 0));
      assert.equal(await page.evaluate(() => document.cookie.includes('termul_local_account')), false);
      assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }).includes('fixture-refresh')), false);
      assert.equal(await page.evaluate(() => window.termulWallet.session.isAuthenticated()), false);
      await page.evaluate(() => window.termulWallet.session.authenticate());
      assert.equal(await page.evaluate(() => window.termulWallet.session.isAuthenticated()), true);

      const count = action => actions.filter(value => value === action).length;
      const initialTouches = count('account-touch');
      await page.reload();
      await ready(page);
      assert.equal(await page.evaluate(() => window.termulWallet.session.isAuthenticated()), true);
      await page.bringToFront();
      await page.close();
      page = await browser.newPage();
      await open(page);
      assert.equal(count('account-touch'), initialTouches);

      const before = await page.evaluate(() => window.termulWallet.getManagedInvoiceStatus(window.termulWallet.getSelection()));
      assert.equal(before.status, 'receipt-pending');
      await browser.close();
      browser = undefined;
      await stopBackend();
      await startBackend(true);
      await startBrowser();
      page = browser.pages()[0];
      await open(page);
      assert.equal(await page.evaluate(() => window.termulWallet.session.isAuthenticated()), true);
      assert.equal(count('otp'), 1);
      assert.equal(count('initialize'), 0);
      assert.equal(count('account-login'), 1);
      assert.equal(count('account-touch'), initialTouches);
      const recovered = await page.evaluate(() => window.termulWallet.getManagedInvoiceStatus(window.termulWallet.getSelection()));
      assert.equal(recovered.attemptId, before.attemptId);
      assert.equal(recovered.status, 'verified');
      assert.equal(recovered.transactionHash, before.transactionHash);
      assert.equal(count('pilot-execute'), 0);
      await page.locator('#circle-login-dialog').waitFor({ state: 'hidden' });

      const needsWallet = route => route.request().postDataJSON().action === 'account-credentials'
        ? route.fulfill({ status: 401, json: { error: 'Wallet verification required', code: 'WALLET_REAUTH' } }) : route.fallback();
      await page.route('**/__termul_circle/session', needsWallet);
      assert.equal(await page.evaluate(() => window.termulWallet.session.authenticate().catch(error => error.code)), 'WALLET_REAUTH');
      await page.getByRole('heading', { name: 'Verify your wallet' }).waitFor();
      await page.getByRole('button', { name: 'Maybe later' }).click();
      await ready(page);
      assert.equal(count('account-logout'), 0);
      assert.equal(await page.evaluate(() => window.termulWallet.session.walletReauthenticationRequired()), true);
      assert.equal(await page.evaluate(() => window.termulWallet.session.authenticate().catch(error => error.code)), 'WALLET_REAUTH');
      await page.getByRole('button', { name: 'Verify wallet', exact: true }).filter({ visible: true }).click();
      await page.getByLabel('Email address').fill('fixture@example.invalid');
      await page.getByRole('button', { name: 'Continue with email', exact: true }).click();
      await page.locator('#circle-otp-continue').click();
      await page.locator('#circle-login-dialog').waitFor({ state: 'hidden' });
      await page.waitForFunction(() => !window.termulWallet.session.walletReauthenticationRequired());
      await ready(page);
      assert.equal(count('initialize'), 0);
      assert.equal(count('account-logout'), 0);
      assert.equal(count('account-login'), 2);
      await page.unroute('**/__termul_circle/session', needsWallet);

      await page.locator('button[data-wallet-menu]:visible').first().click();
      await page.locator('#circle-history summary').click();
      await page.getByRole('link', { name: 'Arc receipt' }).waitFor();
      assert.match(await page.getByRole('link', { name: 'Arc receipt' }).getAttribute('href'), new RegExp(attemptHash + '$'));
      assert.ok(count('account-touch') > initialTouches);

      const other = await browser.newPage();
      await open(other);
      await page.locator('#sign-out').click();
      await other.waitForFunction(() => !window.termulWallet?.getSelection());
      assert.equal((await browser.cookies()).some(cookie => cookie.name === 'termul_local_account'), false);
      await page.reload();
      await page.locator('#connect-wallet').waitFor();
      assert.equal(count('account-logout'), 1);
    } finally {
      await browser?.close();
      await vite?.close();
      await stopBackend();
      await rm(folder, { recursive: true, force: true });
    }
  });
}
