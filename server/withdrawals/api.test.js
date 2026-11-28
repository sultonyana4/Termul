import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeAbiParameters, encodeEventTopics, erc20Abi, formatUnits } from 'viem';
import { createWithdrawalApi, withdrawalIdentity } from './api.js';
import { openWithdrawalStore } from './local-store.js';
import { transferData, usdc, withdrawalQuote, withdrawalTerms } from './arc.js';

const origin = 'http://localhost:5173';
const address = '0x' + '12'.repeat(20);
const recipient = '0x' + '34'.repeat(20);
const txHash = '0x' + '56'.repeat(32);
const blockHash = '0x' + 'ef'.repeat(32);
const challengeId = '11111111-1111-4111-8111-111111111111';
const terms = { recipient, amount: '0.125001', destination: 'exchange', exchange: 'Kraken',
  asset: 'USDC', chainId: 5042, confirmedNetwork: true };
const sample = () => ({ ...terms, amountBase: '125001', sender: address });

function fixture(t, type = 'external') {
  let raw, receipt, challenge, reference, circleFailure, providerPhase = 'PENDING';
  const store = openWithdrawalStore(':memory:');
  t.after(() => store.close());
  let time = Date.now();
  let identity = { sender: address, owner: 'fixture-owner', binding: 'fixture-proof', type, walletId: challengeId, userToken: 'fixture' };
  let nonce = 1;
  const arc = {
    getChainId: async () => 5042, getBalance: async () => 10n ** 18n, readContract: async () => 1_000_000n,
    getGasPrice: async () => 20_000_000_000n, estimateMaxPriorityFeePerGas: async () => 1_000_000n,
    call: async () => ({ data: '0x01' }), estimateGas: async () => 50_000n,
    getTransactionCount: async () => nonce, getTransaction: async () => raw, getTransactionReceipt: async () => receipt,
    getBlock: async () => ({ number: 10n, hash: blockHash }),
  };
  const circle = {
    estimateContractExecutionFee: async () => ({ data: { medium: { gasLimit: '50000', maxFee: '20', priorityFee: '0.001' } } }),
    async createUserTransactionContractExecutionChallenge(request) {
      challenge = request;
      reference = request.refId;
      if (circleFailure) throw new Error('Unknown provider outcome');
      return { data: { challengeId } };
    },
    listTransactions: async () => ({ data: { transactions: raw ? [{ id: challengeId, refId: reference, walletId: challengeId,
      blockchain: 'ARC', operation: 'CONTRACT_EXECUTION', txHash: raw.hash }] : [] } }),
    getUserChallenge: async () => ({ data: { challenge: { id: challengeId, status: providerPhase } } }),
  };
  const api = createWithdrawalApi({ origin, arc, circle, store, authorize: () => async () => identity,
    rate: () => true, enabled: true, now: () => time });
  const request = (action, data = {}) => api(new Request(origin + '/withdrawals', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ action, ...data }),
  }));
  return { arc, request, challenge: () => challenge, owner: owner => { identity = { ...identity, owner }; },
    expire: () => { time += 90_000; }, nonce: value => { nonce = value; }, circleFailure: () => { circleFailure = true; },
    providerPhase: value => { providerPhase = value; },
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
