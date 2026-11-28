# Circle Onramp Kit

Termul uses the standalone Circle Onramp Kit for third-party payment and identity verification. The destination is the active, server-authorized Arc wallet. Termul charges no deposit fee. The provider determines eligibility, fees, payment methods, rates, and limits.

## Local mock

Use the existing local wallet setup. Mock mode requires no Onramp API key and sends no mint requests or payments to Circle Onramp.

```bash
cd /home/deseti213/projects/Termul
TERMUL_ONRAMP_ENABLED=enabled TERMUL_ONRAMP_MODE=mock CIRCLE_WALLET_INITIALIZATION=disabled npm run dev:circle -- --managed --arc-swap --arc-any-token
```

Open `http://localhost:5173`. Use an existing Circle account or a verified External Web3 account. Buy with fiat opens the official client SDK with a local test widget. Its simulated settlement only requests a fresh read of the current wallet's Arc Mainnet balance.

## Local Mainnet inspection from WSL and Windows Chrome

The operator verified that the existing Mainnet Circle credential can mint an Onramp session. Local Mainnet use requires an explicit `--https` launch and `TERMUL_ONRAMP_MODE=local-mainnet`. Both servers bind to loopback. Windows Chrome connects to the Vite HTTPS endpoint, which forwards requests to the existing loopback sidecar.

