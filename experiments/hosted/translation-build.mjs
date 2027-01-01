import { createHash } from 'node:crypto';

// The release embeds its clock-patched SMP workers as quoted JavaScript.
function takeWorker(source, call) {
  const site = call + '"const CLOCK';
  const offset = source.indexOf(site);
  if (offset < 0 || source.indexOf(site, offset + 1) !== -1) throw new Error('Unrecognized worker site: ' + call);
  const start = offset + call.length;
  const literal = /^"(?:[^"\\]|\\.)*"/s.exec(source.slice(start))?.[0];
  if (!literal || source[start + literal.length] !== ')') throw new Error('Unrecognized worker source');
  return { code: JSON.parse(literal), replace: replacement =>
    source.slice(0, offset) + replacement + source.slice(start + literal.length + 1) };
}

function once(source, before, after) {
  if (source.split(before).length !== 2) throw new Error('Unrecognized SDK hook: ' + before);
  return source.replace(before, () => after);
}

export const translationAssets = ['sdk/translation-sdk.mjs', 'sdk/translation-primary.mjs', 'sdk/translation-secondary.mjs'];

export const clockSdkHash = '7c7ac1d7ec3f8aa4012428e0aeb964df601c5e78832e7710580066af824ed501';
export const hostedSdkHash = 'db4dea1d095ab529a4720426eb399124a43cd46738e6bf750b1c0689812caf31';

export function hostedSdk(sdk) {
  if (createHash('sha256').update(sdk).digest('hex') !== clockSdkHash) {
    throw new Error('Expected the pinned clock-patched browser SDK');
  }
  const main = takeWorker(sdk, 'inlineWorkerUrl(');
  // The hosted disk is immutable and already cached by the service worker.
  // Keep the worker's recent reads, plus any ranges still waiting for assembly.
  const reader = `
    #reads = new Set();
    #trim() {
      const limit = 256 * 1024 * 1024 / this.chunkSize;
      if (this.chunks.size <= limit || !this.url.includes('?disk=hosted-')) return;
      outer: for (const key of this.chunks.keys()) {
        for (const [first, last] of this.#reads) {
          if (first <= key && key <= last) continue outer;
        }
        this.chunks.delete(key);
        if (this.chunks.size <= limit) break;
      }
    }
    read(offset, length) {
      const result = this.#read(offset, length);
      if (!(result instanceof Promise)) return result;
      const range = [Math.floor(offset / this.chunkSize), Math.floor((offset + length - 1) / this.chunkSize)];
      this.#reads.add(range);
      return result.finally(() => {
        this.#reads.delete(range);
        this.#trim();
      });
    }
  `;
  let worker = once(main.code, 'read(e,t){let n=this.chunkSize,', reader + '#read(e,t){let n=this.chunkSize,');
  worker = once(worker, 'this.chunks.set(e,t)', 'this.chunks.set(e,t);this.#trim()');
  return main.replace('inlineWorkerUrl(' + JSON.stringify(worker) + ')');
}

export function translationBundle(sdk) {
  if (createHash('sha256').update(sdk).digest('hex') !== hostedSdkHash) sdk = hostedSdk(sdk);
  const main = takeWorker(sdk, 'inlineWorkerUrl(');
  const child = takeWorker(main.code, 'Bd(');
  const preamble = "import { workerTranslations } from '../translation-cache.mjs';\nconst translations = workerTranslations();\n";
  const instrument = source => preamble + once(once(once(source,
    'new WebAssembly.Module(c.buffer instanceof ArrayBuffer?l:l.slice())', 'translations.module(l)'),
    'new WebAssembly.Instance(u,{env:{memory:c,table:a}})', 'translations.instance(u,{env:{memory:c,table:a}})'),
    'r&1&&f(0n,0n,0n,0n)', 'r&1&&translations.warm(f)');
  let primary = child.replace("new URL('translation-secondary.mjs',import.meta.url)");
  primary = once(primary, 't.postMessage(e),{listen', 't.postMessage({uniosTranslations:translations.forCpu(e.cpu)}),t.postMessage(e),{listen');
  primary = once(primary, 'ge=async e=>{let i;', 'ge=async e=>{await translations.ready;let i;');
  const secondary = once(child.code, 'async function E(n,r,i={}){', 'async function E(n,r,i={}){await translations.ready;');
  let web = main.replace("new URL('translation-primary.mjs',import.meta.url)");
  web = once(web, 'function spawnWebWorker()', 'function spawnWebWorker(profile)');
  web = once(web, 'const url = blobUrl$1;', 'w.postMessage({uniosTranslations:profile});\n  const url = blobUrl$1;');
  web = once(web, 'function createKernel(opts = {})', 'function createKernel(opts, profile)');
  web = once(web, 'return createKernelOn(platform, opts);', `if (!opts.worker || !profile) throw new Error('Translation cache requires a worker profile');
  return createKernelOn({ ...platform, spawnWorker: () => spawnWebWorker(profile) }, opts);`);
  return new Map([[translationAssets[0], web], [translationAssets[1], instrument(primary)], [translationAssets[2], instrument(secondary)]]);
}
