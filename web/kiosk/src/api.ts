const DEFAULT_BRIDGE_TIMEOUT_MS = 30_000;

export async function bridgeApi<T>(url: string, options: RequestInit = {}): Promise<T> {
  const { signal: userSignal, ...rest } = options;
  const timeoutSignal = AbortSignal.timeout(DEFAULT_BRIDGE_TIMEOUT_MS);
  const signal =
    userSignal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([userSignal, timeoutSignal])
      : userSignal || timeoutSignal;

  const res = await fetch(url, {
    ...rest,
    signal,
    headers: {
      'Content-Type': 'application/json',
      ...(rest.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}
