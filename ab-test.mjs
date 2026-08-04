/**
 * Definitive A/B test for SnipMate OCR bug.
 * Simulates Electron env (is-electron returns true in worker_threads)
 * so tesseract.js worker-script detects env='electron'.
 *
 * A) Current code: passes langPath as local fs path → hits node-fetch → CRASH
 * B) Proposed fix: uses cachePath + cacheMethod:'readOnly' → reads from disk → OK
 */
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';

const TESSDATA = resolve(process.env.HOME,
  'Library/Application Support/SnipMate/tessdata');
const WORKER_SCRIPT = resolve('/Users/linanan/Desktop/截图插件',
  'node_modules/tesseract.js/src/worker-script/node/index.js');
const IMG = '/tmp/tessprobe/hello.png';

function log(label, ...args) {
  console.log(`\n[${label}]`, ...args);
}

async function runTesseract(opts) {
  const { createWorker } = await import('tesseract.js');
  try {
    const w = await createWorker('eng', 1, opts);
    const r = await w.recognize(IMG);
    await w.terminate();
    return { ok: true, text: (r.data.text || '').trim() };
  } catch (e) {
    return { ok: false, error: e.toString(), message: e.message };
  }
}

// ─── A: Current code (broken in Electron) ───────────────
log('A', '=== Current code (langPath=local fs path) ===');
const resultA = await runTesseract({
  workerPath: new URL(pathToFileURL(WORKER_SCRIPT)),
  langPath: TESSDATA,
  cacheMethod: 'none',
});
if (!resultA.ok) log('A', 'FAIL:', resultA.error);
else log('A', 'OK:', JSON.stringify(resultA));

// ─── B: Proposed fix (cachePath + readOnly) ─────────────
log('B', '=== Fix: cachePath=tessdata, cacheMethod=readOnly ===');
const resultB = await runTesseract({
  workerPath: new URL(pathToFileURL(WORKER_SCRIPT)),
  langPath: TESSDATA,
  cacheMethod: 'readOnly',
  cachePath: TESSDATA,
});
if (!resultB.ok) log('B', 'FAIL:', resultB.error);
else log('B', 'OK:', JSON.stringify(resultB));
