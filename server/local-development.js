import { createPrivateKey, X509Certificate } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

export const LOCAL_HTTP_ORIGIN = 'http://localhost:5173';
export const LOCAL_HTTPS_ORIGIN = 'https://localhost:5173';

export function localDevelopmentOrigin(env) {
  return env.TERMUL_LOCAL_HTTPS === 'enabled' ? LOCAL_HTTPS_ORIGIN : LOCAL_HTTP_ORIGIN;
}

export function loopback(address) {
  return ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(address);
}

export function allowedLocalProxyRequest(request, origin) {
  return loopback(request.socket.remoteAddress)
    && request.headers.host === new URL(origin).host
    && Boolean(request.socket.encrypted) === (origin === LOCAL_HTTPS_ORIGIN)
    && (request.headers.origin === undefined ? request.method !== 'POST' : request.headers.origin === origin);
}

export function readLocalTls(env, root) {
  const workspace = realpathSync(root);
  function readOutsideWorkspace(file) {
    if (!file || !isAbsolute(file)) throw new Error();
    const actual = realpathSync(file);
    const fromWorkspace = relative(workspace, actual);
    if (fromWorkspace !== '..' && !fromWorkspace.startsWith('..' + sep) && !isAbsolute(fromWorkspace)) throw new Error();
    if (!statSync(actual).isFile()) throw new Error();
    return readFileSync(actual);
  }
  try {
    const cert = readOutsideWorkspace(env.TERMUL_LOCAL_TLS_CERT_FILE);
    const key = readOutsideWorkspace(env.TERMUL_LOCAL_TLS_KEY_FILE);
    const leaf = new X509Certificate(cert);
    const now = Date.now();
    if (leaf.ca || !leaf.checkHost('localhost', { subject: 'never', wildcards: false })
        || !(Date.parse(leaf.validFrom) <= now && now < Date.parse(leaf.validTo))
        || !leaf.checkPrivateKey(createPrivateKey(key))) throw new Error();
    return { cert, key };
  } catch {
    throw new Error('Local HTTPS requires a valid localhost certificate and matching key outside the repository. Set TERMUL_LOCAL_TLS_CERT_FILE and TERMUL_LOCAL_TLS_KEY_FILE.');
  }
}
