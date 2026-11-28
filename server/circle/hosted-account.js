import { decodeEventLog, keccak256, parseAbi } from 'viem';
import { walletApi } from '../../supabase/functions/termul-wallet-v1/api.js';
import { TERMUL_MAINNET as network } from '../../supabase/functions/_shared/termul-mainnet.js';
import { arcRpc } from '../../experiments/circle-wallet-poc/arc.js';
import { PilotError } from '../../experiments/circle-wallet-poc/invoice-pilot.js';
import { createAccountSessions } from './account-session.js';
import { historyItem } from './managed-api.js';

const reads = new Set(['get_profile', 'get_invoices', 'get_payment_attempt']);
const writes = new Set(['save_profile', 'save_invoice', 'reserve_payment_attempt', 'save_payment_attempt', 'clear_payment_attempt']);
const invoiceEvent = parseAbi(['event InvoiceCreated(bytes32 indexed invoiceId, address indexed merchant, uint256 amount, uint64 expiresAt)']);

async function verifyCreation({ merchant, invoiceId, txHash, amount, expiresAt }) {
  if (await arcRpc.getChainId() !== network.id) return false;
  const code = await arcRpc.getCode({ address: network.contractAddress });
  if (!code || keccak256(code) !== network.runtimeHash) return false;
  const receipt = await arcRpc.getTransactionReceipt({ hash: txHash });
  return receipt.status === 'success' && receipt.transactionHash.toLowerCase() === txHash
    && receipt.blockNumber >= network.deploymentBlock
    && receipt.logs.some(log => {
      if (log.removed || log.transactionHash?.toLowerCase() !== txHash || log.address.toLowerCase() !== network.contractAddress) return false;
      try {
        const { args } = decodeEventLog({ abi: invoiceEvent, data: log.data, topics: log.topics });
        return args.merchant.toLowerCase() === merchant && args.invoiceId === invoiceId
          && args.amount === amount && args.expiresAt === expiresAt;
      } catch { return false; }
    });
}

export function hostedAccountSessions({ key, store, circle, appId }) {
  const api = walletApi({ db: store.walletDb, verifyCreation });
  async function metadata(wallet, action, terms, proof, revalidate) {
    const input = { ...terms, action, walletAddress: wallet.address, chainId: network.id, contractAddress: network.contractAddress };
    if (['get_invoices', 'save_invoice'].includes(action)) {
      if (terms?.merchantAddress && terms.merchantAddress.toLowerCase() !== wallet.address.toLowerCase()) {
        throw new PilotError(403, 'The selected wallet does not own this invoice.');
      }
      input.merchantAddress = wallet.address;
    }
    const response = await api(new Request(network.origin, {
      method: 'POST', headers: { Origin: network.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }), {
      accountSession: { wallet_address: wallet.address.toLowerCase(), hash: proof?.hash ?? wallet.id,
        verified_at: proof && new Date(proof.verifiedAt).toISOString() },
      revalidate,
    });
    const body = await response.json();
    if (!response.ok) throw new PilotError(response.status, body.error);
    return body;
  }

  return createAccountSessions({
    key, store: store.accounts, circle, appId, origin: network.origin, arc: arcRpc,
    async read(wallet, action, terms) {
      if (action === 'history') {
        const history = await store.journal.history(wallet.address);
        return { attempts: history.filter(record => record.walletId === wallet.id).map(historyItem) };
      }
      if (!reads.has(action)) throw new PilotError(400, 'Invalid account read.');
      return metadata(wallet, action, terms);
    },
    metadata(current, action, terms, revalidate) {
      if (!writes.has(action)) throw new PilotError(400, 'Invalid wallet operation.');
      return metadata(current.wallet, action, terms, current.proof, revalidate);
    },
  });
}
