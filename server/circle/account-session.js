import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { getAddress, isAddress } from 'viem';
import { hash } from './postgrest.js';
import { makeLocalChallenge, verifyLocalChallenge } from '../../experiments/circle-wallet-poc/siwe.js';
import { PilotError } from '../../experiments/circle-wallet-poc/invoice-pilot.js';

const DAY = 86_400_000;
const HANDLE = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const secret = () => randomBytes(32).toString('hex');
const deny = (status, message, code) => { throw new PilotError(status, message, code); };
const reverify = 'Your Termul account is still signed in. Verify your wallet to continue securely.';
const credential = value => typeof value === 'string' && value.length > 0 && value.length <= 4096;
const refused = error => [155103, 155104, 155105, 155109, 155113, 155137, 155718].includes(Number(error?.code));
const same = (a, b) => a.id === b.id && a.address.toLowerCase() === b.address.toLowerCase();
const jwtDeadline = token => {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return Number.isSafeInteger(exp) && Number.isSafeInteger(exp * 1000) ? exp * 1000 : 0;
  } catch { return 0; }
};

const fields = {
  'account-login': ['userToken', 'encryptionKey', 'refreshToken', 'deviceId'],
  'account-restore': [], 'account-touch': [], 'account-logout': [], 'account-credentials': [], 'account-sign': [],
  'account-verify': ['nonceId', 'message', 'signature'], 'account-read': ['query', 'terms'], 'account-metadata': ['operation', 'terms'],
};
export const accountActions = new Set(Object.keys(fields));

