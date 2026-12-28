import { importFolder } from './import-folder.mjs';
import { registerDiskWorker, restoreDisk, importRawDisk, mountChunkDirectory, mountHostedDisk, watchDownload } from './disk.mjs';
import { sampleFrame } from './home-frame.mjs';
import { streamMessage, unitBytes } from './disk-stream.mjs';

const el = id => document.getElementById(id);
const canvas = document.querySelector('canvas');
const settingsKey = 'unios-settings';
const nextBootKey = 'unios-next-boot';
const settingChoices = { cpus: ['2', '4', '6'], memory: ['1536', '2560'], panelScale: ['1', '2', '3'] };
const settingDefaults = { cpus: '6', memory: '2560', panelScale: '2' };
const expectedBootSeconds = 82;
let opening = false, running = false, runtime, bootStarted;

const message = text => { el('notice').textContent = text; };
const progress = text => { el('progress').textContent = text; };

function storageValue(storage, key) {
  try { return storage.getItem(key); } catch { return null; }
}
function setStorageValue(storage, key, value) {
  try { value === null ? storage.removeItem(key) : storage.setItem(key, value); } catch {}
}

function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(storageValue(localStorage, settingsKey)) ?? {}; } catch {}
  const settings = {};
  for (const [name, choices] of Object.entries(settingChoices)) {
    settings[name] = choices.includes(saved[name]) ? saved[name] : settingDefaults[name];
  }
  return settings;
}

function clock(seconds) {
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
}

function showCover(title, note) {
  el('cover').hidden = false;
  el('cover').classList.remove('fading');
  el('cover-title').textContent = title;
  el('cover-note').textContent = note;
}
function showCoverDownload(fraction, percent) {
  el('cover-download').hidden = false;
  el('cover-meter').style.setProperty('--fill', String(fraction));
  el('cover-meter').setAttribute('aria-valuenow', String(percent));
  el('cover-percent').textContent = percent + '%';
}
function hideCover() {
  const cover = el('cover');
  if (cover.hidden || cover.classList.contains('fading')) return;
  cover.classList.add('fading');
  setTimeout(() => { cover.hidden = true; }, 600);
}
function fail(text) {
  el('cover').hidden = true;
  el('failure').hidden = false;
  el('failure-text').textContent = text;
}

let clockTimer;
function startBootClock() {
  bootStarted = performance.now();
  el('expect-boot').classList.add('running');
  const tick = () => {
    const seconds = (performance.now() - bootStarted) / 1000;
    el('expect-clock').textContent = clock(seconds) + ' elapsed';
    el('expect-boot').style.setProperty('--fill', String(Math.min(seconds / expectedBootSeconds, 1)));
  };
  tick();
  clockTimer = setInterval(tick, 1000);
}
function stopBootClock(text) {
  clearInterval(clockTimer);
  el('stage').classList.add('lit');
  el('expect-boot').classList.remove('running');
  el('expect-boot').classList.add('done');
  el('expect-boot').style.setProperty('--fill', '1');
  el('expect-clock').textContent = text;
}

async function folderDisk(handle) {
  if (!el('copy').checked) return mountChunkDirectory(handle);
  message('Checking folder for import…');
  let last = -1;
  return importFolder(handle, (bytes, total) => {
    const pct = Math.floor(100 * bytes / total);
    if (pct !== last) message('Copying compressed disk to this browser · ' + pct + '%');
    last = pct;
  });
}
function busy(value) {
  for (const id of ['folder', 'file', 'allow']) el(id).disabled = value;
}
async function openDisk(operation) {
  if (opening || running) return;
  opening = true;
  busy(true);
  try {
    await navigator.locks.request('unios-hosted-installation', { ifAvailable: true }, async lock => {
      if (!lock) throw new Error('UniOS is already open in another tab. Close it, then reload this page.');
      await runDisk(operation);
    });
  } catch (error) {
    if (error.name !== 'AbortError') {
      message(error.message);
      if (!el('own-disk').open) fail(error.message);
    }
  } finally { opening = false; busy(false); }
}

