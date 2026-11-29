import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { handleRequest } from '../src/api.js';
import { ENERGY_SAVING } from '../src/settings.js';

export const STATIC_API_PREFIX = '/_market-cache/';
export const STATIC_API_LIMITS = Object.freeze({ bytes: 8 * 1024 * 1024, files: 900, routes: 2048, routeBytes: 1024 * 1024 });
export const NATIVE_CACHE_LIMITS = Object.freeze({ routes: 97, bytes: 56 * 1024, configBytes: 64 * 1024 });
const LANGUAGES = ['zh-Hans', 'zh-Hant', 'en', 'ja'];
const digest = value => createHash('sha256').update(value).digest('hex');
const escapeRegex = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const condition = (key, value) => ({ type: 'query', key, ...(value === undefined ? {} : { value: `^(?:${escapeRegex(value)})$` }) });
const pathRegex = path => `^${escapeRegex(path)}/*$`;

export async function staticApiSource(snapshot, energySaving) {
  const sources = await Promise.all(['./static-api.mjs', '../src/api.js', '../src/download.js', '../src/settings.js']
    .map(async file => Buffer.from((await readFile(new URL(file, import.meta.url), 'utf8')).replace(/\r\n/g, '\n'))));
  return { snapshotHash: digest(JSON.stringify(snapshot)), generatorHash: digest(Buffer.concat([...sources, Buffer.from(process.versions.node)])), energySaving };
}

/** Native Source conditions, used by local preview and contract tests, never in the deployed edge function. */
export function matchStaticRoute(request, routes) {
  const url = new URL(request.url);
  const matches = field => {
    const value = url.searchParams.get(field.key);
    return value !== null && (field.value === undefined || new RegExp(field.value).test(value));
  };
  return routes.find(route => (!route.methods || route.methods.includes(request.method))
    && new RegExp(route.src).test(url.pathname)
    && (route.has ?? []).every(matches) && (route.missing ?? []).every(field => !matches(field)));
}

