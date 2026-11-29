import { READ_CACHE } from './api.js';

export function precomputedKey(request, energySaving = false) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (energySaving && ['/api/mods', '/api/resources'].includes(path)) {
    url.searchParams.delete('query');
    url.searchParams.delete('tag');
  }
  url.searchParams.sort();
  const query = url.searchParams.toString();
  return path + (query ? '?' + query : '');
}

/** Serve an exact precomputed query; unavailable cache assets retain the snapshot fallback. */
export async function servePrecomputed(request, index, fetchAsset = fetch) {
  if (!['GET', 'HEAD'].includes(request.method)) return null;
  try {
    const file = index?.responses?.[precomputedKey(request, index.energySaving)];
    if (typeof file !== 'string' || !file.startsWith('/_market-cache/')) return null;
    const cookie = request.headers.get('cookie');
    const response = await fetchAsset(new URL(file, request.url), {
      method: request.method, redirect: 'manual',
      headers: { 'accept-encoding': 'identity', ...(cookie ? { cookie } : {}) },
      ...(request.signal ? { signal: request.signal } : {}),
    });
    if (response.status !== 200) return null;
    // Fetch may decompress the asset; its encoded Content-Length/Encoding must not be forwarded.
    return new Response(request.method === 'HEAD' ? null : response.body, { headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': file.includes('/no-store/') ? 'no-store' : READ_CACHE,
      'x-content-type-options': 'nosniff',
      'x-market-cache': 'function-precomputed',
    } });
  } catch { return null; }
}
