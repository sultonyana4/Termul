export const onrampEndpoint = import.meta.env && import.meta.env.TERMUL_LOCAL_CIRCLE
  ? '/__termul_circle/onramp'
  : '/api/onramp/sessions';

export async function requestOnrampSession(wallet, launch, authHeader, value, signal, fetcher = fetch) {
  const result = await fetcher(onrampEndpoint, {
    method: 'POST', credentials: authHeader === 'Authorization' ? 'omit' : 'same-origin',
    redirect: 'error', cache: 'no-store', signal,
    headers: { 'Content-Type': 'application/json', [authHeader]: value },
    body: JSON.stringify({ walletAddress: wallet.address, chainId: wallet.chainId, launch }),
  });
  if (!result.ok) throw Object.assign(new Error('The onramp session request failed.'), { status: result.status });
  return result.json();
}
