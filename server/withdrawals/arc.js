import { decodeEventLog, encodeFunctionData, erc20Abi, getAddress, isAddress, parseUnits, zeroAddress } from 'viem';
import { TERMUL_MAINNET as network } from '../../supabase/functions/_shared/termul-mainnet.js';
import { SWAP_TOKENS } from '../../src/swap-quote.js';

export const usdc = SWAP_TOKENS.USDC.address;
export const scale = 10n ** 12n;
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

export function transferData(terms) {
  return encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [terms.recipient, BigInt(terms.amountBase)] });
}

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
  const available = min(balance / scale, token);
  if (available <= 0n) throw reject(409, 'Your wallet has no spendable USDC.');
  if (price <= 0n || tip < 0n || tip > price) throw reject(503, 'Arc network fee estimation is unavailable.');

  let amount = useMax ? 1n : BigInt(terms.amountBase);
  for (let iteration = 0; iteration < (useMax ? 4 : 1); iteration++) {
    if (amount > available) throw reject(409, 'Insufficient USDC.');
    terms = { ...terms, amountBase: String(amount) };
    const data = transferData(terms);
    const tx = { account: sender, to: usdc, data, value: 0n };
    const simulation = await arc.call(tx);
    if (BigInt(simulation.data ?? '0x0') !== 1n) throw reject(409, 'The USDC transfer did not pass Arc simulation.');
    const [rpcGas, provider] = await Promise.all([arc.estimateGas(tx), circleEstimate?.(data)]);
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
  if (!same(raw.hash, hash) || !same(raw.from, record.sender) || !same(raw.to, usdc) ||
      raw.value !== 0n || !same(raw.input, transferData(record)) ||
      Number(raw.chainId) !== network.id ||
      (record.nonce != null && raw.nonce !== record.nonce)) return { mismatch: true };
  const receipt = await arc.getTransactionReceipt({ hash }).catch(() => null);
  if (!receipt) return { phase: 'pending', hash };
  if (!same(receipt.transactionHash, hash) || !same(receipt.from, record.sender) || !same(receipt.to, usdc) ||
      !raw.blockHash || !same(receipt.blockHash, raw.blockHash) || receipt.blockNumber !== raw.blockNumber) return { mismatch: true };
  const finalized = await arc.getBlock({ blockTag: 'finalized' });
  if (typeof finalized.number !== 'bigint' || typeof receipt.blockNumber !== 'bigint' || finalized.number < receipt.blockNumber) return { phase: 'pending', hash };
  const canonical = finalized.number === receipt.blockNumber ? finalized : await arc.getBlock({ blockNumber: receipt.blockNumber });
  if (!same(canonical.hash, receipt.blockHash)) return { mismatch: true };
  const actualFee = typeof receipt.effectiveGasPrice === 'bigint' && typeof receipt.gasUsed === 'bigint' &&
    receipt.effectiveGasPrice > 0n && receipt.gasUsed > 0n ? String(receipt.effectiveGasPrice * receipt.gasUsed) : undefined;
  if (receipt.status === 'reverted') return { phase: 'failed', hash, actualFee };
  const transferred = receipt.logs.some(log => {
    if (log.removed || !same(log.address, usdc) || !same(log.transactionHash, hash)) return false;
    try {
      const { args } = decodeEventLog({ abi: erc20Abi, eventName: 'Transfer', data: log.data, topics: log.topics });
      return same(args.from, record.sender) && same(args.to, record.recipient) && args.value === BigInt(record.amountBase);
    } catch { return false; }
  });
  return receipt.status === 'success' && transferred ? { phase: 'confirmed', hash, actualFee } : { mismatch: true };
}
