import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { encodeAbiParameters, encodeEventTopics, erc20Abi, formatUnits } from 'viem';
import { createWithdrawalApi, withdrawalIdentity } from './api.js';
import { openWithdrawalStore } from './local-store.js';
import { transferData, usdc, withdrawalPolicy, withdrawalQuote, withdrawalTerms } from './arc.js';

import { withdrawalAmounts, withdrawalCall, withdrawalRouterAbi, withdrawalTreasury } from '../../src/withdrawal-fee.js';

const router = '0x' + 'ad'.repeat(20);
const feeConfig = { TERMUL_WITHDRAWAL_FEE: 'enabled', TERMUL_WITHDRAWAL_FEE_CEX_VERIFIED: 'confirmed', TERMUL_WITHDRAWAL_ROUTER_ADDRESS: router };
const runtime = () => JSON.parse(readFileSync(new URL('../../contracts/out/TermulWithdrawalRouter.sol/TermulWithdrawalRouter.json', import.meta.url))).deployedBytecode.object;
const origin = 'http://localhost:5173';
const address = '0x' + '12'.repeat(20);
const recipient = '0x' + '34'.repeat(20);
const txHash = '0x' + '56'.repeat(32);
const blockHash = '0x' + 'ef'.repeat(32);
const challengeId = '11111111-1111-4111-8111-111111111111';
const terms = { recipient, amount: '0.125001', destination: 'exchange', exchange: 'Kraken',
  asset: 'USDC', chainId: 5042, confirmedNetwork: true };
const sample = () => ({ ...terms, amountBase: '125001', sender: address });

function fixture(t, type = 'external', feeEnv = {}) {
  let raw, receipt, challenge, estimateInput, reference, circleFailure, providerPhase = 'PENDING';
  let providerMode, recoveries = 0;
  const providerId = '22222222-2222-4222-8222-222222222222';
  const store = openWithdrawalStore(':memory:');
  t.after(() => store.close());
  let time = Date.now();
  let identity = { sender: address, owner: 'fixture-owner', binding: 'fixture-proof', type, walletId: challengeId, userToken: 'fixture' };
  let nonce = 1;
  const arc = {
    getChainId: async () => 5042, getCode: async () => runtime(), getBalance: async () => 10n ** 18n, readContract: async () => 1_000_000n,
    getGasPrice: async () => 20_000_000_000n, estimateMaxPriorityFeePerGas: async () => 1_000_000n,
    call: async () => ({ data: '0x01' }), estimateGas: async () => 50_000n,
    getTransactionCount: async () => nonce, getTransaction: async () => raw, getTransactionReceipt: async () => receipt,
    getBlock: async () => ({ number: 10n, hash: blockHash }),
  };
  const circle = {
    async estimateContractExecutionFee(input) {
      estimateInput = input;
      return { data: { medium: { gasLimit: '50000', maxFee: '20', priorityFee: '0.001' } } };
    },
    async createUserTransactionContractExecutionChallenge(request) {
      challenge = request;
      reference = request.refId;
      if (circleFailure) throw new Error('Unknown provider outcome');
      return { data: { challengeId } };
    },
    listTransactions: async () => ({ data: { transactions: raw && providerMode !== 'challenge' ? [{ id: providerId, refId: reference,
      walletId: challengeId, blockchain: 'ARC', operation: 'CONTRACT_EXECUTION', ...(!providerMode && { txHash: raw.hash }) }] : [] } }),
    getUserChallenge: async () => ({ data: { challenge: { id: challengeId, status: providerPhase, type: 'CONTRACT_EXECUTION',
      ...(providerMode === 'challenge' && { correlationIds: [providerId] }) } } }),
    getTransaction: async ({ id }) => ({ data: { transaction: { id, walletId: challengeId, blockchain: 'ARC',
      operation: 'CONTRACT_EXECUTION', refId: providerMode === 'wrong-reference' ? 'other' : reference, txHash: raw.hash } } }),
  };
  const api = createWithdrawalApi({ origin, arc, circle, store, authorize: () => async (_execution, recover) => {
    if (recover) { recoveries++; return { ...identity, userToken: 'renewed-fixture' }; }
    return identity;
  }, rate: () => true, enabled: true, feeEnv, now: () => time });
  const request = (action, data = {}) => api(new Request(origin + '/withdrawals', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ action, ...data }),
  }));
  return { arc, request, store, estimate: () => estimateInput, challenge: () => challenge, owner: owner => { identity = { ...identity, owner }; },
    expire: () => { time += 90_000; }, nonce: value => { nonce = value; }, circleFailure: () => { circleFailure = true; },
    providerPhase: value => { providerPhase = value; },
    providerMode: value => { providerMode = value; },
    expireCredential: () => { identity = { ...identity, userToken: undefined }; },
    recoveries: () => recoveries,
    settleRouter(record, { missingFee = false, status = 'success', finalized = true, wrongValue = false } = {}) {
      const call = withdrawalCall(record);
      const { gross, net, termulFee } = withdrawalAmounts(record.amountBase, 10);
      raw = { hash: txHash, from: address, to: call.to, value: wrongValue ? 0n : call.value, input: call.data,
        chainId: 5042, blockHash, blockNumber: 10n, nonce };
      const transfer = (to, value) => ({ address: usdc, transactionHash: txHash,
        topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: router, to } }),
        data: encodeAbiParameters([{ type: 'uint256' }], [value]) });
      receipt = { transactionHash: txHash, from: address, to: router, blockHash, blockNumber: 10n, status,
        gasUsed: 55_000n, effectiveGasPrice: 20_000_000_000n, logs: [
          transfer(record.recipient, net), ...(!missingFee && termulFee ? [transfer(withdrawalTreasury, termulFee)] : []),
          { address: router, transactionHash: txHash, topics: encodeEventTopics({ abi: withdrawalRouterAbi,
            eventName: 'Withdrawal', args: { sender: address, recipient: record.recipient, treasury: withdrawalTreasury } }),
          data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [gross, net, termulFee]) },
        ] };
      arc.getBlock = async () => ({ number: finalized ? 10n : 9n, hash: blockHash });
    },
    settle({ status = 'success', input, events = true, pending = false } = {}) {
      raw = { hash: txHash, from: address, to: usdc, value: 0n, input: input ?? transferData(sample()),
        chainId: 5042, blockHash, blockNumber: 10n, nonce };
      receipt = pending ? null : { transactionHash: txHash, from: address, to: usdc, blockHash, blockNumber: 10n, status,
        effectiveGasPrice: 20_000_000_000n, gasUsed: 45_000n, logs: events ? [{ address: usdc, transactionHash: txHash,
          topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: address, to: recipient } }),
          data: encodeAbiParameters([{ type: 'uint256' }], [125001n]) }] : [] };
    },
  };
}

