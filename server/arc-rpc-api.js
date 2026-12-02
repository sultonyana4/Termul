import { isIP } from 'node:net';
import { toEventSelector, toFunctionSelector } from 'viem';
import { hash } from './circle/postgrest.js';
import { TERMUL_MAINNET as network } from '../supabase/functions/_shared/termul-mainnet.js';
import { FEE_FORWARDER, SWAP_ROUTER } from '../src/swap-quote.js';

const address = value => typeof value === 'string' && /^0x[\da-f]{40}$/i.test(value);
const txHash = value => typeof value === 'string' && /^0x[\da-f]{64}$/i.test(value);
const quantity = value => typeof value === 'string' && /^0x(?:0|[1-9a-f][\da-f]{0,63})$/i.test(value);
const blockNumber = value => quantity(value) && BigInt(value) >= network.deploymentBlock && BigInt(value) <= 2n ** 53n - 1n;
const block = value => blockNumber(value) || ['latest', 'pending', 'finalized'].includes(value);
const routers = [SWAP_ROUTER, FEE_FORWARDER].map(value => value.toLowerCase());
const selector = signature => toFunctionSelector(signature).toLowerCase();
const paidTopic = toEventSelector('InvoicePaid(bytes32,address,address,uint256)');
const getInvoice = selector('getInvoice(address,bytes32)');
const createInvoice = selector('createInvoice(bytes32,uint256,uint64)');
const payInvoice = selector('payInvoice(address,bytes32)');
const facetAddress = selector('facetAddress(bytes4)');
const approve = selector('approve(address,uint256)');
const tokenReads = new Map([
  [selector('balanceOf(address)'), 74], [selector('allowance(address,address)'), 138], [selector('decimals()'), 10],
]);
const transactionFields = new Set(['from', 'to', 'data', 'value', 'gas', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce']);

function call(input, estimate) {
  if (!input || Array.isArray(input) || !address(input.to) || !Object.keys(input).every(field => transactionFields.has(field))
    || (input.from !== undefined && !address(input.from))
    || typeof input.data !== 'string' || !/^0x(?:[\da-f]{2}){4,4096}$/i.test(input.data)) return false;
  for (const field of Object.keys(input)) if (!['from', 'to', 'data'].includes(field) && !quantity(input[field])) return false;
  if (input.gas !== undefined && BigInt(input.gas) > 5_000_000n) return false;
  const target = input.to.toLowerCase();
  const sig = input.data.slice(0, 10).toLowerCase();
  if (target === network.contractAddress) {
    return estimate ? (sig === createInvoice && input.data.length === 202) || (sig === payInvoice && input.data.length === 138)
      : sig === getInvoice && input.data.length === 138;
  }
  if (estimate) return routers.includes(target) || sig === approve && input.data.length === 138;
  return tokenReads.get(sig) === input.data.length
    || target === routers[0] && sig === facetAddress && input.data.length === 74;
}

export function allowedArcRpc(method, params) {
  if (!Array.isArray(params)) return false;
  const [a, b] = params;
  switch (method) {
    case 'eth_chainId':
    case 'eth_blockNumber':
    case 'eth_gasPrice':
    case 'eth_maxPriorityFeePerGas': return params.length === 0;
    case 'eth_getTransactionByHash':
    case 'eth_getTransactionReceipt': return params.length === 1 && txHash(a);
    case 'eth_getBalance':
    case 'eth_getTransactionCount': return params.length === 2 && address(a) && ['latest', 'pending'].includes(b);
    case 'eth_getCode':
      return params.length === 2 && address(a) && (b === 'latest' || a.toLowerCase() === network.contractAddress
        && quantity(b) && [network.deploymentBlock, network.deploymentBlock - 1n].includes(BigInt(b)));
    case 'eth_getBlockByNumber':
      return params.length === 2 && block(a) && typeof b === 'boolean';
    case 'eth_getLogs':
      return params.length === 1 && a && Object.keys(a).length === 4
        && a.address?.toLowerCase?.() === network.contractAddress
        && blockNumber(a.fromBlock) && blockNumber(a.toBlock) && BigInt(a.toBlock) >= BigInt(a.fromBlock)
        && BigInt(a.toBlock) - BigInt(a.fromBlock) < 10n
        && Array.isArray(a.topics) && (a.topics.length === 3 || a.topics.length === 4 && a.topics[3] === null) && a.topics[0] === paidTopic && txHash(a.topics[1])
        && /^0x0{24}[\da-f]{40}$/i.test(a.topics[2]);
    case 'eth_call':
    case 'eth_estimateGas': {
      const estimate = method === 'eth_estimateGas';
      return (params.length === 2 && (estimate ? ['latest', 'pending'].includes(b) : block(b))
        || estimate && params.length === 1) && call(a, estimate);
    }
    default: return false;
  }
}

export function arcBrowserIdentity(request, origin, method = 'POST') {
  if (request.method !== method || new URL(request.url).origin !== origin
    || request.headers.get('sec-fetch-site') !== 'same-origin'
    || (method === 'POST' && request.headers.get('origin') !== origin)) return null;
  const ip = request.headers.get('x-vercel-forwarded-for') ?? '';
  return isIP(ip) && !ip.includes('%') ? hash(ip) : null;
}

export async function boundedJson(request, limit = 10_000) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')
    || Number(request.headers.get('content-length') ?? 0) > limit) throw new Error('Invalid request.');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('Invalid request.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Invalid request.');
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } finally { void reader.cancel().catch(() => {}); }
}

