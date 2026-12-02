import { arcHistoryRpc } from '../experiments/circle-wallet-poc/arc.js';
import { createArcHistoryApi, createArcHistoryWorker } from '../server/arc-history.js';
import { arcJson } from '../server/arc-rpc-api.js';
import { createCircleStore } from '../server/circle/postgrest.js';

let handler;
export default {
  async fetch(request) {
    try {
      if (!handler) {
        const { TERMUL_CIRCLE_SUPABASE_URL: url, TERMUL_CIRCLE_SUPABASE_SERVICE_ROLE_KEY: serviceKey,
          TERMUL_ARC_HISTORY_SECRET: secret } = process.env;
        if (!url || !serviceKey) return arcJson({ error: 'Arc history is unavailable.' }, 503);
        const store = createCircleStore({ url, serviceKey });
        handler = createArcHistoryApi({ store, secret, run: createArcHistoryWorker({ db: store.walletDb, arc: arcHistoryRpc }) });
      }
      return await handler(request);
    } catch {
      return arcJson({ error: 'Arc history is unavailable.' }, 503);
    }
  },
};
