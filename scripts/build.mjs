import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MIRROR_LIMIT_BYTES, STATIC_FILE_BYTES } from './policy.mjs';
import { ENERGY_SAVING } from '../src/settings.js';
import { prepareStaticApi, staticApiSource, writeEdgeRoutes, edgeRoutes, selectNativeCacheRoutes, NATIVE_CACHE_LIMITS, STATIC_API_PREFIX, STATIC_API_LIMITS } from './static-api.mjs';

export const BUILD_LIMITS = Object.freeze({
  fileBytes: STATIC_FILE_BYTES,
  totalBytes: MIRROR_LIMIT_BYTES,
  files: 19000,
  bundleBytes: 4.5 * 1024 * 1024,
});

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function functionCacheModule(manifest) {
  return `export default ${JSON.stringify({ energySaving: manifest.energySaving, responses: manifest.responses })};\n`;
}

/** Resolve a generated asset URL without accepting URL/path traversal aliases. */
export function resolvePublicPath(publicRoot, url) {
  requireValue(typeof url === 'string' && url.startsWith('/') && !url.startsWith('//'),
    `Asset URL must be a local absolute path: ${url}`);
  requireValue(!/[\\\x00-\x1f?#]/.test(url), `Unsafe asset URL: ${url}`);
  const segments = url.slice(1).split('/').map((segment) => {
    let decoded;
    try { decoded = decodeURIComponent(segment); } catch { throw new Error(`Invalid asset URL encoding: ${url}`); }
    requireValue(decoded && decoded !== '.' && decoded !== '..'
      && !/[\\/\x00-\x1f<>:"|?*]/.test(decoded), `Unsafe asset URL segment: ${url}`);
    return decoded;
  });
  const root = path.resolve(publicRoot);
  const target = path.resolve(root, ...segments);
  requireValue(target.startsWith(root + path.sep), `Asset escapes public directory: ${url}`);
  return target;
}

export async function loadSnapshot(root) {
  const filename = path.join(root, 'generated', 'snapshot.js');
  // Fresh imports let local tooling validate a newly synchronized snapshot.
  const source = await readFile(filename);
  const version = createHash('sha256').update(source).digest('hex');
  const { default: snapshot } = await import(`${pathToFileURL(filename).href}?sha256=${version}`);
  return snapshot;
}

async function hashFile(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function walkFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    requireValue(!entry.isSymbolicLink(), `Symbolic links cannot be deployed: ${filename}`);
    if (entry.isDirectory()) files.push(...await walkFiles(filename));
    else {
      requireValue(entry.isFile(), `Unsupported filesystem entry: ${filename}`);
      files.push(filename);
    }
  }
  return files;
}

/** Validate a complete, immutable deployment; a failed sync must never deploy. */
export async function validateBuild(root, { limits: customLimits = {}, energySaving = ENERGY_SAVING } = {}) {
  const limits = { ...BUILD_LIMITS, ...customLimits };
  const snapshot = await loadSnapshot(root);
  requireValue(snapshot?.schemaVersion === 1, 'Snapshot schemaVersion must be 1');
  requireValue(typeof snapshot.generatedAt === 'string' && Number.isFinite(Date.parse(snapshot.generatedAt)),
    'Snapshot generatedAt must be a valid timestamp');
  requireValue(snapshot.files && typeof snapshot.files === 'object' && !Array.isArray(snapshot.files),
    'Snapshot files index is missing');
  if (snapshot.resourceTypes !== undefined) {
    requireValue(Array.isArray(snapshot.resourceTypes) && snapshot.resourceTypes.every(item =>
      item && typeof item.type === 'string' && /^[A-Za-z0-9_+-][A-Za-z0-9_.+-]*$/.test(item.type))
      && new Set(snapshot.resourceTypes.map(item => item.type.toLowerCase())).size === snapshot.resourceTypes.length,
    'Invalid resource types in snapshot');
  }
  const publicRoot = path.join(root, 'public');
  let staticApi;
  let staticManifestBytes = 0;
  let nativeRouteBytes = 0;
  try {
    const bytes = await readFile(path.join(root, 'generated', 'static-api.json'));
    staticManifestBytes = bytes.length;
    staticApi = JSON.parse(bytes.toString('utf8'));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (staticApi) {
    const expected = await staticApiSource(snapshot, energySaving);
    requireValue(staticApi.schemaVersion === 1 && staticApi.energySaving === energySaving
      && staticApi.snapshotHash === expected.snapshotHash && staticApi.generatorHash === expected.generatorHash,
    'Static API cache is stale; run the build to regenerate it');
    requireValue(staticApi.files && typeof staticApi.files === 'object' && !Array.isArray(staticApi.files)
      && Array.isArray(staticApi.routes) && staticApi.routes.length <= STATIC_API_LIMITS.routes,
    'Invalid static API index/routes');
    const entries = Object.entries(staticApi.files);
    const bytes = entries.reduce((n, [, file]) => n + file.sizeBytes, 0);
    requireValue(entries.length <= STATIC_API_LIMITS.files && bytes <= STATIC_API_LIMITS.bytes
      && staticApi.stats?.bytes === bytes && staticApi.stats?.files === entries.length
      && staticApi.stats?.routes === staticApi.routes.length, 'Static API cache exceeds its budget or has invalid statistics');
    for (const [url, file] of entries) requireValue(['cached', 'no-store'].some(policy => url === `${STATIC_API_PREFIX}${policy}/${file.sha256}.json`)
      && file.kind === 'api-cache', `Invalid static API asset: ${url}`);
    for (const route of staticApi.routes) {
      requireValue(typeof route.src === 'string' && Array.isArray(route.methods) && route.methods.length === 2
        && route.methods[0] === 'GET' && route.methods[1] === 'HEAD', 'Invalid static API route/methods');
      try { new RegExp(route.src); } catch { throw new Error('Invalid static API route pattern'); }
      for (const field of [...route.has ?? [], ...route.missing ?? []]) {
        requireValue(field.type === 'query' && typeof field.key === 'string', 'Invalid static API query condition');
        if (field.value !== undefined) try { new RegExp(field.value); } catch { throw new Error('Invalid static API query pattern'); }
      }
      requireValue(route['server-name'] === 'file' && Object.hasOwn(staticApi.files, route.dest), 'Static API route points to a missing JSON file');
    }
    requireValue(staticApi.responses && typeof staticApi.responses === 'object' && !Array.isArray(staticApi.responses), 'Missing precomputed query index');
    for (const [key, file] of Object.entries(staticApi.responses)) requireValue((key === '/' || key.startsWith('/api/'))
      && Object.hasOwn(staticApi.files, file), 'Invalid precomputed query index');
    const selected = selectNativeCacheRoutes(staticApi);
    requireValue(JSON.stringify(staticApi.nativeRoutes) === JSON.stringify(selected)
      && staticApi.stats.nativeRoutes === selected.length, 'Native cache selection is stale or invalid');
    let config = {};
    try { config = JSON.parse(await readFile(path.join(root, 'edgeone.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    nativeRouteBytes = Buffer.byteLength(JSON.stringify(edgeRoutes(staticApi, config))) + 1;
    requireValue(nativeRouteBytes <= NATIVE_CACHE_LIMITS.configBytes, 'Native routes exceed their budget');
  }
  const publicFiles = await walkFiles(publicRoot);
  requireValue(publicFiles.length < limits.files, `Too many static files: ${publicFiles.length}`);
  const indexedFiles = new Set();
  let totalBytes = 0;
  const allEntries = [...Object.entries(snapshot.files), ...Object.entries(staticApi?.files ?? {})];
  for (const [url, metadata] of allEntries) {
    const filename = resolvePublicPath(publicRoot, url);
    requireValue(!indexedFiles.has(filename), `Duplicate asset path: ${url}`);
    indexedFiles.add(filename);
    requireValue(metadata && /^[a-f0-9]{64}$/i.test(metadata.sha256)
      && Number.isSafeInteger(metadata.sizeBytes) && metadata.sizeBytes > 0
      && typeof metadata.kind === 'string' && metadata.kind.length > 0, `Invalid asset metadata: ${url}`);
    const info = await lstat(filename);
    requireValue(info.isFile() && !info.isSymbolicLink(), `Asset is not a regular file: ${url}`);
    requireValue(info.size <= limits.fileBytes, `Asset exceeds single-file limit: ${url}`);
    requireValue(info.size === metadata.sizeBytes, `Asset size mismatch: ${url}`);
    requireValue(await hashFile(filename) === metadata.sha256.toLowerCase(), `Asset SHA-256 mismatch: ${url}`);
    totalBytes += info.size;
  }
  requireValue(publicFiles.length === indexedFiles.size
    && publicFiles.every((filename) => indexedFiles.has(filename)), 'Unindexed static files found in public');
  requireValue(totalBytes <= limits.totalBytes, `Static files exceed deployment size budget: ${totalBytes}`);

  const checkAsset = (url, description) => {
    resolvePublicPath(publicRoot, url);
    requireValue(Object.hasOwn(snapshot.files, url), `Missing asset index entry for ${description}: ${url}`);
    return snapshot.files[url];
  };
  for (const [url, download] of Object.entries(snapshot.downloads ?? {})) {
    requireValue(url === `/api/downloads/${download.sha256}.zip`
      && /^[a-f0-9]{64}$/.test(download.sha256) && download.sizeBytes > limits.fileBytes
      && Number.isSafeInteger(download.sizeBytes) && Array.isArray(download.parts)
      && download.parts.length > 1 && download.parts.length <= 60, `Invalid split download: ${url}`);
    let bytes = 0;
    const hash = createHash('sha256');
    const partUrls = new Set();
    for (const part of download.parts) {
      const asset = checkAsset(part.url, 'download part');
      requireValue(new RegExp(`^/chunks/${download.sha256}/[0-9]+-[a-f0-9]{64}\\.part$`).test(part.url)
        && !partUrls.has(part.url) && asset.kind === 'chunk' && asset.sha256 === part.sha256
        && asset.sizeBytes === part.sizeBytes, `Invalid download part: ${part.url}`);
      partUrls.add(part.url);
      bytes += part.sizeBytes;
      for await (const chunk of createReadStream(resolvePublicPath(publicRoot, part.url))) hash.update(chunk);
    }
    requireValue(bytes === download.sizeBytes && hash.digest('hex') === download.sha256,
      `Reassembled package SHA-256/size mismatch: ${url}`);
  }
  const checkPackage = url => {
    if (typeof url === 'string' && url.startsWith('/api/downloads/')) {
      requireValue(Object.hasOwn(snapshot.downloads ?? {}, url), `Missing split download: ${url}`);
      return snapshot.downloads[url];
    }
    const asset = checkAsset(url, 'package');
    requireValue(url.startsWith('/packages/') && asset.kind === 'package', `Invalid package path: ${url}`);
    return asset;
  };
  const languages = ['zh-Hans', 'zh-Hant', 'en', 'ja'];
  const manifests = new Map();
  async function checkCatalog(catalogs, kind) {
    let referenceIds;
    let versions = 0;
    for (const language of languages) {
      const catalog = catalogs?.[language];
      requireValue(Array.isArray(catalog?.items)
        && catalog.details && typeof catalog.details === 'object', `Incomplete language catalog: ${language}`);
      const ids = catalog.items.map((item) => item.id);
      requireValue(ids.every((id) => typeof id === 'string' && id.length > 0)
        && new Set(ids).size === ids.length, `Invalid or duplicate ${kind} IDs: ${language}`);
      const sortedIds = [...ids].sort();
      requireValue(JSON.stringify(sortedIds) === JSON.stringify(Object.keys(catalog.details).sort()),
        `List/detail ${kind} IDs differ: ${language}`);
      if (!referenceIds) referenceIds = sortedIds;
      requireValue(JSON.stringify(sortedIds) === JSON.stringify(referenceIds), `Language ${kind} IDs differ: ${language}`);
      for (const item of catalog.items) {
        const detail = catalog.details[item.id];
        requireValue(detail.id === item.id && Array.isArray(detail.versions) && detail.versions.length > 0,
          `Incomplete detail: ${language}/${item.id}`);
        requireValue(detail.latestVersion === item.latestVersion
          && detail.versions.some((version) => version.version === detail.latestVersion),
        `Latest version is missing or inconsistent: ${language}/${item.id}`);
        requireValue(new Set(detail.versions.map((version) => version.version)).size === detail.versions.length,
          `Duplicate version: ${language}/${item.id}`);
        if (item.coverUrl) checkAsset(item.coverUrl, `${item.id} summary cover`);
        if (detail.coverUrl) checkAsset(detail.coverUrl, `${item.id} detail cover`);
        const latestFile = checkPackage(item.downloadUrl);
        const latestVersion = detail.versions.find((version) => version.version === detail.latestVersion);
        requireValue(item.downloadUrl === latestVersion.downloadUrl
          && item.sha256?.toLowerCase() === latestFile.sha256.toLowerCase()
          && item.sizeBytes === latestFile.sizeBytes,
        `Latest summary metadata differs from mirrored file: ${language}/${item.id}`);
        for (const version of detail.versions) {
          const file = checkPackage(version.downloadUrl);
          requireValue(/^[a-f0-9]{64}$/i.test(version.sha256)
            && file.sha256.toLowerCase() === version.sha256.toLowerCase()
            && file.sizeBytes === version.sizeBytes,
          `Package metadata differs from mirrored file: ${language}/${item.id}/${version.version}`);
          const canonical = catalogs['zh-Hans'].details[item.id];
          requireValue(canonical.latestVersion === detail.latestVersion && canonical.versions.length === detail.versions.length
            && canonical.versions.some(v => v.version === version.version && v.sha256.toLowerCase() === version.sha256.toLowerCase()
              && v.sizeBytes === version.sizeBytes), `Localized versions differ: ${language}/${item.id}`);
          if (kind === 'resource') {
            const manifest = checkAsset(version.manifestUrl, 'resource manifest');
            requireValue(version.manifestUrl === `/manifests/${version.sha256.toLowerCase()}.json` && manifest.kind === 'manifest', 'Invalid manifest path');
            if (!manifests.has(version.manifestUrl)) manifests.set(version.manifestUrl, JSON.parse(await readFile(resolvePublicPath(publicRoot, version.manifestUrl), 'utf8')));
            const data = manifests.get(version.manifestUrl);
            requireValue(data.sha256?.toLowerCase() === version.sha256.toLowerCase() && data.packageSize === version.sizeBytes
              && Array.isArray(data.files) && data.fileCount === data.files.length, 'Resource manifest differs from package');
          }
        }
        for (const preview of detail.previews ?? []) {
          const asset = checkAsset(preview.url, 'resource preview');
          requireValue(asset.kind === 'preview' && (!preview.sha256 || preview.sha256.toLowerCase() === asset.sha256.toLowerCase()), 'Preview metadata differs');
        }
        if (language === 'zh-Hans') versions += detail.versions.length;
      }
    }
    return { count: referenceIds.length, versions };
  }
  const mods = await checkCatalog(snapshot.languages, 'mod');
  const resources = snapshot.resources ? await checkCatalog(snapshot.resources.languages, 'resource') : { count: 0, versions: 0 };
  for (const sticker of snapshot.stickerCatalog?.items ?? []) {
    requireValue(sticker.imageUrl.startsWith('/stickers/') && sticker.imageUrl.endsWith('.webp'),
      `Toys-incompatible sticker path: ${sticker.imageUrl}`);
    checkAsset(sticker.imageUrl, `sticker ${sticker.stickerId}`);
  }
  for (const state of snapshot.modStickers?.items ?? []) {
    for (const sticker of state.stickers ?? []) checkAsset(sticker.imageUrl, `sticker reaction ${sticker.stickerId}`);
  }
  const sourceFiles = (await walkFiles(path.join(root, 'src'))).filter(name => name.endsWith('.js'));
  const bundleBytes = (await readFile(path.join(root, 'generated', 'snapshot.js'))).length
    + (await Promise.all(sourceFiles.map(filename => readFile(filename)))).reduce((n, bytes) => n + bytes.length, 0)
    + (staticApi ? Buffer.byteLength(functionCacheModule(staticApi)) : 0);
  requireValue(bundleBytes <= limits.bundleBytes, `Edge Function source exceeds bundle budget: ${bundleBytes}`);
  const deploymentBytes = totalBytes + bundleBytes + staticManifestBytes + nativeRouteBytes;
  requireValue(deploymentBytes <= limits.totalBytes, `Mirror exceeds deployment size budget: ${deploymentBytes}`);
  if (snapshot.syncReport) {
    const mirrorBytes = totalBytes - (staticApi?.stats.bytes ?? 0);
    requireValue(snapshot.syncReport.limitBytes === MIRROR_LIMIT_BYTES && snapshot.syncReport.staticBytes === mirrorBytes
      && mirrorBytes <= snapshot.syncReport.staticBudgetBytes && snapshot.syncReport.staticBudgetBytes < MIRROR_LIMIT_BYTES,
    'Sync report differs from deployment size budget');
  }
  return { mods: mods.count, resources: resources.count, versions: mods.versions + resources.versions,
    languages: languages.length, files: publicFiles.length, totalBytes, bundleBytes, deploymentBytes,
    staticApi: staticApi ? { energySaving, ...staticApi.stats } : null };
}

/** Reuse the Actions-generated JSON; rebuild locally only for a changed snapshot, code or mode. */
export async function buildProject(root, { energySaving = ENERGY_SAVING, ...options } = {}) {
  const snapshot = await loadSnapshot(root);
  const source = await staticApiSource(snapshot, energySaving);
  let manifest;
  try { manifest = JSON.parse(await readFile(path.join(root, 'generated', 'static-api.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  const current = manifest?.schemaVersion === 1 && Object.entries(source).every(([key, value]) => manifest[key] === value);
  if (!current) manifest = await prepareStaticApi(root, snapshot, { energySaving });
  const result = await validateBuild(root, { ...options, energySaving });
  await mkdir(path.join(root, '.tmp'), { recursive: true });
  await writeFile(path.join(root, '.tmp', 'precomputed.mjs'), functionCacheModule(manifest));
  await writeEdgeRoutes(root, manifest);
  return result;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  try {
    const result = await buildProject(root);
    console.log(`Validated ${result.mods} mods / ${result.resources} resources / ${result.versions} versions / ${result.languages} languages; `
      + `${result.files} assets, ${(result.totalBytes / 1024 ** 2).toFixed(2)} MiB; `
      + `Edge Function source ${(result.bundleBytes / 1024 ** 2).toFixed(2)} MiB. `
      + `Static API: ${result.staticApi.files} JSON files / ${result.staticApi.routes} variants / ${result.staticApi.nativeRoutes} native rules / ${(result.staticApi.bytes / 1024 ** 2).toFixed(2)} MiB; energy saving ${result.staticApi.energySaving ? 'on' : 'off'}.`);
  } catch (error) {
    console.error(`Build validation failed: ${error.message}`);
    process.exitCode = 1;
  }
}
