import { resolveReleaseFeePolicy } from '../src/fee-policy.js';
import { initiateUserControlledWalletsClient } from '@circle-fin/user-controlled-wallets';
import { createCircleStore } from '../server/circle/postgrest.js';
import { hostedAccountSessions } from '../server/circle/hosted-account.js';
import { createManagedCircleApi } from '../server/circle/managed-api.js';
import { baseRpc } from '../server/circle/cctp.js';
import { arcRpc } from '../experiments/circle-wallet-poc/arc.js';
import { createCircleAnyTokenQuoteFetcher } from '../experiments/circle-wallet-poc/circle-any-token-quotes.js';

const anyTokenFetcher = createCircleAnyTokenQuoteFetcher({ apiKey: process.env.TERMUL_CIRCLE_LIFI_API_KEY });

export default {
  async fetch(request) {
    if (process.env.TERMUL_CIRCLE_MANAGED_API !== 'enabled') {
      return createManagedCircleApi({})(request);
    }
    const { TERMUL_CIRCLE_API_KEY: apiKey, TERMUL_CIRCLE_SUPABASE_URL: url,
      TERMUL_CIRCLE_SUPABASE_SERVICE_ROLE_KEY: serviceKey } = process.env;
    const key = process.env.TERMUL_CIRCLE_SESSION_KEY;
    const appId = process.env.TERMUL_CIRCLE_APP_ID;
    if (!apiKey || !url || !serviceKey || !key || !appId) {
      return Response.json({ error: 'Circle managed invoices are unavailable.' }, {
        status: 503, headers: { 'Cache-Control': 'no-store' },
      });
    }
    try {
      const circle = initiateUserControlledWalletsClient({ apiKey });
      const store = createCircleStore({ url, serviceKey });
      return await createManagedCircleApi({
        enabled: true,
        allowExecution: process.env.TERMUL_CIRCLE_MANAGED_EXECUTION === 'enabled',
        base: baseRpc,
        allowArcSwap: process.env.TERMUL_CIRCLE_ARC_SWAP === 'enabled',
        allowArcAnyToken: process.env.TERMUL_CIRCLE_ARC_ANY_TOKEN === 'enabled',
        anyTokenFetcher,
        maxArcSwapNetworkFeeUsdc: process.env.TERMUL_CIRCLE_ARC_SWAP_MAX_NETWORK_FEE_USDC,
        loadPolicy: () => resolveReleaseFeePolicy(process.env.TERMUL_RELEASE_FEE_BPS, process.env.TERMUL_RELEASE_FEE_VERSION),
        circle,
        arc: arcRpc,
        store, accountSessions: hostedAccountSessions({ key, store, circle, appId }),
      })(request);
    } catch {
      return Response.json({ error: 'Circle managed invoices are unavailable.' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
  },
};