export function createAccountSessions({ key, store, circle, arc, origin, appId, local = false, read, metadata, now = Date.now }) {
  if (!/^[a-f0-9]{64}$/i.test(key ?? '')) throw new Error('A 32-byte account session key is required.');
  const master = Buffer.from(key, 'hex');
  const scope = `termul-account-v1:${origin}:${appId}:5042:circle`;
  const derive = purpose => createHmac('sha256', master).update(scope + ':' + purpose).digest();
  const encryptionKey = derive('encryption');
  const csrfKey = derive('csrf');
  const localHttps = local && new URL(origin).protocol === 'https:';
  const name = localHttps ? '__Secure-termul_local_account' : local ? 'termul_local_account' : '__Host-termul_account';
  const cookie = (value, maxAge) => `${name}=${value}; Max-Age=${maxAge}; Path=${local ? '/__termul_circle/' : '/'}; HttpOnly; SameSite=Strict${local && !localHttps ? '' : '; Secure'}`;
  const handleFor = header => {
    const entries = (header ?? '').split(';').map(entry => entry.trim()).filter(entry => entry.startsWith(name + '='));
    const raw = entries.length === 1 ? entries[0].slice(name.length + 1) : '';
    return HANDLE.test(raw) ? hash(raw) : null;
  };
  const csrfFor = id => createHmac('sha256', csrfKey).update(id).digest('hex');
  const aad = row => Buffer.from(`${scope}:${row.id}:${row.state.userId}:${row.state.wallet.id}:${row.state.wallet.address}`);
  function seal(row, auth) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv).setAAD(aad(row));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(auth)), cipher.final()]);
    return ['1', iv, cipher.getAuthTag(), encrypted].map(part => typeof part === 'string' ? part : part.toString('base64url')).join('.');
  }
  function open(row) {
    const [version, ...parts] = row.state.sealed.split('.');
    if (version !== '1') throw new Error('Unknown account credential format.');
    const [iv, tag, encrypted] = parts.map(part => Buffer.from(part, 'base64url'));
    const cipher = createDecipheriv('aes-256-gcm', encryptionKey, iv).setAAD(aad(row)).setAuthTag(tag);
    return JSON.parse(Buffer.concat([cipher.update(encrypted), cipher.final()]).toString());
  }

  async function account(header) {
    const handle = handleFor(header);
    const row = handle && await store.get(handle);
    if (!row || row.revoked || row.state.scope !== scope || row.state.csrfHash !== hash(csrfFor(row.id))) return null;
    const time = now();
    if (row.absolute_until <= time || row.idle_until <= time) {
      await store.cleanup();
      return null;
    }
    return row;
  }
  function requireCsrf(row, value) {
    if (!HANDLE.test(typeof value === 'string' ? value : '') ||
      !timingSafeEqual(Buffer.from(csrfFor(row.id), 'hex'), Buffer.from(value, 'hex'))) {
      deny(403, 'The Termul session request could not be verified.');
    }
  }
  async function requireAccount(header, csrf) {
    const row = await account(header);
    if (!row) deny(401, 'Sign in to Termul again.', 'ACCOUNT_EXPIRED');
    requireCsrf(row, csrf);
    return row;
  }
  const proofFor = row => row.state.proof?.expiresAt > now() ? row.state.proof : null;
  const usable = row => row.state.sealed && row.state.accessUntil > now() + 15_000;
  const info = row => ({
    wallet: row.state.wallet, expiresAt: Math.min(row.idle_until, row.absolute_until), csrf: csrfFor(row.id),
    verifiedUntil: proofFor(row)?.expiresAt ?? null,
    walletReady: Boolean(usable(row)), walletReauthRequired: !row.state.sealed,
  });
  const sdkAuth = ({ userToken, encryptionKey }) => ({ userToken, encryptionKey });

  async function identity(userToken) {
    const [user, wallets] = await Promise.all([
      circle.getUserStatus({ userToken }), circle.listWallets({ userToken, blockchain: 'ARC', pageSize: 50 }),
    ]);
    const userId = user.data?.id;
    const list = wallets.data?.wallets;
    const matches = Array.isArray(list) && list.length < 50 ? list.filter(w => w.blockchain === 'ARC' && w.accountType === 'EOA') : [];
    const selected = matches[0];
    if (!credential(userId) || matches.length !== 1 || selected.state !== 'LIVE' ||
      !UUID.test(selected.id) || !isAddress(selected.address, { strict: false })) {
      deny(409, 'The existing Arc wallet could not be verified.', 'CIRCLE_IDENTITY');
    }
    return { userId, wallet: { id: selected.id, address: getAddress(selected.address), blockchain: 'ARC', accountType: 'EOA' } };
  }
  const update = (row, patch, proofHash, claim, deadline) => store.change(row, {
    handle_hash: row.handle_hash, idle_until: row.idle_until, state: row.state, ...patch,
  }, proofHash, claim, deadline);

  async function issue(input, header) {
    if (!credential(input.userToken) || !credential(input.encryptionKey) || !UUID.test(input.deviceId ?? '') ||
      (input.refreshToken != null && !credential(input.refreshToken))) deny(400, 'Invalid Circle sign-in.');
    const deadline = jwtDeadline(input.userToken);
    if (deadline <= now() + 15_000) deny(401, 'Complete Circle email verification again.');
    const previous = await account(header);
    if (previous) requireCsrf(previous, input.csrf);
    const verified = await identity(input.userToken);
    if (previous && (previous.state.userId !== verified.userId || !same(previous.state.wallet, verified.wallet))) {
      deny(403, 'This email belongs to a different Circle wallet. Sign out before switching accounts.');
    }
    const time = now();
    const raw = secret();
    const row = {
      id: previous?.id ?? randomUUID(), handle_hash: hash(raw), version: 0,
      idle_until: Math.min(time + 7 * DAY, previous?.absolute_until ?? Infinity),
      absolute_until: previous?.absolute_until ?? time + 30 * DAY,
      state: {
        ...previous?.state, ...verified, scope, accessUntil: deadline,
        refresh: null, challenge: null,
      },
    };
    row.state.csrfHash = hash(csrfFor(row.id));
    row.state.sealed = seal(row, {
      userToken: input.userToken, encryptionKey: input.encryptionKey, refreshToken: input.refreshToken ?? null, deviceId: input.deviceId,
    });
    const claim = hash(input.userToken);
    if (previous ? !await update(previous, row, null, claim, deadline) : !await store.insert(row, claim, deadline)) {
      deny(409, 'The Termul session changed or this Circle sign-in was already used. Sign in again.');
    }
    return { cookie: cookie(raw, Math.ceil((row.absolute_until - time) / 1000)), body: info(row) };
  }

  async function credentials(row, header, csrf, { refresh = true } = {}) {
    if (!row.state.sealed) deny(401, reverify, 'WALLET_REAUTH');
    if (usable(row)) return { row, auth: open(row) };
    if (!refresh) deny(401, reverify, 'WALLET_CREDENTIAL_REQUIRED');
    const old = open(row);
    const tick = now();
    if (row.state.refresh?.leaseUntil > tick) deny(409, 'Circle is renewing your wallet. Try again shortly.', 'WALLET_REFRESH_BUSY');
    const operation = {
      requestId: row.state.refresh?.requestId ?? randomUUID(), owner: randomUUID(), leaseUntil: tick + 60_000,
    };
    if (!await update(row, { state: { ...row.state, refresh: operation } })) {
      deny(409, 'The Termul session changed. Try again.', 'WALLET_REFRESH_BUSY');
    }
    let next;
    let failure;
    try {
      if (!old.refreshToken) deny(401, reverify, 'WALLET_REAUTH');
      const { data } = await circle.refreshUserToken({
        userToken: old.userToken, refreshToken: old.refreshToken, deviceId: old.deviceId, idempotencyKey: operation.requestId,
      });
      const deadline = credential(data?.userToken) && jwtDeadline(data.userToken);
      const matchingKey = data?.encryptionKey ?? (data?.userToken === old.userToken ? old.encryptionKey : null);
      if (!(deadline > now() + 15_000) || !credential(matchingKey)) deny(401, reverify, 'WALLET_REAUTH');
      const verified = await identity(data.userToken);
      if (verified.userId !== row.state.userId || !same(verified.wallet, row.state.wallet)) deny(401, reverify, 'WALLET_REAUTH');
      next = {
        deviceId: old.deviceId, userToken: data.userToken, encryptionKey: matchingKey,
        refreshToken: credential(data.refreshToken) ? data.refreshToken : null, deadline,
      };
    } catch (error) {
      failure = error;
    }
    const definitive = refused(failure) || ['WALLET_REAUTH', 'CIRCLE_IDENTITY'].includes(failure?.code);
    for (let attempt = 0; attempt < 3; attempt++) {
      const latest = await requireAccount(header, csrf);
      if (latest.state.refresh?.owner !== operation.owner) deny(409, 'The Termul session changed. Try again.', 'WALLET_REFRESH_BUSY');
      const state = { ...latest.state, refresh: failure && !definitive ? { ...operation, leaseUntil: now() + 1500 } : null };
      if (next) {
        const { deadline, ...pair } = next;
        state.accessUntil = deadline;
        state.sealed = seal(latest, pair);
      } else if (definitive) {
        state.accessUntil = 0;
        state.sealed = null;
      }
      const claim = next && next.userToken !== old.userToken ? hash(next.userToken) : null;
      if (!await update(latest, { state }, null, claim, next?.deadline)) continue;
      if (definitive) deny(401, reverify, 'WALLET_REAUTH');
      if (failure) deny(503, 'Circle wallet verification is temporarily unavailable. Try again shortly.', 'WALLET_TEMPORARY');
      const current = await requireAccount(header, csrf);
      return { row: current, auth: open(current) };
    }
    deny(409, 'The Termul session changed. Try again.', 'WALLET_REFRESH_BUSY');
  }

  async function access(header, csrf, { wallet = false, fresh = false, proof = wallet, refresh = false, optionalCredentials = false } = {}) {
    let row = await requireAccount(header, csrf);
    let auth;
    if (wallet) ({ row, auth } = await credentials(row, header, csrf, { refresh }));
    else if (optionalCredentials && usable(row)) auth = open(row);
    const verified = proofFor(row);
    if ((proof && !verified) || (fresh && (!verified || now() - verified.verifiedAt >= 5 * 60_000))) {
      deny(401, reverify, 'WALLET_PROOF_REQUIRED');
    }
    return { row, wallet: row.state.wallet, auth, proof: verified };
  }

  async function rejectCredential(header, csrf, userToken) {
    const row = await requireAccount(header, csrf);
    if (row.state.sealed && open(row).userToken === userToken && !row.state.refresh) {
      await update(row, { state: { ...row.state, accessUntil: 0 } });
    }
  }

  async function handle(input, header, csrf) {
    if (!accountActions.has(input?.action) || Object.keys(input).some(field => field !== 'action' && !fields[input.action].includes(field))) {
      deny(400, 'Invalid Termul account request.');
    }
    if (input.action === 'account-login') return issue({ ...input, csrf }, header);
    if (input.action === 'account-logout') {
      const handle = handleFor(header);
      if (handle) {
        if (!HANDLE.test(csrf ?? '') || !await store.revoke(handle, hash(csrf))) {
          if (await account(header)) deny(403, 'The Termul session request could not be verified.');
        }
      }
      return { cookie: cookie('', 0), body: { ok: true } };
    }
    if (input.action === 'account-restore') {
      const row = await account(header);
      return row ? { body: info(row) } : { body: {} };
    }
    const row = await requireAccount(header, csrf);
    switch (input.action) {
      case 'account-touch':
        if (!await store.touch(row.handle_hash)) deny(401, 'Sign in to Termul again.', 'ACCOUNT_EXPIRED');
        return { body: info(await requireAccount(header, csrf)) };
      case 'account-credentials': {
        const current = await credentials(row, header, csrf);
        return { body: { ...info(current.row), auth: sdkAuth(current.auth) } };
      }
      case 'account-sign': {
        const { row: current, wallet, auth } = await access(header, csrf, { wallet: true, proof: false, refresh: true });
        const challenge = makeLocalChallenge(origin, wallet.address, now());
        challenge.id = randomUUID();
        if (!await update(current, { state: { ...current.state, challenge } })) deny(409, 'The Termul session changed. Try again.');
        let data;
        try {
          ({ data } = await circle.signMessage({
            userToken: auth.userToken, walletId: wallet.id, message: challenge.message, encodedByHex: false, idempotencyKey: challenge.id,
          }));
        } catch (error) {
          if (!refused(error)) throw error;
          await rejectCredential(header, csrf, auth.userToken);
          deny(401, reverify, 'WALLET_CREDENTIAL_REQUIRED');
        }
        const latest = await requireAccount(header, csrf);
        if (!UUID.test(data?.challengeId ?? '') || latest.state.challenge?.id !== challenge.id ||
          !usable(latest) || open(latest).userToken !== auth.userToken) deny(409, 'The wallet challenge changed.');
        return { body: { message: challenge.message, challengeId: data.challengeId, nonceId: challenge.id, auth: sdkAuth(auth) } };
      }
      case 'account-verify': {
        const { challenge } = row.state;
        if (!challenge || challenge.id !== input.nonceId || !await verifyLocalChallenge({
          client: arc, origin, challenge, message: input.message, signature: input.signature, now: now(),
        })) deny(401, 'The wallet challenge expired or was already used.');
        const latest = await requireAccount(header, csrf);
        if (latest.state.challenge?.id !== challenge.id || challenge.expiresAt <= now() || !usable(latest)) {
          deny(401, 'The wallet challenge expired or was already used.');
        }
        const verifiedAt = now();
        const proof = { hash: hash(secret()), verifiedAt, expiresAt: verifiedAt + DAY };
        if (!await update(latest, { state: { ...latest.state, challenge: null, proof } }, proof.hash)) {
          deny(409, 'The wallet verification changed. Try again.');
        }
        return { body: { verifiedUntil: proof.expiresAt } };
      }
      case 'account-read': {
        const body = await read(row.state.wallet, input.query, input.terms);
        await requireAccount(header, csrf);
        return { body };
      }
      case 'account-metadata': {
        const current = await access(header, csrf, { wallet: true });
        const revalidate = async () => {
          const latest = await access(header, csrf, { wallet: true });
          if (latest.proof.hash !== current.proof.hash || latest.auth.userToken !== current.auth.userToken) {
            deny(401, 'The wallet session changed.');
          }
        };
        const body = await metadata(current, input.operation, input.terms, revalidate);
        await requireAccount(header, csrf);
        return { body };
      }
      default:
        deny(400, 'Invalid Termul account request.');
    }
  }

  return { account, access, handle, rejectCredential };
}
