import { decodeEventLog, decodeFunctionData, formatLog, formatUnits, numberToHex, parseAbi, toEventSelector } from 'viem';
import { invoiceAbi } from './managed-preflight.js';

const abi = [...invoiceAbi, ...parseAbi([
  'function cancelInvoice(address merchant, bytes32 invoiceId)',
  'event InvoiceCancelled(bytes32 indexed invoiceId, address indexed merchant)',
])];
const events = abi.filter(item => item.type === 'event');
const topics = events.map(toEventSelector);
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const stamp = value => new Date(Number(value) * 1000).toISOString();

export function arcInvoiceEvidence(arc, network, read = request => request()) {
  async function proof(log) {
    const { eventName, args } = decodeEventLog({ abi: events, data: log.data, topics: log.topics, strict: true });
    const { invoiceId, merchant } = args;
    const hash = log.transactionHash;
    const tx = await read(() => arc.getTransaction({ hash }));
    const receipt = await read(() => arc.getTransactionReceipt({ hash }));
    const block = await read(() => arc.getBlock({ blockNumber: log.blockNumber }));
    const kind = eventName === 'InvoiceCreated' ? 'create' : eventName === 'InvoicePaid' ? 'pay' : 'cancel';
    if (same(tx.to, network.contractAddress)) {
      const { functionName, args: input } = decodeFunctionData({ abi, data: tx.input });
      const expectedFn = kind === 'create' ? 'createInvoice' : kind === 'pay' ? 'payInvoice' : 'cancelInvoice';
      const identityMatches = kind === 'create' ? same(tx.from, merchant) && input[0] === invoiceId &&
        input[1] === args.amount && input[2] === args.expiresAt : same(input[0], merchant) && input[1] === invoiceId
          && same(tx.from, kind === 'pay' ? args.payer : merchant);
      if (functionName !== expectedFn || !identityMatches || tx.value !== (kind === 'pay' ? args.amount : 0n)) {
        throw new Error('Arc history calldata does not match the invoice event.');
      }
    }
    // An intermediary can call TermulInvoices. Its finalized receipt must contain
    // the exact log from the pinned contract and the historical invoice must match.
    if (!same(log.address, network.contractAddress) || log.removed || tx.hash !== hash || tx.chainId !== network.id || tx.blockNumber !== log.blockNumber
      || tx.blockHash !== log.blockHash || receipt.blockHash !== log.blockHash || receipt.blockNumber !== log.blockNumber
      || block.number !== log.blockNumber || block.hash !== log.blockHash || receipt.status !== 'success'
      || receipt.transactionHash !== hash || !receipt.logs.some(item => !item.removed && item.transactionHash === hash
        && same(item.address, log.address) && item.logIndex === log.logIndex && item.data === log.data && item.topics.join() === log.topics.join())) {
      throw new Error('Arc history receipt does not match its finalized transaction.');
    }
    const state = await read(() => arc.readContract({ address: network.contractAddress, abi, functionName: 'getInvoice',
      args: [merchant, invoiceId], blockNumber: log.blockNumber }));
    if (!same(state.merchant, merchant) || state.amount <= 0n
      || (kind === 'create' && (state.amount !== args.amount || state.expiresAt !== args.expiresAt || ![1, 2, 3].includes(state.status)))
      || (kind === 'pay' && (state.status !== 2 || state.amount !== args.amount)) || (kind === 'cancel' && state.status !== 3)) {
      throw new Error('Finalized Arc invoice state does not match the event.');
    }
    return { kind, merchant: merchant.toLowerCase(), invoiceId, hash, block: Number(log.blockNumber),
      logIndex: log.logIndex, amountBase: String(state.amount), expiresAt: String(state.expiresAt), at: stamp(block.timestamp), payer: args.payer };
  }

  async function readLogs(from, to) {
    const raw = await read(() => arc.request({ method: 'eth_getLogs', params: [{
      address: network.contractAddress, topics: [topics], fromBlock: numberToHex(from), toBlock: numberToHex(to),
    }] }));
    const seen = new Set();
    const records = [];
    const logs = raw.map(item => formatLog(item)).sort((a,b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
    for (const log of logs) {
      if (log.blockNumber < BigInt(from) || log.blockNumber > BigInt(to) || !Number.isSafeInteger(log.logIndex)) throw new Error('Unexpected Arc log range.');
      const key = [log.blockHash, log.transactionHash, log.logIndex].join(':');
      if (seen.has(key)) continue;
      seen.add(key);
      records.push(log);
    }
    return records;
  }

  return { proof, readLogs };
}

export function applyEvidence(row, event) {
  const { kind, merchant, invoiceId, amountBase, expiresAt, at, hash, payer } = event;
  const base = row ?? { invoiceId, merchant, amountBase, expiresAt, createdAt: null };
  if (kind === 'create') return { ...base, state: 'open', createdAt: at, createTxHash: hash };
  if (kind === 'pay') return { ...base, state: 'paid', paidAt: at, paymentTxHash: hash, payer };
  return { ...base, state: 'cancelled' };
}


export function displayInvoiceEvidence(row, network, now = Date.now()) {
  const expired = row.state === 'open' && row.expiresAt !== '0' && BigInt(row.expiresAt) <= BigInt(Math.floor(now / 1000));
  return { ...row, amount: formatUnits(BigInt(row.amountBase), 18), status: expired ? 'expired' : row.state,
    createdBlockTime: row.createdAt, paidBlockTime: row.paidAt,
    due: row.expiresAt === '0' || BigInt(row.expiresAt) > 253402300799n ? '' : stamp(row.expiresAt).slice(0, 10),
    id: 'INV-' + row.invoiceId.slice(2, 10).toUpperCase(), name: 'On-chain invoice', description: 'On-chain invoice',
    initials: 'AP', onchainVerified: true,
    ...(row.createTxHash && { explorerUrl: network.explorerUrl + '/tx/' + row.createTxHash }),
    ...(row.paymentTxHash && { paymentExplorerUrl: network.explorerUrl + '/tx/' + row.paymentTxHash }),
  };
}
