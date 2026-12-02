import { createPublicClient, custom, formatUnits } from 'viem';
import { arcTransport, createArcRpc, createServerArcRpc } from '../../supabase/functions/_shared/arc-rpc.js';
import { TERMUL_MAINNET } from '../../supabase/functions/_shared/termul-mainnet.js';

export const arcChainId = TERMUL_MAINNET.id;
export function createArcReadClient(fetcher) {
  return createPublicClient({ transport: arcTransport(custom, createArcRpc({ primary: TERMUL_MAINNET.rpcUrl, fetcher })), cacheTime: 0 });
}

const rpc = createServerArcRpc(process.env.TERMUL_ALCHEMY_RPC_URL);
export const arcRpc = createPublicClient({ transport: arcTransport(custom, rpc), cacheTime: 0 });
export const arcHistoryRpc = createPublicClient({ transport: arcTransport(custom, rpc, { archive: true }), cacheTime: 0 });
export const arcReconciliationRpc = createPublicClient({ transport: arcTransport(custom, rpc, { background: true }), cacheTime: 0 });

export async function readArcBalance(client, address) {
  const chainId = await client.getChainId();
  if (chainId !== arcChainId) throw new Error('Arc RPC returned an unexpected chain ID.');
  const balance = await client.getBalance({ address });
  return { chainId, balance: formatUnits(balance, 18) };
}