export function arcJson(body, status = 200, retryMs) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    ...(retryMs > 0 && { 'Retry-After': String(Math.ceil(retryMs / 1000)) }) } });
}

export function createArcRpcApi({ store, rpc, origin = network.origin }) {
  return async request => {
    const identity = arcBrowserIdentity(request, origin);
    if (!identity) return arcJson({ error: 'Request rejected.' }, 403);
    let body;
    try { body = await boundedJson(request); } catch { return arcJson({ error: 'Invalid RPC request.' }, 400); }
    const { id, method, params, jsonrpc } = body ?? {};
    if (jsonrpc !== '2.0' || !Number.isSafeInteger(id) || !allowedArcRpc(method, params)) {
      return arcJson({ error: 'RPC request is outside the Termul read policy.' }, 400);
    }
    const payload = { jsonrpc, id };
    let lease;
    try {
      const expensive = method === 'eth_estimateGas' || method === 'eth_getLogs' || method === 'eth_getBlockByNumber' && params[1];
      if (!await store.rate('arc:rpc:ip:' + identity, 60)
        || expensive && !await store.rate('arc:rpc:expensive:' + identity, 15)) {
        return arcJson({ ...payload, error: { code: -32005, message: 'Arc RPC request budget exceeded.' } }, 429, 15_000);
      }
      lease = await store.acquireRpc(expensive ? 4 : 1);
      if (!lease?.id) return arcJson({ ...payload, error: { code: -32005, message: 'Arc RPC request budget exceeded.' } },
        429, lease?.retryMs ?? 2000);
    } catch {
      return arcJson({ error: 'Arc RPC admission is unavailable.' }, 503);
    }
    let cooldown = 0;
    try {
      const bounded = method === 'eth_call' && (!params[0].gas || BigInt(params[0].gas) > 1_000_000n)
        ? [{ ...params[0], gas: '0xf4240' }, ...params.slice(1)] : params;
      const result = await rpc.request(method, bounded);
      return arcJson({ ...payload, result });
    } catch (error) {
      const limited = error.status === 429;
      cooldown = limited && error.providerLimited ? error.retryAfterMs ?? 2000 : 0;
      const code = Number.isInteger(error.code) ? error.code : limited ? -32005 : -32000;
      const message = code === -32098 ? 'Arc RPC returned the wrong Arc Mainnet chain ID.'
        : limited ? 'Arc RPC is rate-limiting requests.' : code === 3 ? 'execution reverted'
        : error.message === 'insufficient funds' ? 'insufficient funds' : 'Arc RPC request unavailable.';
      return arcJson({ ...payload, error: { code, message, ...(code === 3 && /^0x[\da-f]{0,4096}$/i.test(error.data ?? '')
        && { data: error.data }) } }, limited ? 429 : error.status >= 500 ? 502 : 200, error.retryAfterMs);
    } finally {
      await store.releaseRpc(lease.id, cooldown).catch(() => {});
    }
  };
}
