import { decodeEventLog, erc20Abi, getAddress, isAddress, keccak256, parseUnits, zeroAddress } from 'viem';
import { TERMUL_MAINNET as network } from '../../supabase/functions/_shared/termul-mainnet.js';
import { SWAP_TOKENS } from '../../src/swap-quote.js';

import { withdrawalAmounts, withdrawalBps, withdrawalCall, withdrawalRouterAbi,
  withdrawalScale, withdrawalTreasury } from '../../src/withdrawal-fee.js';

const routerRuntimeHash = '0x03289f1c87203f9fa15bcddf6f5d6c8a3e6b2dba099fe2aa59bd4c610823a473';

export async function withdrawalPolicy(arc, env = {}) {
  const mode = env.TERMUL_WITHDRAWAL_FEE;
  if (!mode || mode === 'disabled') return { feeBps: 0 };
  const router = env.TERMUL_WITHDRAWAL_ROUTER_ADDRESS;
  if (mode !== 'enabled' || env.TERMUL_WITHDRAWAL_FEE_CEX_VERIFIED !== 'confirmed' ||
      typeof router !== 'string' || !isAddress(router) || same(router, zeroAddress) ||
      same(router, usdc) || same(router, withdrawalTreasury)) {
    throw reject(503, 'Withdrawal fee configuration is unavailable.');
  }
  await requireArc(arc);
  const code = await arc.getCode({ address: getAddress(router) });
  if (!code || !same(keccak256(code), routerRuntimeHash)) throw reject(503, 'The Arc withdrawal router could not be verified.');
  return { feeBps: withdrawalBps, router: getAddress(router) };
}

export const usdc = SWAP_TOKENS.USDC.address;
export const scale = withdrawalScale;
export const exchanges = ['Binance', 'OKX', 'Bybit', 'Kraken', 'Other exchange'];
export const isHash = value => typeof value === 'string' && /^0x[\da-f]{64}$/i.test(value);
const same = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
export const reject = (status, message) => Object.assign(new Error(message), { withdrawalStatus: status });

export function withdrawalTerms(input, sender, useMax) {
  const { recipient, amount, destination, exchange, chainId, asset } = input;
  if (chainId !== network.id || asset !== 'USDC') throw reject(400, 'Only USDC on Arc Mainnet is supported.');
  if (typeof recipient !== 'string' || !isAddress(recipient) || same(recipient, zeroAddress) || same(recipient, sender)) {
    throw reject(400, 'Enter a valid recipient address different from your wallet.');
  }
  if (!(destination === 'wallet' && exchange === '' || destination === 'exchange' && exchanges.includes(exchange))) {
    throw reject(400, 'Choose a valid destination.');
  }
  if (!useMax && (typeof amount !== 'string' || !/^\d{1,48}(?:\.\d{1,6})?$/.test(amount) || parseUnits(amount, 6) <= 0n)) {
    throw reject(400, 'Enter a positive USDC amount with up to six decimal places.');
  }
  return { recipient: getAddress(recipient), amountBase: useMax ? '1' : String(parseUnits(amount, 6)), destination, exchange };
}

export const transferData = terms => withdrawalCall(terms).data;

export async function requireArc(arc) {
  if (await arc.getChainId() !== network.id) throw reject(503, 'Arc Mainnet verification is unavailable.');
}

const min = (a, b) => a < b ? a : b;
const max = (a, b) => a > b ? a : b;

export async function withdrawalQuote(arc, sender, terms, useMax = false, circleEstimate) {
  await requireArc(arc);
  const [balance, token, price, tip] = await Promise.all([
    arc.getBalance({ address: sender }),
    arc.readContract({ address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [sender] }),
    arc.getGasPrice(), arc.estimateMaxPriorityFeePerGas(),
  ]);
  if (terms.router && [terms.router, usdc, withdrawalTreasury].some(address => same(address, terms.recipient))) {
    throw reject(400, 'Choose a different recipient for a fee-enabled withdrawal.');
  }
  const available = min(balance / scale, token);
  if (available <= 0n) throw reject(409, 'Your wallet has no spendable USDC.');
  if (price <= 0n || tip < 0n || tip > price) throw reject(503, 'Arc network fee estimation is unavailable.');

  let amount = useMax ? 1n : BigInt(terms.amountBase);
  for (let iteration = 0; iteration < (useMax ? 4 : 1); iteration++) {
    if (amount > available) throw reject(409, 'Insufficient USDC.');
    terms = { ...terms, amountBase: String(amount) };
    const { termulFee, net } = withdrawalAmounts(amount, terms.feeBps);
    terms = { ...terms, termulFeeBase: String(termulFee), netAmountBase: String(net) };
    const call = withdrawalCall(terms);
    const tx = { account: sender, ...call };
    const simulation = await arc.call(tx);
    if (BigInt(simulation.data ?? '0x0') !== 1n) throw reject(409, 'The USDC transfer did not pass Arc simulation.');
    const [rpcGas, provider] = await Promise.all([arc.estimateGas(tx), circleEstimate?.(call)]);
    const gas = max(rpcGas, provider?.gas ?? 0n);
    const estimatedPrice = max(price, provider?.price ?? 0n);
    const feePrice = (estimatedPrice * 12n + 9n) / 10n;
    if (gas <= 0n || gas > 1_000_000n) throw reject(503, 'Arc returned an unusable gas estimate.');
    const gasLimit = (gas * 12n + 9n) / 10n;
    const fee = gasLimit * feePrice;
    const ceiling = balance > fee ? min(available, (balance - fee) / scale) : 0n;
    if (ceiling <= 0n) throw reject(409, 'Insufficient USDC for the network fee.');
    if (useMax && (iteration === 0 || amount > ceiling)) { amount = ceiling; continue; }
    if (amount > ceiling) throw reject(409, 'Insufficient USDC for this amount and the network fee.');
    return { ...terms, gas: String(gasLimit), price: String(feePrice), tip: String(max(tip, provider?.tip ?? 0n)), fee: String(fee),
      estimatedFee: String(gas * estimatedPrice), balance: String(balance) };
  }
  throw reject(503, 'Could not calculate a safe maximum. Enter a smaller amount.');
}