const body = async response => {
  assert.equal(response.status, 200, response.status);
  return response.json();
};
const review = async request => (await body(await request('review', terms))).record;

test('strict address, exchange, amount, precision, Arc and asset validation', () => {
  assert.equal(withdrawalTerms(terms, address).amountBase, '125001');
  assert.throws(() => withdrawalTerms({ ...terms, recipient: address }, address));
  assert.throws(() => withdrawalTerms({ ...terms, recipient: '0x' + '0'.repeat(40) }, address));
  assert.throws(() => withdrawalTerms({ ...terms, recipient: '0xAAbb' + '12'.repeat(18) }, address));
  for (const change of [{ amount: '0' }, { amount: '0.0000001' }, { amount: '1e2' }, { amount: '-1' },
    { chainId: 1 }, { asset: 'EURC' }, { exchange: 'Unknown' }, { recipient: 'recipient.example' }]) {
    assert.throws(() => withdrawalTerms({ ...terms, ...change }, address));
  }
});

test('MAX reserves gas from the same underlying USDC and respects token precision', async t => {
  const { request, arc } = fixture(t);
  const { quote } = await body(await request('max', { ...terms, confirmedNetwork: undefined, amount: '' }));
  assert.equal(quote.amountBase, '998560');
  assert.equal(quote.fee, '1440000000000000');
  arc.readContract = async () => 100n;
  assert.equal((await withdrawalQuote(arc, address, sample(), true)).amountBase, '100');
  await assert.rejects(withdrawalQuote(arc, address, sample()), { withdrawalStatus: 409 });
  arc.readContract = async () => 1_000_000n;
  assert.equal((await request('review', { ...terms, amount: '1' })).status, 409);
  arc.estimateGas = async () => { throw new Error('private RPC error'); };
  const unavailable = await request('review', terms);
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(await unavailable.text(), /private/);
});

