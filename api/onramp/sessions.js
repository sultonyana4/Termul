import { createAccountSessions } from '../../server/circle/account-session.js';
import { createCircleStore } from '../../server/circle/postgrest.js';
import { authorizeOnramp, createOnrampSessions, onrampConfig } from '../../server/onramp/session.js';

function hosted() {
  const config = onrampConfig(process.env);
  const { TERMUL_CIRCLE_SUPABASE_URL: url, TERMUL_CIRCLE_SUPABASE_SERVICE_ROLE_KEY: serviceKey,
    TERMUL_CIRCLE_APP_ID: appId, TERMUL_CIRCLE_SESSION_KEY: key } = process.env;
  if (config && url && serviceKey) {
    try {
      const store = createCircleStore({ url, serviceKey });
      const accounts = appId && /^[a-f0-9]{64}$/i.test(key ?? '') ? createAccountSessions({
        key, store: store.accounts, appId, origin: config.origin,
      }) : undefined;
      return createOnrampSessions({ config, authenticate: headers => authorizeOnramp(headers, {
        accounts, external: token => store.session(token),
      }), rate: store.rate });
    } catch { /* Fall through to the disabled response. */ }
  }
  return createOnrampSessions({ config: null });
}

let service;
export default { fetch(request) { service ??= hosted(); return service.handle(request); } };
