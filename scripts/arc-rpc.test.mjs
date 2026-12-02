import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, keccak256, parseAbi, toFunctionSelector } from 'viem';
import { createArcRpc, createServerArcRpc } from '../supabase/functions/_shared/arc-rpc.js';
import { TERMUL_MAINNET as network } from '../supabase/functions/_shared/termul-mainnet.js';
import { allowedArcRpc, createArcRpcApi } from '../server/arc-rpc-api.js';
import { createArcHistoryApi, createArcHistoryWorker } from '../server/arc-history.js';
import { createVisiblePoll } from '../src/arc-poll.js';
import { readArc } from '../src/arc-read.js';
import { verifyInvoiceDeployment } from '../src/arc-network.js';
import { arcInvoiceEvidence } from '../experiments/circle-wallet-poc/arc-invoice-evidence.js';

const key = 'Mock_Secret_Key';
const alchemy = 'https://arc-mainnet.g.alchemy.com/v2/' + key;
const merchant = '0x' + '12'.repeat(20);
const invoice = '0x' + '34'.repeat(32);
const block = Number(network.deploymentBlock);
const json = (result, id = 1) => Response.json({ jsonrpc: '2.0', id, result });
const fail = (code, message) => Response.json({ jsonrpc: '2.0', id: 1, error: { code, message } });
const gate = () => Promise.withResolvers();

test('Alchemy selection, bounded outage fallback and separately routed archival logs', async () => {
  const calls = [];
  let outage = false;
  const rpc = createServerArcRpc(alchemy, { fetcher: async (url, { body }) => {
    const { method } = JSON.parse(body);
    calls.push([url, method]);
    if (outage && url === alchemy) return new Response(null, { status: 503 });
    return json(method === 'eth_chainId' ? '0x13b2' : []);
  } });
  await rpc.request('eth_chainId');
  await rpc.request('eth_gasPrice');
  assert.deepEqual(calls.map(call => call[0]), [alchemy, alchemy]);
  outage = true;
  await rpc.request('eth_chainId');
  assert.deepEqual(calls.slice(2).map(call => call[0]), [alchemy, network.rpcUrl]);
  await rpc.request('eth_getLogs', [{ fromBlock: '0x1', toBlock: '0x20' }]);
  assert.deepEqual(calls.at(-1), [network.rpcUrl, 'eth_getLogs']);
  assert.throws(() => createServerArcRpc('https://wrong.invalid/' + key), error => !error.message.includes(key));
});

test('429 Retry-After, RPC-level limits, range errors and no retry amplification', async () => {
  let now = 0;
  const calls = [];
  const rpc = createServerArcRpc(alchemy, { now: () => now, random: () => 0, fetcher: async url => {
    calls.push(url);
    if (calls.length === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '10' } });
    if (calls.length === 2) return fail(-32005, 'Too many requests');
    if (calls.length === 3) return fail(-32005, 'requested block range is too large');
    return json('0x13b2');
  } });
  await assert.rejects(readArc(() => rpc.request('eth_chainId')), { status: 429, retryAfterMs: 10_000 });
  now = 9999;
  for (let i = 0; i < 10; i++) await assert.rejects(rpc.request('eth_chainId'), { retryAfterMs: 1 });
  assert.deepEqual(calls, [alchemy]);
  now = 10_000;
  await assert.rejects(rpc.request('eth_chainId'), { code: -32005, retryAfterMs: 4000 });
  now = 14_000;
  await assert.rejects(rpc.request('eth_chainId'), { code: -32012 });
  assert.equal(await rpc.request('eth_chainId'), '0x13b2');
  assert.deepEqual(calls, Array(4).fill(alchemy));
});