test('ownership and connector authentication reject an unproved wallet and isolate history', async t => {
  const noProof = withdrawalIdentity(new Request(origin, { headers: { Authorization: 'Bearer ' + 'f'.repeat(64) } }),
    { external: () => null });
  await assert.rejects(noProof(), { withdrawalStatus: 401 });
  const wrong = withdrawalIdentity(new Request(origin), {
    accounts: { access: async () => ({ row: {}, wallet: { address, blockchain: 'BASE', accountType: 'EOA' } }) },
  });
  await assert.rejects(wrong(), { withdrawalStatus: 403 });
  const f = fixture(t);
  const record = await review(f.request);
  f.owner('other');
  assert.equal((await f.request('begin', { id: record.id, confirmed: true })).status, 404);
  assert.deepEqual((await body(await f.request('history'))).records, []);
});

test('explicit confirmation, reviewed fees, expiry, and mainnet guard constrain authorization', async t => {
  const f = fixture(t, 'circle');
  assert.equal((await f.request('review', { ...terms, confirmedNetwork: false })).status, 400);
  const record = await review(f.request);
  assert.equal(f.challenge(), undefined);
  assert.equal((await f.request('begin', { id: record.id, confirmed: false })).status, 409);
  f.arc.getGasPrice = async () => 42_000_000_000n;
  assert.equal((await f.request('begin', { id: record.id, confirmed: true })).status, 409);
  f.arc.getChainId = async () => 1;
  assert.equal((await f.request('begin', { id: record.id, confirmed: true })).status, 503);
  f.expire();
  assert.equal((await f.request('begin', { id: record.id, confirmed: true })).status, 409);
  assert.equal(f.challenge(), undefined);
});

test('Web3 reserve is atomic across concurrent reviews; uncertain hash persists and confirms only after matching receipt', async t => {
  const f = fixture(t);
  const first = await review(f.request);
  const second = await review(f.request);
  const approvals = await Promise.all([first, second].map(record => f.request('begin', { id: record.id, confirmed: true })));
  assert.deepEqual(approvals.map(result => result.status).sort(), [200, 409]);
  const { record } = await body(approvals.find(result => result.status === 200));
  assert.equal(record.nonce, 1);
  assert.equal((await body(await f.request('report', { id: record.id, transactionHash: txHash }))).record.phase, 'uncertain');
  assert.equal((await body(await f.request('history'))).records[0].phase, 'uncertain');
  f.settle({ pending: true });
  assert.equal((await body(await f.request('status', { id: record.id }))).record.phase, 'pending');
  f.settle();
  const settled = (await body(await f.request('status', { id: record.id }))).record;
  assert.equal(settled.phase, 'confirmed');
  assert.equal(settled.hash, txHash);
  assert.equal(formatUnits(BigInt(settled.actualFee), 18), '0.0009');
});

test('Web3 rejection, reverted receipts and mismatched transfer evidence are distinct', async t => {
  const f = fixture(t);
  const first = await review(f.request);
  await body(await f.request('begin', { id: first.id, confirmed: true }));
  assert.equal((await body(await f.request('report', { id: first.id, declined: true }))).record.phase, 'cancelled');
  const second = await review(f.request);
  await body(await f.request('begin', { id: second.id, confirmed: true }));
  f.settle({ events: false });
  assert.equal((await f.request('report', { id: second.id, transactionHash: txHash })).status, 409);
  f.settle({ status: 'reverted' });
  assert.equal((await body(await f.request('report', { id: second.id, transactionHash: txHash }))).record.phase, 'failed');
});

test('Circle challenge uses exact reviewed ERC-20 call and an idempotency key; status requires Arc proof', async t => {
  const f = fixture(t, 'circle');
  const record = await review(f.request);
  const result = await body(await f.request('begin', { id: record.id, confirmed: true }));
  assert.equal(result.challengeId, challengeId);
  assert.equal(f.challenge().contractAddress, usdc);
  assert.equal(f.challenge().callData, transferData(sample()));
  assert.equal(f.challenge().idempotencyKey, record.id);
  assert.equal(f.challenge().refId, record.id);
  assert.equal(f.challenge().fee.type, 'absolute');
  assert.equal((await body(await f.request('status', { id: record.id }))).record.phase, 'awaiting');
  assert.equal((await f.request('begin', { id: record.id, confirmed: true })).status, 409);
  f.settle();
  assert.equal((await body(await f.request('status', { id: record.id }))).record.phase, 'confirmed');
});