function suspendFileName(diskId) {
  return 'unios-suspend-idroid-' + diskId + '.bin';
}
async function forgetDisk(diskId, { overlay = true } = {}) {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(suspendFileName(diskId)).catch(error => {
    if (error.name !== 'NotFoundError') throw error;
  });
  if (!overlay) return;
  const { forgetTranslations } = await import('./translation-cache.mjs');
  await forgetTranslations(diskId);
  const { resetHttpDisk } = await import('./sdk/web.mjs');
  await resetHttpDisk('idroid-' + diskId);
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('unios-initialized:') && key.endsWith(':' + diskId)) setStorageValue(localStorage, key, null);
  }
}

function showDisk(disk) {
  const hosted = disk.kind === 'remote';
  el('disk-name').textContent = hosted ? 'UniOS disk' : disk.name || 'Your disk';
  el('disk-hosted').hidden = hosted || !runtime.disk;
  el('disk-own').hidden = !hosted;
}

async function runDisk(operation) {
  const disk = await operation();
  if (!disk) {
    message('Choose a disk to begin.');
    el('cover').hidden = true;
    el('own-disk').showModal();
    return;
  }
  if (disk.permission && disk.permission !== 'granted') {
    el('allow').hidden = false;
    message('Allow this site to read your saved disk folder.');
    el('cover').hidden = true;
    if (!el('own-disk').open) el('own-disk').showModal();
    return;
  }
  if (el('own-disk').open) el('own-disk').close();
  el('cover').hidden = false;
  if (disk.previous?.kind === 'remote') await forgetDisk(disk.previous.id);
  const pending = storageValue(sessionStorage, nextBootKey);
  setStorageValue(sessionStorage, nextBootKey, null);
  if (pending === 'erase') await forgetDisk(disk.id);
  else if (pending === 'restart' || pending === 'reboot') await forgetDisk(disk.id, { overlay: false });
  showDisk(disk);

  showCover('Starting iOS', 'Checking the disk…');
  const probe = await fetch(disk.url, { headers: { Range: 'bytes=0-511' } });
  if (probe.status !== 206 || (await probe.arrayBuffer()).byteLength !== 512)
    throw new Error('The disk reader did not return the first sector. Reload to retry.');
  const { boot, inspectBoot, syncDisk, setGuestSpeed } = await import('./boot.mjs');
  const settings = loadSettings();
  const options = new URLSearchParams(location.search);
  for (const [k, v] of Object.entries({ ...settings, suspend: '1', sharedPanel: '1', diagnostics: 'quiet', syncLayers: '1' }))
    if (!options.has(k)) options.set(k, v);
  const memoryMiB = Number(options.get('memory'));
  if (!settingChoices.memory.includes(options.get('memory'))) throw new Error('memory must be 1536 or 2560');
  showSettings(options);

  running = true;
  window.unios = { syncDisk };
  const speed = el('speed');
  for (const button of speed.querySelectorAll('button')) {
    button.onclick = async () => {
      if (button.getAttribute('aria-pressed') === 'true' || button.value === 'auto') return;
      for (const b of speed.querySelectorAll('button')) b.disabled = true;
      try {
        await setGuestSpeed(Number(button.value));
        for (const b of speed.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b === button));
      } catch (error) { progress(error.message); }
      finally { for (const b of speed.querySelectorAll('button')) b.disabled = b.value === 'auto'; }
    };
  }

  const receipt = 'unios-initialized:' + runtime.buildId + ':' + disk.id;
  const known = storageValue(localStorage, receipt);
  const session = disk.kind === 'remote' && !known && !options.has('capture') ? runtime.session : undefined;
  const firstBootNote = 'First boot: about 1.2\u00a0GB to download.';
  showCover(known ? 'Opening iOS' : 'Starting iOS',
    known ? 'Opening your saved disk.' : session ? `First visit: about ${Math.round(session.bytes / 1e6)}\u00a0MB to download.` : firstBootNote);
  progress(known ? 'Opening your saved disk…' : 'Booting iOS…');
  let screenOn = false, downloaded;
  const showDownloaded = () => progress(`Booting iOS · ${downloaded}% downloaded`);
  const onDownload = fraction => {
    const percent = Math.floor(fraction * 100);
    if (percent === downloaded) return;
    downloaded = percent;
    showCoverDownload(fraction, percent);
    if (screenOn) showDownloaded();
  };
  let stopDownload = () => {};
  const watchDisk = () => { stopDownload = watchDownload(disk.id, onDownload); };
  if (disk.kind === 'remote' && !known && !session) watchDisk();
  startBootClock();
  canvas.addEventListener('firstframe', () => {
    screenOn = true;
    if (downloaded !== undefined) showDownloaded();
    hideCover();
    for (const b of speed.querySelectorAll('button')) b.disabled = b.value === 'auto';
    if (canvas.dataset.resumedSession && known) {
      clearTimeout(readyTimer);
      stopBootClock('Resumed in ' + clock((performance.now() - bootStarted) / 1000));
      stopDownload();
      progress('Resumed your saved session.');
    } else if (canvas.dataset.resumedSession) {
      clearTimeout(readyTimer);
      checkReady();
    }
  }, { once: true });

  let ended = false;
  async function checkReady() {
    if (ended) return;
    if (canvas.dataset.resumedSession && known) return;
    try {
      if (sampleFrame(Number(options.get('panelScale'))).home && /^private\/var\/idroid\/home-ready\r?\n1\r?$/m.test((await inspectBoot()).stdout)) {
        stopBootClock('Home in ' + clock((performance.now() - bootStarted) / 1000));
        if (await syncDisk()) {
          setStorageValue(localStorage, receipt, '1');
          stopDownload();
          progress('Ready. Tap an icon and give it a few seconds.');
          return;
        }
      }
    } catch (error) { console.warn('Readiness check:', error.message); }
    if (!ended) readyTimer = setTimeout(checkReady, 4000);
  }
  let readyTimer = setTimeout(checkReady, 4000);
  let translations;
  try {
    const config = { ...runtime, memoryMiB, diskId: disk.id, diskURL: disk.url, sessionReadBytes: unitBytes };
    if (session) config.homeSession = async store => {
      const { openHomeSession } = await import('./home-session.mjs');
      let saved;
      try {
        saved = await openHomeSession(session, 'idroid-' + disk.id, store, onDownload);
        if (saved && session.stream) {
          const url = new URL(`disk/${session.id}/${session.layout}/${session.stream}`, import.meta.url).href;
          navigator.serviceWorker.controller.postMessage({ type: streamMessage, url });
        }
      }
      finally {
        if (!saved) {
          showCover('Starting iOS', firstBootNote);
          watchDisk();
        }
      }
      return saved;
    };
    const mode = options.get('translationCache');
    if (mode === '1' || mode === 'measure') {
      const [{ translationSession }, { createKernel }] = await Promise.all([
        import('./translation-cache.mjs'), import('./sdk/translation-sdk.mjs'),
      ]);
      translations = translationSession({ build: [runtime.buildId, runtime.translationBuildId], disk: disk.id,
        memory: memoryMiB, cpus: Number(options.get('cpus')), mode });
      config.createKernel = opts => createKernel(opts, translations.profile);
      window.unios.translationStats = translations.stats;
    }
    await boot(config, options);
  }
  finally {
    await translations?.close().catch(error => console.warn('Translation cache flush failed', error));
    stopDownload();
    ended = true;
    clearTimeout(readyTimer);
    running = false;
    clearInterval(clockTimer);
    for (const b of speed.querySelectorAll('button')) b.disabled = true;
    progress(el('status').textContent.startsWith('Suspended') ? 'Suspended. Reload or press Resume to continue.' : 'iOS stopped. Reboot to start again.');
  }
}

