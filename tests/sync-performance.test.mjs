import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { syncMirror } from '../scripts/sync.mjs';
import { validateBuild } from '../scripts/build.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const webp = text => Buffer.from(`RIFF0000WEBP${text}`);
const cover = webp('cover');
const preview = webp('preview');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'forge-sync-performance-'));
  await cp(new URL('../src/', import.meta.url), join(root, 'src'), { recursive: true });
  const state = { clock: Date.parse('2026-11-30T02:00:00Z'), count: 1, revision: 1, extraSticker: false, badPreview: false,
    active: 0, maxActive: 0, activeDetails: 0, maxDetails: 0 };
  const requests = [];
  const packages = Object.fromEntries(['Alpha', 'Beta', 'Resource'].map(id => [id, Buffer.from(`PK\x03\x04${id}`)]));
  const types = [{ type: 'card_skin', enabled: true }];
  const item = id => ({ id, name: id, summary: 'preserved', latestVersion: '1.0.0', sha256: hash(packages[id]),
    sizeBytes: packages[id].length, downloadUrl: `/download/${id}`, coverUrl: '/cover', ...(id === 'Resource' ? { type: 'card_skin' } : {}) });
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const detail = /^\/api\/(mods|resources)\/([^/]+)$/.exec(path);
    requests.push({ path, etag: req.headers['if-none-match'] });
    state.maxActive = Math.max(state.maxActive, ++state.active);
    if (detail) state.maxDetails = Math.max(state.maxDetails, ++state.activeDetails);
    res.on('finish', () => { state.active--; if (detail) state.activeDetails--; });
    res.setHeader('content-type', 'application/json');
    const send = value => res.end(JSON.stringify(value));
    const sendImage = bytes => {
      const etag = `"${hash(bytes)}"`;
      res.setHeader('etag', etag);
      if (req.headers['if-none-match'] === etag) { res.writeHead(304); return res.end(); }
      res.setHeader('content-type', 'image/webp');
      res.end(bytes);
    };
    if (path === '/api/resource-types') return send(types);
    if (path === '/api/mods' || path === '/api/resources') {
      const resource = path.endsWith('resources');
      return setTimeout(() => send({ apiVersion: 1, total: resource ? 1 : 2,
        items: (resource ? ['Resource'] : ['Alpha', 'Beta']).map(item), ...(resource ? { types } : {}) }), 10);
    }
    if (detail) {
      const id = detail[2];
      const resource = id === 'Resource';
      return setTimeout(() => send({ ...item(id), name: `${id}-${url.searchParams.get('lang')}`,
        ...(resource ? { previews: [{ url: `/api/resources/Resource/previews/${hash(preview)}`,
          sha256: state.badPreview ? '0'.repeat(64) : hash(preview) }] } : {}),
        versions: [{ version: '1.0.0', sha256: hash(packages[id]), sizeBytes: packages[id].length,
          downloadUrl: `/download/${id}`, ...(resource ? { manifestUrl: '/manifest/Resource' } : {}) }] }), 20);
    }
    if (path === '/api/stickers') {
      const ids = state.extraSticker ? ['one', 'two'] : ['one'];
      return send({ generatedAt: new Date(state.clock).toISOString(), total: ids.length, groups: [],
        items: ids.map(stickerId => ({ stickerId, imageUrl: `/stickers/${stickerId}.webp` })) });
    }
    if (path === '/api/mod-stickers') return send({ items: [{ modId: 'Alpha', reactionTotal: state.count,
      stickers: [{ stickerId: 'one', imageUrl: '/stickers/one.webp', count: state.count, reactedByMe: true }] }] });
    if (path === '/manifest/Resource') return send({ sha256: hash(packages.Resource), packageSize: packages.Resource.length, fileCount: 0, files: [] });
    if (path === '/cover') return sendImage(cover);
    if (path.includes('/previews/')) return sendImage(preview);
    if (path.startsWith('/stickers/')) return sendImage(webp(`${path}-${state.revision}`));
    if (path.startsWith('/download/')) { res.setHeader('content-type', 'application/zip'); return res.end(packages[path.split('/')[2]]); }
    res.writeHead(404); res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.ok(root.startsWith(join(tmpdir(), 'forge-sync-performance-')));
    await rm(root, { recursive: true, force: true });
  });
  const options = { root, upstream: `http://127.0.0.1:${server.address().port}`, now: () => state.clock, log: () => {} };
  const sync = () => syncMirror(options);
  const report = async () => JSON.parse(await readFile(join(root, '.cache/forge-mirror/last-sync.json'), 'utf8'));
  return { root, state, requests, sync, report };
}