async function publishCache(root, stage, manifest) {
  const target = join(root, 'public', STATIC_API_PREFIX.slice(1, -1));
  const manifestFile = join(root, 'generated', 'static-api.json');
  const previous = join(stage, 'previous');
  let backedUp = false;
  let installed = false;
  try {
    try { await rename(target, previous); backedUp = true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await rename(join(stage, 'files'), target);
    installed = true;
    // Keep the previous manifest until the complete replacement cache is ready.
    const next = join(stage, 'static-api.json');
    await writeFile(next, JSON.stringify(manifest, null, 2) + '\n');
    await rename(next, manifestFile);
  } catch (error) {
    if (installed) await rm(target, { recursive: true, force: true });
    if (backedUp) await rename(previous, target);
    throw error;
  }
}

/** Generate exact responses from the same API implementation as the fallback. */
export async function prepareStaticApi(root, snapshot, { energySaving = ENERGY_SAVING, limits: overrides = {} } = {}) {
  root = resolve(root);
  if (typeof energySaving !== 'boolean') throw new Error('energySaving must be boolean');
  const limits = { ...STATIC_API_LIMITS, ...overrides };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0 || value > STATIC_API_LIMITS[key]) throw new Error(`Invalid static API ${key} budget`);
  }
  const stage = join(root, '.tmp', `static-api-${randomUUID()}`);
  for (const policy of ['cached', 'no-store']) await mkdir(join(stage, 'files', policy), { recursive: true });
  await mkdir(join(root, 'public'), { recursive: true });
  await mkdir(join(root, 'generated'), { recursive: true });
  const files = {};
  const routes = [];
  const counts = new Set();
  const priorityStickerBatches = new Set();
  const stats = { listVariants: 0, taggedLists: 0, detailVariants: 0, stickerBatches: 0,
    fixedApis: 0, skipped: 0, bytes: 0, files: 0, routes: 0, routeBytes: 0 };
  const source = await staticApiSource(snapshot, energySaving);
  async function emit(path, params, { missing = [], group, tagged = false } = {}) {
    const url = new URL(path, 'https://static.invalid');
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = handleRequest(new Request(url), snapshot, { energySaving });
    const text = await response.text();
    if (response.status !== 200) throw new Error(`Cannot precompute ${path}: HTTP ${response.status}`);
    const data = JSON.parse(text);
    const headers = { ...Object.fromEntries(response.headers), 'x-market-cache': 'static' };
    const sha256 = digest(text);
    const policy = response.headers.get('cache-control') === 'no-store' ? 'no-store' : 'cached';
    const target = `${STATIC_API_PREFIX}${policy}/${sha256}.json`;
    const metadata = { sha256, sizeBytes: Buffer.byteLength(text), kind: 'api-cache',
      ...(group === 'listVariants' ? { listTotal: data.total } : {}) };
    const has = Object.entries(params).map(([key, value]) => condition(key, value));
    const route = { src: pathRegex(path), methods: ['GET', 'HEAD'],
      ...(has.length ? { has } : {}), ...(missing.length ? { missing: missing.map(key => condition(key)) } : {}),
      dest: target, 'server-name': 'file', headers };
    const routeBytes = Buffer.byteLength(JSON.stringify(route)) + 1;
    const fresh = !files[target];
    if (routes.length >= limits.routes || stats.routeBytes + routeBytes > limits.routeBytes - 16 * 1024
      || (fresh && (stats.bytes + metadata.sizeBytes > limits.bytes || stats.files >= limits.files))) {
      stats.skipped++;
      return { data, cached: false };
    }
    if (fresh) {
      await writeFile(join(stage, 'files', target.slice(STATIC_API_PREFIX.length)), text);
      files[target] = metadata;
      stats.bytes += metadata.sizeBytes;
      stats.files++;
    }
    routes.push(route);
    stats.routeBytes += routeBytes;
    if (group) stats[group]++;
    if (tagged) stats.taggedLists++;
    return { data, cached: true };
  }
  async function list(category, language, { tag = '', type = '', rating = '', sort = 'updated', pageSize = 24, bare = false } = {}) {
    const params = bare ? {} : { lang: language, sort, pageSize: String(pageSize), page: '1',
      ...(tag ? { tag } : {}), ...(type ? { type } : {}), ...(rating ? { rating } : {}) };
    // Do not silently ignore real filters that were not part of this precomputed response.
    const guard = ['origin', ...(category === 'resources' ? ['hosted'] : [])];
    if (!energySaving) { guard.push('query'); if (!tag) guard.push('tag'); }
    if (category === 'resources') { if (!type) guard.push('type'); if (!rating) guard.push('rating'); }
    if (bare) guard.push('lang', 'sort', 'page', 'pageSize');
    let pages = 1;
    for (let page = 1; page <= pages; page++) {
      if (!bare) params.page = String(page);
      const { data, cached } = await emit(`/api/${category}`, params, { missing: guard, group: 'listVariants', tagged: !!tag });
      pages = bare ? 1 : Math.max(1, Math.ceil(data.total / pageSize));
      if (category === 'mods' && cached && data.items.length) {
        const batch = data.items.map(item => item.id).join(',');
        counts.add(batch);
        if (!tag) priorityStickerBatches.add(batch);
      }
    }
  }
  try {
    for (const path of ['/api/health', '/api/resource-types', '/api/stickers', '/api/sync-report']) {
      await emit(path, {}, { group: 'fixedApis' });
    }
    // Fixed health response for '/', without creating a website.
    const health = routes.find(route => route.src === pathRegex('/api/health'));
    if (health) {
      const alias = { ...health, src: '^/$' };
      const bytes = Buffer.byteLength(JSON.stringify(alias)) + 1;
      if (routes.length < limits.routes && stats.routeBytes + bytes <= limits.routeBytes - 16 * 1024) {
        routes.push(alias); stats.routeBytes += bytes; stats.fixedApis++;
      } else stats.skipped++;
    }
    for (const category of ['mods', 'resources']) {
      const catalogs = category === 'mods' ? snapshot.languages : snapshot.resources?.languages;
      for (const language of LANGUAGES) {
        const catalog = catalogs?.[language] ?? catalogs?.['zh-Hans'] ?? { items: [], details: {} };
        for (const item of catalog.items) {
          await emit(`/api/${category}/${encodeURIComponent(item.id)}`, { lang: language }, { group: 'detailVariants' });
        }
      }
      const canonical = catalogs?.['zh-Hans'] ?? { items: [], details: {} };
      for (const item of canonical.items) {
        const base = `/api/${category}/${encodeURIComponent(item.id)}`;
        await emit(base, {}, { missing: ['lang'], group: 'detailVariants' });
      }
    }
    for (const language of LANGUAGES) {
      for (const sort of ['updated', 'downloads', 'name']) await list('mods', language, { sort });
      await list('mods', language, { sort: 'name', pageSize: 60 });
      const types = [...new Set((snapshot.resourceTypes ?? snapshot.resources?.languages?.['zh-Hans']?.types ?? [])
        .filter(item => item.enabled !== false).map(item => item.type))];
      for (const type of ['', ...types]) for (const rating of ['', 'general', 'teen', 'mature']) {
        for (const sort of ['updated', 'downloads', 'name', 'size']) await list('resources', language, { type, rating, sort });
      }
    }
    await list('mods', 'zh-Hans', { bare: true });
    await list('resources', 'zh-Hans', { bare: true });
    if (!energySaving) {
      for (const category of ['mods', 'resources']) for (const language of LANGUAGES) {
        const catalogs = category === 'mods' ? snapshot.languages : snapshot.resources?.languages;
        const catalog = catalogs?.[language] ?? catalogs?.['zh-Hans'] ?? { items: [] };
        const tags = [...new Set(catalog.items.flatMap(item => item.tags ?? []))].sort();
        const types = category === 'resources' ? ['', ...new Set(catalog.items.map(item => item.type).filter(Boolean))] : [''];
        for (const tag of tags) for (const type of types) for (const rating of category === 'resources' ? ['', 'general', 'teen', 'mature'] : ['']) {
          for (const sort of category === 'resources' ? ['updated', 'downloads', 'name', 'size'] : ['updated', 'downloads', 'name']) {
            await list(category, language, { tag, type, rating, sort });
          }
        }
      }
    }
    for (const modIds of [...counts].sort()) await emit('/api/mod-stickers', { modIds }, { group: 'stickerBatches' });
    await emit('/api/mod-stickers', {}, { missing: ['modIds'], group: 'stickerBatches' });
    stats.routes = routes.length;
    const manifest = { schemaVersion: 1, ...source, limits, stats,
      files: Object.fromEntries(Object.entries(files).sort()), routes, priorityStickerBatches: [...priorityStickerBatches].sort() };
    manifest.nativeRoutes = selectNativeCacheRoutes(manifest);
    stats.nativeRoutes = manifest.nativeRoutes.length;
    stats.nativeRouteBytes = Buffer.byteLength(JSON.stringify(manifest.nativeRoutes.map(({ headers, ...route }) => route)));
    await publishCache(root, stage, manifest);
    return manifest;
  } finally {
    if (!stage.startsWith(join(root, '.tmp') + sep)) throw new Error('Unsafe static API cleanup path');
    await rm(stage, { recursive: true, force: true });
  }
}