export async function verifyWithdrawal(arc, record, hash) {
  await requireArc(arc);
  const raw = await arc.getTransaction({ hash }).catch(() => null);
  if (!raw) return null;
  const call = withdrawalCall(record);
  if (!same(raw.hash, hash) || !same(raw.from, record.sender) || !same(raw.to, call.to) ||
      raw.value !== call.value || !same(raw.input, call.data) ||
      Number(raw.chainId) !== network.id ||
      (record.nonce != null && raw.nonce !== record.nonce)) return { mismatch: true };
  const receipt = await arc.getTransactionReceipt({ hash }).catch(() => null);
  if (!receipt) return { phase: 'pending', hash };
  if (!same(receipt.transactionHash, hash) || !same(receipt.from, record.sender) || !same(receipt.to, call.to) ||
      !raw.blockHash || !same(receipt.blockHash, raw.blockHash) || receipt.blockNumber !== raw.blockNumber) return { mismatch: true };
  const finalized = await arc.getBlock({ blockTag: 'finalized' });
  if (typeof finalized.number !== 'bigint' || typeof receipt.blockNumber !== 'bigint' || finalized.number < receipt.blockNumber) return { phase: 'pending', hash };
  const canonical = finalized.number === receipt.blockNumber ? finalized : await arc.getBlock({ blockNumber: receipt.blockNumber });
  if (!same(canonical.hash, receipt.blockHash)) return { mismatch: true };
  const actualFee = typeof receipt.effectiveGasPrice === 'bigint' && typeof receipt.gasUsed === 'bigint' &&
    receipt.effectiveGasPrice > 0n && receipt.gasUsed > 0n ? String(receipt.effectiveGasPrice * receipt.gasUsed) : undefined;
  if (receipt.status === 'reverted') return { phase: 'failed', hash, actualFee };
  const logs = receipt.logs.filter(log => !log.removed && same(log.transactionHash, hash));
  const transfers = logs.filter(log => same(log.address, usdc)).flatMap(log => {
    try {
      return [decodeEventLog({ abi: erc20Abi, eventName: 'Transfer', data: log.data, topics: log.topics }).args];
    } catch { return []; }
  });
  let transferred;
  if (record.router) {
    const { gross, net, termulFee } = withdrawalAmounts(record.amountBase, withdrawalBps);
    const events = logs.filter(log => same(log.address, record.router)).flatMap(log => {
      try {
        return [decodeEventLog({ abi: withdrawalRouterAbi, eventName: 'Withdrawal', data: log.data, topics: log.topics }).args];
      } catch { return []; }
    });
    const [event] = events;
    const [recipient, treasury] = transfers;
    transferred = record.feeBps === withdrawalBps && record.netAmountBase === String(net) &&
      record.termulFeeBase === String(termulFee) && events.length === 1 &&
      same(event.sender, record.sender) && same(event.recipient, record.recipient) &&
      same(event.treasury, withdrawalTreasury) && event.gross === gross && event.net === net && event.fee === termulFee &&
      transfers.length === (termulFee ? 2 : 1) && same(recipient.from, record.router) &&
      same(recipient.to, record.recipient) && recipient.value === net &&
      (!termulFee || (same(treasury.from, record.router) && same(treasury.to, withdrawalTreasury) && treasury.value === termulFee));
  } else {
    transferred = transfers.some(transfer => same(transfer.from, record.sender) && same(transfer.to, record.recipient)
      && transfer.value === BigInt(record.amountBase));
  }
  return receipt.status === 'success' && transferred ? { phase: 'confirmed', hash, actualFee } : { mismatch: true };
}
