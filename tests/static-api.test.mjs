import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, cp, writeFile, readFile, rm, readdir, stat, utimes, rename, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ENERGY_SAVING } from '../src/settings.js';
import { handleRequest } from '../src/api.js';
import { prepareStaticApi, matchStaticRoute, edgeRoutes, NATIVE_CACHE_LIMITS, STATIC_API_PREFIX } from '../scripts/static-api.mjs';
import { buildProject, validateBuild } from '../scripts/build.mjs';
import { createDevServer } from '../scripts/dev.mjs';
import { precomputedKey } from '../src/precomputed.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const normal = { energySaving: false };
const request = (path, method = 'GET') => new Request('https://mirror.invalid' + path, { method });
const canonical = (category, params = {}) => `/api/${category}?` + new URLSearchParams({ lang: 'zh-Hans', sort: 'updated', page: '1', pageSize: '24', ...params });
const cacheNames = async root => (await readdir(join(root, 'public', '_market-cache'), { recursive: true }))
  .filter(name => name.endsWith('.json')).map(name => name.replaceAll('\\', '/')).sort();

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'forge-static-api-'));
  t.after(async () => {
    assert.ok(root.startsWith(join(tmpdir(), 'forge-static-api-')));
    await rm(root, { recursive: true, force: true });
  });
  await cp(new URL('../src/', import.meta.url), join(root, 'src'), { recursive: true });
  await cp(new URL('../edgeone.json', import.meta.url), join(root, 'edgeone.json'));
  await mkdir(join(root, 'public', 'packages'), { recursive: true });
  await mkdir(join(root, 'public', 'manifests'), { recursive: true });
  await mkdir(join(root, 'generated'), { recursive: true });
  const zip = Buffer.from('PK\x03\x04shared-static-fixture');
  const sha256 = hash(zip);
  const downloadUrl = '/packages/shared.zip';
  const manifestUrl = `/manifests/${sha256}.json`;
  const manifest = Buffer.from(JSON.stringify({ sha256, packageSize: zip.length, fileCount: 0, files: [] }));
  await writeFile(join(root, 'public', downloadUrl), zip);
  await writeFile(join(root, 'public', manifestUrl), manifest);
  const version = { version: '1.0.0', sha256, sizeBytes: zip.length, downloadUrl };
  const mods = Array.from({ length: 27 }, (_, i) => ({ id: `Mod${String(i).padStart(2, '0')}`, author: 'Author',
    summary: `needle-${i}`, tags: [i % 2 ? 'odd' : 'even', ...(i === 0 ? ['rare'] : [])],
    origin: i % 2 ? 'community' : 'official', latestVersion: '1.0.0', ...version,
    downloads: i, updatedAt: `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00Z` }));
  const resources = [
    { id: 'CardGeneral', type: 'card_skin', contentRating: 'general', hosted: true, tags: ['skin'] },
    { id: 'CardTeen', type: 'card_skin', contentRating: 'suggestive', hosted: true, tags: ['skin'] },
    { id: 'AudioMature', type: 'audio_skin', contentRating: 'mature', hosted: false, tags: ['sound'] },
  ].map((item, i) => ({ author: 'Resource author', origin: 'community', latestVersion: '1.0.0', ...version,
    summary: 'resource', downloads: 10 + i, updatedAt: '2026-11-30T00:00:00Z', ...item }));
  const types = [{ type: 'card_skin', enabled: true }, { type: 'audio_skin', enabled: true }];
  const catalog = (items, language, resource = false) => {
    const translated = items.map(item => ({ ...item, name: `${language}-${item.id}` }));
    return { items: translated, ...(resource ? { types } : {}),
      details: Object.fromEntries(translated.map(item => [item.id, { ...item, versions: [{ ...version, ...(resource ? { manifestUrl } : {}) }] }])) };
  };
  const snapshot = { schemaVersion: 1, upstream: 'https://upstream.invalid', generatedAt: '2026-11-30T02:00:00Z',
    languages: Object.fromEntries(['zh-Hans', 'zh-Hant', 'en', 'ja'].map(l => [l, catalog(mods, l)])),
    resources: { languages: Object.fromEntries(['zh-Hans', 'zh-Hant', 'en', 'ja'].map(l => [l, catalog(resources, l, true)])) }, resourceTypes: types,
    stickerCatalog: { generatedAt: '2026-11-30T01:00:00Z', items: [], groups: [], total: 0 },
    modStickers: { generatedAt: '2026-11-30T01:00:00Z', items: mods.map((item, i) => ({ modId: item.id, reactionTotal: i, stickers: [] })) },
    files: { [downloadUrl]: { sha256, sizeBytes: zip.length, kind: 'package' },
      [manifestUrl]: { sha256: hash(manifest), sizeBytes: manifest.length, kind: 'manifest' } },
  };
  const save = () => writeFile(join(root, 'generated', 'snapshot.js'), `export default ${JSON.stringify(snapshot)};\n`);
  await save();
  return { root, snapshot, save };
}

