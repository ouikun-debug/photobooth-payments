export async function adminApi<T>(url: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}

export async function uploadBrandAsset(dataUrl: string, kind: string): Promise<string> {
  const res = await adminApi<{ url: string }>('/api/admin/assets', {
    method: 'POST',
    body: JSON.stringify({ dataUrl, kind }),
  });
  return res.url;
}
