import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolvePublicPath } from './build.mjs';
import { verifyPackageFile } from './packages.mjs';
import { STATIC_FILE_BYTES } from './policy.mjs';

/** Cached files are hints only: verify their bytes against authoritative hashes. */
export async function readAsset(root, url, metadata, limit = STATIC_FILE_BYTES) {
  try {
    if (!/^[a-f0-9]{64}$/i.test(metadata?.sha256 ?? '')) return null;
    const filename = resolvePublicPath(join(root, 'public'), url);
    const info = await lstat(filename);
    if (!info.isFile() || info.isSymbolicLink() || !info.size || info.size > limit
      || (metadata.sizeBytes != null && info.size !== metadata.sizeBytes)) return null;
    const bytes = await readFile(filename);
    if (bytes.length !== info.size || createHash('sha256').update(bytes).digest('hex') !== metadata.sha256.toLowerCase()) return null;
    return { bytes, path: filename };
  } catch { return null; }
}

export async function findPackage(root, url, version, previous) {
  const candidates = new Set([url]);
  for (const [candidate, file] of Object.entries(previous?.files ?? {})) {
    if (file?.kind === 'package' && file.sha256 === version.sha256 && file.sizeBytes === version.sizeBytes) candidates.add(candidate);
  }
  for (const candidate of candidates) {
    try {
      if (!candidate.startsWith('/packages/')) continue;
      const filename = resolvePublicPath(join(root, 'public'), candidate);
      const info = await lstat(filename);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      await verifyPackageFile(filename, version);
      return filename;
    } catch { /* Missing/corrupt tracked files fall back to the package cache or upstream. */ }
  }
  return null;
}

/** Verify all parts AND the original ZIP before copying any part into the stage. */
export async function reuseSplitPackage(root, version, download, outputFile) {
  try {
    if (download?.sha256 !== version.sha256 || download.sizeBytes !== version.sizeBytes
      || !Array.isArray(download.parts) || download.parts.length < 2 || download.parts.length > 60) return null;
    const hash = createHash('sha256');
    const seen = new Set();
    let total = 0;
    let signature = Buffer.alloc(0);
    for (const part of download.parts) {
      if (!/^[a-f0-9]{64}$/.test(part.sha256 ?? '') || !Number.isSafeInteger(part.sizeBytes)
        || part.sizeBytes <= 0 || part.sizeBytes > STATIC_FILE_BYTES
        || !new RegExp(`^/chunks/${version.sha256}/[0-9]+-${part.sha256}\\.part$`).test(part.url)
        || seen.has(part.url)) return null;
      seen.add(part.url);
      const filename = resolvePublicPath(join(root, 'public'), part.url);
      const info = await lstat(filename);
      if (!info.isFile() || info.isSymbolicLink() || info.size !== part.sizeBytes) return null;
      const partHash = createHash('sha256');
      let size = 0;
      for await (const chunk of createReadStream(filename)) {
        size += chunk.length;
        if (size > part.sizeBytes) return null;
        if (signature.length < 4) signature = Buffer.concat([signature, chunk.subarray(0, 4 - signature.length)]);
        partHash.update(chunk);
        hash.update(chunk);
      }
      if (size !== part.sizeBytes || partHash.digest('hex') !== part.sha256) return null;
      total += size;
    }
    if (total !== version.sizeBytes || hash.digest('hex') !== version.sha256
      || !signature.equals(Buffer.from('PK\x03\x04'))) return null;
  } catch { return null; }
  // Copy errors must abort publication, rather than hiding disk errors as cache misses.
  for (const part of download.parts) {
    await outputFile(part.url, resolvePublicPath(join(root, 'public'), part.url), part.sha256, part.sizeBytes, 'chunk');
  }
  return download.parts;
}
