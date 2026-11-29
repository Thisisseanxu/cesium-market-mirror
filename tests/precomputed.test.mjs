import test from 'node:test';
import assert from 'node:assert/strict';
import { precomputedKey, servePrecomputed } from '../src/precomputed.js';

const req = (path, options) => new Request('https://mirror.invalid' + path, options);

test('query keys preserve values and duplicate parameters while normalizing order, trailing slashes and energy-saving filters', () => {
  assert.equal(precomputedKey(req('/api/mods/?sort=name&lang=ja')), precomputedKey(req('/api/mods?lang=ja&sort=name')));
  assert.notEqual(precomputedKey(req('/api/mods?lang=en&lang=')), precomputedKey(req('/api/mods')));
  assert.equal(precomputedKey(req('/api/resources?tag=rare&query=needle&rating=teen'), true), '/api/resources?rating=teen');
  assert.ok(precomputedKey(req('/api/resources?tag=rare'), false).includes('tag=rare'));
});

test('cached JSON streams do not forward compressed lengths or encodings and only fetch same-origin assets', async () => {
  const request = req('/api/mods?sort=name&lang=ja', { headers: { cookie: 'preview=local-test' } });
  const index = { energySaving: false, responses: { [precomputedKey(request)]: '/_market-cache/cached/test.json' } };
  const response = await servePrecomputed(request, index, async (url, options) => {
    assert.equal(url.origin, 'https://mirror.invalid');
    assert.equal(url.pathname, '/_market-cache/cached/test.json');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.cookie, 'preview=local-test');
    return new Response('{"items":["中文"]}', { headers: { 'content-encoding': 'br', 'content-length': '9' } });
  });
  assert.equal(response.headers.get('x-market-cache'), 'function-precomputed');
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(response.headers.get('content-length'), null);
  assert.deepEqual(await response.json(), { items: ['中文'] });
});

test('HEAD and no-store policies survive precomputed responses; writes and search misses skip fetch', async () => {
  const request = req('/api/mod-stickers?modIds=A', { method: 'HEAD' });
  const index = { responses: { [precomputedKey(request)]: '/_market-cache/no-store/test.json' } };
  const response = await servePrecomputed(request, index, async (_, options) => {
    assert.equal(options.method, 'HEAD');
    return new Response(null);
  });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(await response.text(), '');
  const never = () => { throw new Error('unexpected fetch'); };
  assert.equal(await servePrecomputed(req('/api/mod-stickers?modIds=A', { method: 'POST' }), index, never), null);
  assert.equal(await servePrecomputed(req('/api/mods?query=needle'), index, never), null);
});

test('cache publication delays and fetch failures preserve the snapshot fallback', async () => {
  const request = req('/api/mods');
  const index = { responses: { '/api/mods': '/_market-cache/cached/test.json' } };
  assert.equal(await servePrecomputed(request, index, async () => new Response(null, { status: 404 })), null);
  assert.equal(await servePrecomputed(request, index, async () => { throw new Error('offline'); }), null);
});
