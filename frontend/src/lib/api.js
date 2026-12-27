const jsonHeaders = { 'Content-Type': 'application/json' };
let csrfToken = null;

export function isConnectionError(error) {
  return error?.code === 'LOCAL_CONNECTION_UNAVAILABLE';
}

async function localFetch(path, options) {
  try {
    const response = await fetch(path, options);
    const contentType = response.headers.get('content-type') || '';
    // Vite can return an empty 500 when the local API is down.
    if (!contentType.includes('application/json') && [500, 502, 503, 504].includes(response.status)) {
      throw new TypeError('Local API unavailable');
    }
    return response;
  } catch (error) {
    if (!(error instanceof TypeError) || options?.signal?.aborted) throw error;
    throw Object.assign(new Error('The local server could not be reached.'), { code: 'LOCAL_CONNECTION_UNAVAILABLE', cause: error });
  }
}

export async function bootstrapSession(signal) {
  const payload = await api('/api/session', { signal });
  csrfToken = payload.csrfToken;
  return payload;
}

export async function api(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !csrfToken) await bootstrapSession();
  const headers = { ...(options.body ? jsonHeaders : {}), ...(options.headers || {}) };
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) headers['x-localgit-csrf'] = csrfToken;
  const response = await localFetch(path, { cache: 'no-store', ...options, headers });
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) {
    if (response.status === 403 && payload?.error === 'CSRF_TOKEN_REQUIRED') csrfToken = null;
    const error = new Error(payload?.message || (response.status === 429 ? 'Local rate limit reached. Refresh will resume shortly.' : `Request failed (${response.status})`));
    error.status = response.status;
    error.payload = payload;
    error.retryAfter = Number(response.headers.get('Retry-After')) || 0;
    throw error;
  }
  return payload;
}

export const get = (path, options) => api(path, options);
export const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
export const del = (path) => api(path, { method: 'DELETE' });