test('in-flight deduplication, bounded priority queue, cancellation and display-only caching', async () => {
  const held = gate();
  const order = [];
  let now = 0;
  const rpc = createArcRpc({ primary: alchemy, history: network.rpcUrl, concurrency: 1, maxQueue: 2, now: () => now,
    fetcher: async (_url, { body }) => {
      const { method } = JSON.parse(body);
      order.push(method);
      if (order.length === 1) await held.promise;
      return json(method);
    } });
  const initial = rpc.request('eth_getBalance', [], { cacheMs: 2500 });
  assert.strictEqual(rpc.request('eth_getBalance'), initial);
  const abort = new AbortController();
  const obsolete = rpc.request('eth_getLogs', [], { background: true, signal: abort.signal });
  const interactive = rpc.request('eth_chainId');
  await assert.rejects(rpc.request('eth_gasPrice'), { status: 429 });
  abort.abort();
  await assert.rejects(obsolete, { name: 'AbortError' });
  held.resolve();
  await Promise.all([initial, interactive]);
  assert.deepEqual(order, ['eth_getBalance', 'eth_chainId']);
  await rpc.request('eth_getBalance', [], { cacheMs: 2500 });
  assert.equal(order.length, 2);
  await rpc.request('eth_getBalance');
  now = 2501;
  await rpc.request('eth_getBalance', [], { cacheMs: 2500 });
  assert.equal(order.length, 4);
});

test('wrong-chain response and mutable deployment reads fail closed', async () => {
  const calls = [];
  const rpc = createServerArcRpc(alchemy, { fetcher: async url => { calls.push(url); return json('0x1'); } });
  await assert.rejects(rpc.request('eth_getCode'), { code: -32098 });
  assert.deepEqual(calls, [alchemy]);

  const checked = [];
  let liveCode = '0x1234';
  const fixture = { ...network, runtimeHash: keccak256(liveCode) };
  const client = {
    getChainId: async () => { checked.push('chain'); return network.id; },
    getCode: async ({ blockNumber }) => {
      checked.push(blockNumber ?? 'latest');
      return blockNumber === network.deploymentBlock - 1n ? '0x' : blockNumber ? '0x1234' : liveCode;
    },
  };
  await verifyInvoiceDeployment(client, fixture, { fresh: false });
  await verifyInvoiceDeployment(client, fixture, { fresh: false });
  assert.equal(checked.length, 4);
  liveCode = '0x44';
  await assert.rejects(verifyInvoiceDeployment(client, fixture), /runtime bytecode/);
  assert.equal(checked.length, 6);
});

const origin = network.origin;
function browserRequest(path, input, headers = {}) {
  return new Request(origin + path, { method: 'POST', body: JSON.stringify(input),
    headers: { 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin',
      'x-vercel-forwarded-for': '192.0.2.10', ...headers } });
}

test('gateway rejects broadcasts, unbounded requests and spoof-only origins before upstream', async () => {
  const leases = new Set();
  let admitted = 0;
  const store = {
    rate: async () => true,
    acquireRpc: async () => admitted++ === 0 ? (leases.add('one'), { id: 'one' }) : { retryMs: 5000 },
    releaseRpc: async id => leases.delete(id),
  };
  let fetched = 0;
  const handler = createArcRpcApi({ store, rpc: { request: async () => {
    fetched++;
    throw Object.assign(new Error(alchemy), { status: 502 });
  } } });
  const req = (method, params = [], headers) => browserRequest('/api/termul-arc-rpc', { id: 1, jsonrpc: '2.0', method, params }, headers);
  for (const method of ['eth_sendTransaction', 'eth_sendRawTransaction', 'debug_traceTransaction']) {
    assert.equal((await handler(req(method))).status, 400);
  }
  assert.equal((await handler(req('eth_getLogs', [{ address: merchant }]))).status, 400);
  assert.equal((await handler(req('eth_chainId', [], { 'x-vercel-forwarded-for': '' }))).status, 403);
  assert.equal((await handler(req('eth_chainId', [], { 'sec-fetch-site': 'same-site' }))).status, 403);
  assert.equal((await handler(req('eth_call', ['x'.repeat(11_000)]))).status, 400);
  assert.equal((await handler(browserRequest('/api/termul-arc-rpc', [{ id: 1, method: 'eth_chainId' }]))).status, 400);
  assert.equal(fetched, 0);
  const failure = await handler(req('eth_chainId'));
  assert.equal(failure.status, 502);
  assert.equal((await failure.text()).includes(key), false);
  assert.equal(leases.size, 0);
  const denied = await handler(req('eth_chainId', [], { 'x-vercel-forwarded-for': '192.0.2.99' }));
  assert.equal(denied.status, 429);
  assert.equal(denied.headers.get('retry-after'), '5');
  assert.equal(fetched, 1);

  const data = toFunctionSelector('getInvoice(address,bytes32)') + merchant.slice(2).padStart(64, '0') + invoice.slice(2);
  assert.equal(allowedArcRpc('eth_call', [{ to: network.contractAddress, data }, 'latest']), true);
  assert.equal(allowedArcRpc('eth_call', [{ to: merchant, data }, 'latest']), false);
  const paid = parseAbi(['event InvoicePaid(bytes32 indexed invoiceId,address indexed merchant,address indexed payer,uint256 amount)']);
  const filter = { address: network.contractAddress, topics: encodeEventTopics({
    abi: paid, args: { invoiceId: invoice, merchant },
  }), fromBlock: '0x' + block.toString(16), toBlock: '0x' + (block + 9).toString(16) };
  assert.equal(allowedArcRpc('eth_getLogs', [filter]), true);
  assert.equal(allowedArcRpc('eth_getLogs', [{ ...filter, toBlock: '0x' + (block + 10).toString(16) }]), false);
});