function routeRequest(route) {
  const unescape = value => value.replace(/\\([.*+?^${}()|[\]\\])/g, '$1');
  const pathname = route.src === '^/$' ? '/' : unescape(route.src.slice(1, -3));
  const url = new URL(pathname, 'https://mirror.invalid');
  for (const field of route.has ?? []) url.searchParams.set(field.key, unescape(field.value.slice(4, -2)));
  return new Request(url);
}

test('all generated responses and native conditions agree with the fallback API, including languages, pagination and ratings', async t => {
  const f = await fixture(t);
  const cache = await prepareStaticApi(f.root, f.snapshot, normal);
  assert.equal(typeof ENERGY_SAVING, 'boolean');
  assert.equal((await handleRequest(request('/api/health'), f.snapshot).json()).energySaving, ENERGY_SAVING);
  assert.equal(cache.energySaving, false);
  assert.ok(cache.stats.taggedLists > 0);
  for (const route of cache.routes) {
    const req = routeRequest(route);
    const url = new URL(req.url);
    const apiRequest = url.pathname === '/' ? request('/api/health') : req;
    const expected = handleRequest(apiRequest, f.snapshot, normal);
    const matched = matchStaticRoute(req, cache.routes);
    assert.ok(matched, req.url);
    assert.equal(matched.dest, route.dest, req.url);
    assert.equal(route['server-name'], 'file');
    assert.equal(await readFile(join(f.root, 'public', route.dest), 'utf8'), await expected.text(), req.url);
    assert.equal(cache.responses[precomputedKey(req)], route.dest, 'the function lookup serves the same exact response');
  }
  const ja = canonical('mods', { lang: 'ja', sort: 'name', tag: 'odd' });
  const reordered = '/api/mods?tag=odd&pageSize=24&page=1&sort=name&lang=ja';
  assert.equal(matchStaticRoute(request(ja), cache.routes).dest, matchStaticRoute(request(reordered), cache.routes).dest);
  for (const path of [canonical('mods', { query: 'needle-26' }), canonical('mods', { tag: 'unknown' }),
    canonical('mods', { origin: 'official' }), canonical('resources', { hosted: 'false' }),
    canonical('mods', { pageSize: '7' }), '/api/not-found']) assert.equal(matchStaticRoute(request(path), cache.routes), undefined, path);
  assert.equal(matchStaticRoute(request(canonical('mods'), 'POST'), cache.routes), undefined);
  const built = await buildProject(f.root, normal);
  assert.equal(built.staticApi.files, Object.keys(cache.files).length);
  const native = JSON.parse(await readFile(join(f.root, '.edgeone/routes.json'), 'utf8'));
  const filesystem = native.routes.findIndex(route => route.handle === 'filesystem');
  assert.ok(filesystem > native.routes.findIndex(route => route.dest?.startsWith(STATIC_API_PREFIX)), 'conditional rewrites precede static file lookup');
  assert.ok(native.routes.slice(0, filesystem).every(route => route.continue && route.dest), 'conditional rewrites preserve their targets and continue to file lookup or function fallback');
  assert.ok(native.routes.findIndex(route => route.dest?.startsWith(STATIC_API_PREFIX)) < native.routes.findIndex(route => route['server-name'] === 'edge'));
  assert.equal(native.routes.filter(route => route.handle === 'filesystem').length, 1, 'the platform requires one filesystem phase');
  assert.deepEqual(native.conf.headers, JSON.parse(await readFile(join(f.root, 'edgeone.json'), 'utf8')).headers, 'the final output retains the CLI configuration envelope');
  assert.deepEqual(native.conf.redirects, []);
  assert.deepEqual(native.conf.caches, []);
  assert.ok(native.conf.headers.some(entry => entry.source === '/chunks/*' && entry.headers.some(header => header.key === 'Cache-Control' && header.value.includes('no-transform'))), 'chunk cache headers survive custom routing');
  const compact = native.routes.filter(route => route.dest?.startsWith(STATIC_API_PREFIX));
  assert.ok(compact.length < cache.routes.length);
  assert.ok(compact.every(route => !route.has?.length && !route.missing?.length), 'unsafe native query routes retain function fallback');
  assert.ok(compact.length <= NATIVE_CACHE_LIMITS.routes);
  assert.ok(Buffer.byteLength(JSON.stringify(native)) <= NATIVE_CACHE_LIMITS.configBytes);
  let covered = 0;
  for (const route of cache.routes) {
    const matched = matchStaticRoute(routeRequest(route), compact);
    if (!matched) continue; // Other precomputed variants retain the API fallback.
    covered++;
    assert.equal(matched?.dest, route.dest);
    assert.equal(matched?.status, route.status);
    const policy = route.headers['cache-control'] === 'no-store' ? 'no-store' : 'cached';
    assert.ok(matched.dest.startsWith(STATIC_API_PREFIX + policy + '/'));
    assert.deepEqual(matched.headers, route.headers, 'cached response headers are applied before file lookup');
    assert.equal(matched['server-name'], undefined, 'conditional rewrites do not force unmatched requests into file service');
  }
  assert.equal(covered, compact.length);
  for (const path of [canonical('mods', { query: 'needle-26' }), canonical('mods', { tag: 'unknown' }),
    canonical('mods', { origin: 'official' }), canonical('resources', { hosted: 'false' }),
    canonical('mods', { pageSize: '7' })]) assert.equal(matchStaticRoute(request(path), compact), undefined, path);
});

