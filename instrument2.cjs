/**
 * Wrap tesseract.js worker-script/node/index.js
 * to monkey-patch node-fetch INSIDE the worker thread.
 */
const { pathToFileURL } = require('node:url');
const { resolve, dirname, join } = require('node:path');
const nf = require('node-fetch');
const origFetch = nf.default || nf;

const REAL_WORKER = resolve(__dirname,
  'node_modules/tesseract.js/src/worker-script/node/index.js');

// Write wrapped version to temp dir
const fs = require('fs');
const tmp = join(require('os').tmpdir(), 'snipmate-wrapped-worker.js');

const wrapper = `
const Module = require('module');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function(request, parent) {
  if (request === 'node-fetch') {
    // Return path to our patched version
    return ${JSON.stringify(join(__dirname, 'patched-node-fetch.cjs'))};
  }
  return origResolve.apply(this, arguments);
};
require(${JSON.stringify(REAL_WORKER)});
`;
fs.writeFileSync(tmp, wrapper);

// Patched node-fetch for the worker
const pf = join(__dirname, 'patched-node-fetch.cjs');
const origF2 = require('node-fetch').default || require('node-fetch');
module.exports = function patchedNodeFetch(url, ...args) {
  console.log('[WF] url=', typeof url === 'string' ? url : (url?.href || url?.toString()));
  return origF2(url, ...args);
};
fs.writeFileSync(pf, `const f=require('node-fetch');const o=f.default||f;module.exports=function(u,...a){console.log('[WF]',typeof u==='string'?u:(u?.href||u?.toString()));return o(u,...a);}`);

const { createWorker } = require('tesseract.js');
const TESSDATA = resolve(process.env.HOME, 'Library/Application Support/SnipMate/tessdata');

async function main() {
  try {
    const w = await createWorker('eng', 1, {
      workerPath: new URL(pathToFileURL(tmp)),
      langPath: TESSDATA,
      cacheMethod: 'readOnly',
      cachePath: TESSDATA,
    });
    console.log('[OK] Worker created');
    await w.terminate();
  } catch (e) {
    console.log('[ERR]', e.message);
  }
}
main();