function showSettings(options) {
  for (const group of document.querySelectorAll('[data-setting]')) {
    for (const button of group.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.value === options.get(group.dataset.setting)));
    }
  }
  const adaptive = options.has('adaptiveClock');
  for (const b of el('speed').querySelectorAll('button')) {
    if (b.value === 'auto') b.hidden = !adaptive;
    b.setAttribute('aria-pressed', String(b.value === (adaptive ? 'auto' : '1')));
    b.disabled = true;
  }
}

function confirmAction(text, action) {
  return new Promise(resolve => {
    const dialog = el('confirm');
    el('confirm-text').textContent = text;
    el('confirm-ok').textContent = action;
    dialog.returnValue = '';
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
    dialog.showModal();
  });
}

async function restart(kind, note) {
  setStorageValue(sessionStorage, nextBootKey, kind);
  if (running && window.unios) {
    progress(note);
    await window.unios.syncDisk().catch(() => {});
  }
  location.reload();
}

for (const group of document.querySelectorAll('[data-setting]')) {
  for (const button of group.querySelectorAll('button')) {
    button.addEventListener('click', async () => {
      if (button.getAttribute('aria-pressed') === 'true') return;
      const settings = loadSettings();
      settings[group.dataset.setting] = button.value;
      setStorageValue(localStorage, settingsKey, JSON.stringify(settings));
      const url = new URL(location.href);
      url.searchParams.delete(group.dataset.setting);
      history.replaceState(null, '', url);
      for (const b of group.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b === button));
      await restart('restart', 'Saving the disk before restarting…');
    });
  }
}
el('reboot').onclick = () => restart('reboot', 'Saving the disk before rebooting…');
el('erase').onclick = async () => {
  if (await confirmAction('Erase deletes your iOS changes and saved session in this browser. The next boot starts from the original disk.', 'Erase'))
    await restart('erase', 'Erasing…');
};
el('failure-reload').onclick = () => location.reload();
el('disk-own').onclick = async () => {
  if (running && !await confirmAction('Choosing your own disk stops iOS. Your changes to the UniOS disk stay in this browser.', 'Stop iOS')) return;
  setStorageValue(sessionStorage, nextBootKey, 'own-disk');
  if (running) await window.unios.syncDisk().catch(() => {});
  location.reload();
};
el('disk-hosted').onclick = async () => {
  if (running && !await confirmAction('Switching to the UniOS disk stops iOS. Your own disk files are not changed.', 'Switch')) return;
  setStorageValue(sessionStorage, nextBootKey, 'hosted-disk');
  if (running) await window.unios.syncDisk().catch(() => {});
  location.reload();
};

