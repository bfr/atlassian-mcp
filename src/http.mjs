// The only place that talks HTTP to Atlassian. Handles auth, timeouts, retries and readable errors.
// Security: requests can only go to the configured base URL, redirects are refused (so the
// Authorization header is never sent elsewhere), and the token never appears in errors.

/** An error whose message is safe to show to the user / model. */
export class AtlassianError extends Error {
  constructor(message, { status } = {}) {
    super(message);
    this.name = 'AtlassianError';
    this.status = status;
  }
}

const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_RETRY_WAIT_MS = 30000;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Short, plain-language description of a failed response. */
export function describeError(status, bodyText, service, authHint) {
  let detail = '';
  try {
    const j = JSON.parse(bodyText);
    const parts = [
      ...(Array.isArray(j.errorMessages) ? j.errorMessages : []),
      ...(j.errors && typeof j.errors === 'object' && !Array.isArray(j.errors)
        ? Object.entries(j.errors).map(([k, v]) => `${k}: ${v}`) : []),
      ...(Array.isArray(j.errors) ? j.errors.map((e) => e?.title || e?.detail || e?.message).filter(Boolean) : []),
      j.message,
    ].filter((p) => typeof p === 'string' && p.trim());
    detail = parts.join('; ');
  } catch {
    // Not JSON (e.g. an HTML error page): don't echo it.
  }
  detail = detail.replace(/\s+/g, ' ').slice(0, 400);
  const hint = {
    400: 'the request was not accepted',
    401: authHint || 'Atlassian rejected the credentials - check ATLASSIAN_EMAIL and ATLASSIAN_TOKEN (tokens expire)',
    403: 'no permission - your Atlassian account cannot access this',
    404: 'not found, or your account cannot see it',
    409: 'conflict - it was changed by someone else; fetch it again and retry',
    429: 'Atlassian rate limit reached - try again in a minute',
  }[status] || (status >= 500 ? `${service} had a server error - try again later` : 'request failed');
  return `${service} error ${status}: ${hint}${detail ? ` (${detail})` : ''}`;
}

function retryDelayMs(res, attempt) {
  const header = res?.headers?.get?.('retry-after');
  const seconds = header != null ? Number(header) : NaN;
  const ms = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 500 * 2 ** attempt;
  return Math.min(ms, MAX_RETRY_WAIT_MS);
}

/**
 * Create a JSON client for one Atlassian product.
 * @param {object} o
 * @param {string} o.baseUrl e.g. https://x.atlassian.net or https://x.atlassian.net/wiki
 * @param {string} o.service "Jira" or "Confluence", used in error messages
 */
export function createClient({ baseUrl, email, token, service, authHint, timeoutMs = 30000, maxRetries = 3, fetchImpl = globalThis.fetch, sleep = defaultSleep }) {
  const base = new URL(baseUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  const authHeader = 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64');

  function buildUrl(path, query) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
      throw new Error(`Internal error: bad API path ${path}`);
    }
    const url = new URL(base.origin + basePath + path);
    // Defence in depth: never let a path escape the configured site (e.g. via "/../").
    if (url.origin !== base.origin || !url.pathname.startsWith(basePath + '/')) {
      throw new Error('Internal error: API path escapes the configured site');
    }
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    return url;
  }

  /**
   * @param {'GET'|'POST'|'PUT'|'DELETE'} method
   * @param {string} path path below the base URL, starting with "/"
   * @param {{query?: object, body?: any, idempotent?: boolean}} [opts]
   *   idempotent: retry on 5xx/network errors too (default: true for GET). 429 is always retried.
   */
  async function request(method, path, { query, body, idempotent = method === 'GET' } = {}) {
    const url = buildUrl(path, query);
    const headers = { Authorization: authHeader, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        if (idempotent && attempt < maxRetries) { await sleep(retryDelayMs(null, attempt)); continue; }
        if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
          throw new AtlassianError(`${service} did not answer within ${Math.round(timeoutMs / 1000)} s`);
        }
        const code = e?.cause?.code || e?.code;
        throw new AtlassianError(`Could not reach ${service} at ${base.host}${code ? ` (${code})` : ''}`);
      }

      const retryable = res.status === 429 || (idempotent && res.status >= 500);
      if (retryable && attempt < maxRetries) {
        await res.body?.cancel?.().catch(() => {});
        await sleep(retryDelayMs(res, attempt));
        continue;
      }

      const declared = Number(res.headers?.get?.('content-length'));
      if (declared > MAX_RESPONSE_BYTES) {
        await res.body?.cancel?.().catch(() => {});
        throw new AtlassianError(`${service} response is too large - ask for fewer results`);
      }
      const text = await res.text();
      if (text.length > MAX_RESPONSE_BYTES) throw new AtlassianError(`${service} response is too large - ask for fewer results`);

      if (!res.ok) throw new AtlassianError(describeError(res.status, text, service, authHint), { status: res.status });
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new AtlassianError(`${service} returned something that is not JSON - is the site URL correct?`);
      }
    }
  }

  return {
    get: (path, query) => request('GET', path, { query }),
    post: (path, body, opts = {}) => request('POST', path, { body, ...opts }),
    put: (path, body, opts = {}) => request('PUT', path, { body, ...opts }),
    request,
    buildUrl,
  };
}