test('one bounded metadata queue spans languages; warm sync with no binary cache preserves identical snapshot and report bytes', async t => {
  const f = await fixture(t);
  const first = await f.sync();
  assert.ok(f.state.maxDetails > 4 && f.state.maxDetails <= 8, 'details of different languages share eight workers');
  assert.ok(f.state.maxActive <= 8, 'there is no nested concurrency multiplier');
  assert.equal((await f.report()).requests.metadataRequests, 23);
  const snapshotBytes = await readFile(join(f.root, 'generated/snapshot.js'));
  const reportBytes = await readFile(join(f.root, 'generated/sync-report.json'));
  const staticApiBytes = await readFile(join(f.root, 'generated/static-api.json'));
  const objects = join(f.root, '.cache/forge-mirror/objects');
  assert.ok(objects.startsWith(f.root + sep));
  await rm(objects, { recursive: true, force: true });
  f.state.clock += 3 * 60 * 60 * 1000;
  const offset = f.requests.length;
  const second = await f.sync();
  assert.equal(second.generatedAt, first.generatedAt);
  assert.deepEqual(await readFile(join(f.root, 'generated/snapshot.js')), snapshotBytes);
  assert.deepEqual(await readFile(join(f.root, 'generated/sync-report.json')), reportBytes);
  assert.deepEqual(await readFile(join(f.root, 'generated/static-api.json')), staticApiBytes, 'unchanged polling creates no new static API commit');
  assert.deepEqual(f.requests.slice(offset).filter(x => !x.path.startsWith('/api/')).map(x => x.path), ['/cover']);
  const report = await f.report();
  assert.equal(report.unchanged, true);
  assert.notEqual(report.checkedAt, report.generatedAt);
  assert.equal(report.requests.trackedPackageHits, 3);
  assert.equal(report.requests.manifestHits, 1);
  assert.equal(report.requests.immutableImageHits, 1);
  assert.equal(report.requests.stickerImageHits, 1);
  assert.equal((await validateBuild(f.root)).versions, 3);
});

test('reaction counts remain fresh; old sticker images revalidate after 24 hours and new images download immediately', async t => {
  const f = await fixture(t);
  const first = await f.sync();
  f.state.clock += 3 * 60 * 60 * 1000;
  f.state.count = 4;
  f.state.revision = 2;
  let offset = f.requests.length;
  const counts = await f.sync();
  assert.equal(counts.modStickers.items[0].reactionTotal, 4);
  assert.notEqual(counts.generatedAt, first.generatedAt);
  assert.equal((await f.report()).unchanged, false);
  assert.equal(counts.stickerCatalog.items[0].imageUrl, first.stickerCatalog.items[0].imageUrl);
  assert.ok(!f.requests.slice(offset).some(x => x.path.startsWith('/stickers/')));
  f.state.clock += 3 * 60 * 60 * 1000;
  f.state.extraSticker = true;
  offset = f.requests.length;
  const added = await f.sync();
  assert.equal(added.stickerCatalog.total, 2);
  assert.deepEqual(f.requests.slice(offset).filter(x => x.path.startsWith('/stickers/')).map(x => x.path), ['/stickers/two.webp']);
  f.state.clock += 18 * 60 * 60 * 1000;
  offset = f.requests.length;
  const refreshed = await f.sync();
  const refresh = f.requests.slice(offset).filter(x => x.path.startsWith('/stickers/'));
  assert.deepEqual(refresh.map(x => x.path), ['/stickers/one.webp']);
  assert.ok(refresh[0].etag, 'expired image uses conditional validation');
  assert.notEqual(refreshed.stickerCatalog.items[0].imageUrl, first.stickerCatalog.items[0].imageUrl);
});

test('corrupt local images bypass the daily TTL; damaged index recovers without redownloading packages or immutable previews', async t => {
  const f = await fixture(t);
  const first = await f.sync();
  f.state.clock += 3 * 60 * 60 * 1000;
  const url = first.stickerCatalog.items[0].imageUrl;
  const sha = first.files[url].sha256;
  await writeFile(join(f.root, 'public', url), 'broken');
  await writeFile(join(f.root, '.cache/forge-mirror/objects', sha), 'broken');
  let offset = f.requests.length;
  await f.sync();
  assert.deepEqual(f.requests.slice(offset).filter(x => x.path.startsWith('/stickers/')), [{ path: '/stickers/one.webp', etag: undefined }]);
  assert.equal(hash(await readFile(join(f.root, 'public', url))), sha);
  await writeFile(join(f.root, '.cache/forge-mirror/images.json'), 'invalid JSON');
  offset = f.requests.length;
  await f.sync();
  assert.ok(f.requests.slice(offset).some(x => x.path === '/stickers/one.webp'));
  assert.ok(!f.requests.slice(offset).some(x => x.path.includes('/previews/') || x.path.startsWith('/download/')));
  await validateBuild(f.root);
});

test('changed preview hashes and inconsistent metadata fail before replacing the published snapshot', async t => {
  const f = await fixture(t);
  await f.sync();
  const previous = await readFile(join(f.root, 'generated/snapshot.js'));
  f.state.badPreview = true;
  await assert.rejects(f.sync(), /SHA-256 mismatch/);
  assert.deepEqual(await readFile(join(f.root, 'generated/snapshot.js')), previous);
  await validateBuild(f.root);
});
