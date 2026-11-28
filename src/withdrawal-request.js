export const withdrawalEndpoint = import.meta.env && import.meta.env.TERMUL_LOCAL_CIRCLE
  ? '/__termul_circle/withdrawals' : '/api/termul-withdrawals';

export async function requestWithdrawal(input, headers, fetcher = fetch) {
  const response = await fetcher(withdrawalEndpoint, {
    method: 'POST', cache: 'no-store', redirect: 'error',
    credentials: headers.Authorization ? 'omit' : 'same-origin',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(input), signal: AbortSignal.timeout(40_000),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'Withdrawals are unavailable.'), { status: response.status });
  return result;
}
