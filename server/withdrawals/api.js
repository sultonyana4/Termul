import { createHash, randomUUID } from 'node:crypto';
import { formatUnits, getAddress } from 'viem';
import { TERMUL_MAINNET as network } from '../../supabase/functions/_shared/termul-mainnet.js';
import { lookupPilotTransaction } from '../../experiments/circle-wallet-poc/pilot-reconciliation.js';
import { normalizeMediumQuote } from '../../experiments/circle-wallet-poc/managed-preflight.js';
import { isHash, reject, scale, verifyWithdrawal, withdrawalPolicy, withdrawalQuote, withdrawalTerms } from './arc.js';

import { withdrawalCall } from '../../src/withdrawal-fee.js';

const uuid = value => typeof value === 'string' && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value);
const terminal = new Set(['confirmed', 'failed', 'cancelled']);
const activeWithdrawal = phase => phase !== 'review' && !terminal.has(phase);
const hash = value => createHash('sha256').update(value).digest('hex');
const reply = (status, fields) => Response.json(fields, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const fields = {
  max: ['chainId', 'asset', 'recipient', 'destination', 'exchange', 'amount'],
  review: ['chainId', 'asset', 'recipient', 'destination', 'exchange', 'amount', 'confirmedNetwork', 'confirmedRouterDeposit'],
  begin: ['id', 'confirmed'],
  history: [],
  status: ['id', 'recover'],
  report: ['id', 'transactionHash', 'declined'],
};
function publicRecord({ id, sender, recipient, destination, exchange, phase, createdAt, expiresAt, nonce,
  amountBase, estimatedFee, fee, gas, tip, price, hash, actualFee, router, feeBps = 0, termulFeeBase = '0', netAmountBase = amountBase }) {
  return { id, sender, recipient, destination, exchange, phase, createdAt, expiresAt, nonce, amountBase,
    estimatedFee, fee, gas, tip, price, hash, actualFee, router, feeBps, termulFeeBase, netAmountBase };
}

export function withdrawalIdentity(request, { accounts, external }) {
  const { headers } = request;
  return async (execution = false, recover = false) => {
    if (headers.has('Authorization')) {
      const bearer = /^Bearer ([a-f0-9]{64})$/.exec(headers.get('Authorization'))?.[1];
      const proof = bearer && await external?.(bearer);
      if (!proof) throw reject(401, 'Verify the selected Arc wallet.');
      return { sender: getAddress(proof.wallet_address), owner: hash('external:' + proof.wallet_address.toLowerCase()),
        binding: hash(bearer), type: 'external' };
    }
    if (!accounts) throw reject(401, 'Sign in to your Circle wallet.');
    const { row, wallet, auth } = await accounts.access(headers.get('Cookie'), headers.get('X-Termul-CSRF'),
      execution ? { wallet: true, fresh: true } : recover ? { wallet: true, proof: false } : { optionalCredentials: true });
    if (wallet.blockchain !== 'ARC' || wallet.accountType !== 'EOA') throw reject(403, 'Select an Arc Mainnet Circle EOA.');
    return { sender: getAddress(wallet.address), owner: hash('circle:' + row.state.userId + ':' + wallet.id),
      binding: row.id, walletId: wallet.id, userToken: auth?.userToken, type: 'circle' };
  };
}

export function createWithdrawalApi({ origin, arc, circle, store, authorize, rate, enabled, feeEnv, now = Date.now }) {
  function quoteFor(wallet, terms, useMax = false) {
    return withdrawalQuote(arc, wallet.sender, terms, useMax, wallet.type === 'circle' ? async call => {
      if (!wallet.userToken) throw reject(401, 'Verify the Circle wallet to estimate this withdrawal.');
      const quote = normalizeMediumQuote((await circle.estimateContractExecutionFee({
        userToken: wallet.userToken, source: { walletId: wallet.walletId }, contractAddress: call.to, callData: call.data,
        ...(call.value && { amount: formatUnits(call.value, 18) }),
      })).data);
      if (!quote.meetsArcFeeFloor) throw reject(503, 'Circle returned an unusable network fee estimate.');
      return { gas: BigInt(quote.gasUnits), price: BigInt(quote.maxFeeWeiPerGas), tip: BigInt(quote.priorityFeeWeiPerGas) };
    } : undefined);
  }

  async function reconcile(record, wallet, candidate) {
    if (terminal.has(record.phase) || record.phase === 'review') return record;
    if (candidate && record.hash && record.hash.toLowerCase() !== candidate.toLowerCase()) throw reject(409, 'An Arc hash is already bound to this withdrawal.');
    let transactionHash = record.hash ?? candidate ?? record.candidateHash;
    let closedChallenge = false;
    if (!transactionHash && wallet.type === 'circle' && wallet.userToken && circle) {
      const match = await lookupPilotTransaction(circle, {
        walletId: wallet.walletId, walletAddress: record.sender, idempotencyKey: record.id, target: withdrawalCall(record).to,
      }, wallet.userToken);
      let providerId = match?.id;
      if (isHash(match?.txHash)) transactionHash = match.txHash;
      if (!match && record.challengeId) {
        const { data } = await circle.getUserChallenge({ userToken: wallet.userToken, challengeId: record.challengeId });
        const challenge = data?.challenge;
        if (challenge?.id === record.challengeId && challenge.type === 'CONTRACT_EXECUTION') {
          const ids = challenge.correlationIds;
          if (Array.isArray(ids) && ids.length === 1 && uuid(ids[0])) providerId = ids[0];
          closedChallenge = !providerId && ['FAILED', 'EXPIRED'].includes(challenge.status);
        }
      }
      if (!transactionHash && providerId) {
        const { data } = await circle.getTransaction({ userToken: wallet.userToken, id: providerId });
        const tx = data?.transaction;
        if (tx?.id === providerId && tx.refId === record.id && tx.walletId === wallet.walletId &&
            tx.blockchain === 'ARC' && tx.operation === 'CONTRACT_EXECUTION' && isHash(tx.txHash)) {
          transactionHash = tx.txHash;
        }
      }
    }
    if (transactionHash) {
      const proof = await verifyWithdrawal(arc, record, transactionHash);
      if (proof?.mismatch) {
        if (candidate) throw reject(409, 'The supplied Arc transaction does not match this withdrawal.');
        return store.change(record, { phase: 'uncertain', hash: null, candidateHash: null });
      }
      if (proof) return store.change(record, proof);
      if (!record.hash && wallet.type === 'circle') return store.change(record, { phase: 'pending', hash: transactionHash });
    }
    if (closedChallenge) return store.change(record, { phase: 'cancelled' });
    return record;
  }

  return async request => {
    if (request.method === 'GET') return reply(200, { enabled: Boolean(enabled),
      routerFeeRequested: Boolean(enabled && feeEnv?.TERMUL_WITHDRAWAL_FEE === 'enabled') });
    if (!enabled || request.method !== 'POST' || !store) return reply(503, { error: 'Withdrawals are unavailable.' });
    if (request.headers.get('Origin') !== origin || new URL(request.url).origin !== origin) return reply(403, { error: 'Origin rejected.' });
    try {
      if (request.headers.get('Content-Type') !== 'application/json') throw reject(415, 'Expected JSON.');
      const text = await request.text();
      if (text.length > 2500) throw reject(413, 'Request is too large.');
      let input;
      try { input = JSON.parse(text); } catch { throw reject(400, 'Invalid JSON.'); }
      const action = input?.action;
      if (!Object.hasOwn(fields, action) || Object.keys(input).some(key => key !== 'action' && !fields[action].includes(key))) {
        throw reject(400, 'Invalid withdrawal request.');
      }
      const identity = authorize(request);
      let wallet = await identity(action === 'begin');
      if (!await rate('withdrawal:global', 120) || !await rate('withdrawal:' + wallet.owner, 24)) {
        throw reject(429, 'Wait before making another withdrawal request.');
      }
      if (wallet.type === 'circle' && !circle) throw reject(503, 'Circle withdrawals are unavailable.');
      if (action === 'history') return reply(200, { records: (await store.history(wallet)).map(publicRecord) });
      if (action === 'review' || action === 'max') {
        if (action === 'review' && input.confirmedNetwork !== true) throw reject(400, 'Confirm the recipient supports USDC on Arc Mainnet.');
        const terms = withdrawalTerms(input, wallet.sender, action === 'max');
        const policy = await withdrawalPolicy(arc, feeEnv);
        if (policy.router && input.destination === 'exchange' && action === 'review' && input.confirmedRouterDeposit !== true) {
          throw reject(400, 'Confirm your exchange accepts contract-originated Arc USDC deposits.');
        }
        const quote = await quoteFor(wallet, { ...terms, ...policy }, action === 'max');
        if (action === 'max') return reply(200, { quote });
        const record = { ...quote, id: randomUUID(), sender: wallet.sender, owner: wallet.owner, binding: wallet.binding,
          phase: 'review', createdAt: new Date(now()).toISOString(), expiresAt: now() + 90_000, version: 0 };
        await store.create(record);
        return reply(200, { record: publicRecord(record) });
      }
      if (!uuid(input.id)) throw reject(400, 'Invalid withdrawal identifier.');
      let record = await store.get(wallet, input.id);
      if (!record) throw reject(404, 'Withdrawal not found.');
      if (action === 'status') {
        if (input.recover === true && wallet.type === 'circle' && !wallet.userToken && !record.hash && activeWithdrawal(record.phase)) {
          const renewed = await identity(false, true);
          if (renewed.owner !== wallet.owner || renewed.binding !== wallet.binding) throw reject(409, 'The wallet session changed.');
          wallet = renewed;
        }
        return reply(200, { record: publicRecord(await reconcile(record, wallet)) });
      }
      if (action === 'report') {
        if (wallet.type !== 'external' || record.phase === 'review' || terminal.has(record.phase)) throw reject(409, 'This attempt cannot be updated.');
        if (input.declined === true && !input.transactionHash && record.phase === 'awaiting' &&
            await arc.getChainId() === network.id &&
            await arc.getTransactionCount({ address: wallet.sender, blockTag: 'pending' }) === record.nonce) {
          record = await store.change(record, { phase: 'cancelled' });
        } else if (isHash(input.transactionHash)) {
          if (!record.hash && record.candidateHash !== input.transactionHash) {
            record = await store.change(record, { phase: 'uncertain', candidateHash: input.transactionHash });
          }
          record = await reconcile(record, wallet, input.transactionHash);
        } else record = await store.change(record, { phase: 'uncertain' });
        return reply(200, { record: publicRecord(record) });
      }
      if (input.confirmed !== true || record.phase !== 'review' || record.binding !== wallet.binding || record.expiresAt <= now()) {
        throw reject(409, 'Review the withdrawal again before authorizing.');
      }
      const policy = await withdrawalPolicy(arc, feeEnv);
      if (policy.feeBps !== (record.feeBps ?? 0) || policy.router !== record.router) {
        throw reject(409, 'The withdrawal fee policy changed. Review the withdrawal again.');
      }
      const fresh = await quoteFor(wallet, record);
      if (BigInt(fresh.gas) > BigInt(record.gas) || BigInt(fresh.price) > BigInt(record.price) ||
          BigInt(fresh.tip) > BigInt(record.tip) || BigInt(fresh.balance) < BigInt(record.fee) + BigInt(record.amountBase) * scale) {
        throw reject(409, 'The balance or network fee changed. Review the withdrawal again.');
      }
      const nonce = wallet.type === 'external' ? await arc.getTransactionCount({ address: wallet.sender, blockTag: 'pending' }) : undefined;
      if (wallet.type === 'external' && (!Number.isSafeInteger(nonce) || nonce < 0)) throw reject(503, 'The wallet nonce is unavailable.');
      const current = await identity(true);
      if (current.owner !== wallet.owner || current.binding !== wallet.binding || record.expiresAt <= now()) {
        throw reject(409, 'The wallet or review changed. Review the withdrawal again.');
      }
      const reserved = await store.change(record, { phase: 'awaiting', nonce });
      if (reserved?.phase !== 'awaiting' || reserved.version !== record.version + 1) throw reject(409, 'A withdrawal is already active.');
      record = reserved;
      if (wallet.type === 'external') return reply(200, { record: publicRecord(record) });
      let challengeId;
      const call = withdrawalCall(record);
      try {
        const { data } = await circle.createUserTransactionContractExecutionChallenge({
          userToken: current.userToken, walletId: current.walletId, contractAddress: call.to, callData: call.data,
          ...(call.value && { amount: formatUnits(call.value, 18) }),
          idempotencyKey: record.id, refId: record.id,
          fee: { type: 'absolute', config: { gasLimit: record.gas, maxFee: formatUnits(BigInt(record.price), 9),
            priorityFee: formatUnits(BigInt(record.tip), 9) } },
        });
        if (!uuid(data?.challengeId)) throw new Error('Missing challenge.');
        challengeId = data.challengeId;
      } catch {
        return reply(200, { record: publicRecord(await store.change(record, { phase: 'uncertain' })) });
      }
      const saved = await store.change(record, { challengeId });
      const latest = await identity(true);
      if (latest.owner !== current.owner || latest.binding !== current.binding || saved?.challengeId !== challengeId ||
          saved.phase !== 'awaiting' || record.expiresAt <= now()) throw reject(409, 'The wallet or review changed. Check withdrawal history.');
      return reply(200, { record: publicRecord(saved), challengeId });
    } catch (error) {
      const status = error.withdrawalStatus ?? ([401, 403, 409, 429].includes(error.status) ? error.status : 503);
      return reply(status, { error: error.withdrawalStatus ? error.message : status === 401 || status === 403
        ? 'Verify the selected wallet before continuing.' : 'Withdrawal data is unavailable. Check history before trying again.' });
    }
  };
}
