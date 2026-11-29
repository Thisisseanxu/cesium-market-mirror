import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/api.js';

function fixture() {
  const types = [{ type: 'card_skin', displayName: '卡面皮肤', enabled: true, maxPackageBytes: 1024 ** 3,
    acceptedExtensions: ['.png', '.cardanim'], toysAction: 'install-resource',
    sampleManifest: { schemaVersion: 1, type: 'card_skin' } }, { type: 'audio_skin', enabled: true }];
  const items = [
    { id: 'Featured', type: 'card_skin', sizeBytes: 10, contentRating: 'general', featured: true, updatedAt: '2020-01-01', downloads: 1 },
    { id: 'General', type: 'card_skin', sizeBytes: 100, updatedAt: '2026-11-30', downloads: 20 },
    { id: 'Suggestive', type: 'card_skin', sizeBytes: 300, contentRating: 'suggestive', updatedAt: '2026-11-29', downloads: 40, tags: ['动画'] },
    { id: 'Teen', type: 'card_skin', sizeBytes: 200, contentRating: 'teen', updatedAt: '2026-11-28', downloads: 30, hosted: false, tags: ['动画'] },
    { id: 'Mature', type: 'audio_skin', sizeBytes: 1000, contentRating: 'mature', updatedAt: '2026-11-27', downloads: 50, tags: ['音效'] },
  ].map(item => ({ name: item.id, author: 'Alice', hosted: true, latestVersion: '1.0.0', tags: [], ...item }));
  const catalog = { items, types, details: Object.fromEntries(items.map(item => [item.id, { ...item,
    license: 'MIT', previews: [], versions: [{ version: '1.0.0', downloadUrl: '/packages/' + item.id + '.zip' }],
  }])) };
  return { schemaVersion: 1, generatedAt: '2026-11-30T00:00:00Z', resourceTypes: types,
    languages: { 'zh-Hans': { items: [], details: {} } }, resources: { languages: { 'zh-Hans': catalog } } };
}
const request = (path, snapshot, method = 'GET') => handleRequest(new Request('https://mirror.example' + path, { method }), snapshot, { energySaving: false });
const ids = data => data.items.map(item => item.id);

test('Toys can bootstrap resource types as a bare JSON array with full installation metadata', async () => {
  const snapshot = fixture();
  const response = request('/api/resource-types', snapshot);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await response.json(), snapshot.resourceTypes);
  assert.deepEqual(await request('/api/resource-types?lang=en', snapshot).json(), snapshot.resourceTypes);
  assert.equal(request('/api/resource-types', snapshot, 'POST').status, 405);
  assert.equal(await request('/api/resource-types', snapshot, 'HEAD').text(), '');
});

test('type discovery works with already deployed snapshots and an empty resource market', async () => {
  const snapshot = fixture();
  delete snapshot.resourceTypes;
  assert.deepEqual(await request('/api/resource-types', snapshot).json(), snapshot.resources.languages['zh-Hans'].types);
  delete snapshot.resources;
  assert.deepEqual(await request('/api/resource-types', snapshot).json(), []);
});

test('rating filters accept Forge suggestive and Toys teen, preserve all-ratings mode and never mutate the snapshot', async () => {
  const snapshot = fixture();
  const before = JSON.stringify(snapshot);
  assert.equal((await request('/api/resources', snapshot).json()).total, 5);
  for (const [rating, expected] of [
    ['general', ['Featured', 'General']], ['teen', ['Suggestive', 'Teen']],
    ['suggestive', ['Suggestive', 'Teen']], ['mature', ['Mature']],
  ]) {
    const data = await request('/api/resources?sort=name&rating=' + rating, snapshot).json();
    assert.deepEqual(ids(data), expected, rating);
  }
  assert.equal((await request('/api/resources?rating=', snapshot).json()).total, 5);
  const detail = await request('/api/resources/Suggestive', snapshot).json();
  assert.equal(detail.contentRating, 'teen', 'Toys can render its R15 badge');
  assert.equal(detail.license, 'MIT');
  assert.equal((await request('/api/resources?rating=suggestive', snapshot).json()).items[0].contentRating, 'teen');
  assert.equal(JSON.stringify(snapshot), before);
});

test('resource sorting matches size descending, downloads, name and featured-first updates', async () => {
  const snapshot = fixture();
  assert.deepEqual(ids(await request('/api/resources?sort=size', snapshot).json()), ['Mature', 'Suggestive', 'Teen', 'General', 'Featured']);
  assert.deepEqual(ids(await request('/api/resources?sort=downloads', snapshot).json()), ['Mature', 'Suggestive', 'Teen', 'General', 'Featured']);
  assert.deepEqual(ids(await request('/api/resources?sort=name', snapshot).json()), ['Featured', 'General', 'Mature', 'Suggestive', 'Teen']);
  assert.deepEqual(ids(await request('/api/resources?sort=updated', snapshot).json()), ['Featured', 'General', 'Suggestive', 'Teen', 'Mature']);
});

test('resource filters run before pagination and preserve types/tags and hosted state', async () => {
  const snapshot = fixture();
  const query = '/api/resources?query=alice&type=card_skin&tag=' + encodeURIComponent('动画') + '&rating=teen&sort=size&pageSize=1&page=2';
  const data = await request(query, snapshot).json();
  assert.equal(data.total, 2);
  assert.equal(data.pageSize, 1);
  assert.deepEqual(ids(data), ['Teen']);
  assert.deepEqual(data.types, snapshot.resourceTypes);
  assert.deepEqual(new Set(data.tags), new Set(['动画', '音效']));
  assert.deepEqual(ids(await request('/api/resources?rating=teen&hosted=true', snapshot).json()), ['Suggestive']);
  assert.deepEqual(ids(await request('/api/resources?hosted=false', snapshot).json()), ['Teen']);
  assert.equal(request('/api/resources?hosted=invalid', snapshot).status, 400);
  assert.equal((await request('/api/resources?type=unknown', snapshot).json()).total, 0);
});
