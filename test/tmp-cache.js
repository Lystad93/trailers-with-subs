// Imported before the addon's own files, so what a test makes them remember goes to a throwaway folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'trailers-test-'));
process.env.LOG_LEVEL = 'error';
process.on('exit', () => fs.rmSync(process.env.CACHE_DIR, { recursive: true, force: true }));
process.env.PLEX_TRAILERS = '0';
process.env.APPLE_TRAILERS = '0'; // the tests of Apple TV hand in their own answers