el('file').onclick = () => el('raw').click();
el('raw').onchange = () => {
  const file = el('raw').files[0];
  if (file) openDisk(() => importRawDisk(file, { onProgress: ({ written, total }) =>
    message('Importing disk · ' + Math.floor(100 * written / total) + '%') }));
};
el('folder').hidden = !window.showDirectoryPicker;
el('folder').onclick = () => {
  const selection = showDirectoryPicker({ mode: 'read' });
  openDisk(async () => folderDisk(await selection));
};
el('allow').onclick = () => openDisk(() => restoreDisk({ requestPermission: true }));
el('picker').ondragover = event => event.preventDefault();
el('picker').ondrop = event => {
  event.preventDefault();
  const handle = event.dataTransfer.items[0]?.getAsFileSystemHandle?.();
  if (handle) openDisk(async () => {
    const item = await handle;
    if (item?.kind !== 'directory') throw new Error('Drop a prepared disk folder or use Import ext4 file.');
    return folderDisk(item);
  });
};

async function showStorage() {
  try {
    const { usage } = await navigator.storage.estimate();
    el('storage').textContent = (usage / 1e9).toFixed(usage < 1e10 ? 2 : 1) + ' GB in this browser';
  } catch { el('storage').textContent = 'Unknown'; }
}

async function chooseDisk() {
  const pending = storageValue(sessionStorage, nextBootKey);
  if (pending === 'own-disk') {
    setStorageValue(sessionStorage, nextBootKey, null);
    return null;
  }
  const saved = await restoreDisk();
  const hostedId = runtime.disk && 'hosted-' + runtime.disk.id;
  if (pending === 'hosted-disk') setStorageValue(sessionStorage, nextBootKey, null);
  else if (saved && (saved.kind !== 'remote' || saved.id === hostedId)) return saved;
  if (!runtime.disk) return saved?.kind === 'remote' ? null : saved;
  navigator.storage.persist().catch(() => false);
  return mountHostedDisk(runtime.disk);
}

busy(true);
showSettings(new URLSearchParams(Object.entries(loadSettings())));
showStorage();
setInterval(showStorage, 30000);
try {
  if (!window.crossOriginIsolated && !navigator.serviceWorker) throw new Error('Open UniOS over HTTPS in desktop Chrome or Edge.');
  await registerDiskWorker();
  if (!crossOriginIsolated) throw new Error('This page requires HTTPS with cross-origin isolation enabled.');
  const response = await fetch('./runtime.json');
  if (!response.ok) throw new Error('Cannot load the runtime manifest. Reload to retry.');
  runtime = await response.json();
  await openDisk(chooseDisk);
} catch (error) { fail(error.message); busy(true); }