// Combine only rules whose response and every other condition are identical.
// Each merge preserves the complete set of accepted query combinations.
function compactRoutes(input) {
  let routes = input;
  let previous;
  do {
    previous = routes.length;
    for (const key of ['lang', 'sort', 'pageSize', 'page', 'type', 'rating', 'tag', 'modIds']) {
      const groups = new Map();
      for (const route of routes) {
        const index = route.has?.findIndex(field => field.key === key) ?? -1;
        const value = route.has?.[index]?.value;
        const signature = index < 0 || !value?.startsWith('^(?:') || !value.endsWith(')$') ? Symbol()
          : JSON.stringify({ ...route, has: route.has.map((field, i) => i === index ? { ...field, value: '*' } : field) });
        if (!groups.has(signature)) groups.set(signature, []);
        groups.get(signature).push(route);
      }
      routes = [...groups.values()].map(group => {
        const route = group[0];
        if (group.length === 1) return route;
        const alternatives = [...new Set(group.map(item => item.has.find(field => field.key === key).value.slice(4, -2)))];
        return { ...route, has: route.has.map(field => field.key === key ? { ...field, value: `^(?:${alternatives.join('|')})$` } : field) };
      });
    }
  } while (routes.length < previous);
  return routes;
}

export function selectNativeCacheRoutes(manifest) {
  const rank = route => {
    const list = ['^/api/mods/*$', '^/api/resources/*$'].includes(route.src);
    if (list) return route.has?.some(field => field.key === 'tag') ? 3 : 1;
    if (route.src === '^/api/mod-stickers/*$') {
      const pattern = route.has?.find(field => field.key === 'modIds')?.value;
      return pattern && (manifest.priorityStickerBatches ?? []).some(batch => new RegExp(pattern).test(batch)) ? 2 : 5;
    }
    return /^\^\/api\/(mods|resources)\//.test(route.src) ? 4 : 0;
  };
  const language = route => {
    const value = route.has?.find(field => field.key === 'lang')?.value;
    return !value || value.includes('zh-Hans') ? 0 : 1;
  };
  const routes = compactRoutes(manifest.routes).sort((a, b) => rank(a) - rank(b) || language(a) - language(b)
    || (rank(a) === 3 ? (manifest.files[b.dest].listTotal ?? 0) - (manifest.files[a.dest].listTotal ?? 0) : 0));
  const selected = [];
  let bytes = 2;
  for (const route of routes) {
    const { headers, ...native } = route;
    const size = Buffer.byteLength(JSON.stringify(native)) + 1;
    if (selected.length >= NATIVE_CACHE_LIMITS.routes || bytes + size > NATIVE_CACHE_LIMITS.bytes) continue;
    selected.push(route); bytes += size;
  }
  return selected;
}

export function edgeRoutes(manifest, config = {}) {
  const routes = (manifest.nativeRoutes ?? selectNativeCacheRoutes(manifest)).map(({ headers, ...route }) => route);
  return { version: 3, routes: [{ handle: 'filesystem' }, ...routes,
    { src: '^/api/(.*)$', 'server-name': 'edge' }, { src: '^/$', 'server-name': 'edge' }],
  conf: { headers: config.headers ?? [], redirects: [], caches: [],
    ...Object.fromEntries(['buildCommand', 'installCommand', 'outputDirectory', 'nodeVersion']
      .filter(key => config[key] !== undefined).map(key => [key, config[key]])) } };
}

export async function writeEdgeRoutes(root, manifest) {
  let config = {};
  try { config = JSON.parse(await readFile(join(root, 'edgeone.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const output = edgeRoutes(manifest, config);
  const text = JSON.stringify(output) + '\n';
  if (Buffer.byteLength(JSON.stringify(output)) > NATIVE_CACHE_LIMITS.configBytes) throw new Error('Native route configuration exceeds its budget');
  await mkdir(join(root, '.edgeone'), { recursive: true });
  await writeFile(join(root, '.edgeone', 'routes.json'), text);
  return output;
}
