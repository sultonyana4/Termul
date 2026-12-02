import { createServerArcRpc } from '../supabase/functions/_shared/arc-rpc.js';
import { createArcRpcApi, arcJson } from '../server/arc-rpc-api.js';
import { createCircleStore } from '../server/circle/postgrest.js';

let handler;
export default {
  async fetch(request) {
    try {
      if (!handler) {
        const { TERMUL_ALCHEMY_RPC_URL: alchemy, TERMUL_CIRCLE_SUPABASE_URL: url,
          TERMUL_CIRCLE_SUPABASE_SERVICE_ROLE_KEY: serviceKey } = process.env;
        if (!url || !serviceKey) return arcJson({ error: 'Arc RPC is unavailable.' }, 503);
        const store = createCircleStore({ url, serviceKey });
        handler = createArcRpcApi({ store, rpc: createServerArcRpc(alchemy) });
      }
      return await handler(request);
    } catch {
      return arcJson({ error: 'Arc RPC is unavailable.' }, 503);
    }
  },
};
