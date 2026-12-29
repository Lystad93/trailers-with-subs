// Imported before the addon's own files: what they remember goes into the comparison's folder and
// not into the cache of the addon that is running next to it.
import path from 'node:path';

const cache = process.env.CACHE_DIR || './data/cache';
export const dir = path.resolve(process.argv[2] || path.join(cache, '..', 'captions-bench'));
process.env.CACHE_DIR = path.join(dir, 'cache');
