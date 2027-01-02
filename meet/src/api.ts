export async function api<T = any>(path: string, body?: unknown, headers: Record<string, string> = {}, method?: string): Promise<T> {
  const res = await fetch(path, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.message || `Xato (${res.status})`), { fromServer: true });
  return data as T;
}