test('Circle ambiguous issuance stays locked; a known failed challenge can be reconciled', async t => {
  const f = fixture(t, 'circle');
  f.circleFailure();
  const record = await review(f.request);
  assert.equal((await body(await f.request('begin', { id: record.id, confirmed: true }))).record.phase, 'uncertain');
  const retry = await review(f.request);
  assert.equal((await f.request('begin', { id: retry.id, confirmed: true })).status, 409);
  const other = fixture(t, 'circle');
  const second = await review(other.request);
  await body(await other.request('begin', { id: second.id, confirmed: true }));
  other.providerPhase('FAILED');
  assert.equal((await body(await other.request('status', { id: second.id }))).record.phase, 'cancelled');
});

test('withdrawal router policy defaults to zero and fails closed on missing attestation, wrong chain or bytecode', async t => {
  const { arc, request } = fixture(t, 'external', { ...feeConfig, TERMUL_WITHDRAWAL_ROUTER_ADDRESS: '' });
  assert.deepEqual(await withdrawalPolicy(arc), { feeBps: 0 });
  assert.equal((await request('review', terms)).status, 503);
  await assert.rejects(withdrawalPolicy(arc, { ...feeConfig, TERMUL_WITHDRAWAL_FEE_CEX_VERIFIED: '' }), { withdrawalStatus: 503 });
  const policy = await withdrawalPolicy(arc, feeConfig);
  assert.deepEqual([policy.feeBps, policy.router.toLowerCase()], [10, router]);
  arc.getChainId = async () => 1;
  await assert.rejects(withdrawalPolicy(arc, feeConfig), { withdrawalStatus: 503 });
  arc.getChainId = async () => 5042;
  arc.getCode = async () => '0x6000';
  await assert.rejects(withdrawalPolicy(arc, feeConfig), { withdrawalStatus: 503 });
});