test('HTTP preview serves exact precomputed queries without filtering; searches and writes use the snapshot fallback', async t => {
  const f = await fixture(t);
  const cache = await prepareStaticApi(f.root, f.snapshot, normal);
  let calls = 0;
  const server = await createDevServer(f.root, { ...normal, apiHandler: (...args) => { calls++; return handleRequest(...args); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(base + canonical('mods'));
  assert.equal(response.headers.get('x-market-cache'), 'function-precomputed');
  const page = await response.json();
  assert.equal(page.items.length, 24);
  const ids = page.items.map(item => item.id).join(',');
  assert.equal((await fetch(base + '/api/mod-stickers?' + new URLSearchParams({ modIds: ids }))).headers.get('x-market-cache'), 'function-precomputed');
  assert.equal((await fetch(base + '/api/health')).headers.get('x-market-cache'), 'static');
  const head = await fetch(base + canonical('resources', { type: 'card_skin', rating: 'teen', sort: 'size' }), { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(calls, 0);
  const detailPath = f.snapshot.languages.en.items.map(item => `/api/mods/${item.id}?lang=en`)
    .find(path => !matchStaticRoute(request(path), cache.nativeRoutes));
  assert.ok(detailPath);
  const detail = await fetch(base + detailPath);
  assert.equal(detail.headers.get('x-market-cache'), 'function-precomputed');
  assert.deepEqual(await detail.json(), await handleRequest(request(detailPath), f.snapshot, normal).json());
  assert.equal(calls, 0, 'the precomputed detail does not invoke snapshot filtering');
  const search = await (await fetch(base + canonical('mods', { query: 'needle-26' }))).json();
  assert.equal(search.total, 1);
  assert.equal(calls, 1);
  assert.equal((await fetch(base + '/api/stickers', { method: 'POST' })).status, 405);
  assert.equal(calls, 2);
});

test('energy saving generates no tagged lists, ignores search/tag in static and fallback requests, and retains pagination/type/rating/sort', async t => {
  const f = await fixture(t);
  const standard = await prepareStaticApi(f.root, f.snapshot, normal);
  const cache = await prepareStaticApi(f.root, f.snapshot, { energySaving: true });
  assert.equal(cache.stats.taggedLists, 0);
  assert.ok(cache.stats.files < standard.stats.files);
  for (const path of [canonical('mods', { query: 'nothing', tag: 'rare' }),
    canonical('mods', { query: '()[]中文', tag: 'unknown', page: '2', sort: 'downloads' }),
    canonical('resources', { query: 'nothing', tag: 'unknown', type: 'card_skin', rating: 'teen', sort: 'size' })]) {
    const route = matchStaticRoute(request(path), cache.routes);
    assert.ok(route, path);
    const expected = await handleRequest(request(path), f.snapshot, { energySaving: true }).text();
    assert.equal(await readFile(join(f.root, 'public', route.dest), 'utf8'), expected);
  }
  const data = await handleRequest(request(canonical('mods', { query: 'nothing', tag: 'unknown', pageSize: '7', page: '2' })), f.snapshot, { energySaving: true }).json();
  assert.equal(data.total, 27);
  assert.equal(data.items.length, 7);
  assert.equal(data.page, 2);
  assert.equal((await handleRequest(request('/api/health'), f.snapshot, { energySaving: true }).json()).energySaving, true);
  assert.deepEqual(await cacheNames(f.root), Object.keys(cache.files).map(url => url.slice(STATIC_API_PREFIX.length)).sort());
  await validateBuild(f.root, { energySaving: true });
  await buildProject(f.root, normal); // Restoring normal mode needs no upstream access.
  const restored = JSON.parse(await readFile(join(f.root, 'generated/static-api.json'), 'utf8'));
  assert.equal(restored.energySaving, false);
  assert.ok(restored.stats.taggedLists > 0);
});

test('build reuses current Actions output and rejects corruption/staleness; bounded cache generation leaves uncached requests to the fallback', async t => {
  const f = await fixture(t);
  const cache = await prepareStaticApi(f.root, f.snapshot, normal);
  const file = join(f.root, 'public', Object.keys(cache.files)[0]);
  await utimes(file, 1_600_000_000, 1_600_000_000);
  const timestamp = (await stat(file)).mtimeMs;
  await buildProject(f.root, normal);
  assert.equal((await stat(file)).mtimeMs, timestamp, 'deployment build does not regenerate current JSON');
  const bytes = await readFile(file);
  const corrupt = Buffer.from(bytes);
  corrupt[corrupt.length - 1] ^= 1;
  await writeFile(file, corrupt);
  await assert.rejects(validateBuild(f.root, normal), /SHA-256 mismatch/);
  await writeFile(file, bytes);
  f.snapshot.languages.en.items[0].summary = 'changed';
  await f.save();
  await assert.rejects(validateBuild(f.root, normal), /Static API cache is stale/);
  await buildProject(f.root, normal);
  const limited = await prepareStaticApi(f.root, f.snapshot, { ...normal, limits: { bytes: 0, files: 0, routes: 2 } });
  assert.equal(limited.stats.files, 0);
  assert.ok(limited.routes.length <= 2);
  assert.ok(limited.stats.skipped > 0);
  assert.equal(matchStaticRoute(request(canonical('mods')), limited.routes), undefined);
  await validateBuild(f.root, normal);
  const native = edgeRoutes(limited);
  assert.deepEqual(native.routes.find(route => route.handle), { handle: 'filesystem' });
  assert.ok(native.routes.slice(-2).every(route => route['server-name'] === 'edge'));
});

test('failed cache-index publication restores the previous complete JSON directory', async t => {
  const f = await fixture(t);
  const cache = await prepareStaticApi(f.root, f.snapshot, normal);
  const manifest = join(f.root, 'generated/static-api.json');
  const backup = join(f.root, 'generated/static-api.previous.json');
  await rename(manifest, backup);
  await mkdir(manifest); // A directory cannot be replaced by the next index file.
  await assert.rejects(prepareStaticApi(f.root, f.snapshot, { energySaving: true }));
  assert.deepEqual(await cacheNames(f.root), Object.keys(cache.files).map(url => url.slice(STATIC_API_PREFIX.length)).sort());
  for (const [url, file] of Object.entries(cache.files)) assert.equal(hash(await readFile(join(f.root, 'public', url))), file.sha256);
  await rmdir(manifest);
  await rename(backup, manifest);
  await validateBuild(f.root, normal);
});
