/**
 * Instrumented test: monkey-patch node-fetch in tesseract.js's
 * worker-script/node/index.js BEFORE the worker is spawned,
 * so we see exactly what URL triggers "Only absolute URLs are supported".
 */
const { pathToFileURL } = require('node:url');
const { resolve } = require('node:path');
const nf = require('node-fetch');
const origFetch = nf.default || nf;

// Monkey-patch node-fetch in require cache
const mod = require.cache[require.resolve('node-fetch')];
if (mod) {
  mod.exports = function patchedFetch(url, ...args) {
    console.log('[PATCHED-FETCH] url=', typeof url === 'string' ? url : (url?.href || url?.toString()));
    return origFetch(url, ...args);
  };
}

const { createWorker } = require('tesseract.js');

const TESSDATA = resolve(process.env.HOME, 'Library/Application Support/SnipMate/tessdata');
const WORKER_SCRIPT = resolve(__dirname, 'node_modules/tesseract.js/src/worker-script/node/index.js');

async function main() {
  console.log('[TEST] Starting with fake-electron env...');
  try {
    const w = await createWorker('eng', 1, {
      workerPath: new URL(pathToFileURL(WORKER_SCRIPT)),
      langPath: TESSDATA,
      cacheMethod: 'readOnly',
      cachePath: TESSDATA,
    });
    console.log('[TEST] Worker created OK');
    await w.terminate();
  } catch (e) {
    console.log('[TEST] ERR:', e.message);
  }
}
main();
