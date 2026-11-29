import { handleRequest } from '../../src/api.js';
import snapshot from '../../generated/snapshot.js';
import index from '../../.tmp/precomputed.mjs';
import { servePrecomputed } from '../../src/precomputed.js';

export async function onRequest(context) {
  return await servePrecomputed(context.request, index)
    ?? handleRequest(context.request, snapshot, { waitUntil: task => context.waitUntil(task) });
}
