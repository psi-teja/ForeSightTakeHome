// Thin fetch wrapper. Errors carry the server's validation details so the
// UI can show every problem at once.

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error === 'validation_failed' ? 'Please fix the following' : body?.error ?? `Request failed (${status})`);
    this.status = status;
    this.details = body?.details ?? [];
  }
}

async function request(method, path, body) {
  const headers = { 'x-actor': 'admin:demo' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, body = {}) => request('POST', path, body),
  patch: (path, body) => request('PATCH', path, body),
  del: (path) => request('DELETE', path),
};