test('history worker bounds each run and a new worker resumes shared progress; browser history makes zero RPC calls', async t => {
  const state = { next_block: block, after_log: -1, recent_start: null, recent_next: null,
    recent_after_log: -1, historical_verified: false };
  const rows = [];
  const requested = [];
  const store = { rate: async () => true, walletDb: { async rpc(method, args) {
    switch (method) {
      case 'termul_arc_history_claim': return { ...state };
      case 'termul_arc_history_head': state.historical_verified = true; return { ...state };
      case 'termul_arc_history_advance':
        state.next_block = args.p_block; state.after_log = args.p_log;
        if (args.p_event) rows.push(args.p_event);
        return true;
      case 'termul_arc_history_finish': return null;
      case 'termul_arc_history_read': return { throughBlock: state.next_block - 1, targetBlock: block + 50_000,
        checkedAt: new Date(0).toISOString(), issue: null, coverageStarted: true, invoices: rows };
      default: assert.fail(method);
    }
  } } };
  const opts = { db: store.walletDb, now: () => 0, verify: async () => ({ status: 'verified' }),
    arc: { getBlock: async () => ({ number: BigInt(block + 50_000) }) }, evidence: {
      readLogs: async (from, to) => {
        requested.push([from, to]);
        return from === block ? [{ blockNumber: BigInt(block), logIndex: 0 }] : [];
      },
      proof: async () => ({ invoiceId: invoice, merchant, amountBase: '100', expiresAt: '0', state: 'open',
        createTxHash: '0x' + '42'.repeat(32), createdAt: new Date(0).toISOString() }),
    } };
  assert.deepEqual(await createArcHistoryWorker(opts)(), { ranges: 4, proofs: 1, target: block + 50_000, partial: true });
  const checkpoint = state.next_block;
  const handler = createArcHistoryApi({ store, run: () => assert.fail('Browser cannot run the worker.'), now: () => 0 });
  for (let reload = 0; reload < 3; reload++) {
    const response = await handler(browserRequest('/api/termul-arc-history', { merchant }));
    const data = await response.json();
    assert.equal(data.status, 'indexing');
    assert.equal(data.invoices[0].invoiceId, invoice);
    assert.match(data.invoices[0].explorerUrl, /\/tx\//);
  }
  assert.equal(requested.length, 4);
  assert.deepEqual(await createArcHistoryWorker(opts)(), { ranges: 2, proofs: 0, target: block + 50_000, partial: false });
  assert.equal(requested[4][0], checkpoint);
  assert.equal(rows.length, 1);

  let baselineLogs = 0;
  for (let visit = 0; visit < 3; visit++) for (let event = 0; event < 2; event++)
    for (let from = block; from <= block + 50_000; from += 9999) baselineLogs++;
  t.diagnostic(`50,001-block fixture, 3 reloads: previous scan model ${baselineLogs} browser log reads; index endpoint 0; one-time shared backfill ${requested.length} log reads.`);
});

test('visible polling suspends, serializes, backs off, and terminates', async () => {
  const doc = new EventTarget();
  doc.hidden = false;
  let pending = true;
  let visible = true;
  const held = gate();
  const timers = new Map();
  let calls = 0;
  let id = 0;
  const poll = createVisiblePoll({ doc, visible: () => visible, pending: () => pending,
    run: async () => { calls++; await held.promise; return false; }, base: 6000,
    schedule: (fn, delay) => (timers.set(++id, { fn, delay }), id), cancel: id => timers.delete(id) });
  const fire = () => { const [id, { fn }] = timers.entries().next().value; timers.delete(id); return fn(); };
  poll.update();
  assert.equal(timers.size, 1);
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(timers.size, 0);
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  const flight = fire();
  poll.update(true);
  assert.equal(calls, 1);
  assert.equal(timers.size, 0);
  held.resolve();
  await flight;
  assert.equal(timers.values().next().value.delay, 20_000);
  pending = false;
  poll.update();
  assert.equal(timers.size, 0);
  visible = false;
  pending = true;
  poll.update();
  assert.equal(timers.size, 0);
  poll.stop();
});

test('index evidence recovers an invoice created on chain through an intermediary with no metadata', async () => {
  const hash = '0x' + '42'.repeat(32);
  const blockHash = '0x' + '99'.repeat(32);
  const amount = 100n;
  const expiresAt = 0n;
  const abi = parseAbi([
    'function createInvoice(bytes32 invoiceId,uint256 amount,uint64 expiresAt)',
    'event InvoiceCreated(bytes32 indexed invoiceId,address indexed merchant,uint256 amount,uint64 expiresAt)',
  ]);
  const log = { address: network.contractAddress, transactionHash: hash, blockHash, blockNumber: BigInt(block), logIndex: 0,
    data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint64' }], [amount, expiresAt]),
    topics: encodeEventTopics({ abi, eventName: 'InvoiceCreated', args: { invoiceId: invoice, merchant } }), removed: false };
  const evidence = arcInvoiceEvidence({
    getTransaction: async () => ({ hash, blockHash, blockNumber: BigInt(block), chainId: network.id,
      to: merchant, input: encodeFunctionData({ abi, args: [invoice, amount, expiresAt] }), value: 0n }),
    getTransactionReceipt: async () => ({ transactionHash: hash, blockHash, blockNumber: BigInt(block),
      status: 'success', logs: [log] }),
    getBlock: async () => ({ number: BigInt(block), hash: blockHash, timestamp: 1n }),
    readContract: async () => ({ merchant, amount, expiresAt, status: 1 }),
  }, network);
  const result = await evidence.proof(log);
  assert.equal(result.kind, 'create');
  assert.equal(result.hash, hash);
  assert.equal(result.invoiceId, invoice);
  await assert.rejects(evidence.proof({ ...log, removed: true }), /receipt does not match/);
});


test('Arc safeupdate migration only adds singleton predicates to the three existing functions', async () => {
  const migration = name => readFile(new URL('../supabase/migrations/' + name + '.sql', import.meta.url), 'utf8');
  const [base, hotfix] = await Promise.all([
    migration('20261202043454_termul_arc_rpc_history'),
    migration('20261202054513_termul_arc_rpc_safeupdate_hotfix'),
  ]);
  const functions = [
    ['termul_arc_rpc_acquire', 2],
    ['termul_arc_rpc_release', 1],
    ['termul_arc_history_advance', 4],
  ];
  const replacements = hotfix.trim().split(/\n\n(?=create or replace function)/);
  assert.equal(replacements.length, functions.length);
  for (const [i, [name, predicates]] of functions.entries()) {
    const original = base.match(new RegExp(`create function public\\.${name}\\([\\s\\S]*?\\n\\$\\$;`))?.[0];
    assert.ok(original, name);
    const replacement = replacements[i];
    assert.equal((replacement.match(/where singleton = true/g) ?? []).length, predicates, name);
    assert.equal(replacement.replace('create or replace function', 'create function')
      .replace(/\s+where singleton = true/g, ''), original);
  }
});
