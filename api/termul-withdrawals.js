import { initiateUserControlledWalletsClient } from '@circle-fin/user-controlled-wallets';
import { createCircleStore } from '../server/circle/postgrest.js';
import { hostedAccountSessions } from '../server/circle/hosted-account.js';
import { createWithdrawalApi, withdrawalIdentity } from '../server/withdrawals/api.js';
import { hostedWithdrawalStore } from '../server/withdrawals/store.js';
import { arcRpc } from '../experiments/circle-wallet-poc/arc.js';
import { TERMUL_MAINNET } from '../supabase/functions/_shared/termul-mainnet.js';

export default {
  async fetch(request) {
    const { TERMUL_WITHDRAWALS: enabled, TERMUL_CIRCLE_API_KEY: apiKey, TERMUL_CIRCLE_SUPABASE_URL: url,
      TERMUL_CIRCLE_SUPABASE_SERVICE_ROLE_KEY: serviceKey, TERMUL_CIRCLE_SESSION_KEY: key,
      TERMUL_CIRCLE_APP_ID: appId } = process.env;
    if (enabled !== 'enabled' || !apiKey || !url || !serviceKey || !key || !appId) {
      return createWithdrawalApi({ enabled: false })(request);
    }
    try {
      const circle = initiateUserControlledWalletsClient({ apiKey });
      const store = createCircleStore({ url, serviceKey });
      const accounts = hostedAccountSessions({ key, store, circle, appId });
      return await createWithdrawalApi({ origin: TERMUL_MAINNET.origin, arc: arcRpc, circle,
        store: hostedWithdrawalStore(store.walletDb), rate: store.rate, enabled: true, feeEnv: process.env,
        authorize: request => withdrawalIdentity(request, { accounts, external: token => store.session(token) }),
      })(request);
    } catch {
      return Response.json({ error: 'Withdrawals are unavailable.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
  },
};
