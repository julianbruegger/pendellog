const UA = 'commuter-tracker/0.1 (personal commute statistics)';

/**
 * GET a JSON document. Throws an Error with a short, readable message on HTTP errors.
 * `redact` hides secrets (API keys) from any message that would contain the URL.
 */
export async function fetchJson(url, { timeoutMs = 20000, headers = {}, redact = (s) => s } = {}) {
  let res;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const reason = e.name === 'TimeoutError' ? `timed out after ${timeoutMs / 1000}s` : e.cause?.code || e.message;
    throw new Error(`${new URL(url).host}: ${reason}`);
  }
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const msg =
      body?.detailedError?.message ||
      body?.error?.description ||
      body?.errorText ||
      body?.message ||
      text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    const err = new Error(redact(`${new URL(url).host} HTTP ${res.status}: ${msg}`));
    err.status = res.status;
    throw err;
  }
  if (body === null) throw new Error(redact(`${new URL(url).host}: response was not JSON`));
  return body;
}