Install [mkcert](https://github.com/FiloSottile/mkcert) in WSL if it is missing. On Ubuntu with the package available, run `sudo apt install mkcert`. Generate a certificate and key outside the repository. This command does not install a trust root into WSL.

```bash
umask 077
tls_dir="$HOME/.local/share/termul-local-tls"
install -d -m 700 "$tls_dir"
mkcert -cert-file "$tls_dir/localhost.pem" -key-file "$tls_dir/localhost-key.pem" localhost
```

If Windows Chrome does not already trust that mkcert CA, explicitly import its **public** root certificate into the current Windows user's trust store. Run this in WSL only if you approve that Windows trust change, then restart Chrome. Keep `rootCA-key.pem` and the server key in WSL.

```bash
certutil.exe -user -addstore Root "$(wslpath -w "$(mkcert -CAROOT)/rootCA.pem")"
```

Start Termul from WSL.

```bash
cd /home/deseti213/projects/Termul
tls_dir="$HOME/.local/share/termul-local-tls"
TERMUL_LOCAL_TLS_CERT_FILE="$tls_dir/localhost.pem" \
TERMUL_LOCAL_TLS_KEY_FILE="$tls_dir/localhost-key.pem" \
TERMUL_ONRAMP_ENABLED=enabled TERMUL_ONRAMP_MODE=local-mainnet \
ONRAMP_BASE_URL=https://api.circle.com ONRAMP_WIDGET_BASE_URL=https://onramp.arc.io \
ONRAMP_REFERRER_DOMAIN=localhost CIRCLE_WALLET_INITIALIZATION=disabled \
npm run dev:circle -- --https --managed --arc-swap --arc-any-token
```

Open **`https://localhost:5173`** in Windows Chrome. Stop if Chrome reports a certificate error. The WSL [localhost forwarding guidance](https://learn.microsoft.com/en-us/windows/wsl/networking) applies. HTTPS needs a fresh Circle sign-in or a fresh External Web3 SIWE proof. The HTTPS Circle cookie is Secure and separate from HTTP. Existing HTTP sessions and the local databases remain available to their original flows.

1. Use an existing wallet, then open **Deposit → Buy with fiat**. Verify the Mainnet notice, USDC, Arc Mainnet, and the full selected receiving address.
2. Choose **Continue to buy USDC** to inspect the embedded widget. Inspect whatever eligibility and payment methods the provider displays. Stop before identity verification or payment.
3. If the iframe is blocked or a nested provider rejects localhost, close it before proceeding. Open a fresh confirmation and choose **Prepare a new window**, then click **Open secure window** when offered. The server throttles repeat sessions, so wait a minute if needed. Close the popup after inspection.
4. Reopen **Transfer crypto** and check that its QR still displays the selected wallet. Confirm Withdraw is unavailable.

The iframe session uses `localhost` as `referrerDomain`. The official popup uses a fresh session without that iframe-specific field. Provider authorization for localhost embedding and provider availability by region still require inspection. Termul does not use a public tunnel or spoof the production origin.

### If session creation fails

Restart the local server with the HTTPS command above and make one attempt from **Deposit → Buy with fiat**. If Termul returns 503, copy only the `onramp_session_failed` line from the WSL terminal. For example, a first provider response of HTTP 429 produces a record like this.

```text
onramp_session_failed {"traceId":"<generated trace>","mode":"local-mainnet","launch":"iframe","stage":"upstream_http","suppressedRetries":3,"upstreamStatus":429,"sdkCode":7001,"elapsedMs":1400}
```

- `upstream_http` gives the real provider status. `suppressedRetries` counts SDK retries that reused the first outcome inside Termul. Only one provider request was sent.
- `upstream_timeout`, `upstream_network`, or `request_aborted` identify a transport failure. `transportCode` appears for recognized system errors. An HTTP status is present only if response headers arrived.
- `sdk_response_parsing` means Circle returned 2xx and SDK could not parse or normalize the session. `termul_response_validation` means Termul rejected a parsed session and identifies the check in `validation`.

SDK 1.0.11 copies the provider's opaque `sessionId` only when it is a string. Termul preserves a non-blank string as supplied and omits the field when the SDK omits it. For a missing `expiresAt`, Termul sets a launch deadline 30 minutes from the start of minting, based on the [documented Onramp session lifetime](https://docs.arc.io/app-kit/onramp). A supplied invalid or expired timestamp still fails validation. For Termul validation failures, `responseShape` contains only presence, type, and length for the normalized ID and expiry fields.

The previous diagnostic established HTTP 201, the matching destination, and the production widget origin. Its request parameters were not recorded here. The application sends a server-derived user identifier, the authorized wallet, `destinationChain: Arc`, and a generated trace ID. The iframe sends `referrerDomain: localhost`; the popup omits it. The SDK puts the USDC/Arc display filter on the launch URL. If the first response is a provider HTTP error, use the trace and compare the non-sensitive request shape with the successful diagnostic. Share no credentials, session tokens, headers, cookies, full widget URLs, or provider bodies.

## Environment settings

| Setting | Local mock | Local sandbox | Local Mainnet inspection | Future approved production |
|---|---|---|---|---|
| `TERMUL_ONRAMP_ENABLED` | `enabled` | `enabled` | `enabled` | `enabled` after release approval |
| `TERMUL_ONRAMP_MODE` | `mock` | `sandbox` | `local-mainnet` | `production` |
| `ONRAMP_API_KEY` | Unset | Entitled Circle testnet key | Optional override of the existing `CIRCLE_API_KEY` | Entitled Circle live key |
| `ONRAMP_BASE_URL` | Unset | `https://api-test.circle.com` | `https://api.circle.com` | `https://api.circle.com` |
| `ONRAMP_WIDGET_BASE_URL` | Unset | `https://onramp-sandbox.arc.io` | `https://onramp.arc.io` | `https://onramp.arc.io` |
| `ONRAMP_REFERRER_DOMAIN` | Derived from localhost | `localhost` | `localhost` | `termul.xyz` |
| `TERMUL_LOCAL_TLS_CERT_FILE`, `TERMUL_LOCAL_TLS_KEY_FILE` | Unset | Unset | Absolute WSL paths outside the project | Unset |

The launcher sets `TERMUL_LOCAL_HTTPS` for its child processes from `--https`. For local Mainnet only, the sidecar uses its existing `CIRCLE_API_KEY` when `ONRAMP_API_KEY` is unset or empty. A supplied override must be a valid Mainnet key. Configure keys only in the server environment, using the full Circle Console credential. The hosted endpoint also uses the existing `TERMUL_CIRCLE_SUPABASE_URL`, `TERMUL_CIRCLE_SUPABASE_SERVICE_ROLE_KEY`, and, for Circle account sessions, `TERMUL_CIRCLE_APP_ID` and `TERMUL_CIRCLE_SESSION_KEY`. Local settings can be supplied to the existing launcher or through its existing sidecar environment. No Onramp settings belong in `VITE_` variables. A missing or mismatched configuration leaves the feature unavailable.

## Release checks

- Keep hosted activation subject to operator approval. Confirm its explicitly configured Onramp key and `termul.xyz` embedding authorization. Validate the installed SDK's Arc destination selector and USDC-on-Arc pair with Circle. The SDK describes the pair filter as a display restriction. Obtain provider-side assurance for the supported production asset and network before enabling real purchases.
- Verify sandbox separately with an authorized testnet key and existing wallet. Sandbox reports testnet settlement only and cannot credit or refresh the Arc Mainnet balance. Confirm actual sandbox catalog and embedding compatibility before relying on it.
- Verify embedded payments and identity verification, regional availability, and the user-initiated popup fallback under the actual HTTPS host and its frame policy. No country or payment method is assumed.
- The SDK settlement notification is best effort. Termul refreshes its verified balance on a matching notification and leaves invoice activity scoped to verified invoices. Use the provider's flow to check a pending payment before opening another purchase.

See [Arc Onramp developer documentation](https://docs.arc.io/app-kit/onramp), the [standalone package](https://www.npmjs.com/package/%40circle-fin/onramp-kit), and [Arc Onramp terms](https://www.arc.io/legal/onramp).