test('fee-enabled Web3 review binds gross, fee and net, reserves gas, requires explicit exchange confirmation and reconciles across flag changes', async t => {
  const env = { ...feeConfig };
  const f = fixture(t, 'external', env);
  const input = { ...terms, confirmedRouterDeposit: true };
  assert.equal((await f.request('review', terms)).status, 400);
  const { quote } = await body(await f.request('max', { ...terms, confirmedNetwork: undefined }));
  assert.equal(quote.amountBase, '998560');
  assert.equal(quote.termulFeeBase, '998');
  assert.equal(quote.netAmountBase, '997562');
  const { record } = await body(await f.request('review', input));
  assert.deepEqual([record.feeBps, record.amountBase, record.termulFeeBase, record.netAmountBase], [10, '125001', '125', '124876']);
  assert.equal((await f.request('begin', { id: record.id, confirmed: false })).status, 409);
  env.TERMUL_WITHDRAWAL_FEE = 'disabled';
  assert.equal((await f.request('begin', { id: record.id, confirmed: true })).status, 409);
  env.TERMUL_WITHDRAWAL_FEE = 'enabled';
  const second = (await body(await f.request('review', input))).record;
  const results = await Promise.all([record, second].map(row => f.request('begin', { id: row.id, confirmed: true })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const active = (await results.find(result => result.ok).json()).record;
  f.settleRouter(active, { finalized: false });
  assert.equal((await body(await f.request('report', { id: active.id, transactionHash: txHash }))).record.phase, 'pending');
  env.TERMUL_WITHDRAWAL_FEE = 'disabled';
  f.settleRouter(active);
  const confirmed = (await body(await f.request('status', { id: active.id }))).record;
  assert.deepEqual([confirmed.phase, confirmed.termulFeeBase, confirmed.netAmountBase], ['confirmed', '125', '124876']);
});

test('Circle uses the same payable amount for estimation and the idempotent challenge; a hash without the treasury log remains unresolved', async t => {
  const f = fixture(t, 'circle', { ...feeConfig });
  const { record } = await body(await f.request('review', { ...terms, confirmedRouterDeposit: true }));
  assert.equal(f.estimate().amount, '0.125001');
  assert.equal(f.estimate().contractAddress.toLowerCase(), router);
  assert.equal(f.challenge(), undefined);
  await body(await f.request('begin', { id: record.id, confirmed: true }));
  assert.deepEqual([f.challenge().amount, f.challenge().idempotencyKey, f.challenge().refId], ['0.125001', record.id, record.id]);
  assert.equal(f.challenge().callData, withdrawalCall(record).data);
  f.settleRouter(record, { missingFee: true });
  assert.equal((await body(await f.request('status', { id: record.id }))).record.phase, 'uncertain');
  f.settleRouter(record, { wrongValue: true });
  assert.equal((await body(await f.request('status', { id: record.id }))).record.phase, 'uncertain');
  f.settleRouter(record);
  assert.equal((await body(await f.request('status', { id: record.id }))).record.phase, 'confirmed');
});

test('router rounding to zero still verifies a single payout and historical records default to the direct zero-fee policy', async t => {
  const f = fixture(t, 'external', { ...feeConfig });
  const { record } = await body(await f.request('review', { ...terms, amount: '0.000999', confirmedRouterDeposit: true }));
  assert.deepEqual([record.termulFeeBase, record.netAmountBase], ['0', '999']);
  await body(await f.request('begin', { id: record.id, confirmed: true }));
  f.settleRouter(record);
  assert.equal((await body(await f.request('report', { id: record.id, transactionHash: txHash }))).record.phase, 'confirmed');
  const old = { ...sample(), id: challengeId, owner: 'fixture-owner', binding: 'fixture-proof', phase: 'pending', version: 0,
    createdAt: new Date().toISOString(), nonce: 1, hash: txHash };
  await f.store.create(old);
  f.settle();
  const confirmed = (await body(await f.request('status', { id: old.id }))).record;
  assert.deepEqual([confirmed.phase, confirmed.feeBps, confirmed.termulFeeBase, confirmed.netAmountBase], ['confirmed', 0, '0', '125001']);
});

test('fee-enabled Web3 decline releases the nonce reservation and a finalized revert never confirms', async t => {
  const f = fixture(t, 'external', { ...feeConfig });
  const input = { ...terms, destination: 'wallet', exchange: '' };
  const start = async () => {
    const { record } = await body(await f.request('review', input));
    return (await body(await f.request('begin', { id: record.id, confirmed: true }))).record;
  };
  const declined = await start();
  assert.equal((await body(await f.request('report', { id: declined.id, declined: true }))).record.phase, 'cancelled');
  const reverted = await start();
  f.settleRouter(reverted, { status: 'reverted', missingFee: true });
  const result = (await body(await f.request('report', { id: reverted.id, transactionHash: txHash }))).record;
  assert.equal(result.phase, 'failed');
  assert.equal(result.actualFee, '1100000000000000');
});

test('Circle Check status recovers the existing withdrawal from transaction details and releases the lock only after Arc proof', async t => {
  const f = fixture(t, 'circle', { ...feeConfig });
  const { record } = await body(await f.request('review', { ...terms, confirmedRouterDeposit: true }));
  await body(await f.request('begin', { id: record.id, confirmed: true }));
  f.providerMode('wrong-reference');
  f.settleRouter(record);
  const status = async (recover = false) => (await body(await f.request('status', { id: record.id, recover }))).record;
  assert.equal((await status()).phase, 'awaiting');

  f.providerMode('summary-only');
  f.expireCredential();
  assert.equal((await status()).phase, 'awaiting');
  assert.equal(f.recoveries(), 0);
  f.settleRouter(record, { finalized: false });
  assert.equal((await status(true)).phase, 'pending');
  assert.equal(f.recoveries(), 1);
  assert.equal((await f.store.get({ owner: 'fixture-owner', sender: address }, record.id)).phase, 'pending');

  f.settleRouter(record);
  const confirmed = await status(true);
  assert.deepEqual([confirmed.phase, confirmed.hash, f.recoveries()], ['confirmed', txHash, 1]);
  assert.equal((await f.store.get({ owner: 'fixture-owner', sender: address }, record.id)).phase, 'confirmed');
  assert.equal(f.challenge().refId, record.id);
});

test('Circle can locate a withdrawal by the existing challenge when the transaction list is empty', async t => {
  const f = fixture(t, 'circle');
  const record = await review(f.request);
  await body(await f.request('begin', { id: record.id, confirmed: true }));
  f.providerMode('challenge');
  f.providerPhase('COMPLETE');
  f.settle();
  const { record: recovered } = await body(await f.request('status', { id: record.id }));
  assert.deepEqual([recovered.phase, recovered.hash], ['confirmed', txHash]);
});
