import { createPublicClient, custom } from 'viem';
import { arcChain, arcNetwork } from './arc-network.js';
import { arcTransport, createArcRpc } from '../supabase/functions/_shared/arc-rpc.js';

const hosted = typeof window !== 'undefined' && import.meta.env?.PROD && window.location.origin === arcNetwork.origin;
const rpc = createArcRpc({ primary: hosted ? arcNetwork.origin + '/api/termul-arc-rpc' : arcNetwork.rpcUrl });
export const browserArcTransport = arcTransport(custom, rpc);
export const publicArcClient = createPublicClient({ chain: arcChain, transport: browserArcTransport, cacheTime: 0 });
export const displayArcClient = createPublicClient({ chain: arcChain, cacheTime: 0,
  transport: arcTransport(custom, rpc, { cacheMs: 2500 }) });
