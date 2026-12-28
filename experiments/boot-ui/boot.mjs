import { createKernel, encodeSnapshot, decodeSnapshot } from '/sdk/web.mjs';
import { readPanel, touch, home, installWheelInput } from './panel.mjs';
import { installKeyboardInput } from './keyboard.mjs';

const canvas = document.querySelector('canvas');
const ctx = canvas.getContext('2d', { alpha: false });
const status = document.querySelector('#status');
const log = document.querySelector('#log');
const homeButton = document.querySelector('#home');
const saveButton = document.querySelector('#save');
const suspendButton = document.querySelector('#suspend');
const syncButton = document.querySelector('#sync');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let writer, activePointer, frame, pendingLog = '', logTimer;

function appendLog(text) {
  console.log(text.trimEnd());
  pendingLog = (pendingLog + text).slice(-60000);
  if (logTimer) return;
  logTimer = setTimeout(() => {
    log.textContent = (log.textContent + pendingLog).slice(-60000);
    if (log.parentElement.open) log.scrollTop = log.scrollHeight;
    pendingLog = '';
    logTimer = undefined;
  }, 200);
}

async function logStream(stream) {
  for await (const text of stream.pipeThrough(new TextDecoderStream())) appendLog(text);
}

function showFrame(image, sequence) {
  if (canvas.width !== image.width || canvas.height !== image.height) {
    canvas.width = image.width;
    canvas.height = image.height;
  }
  ctx.putImageData(image, 0, 0);
  if (frame === undefined) canvas.dispatchEvent(new Event('firstframe'));
  frame = sequence;
  saveButton.disabled = false;
  updatePanelStatus();
}
function updatePanelStatus() {
  const state = canvas.dataset.power === 'off' ? 'Panel off' : 'Panel connected';
  status.textContent = frame === undefined ? state + ' · Waiting for framebuffer' :
    state + ' · ' + canvas.width + ' × ' + canvas.height + ' · Frame ' + frame;
}

let clockOnTouch, clockChange;
function beginTouch() {
  if (!clockOnTouch) return;
  const vm = clockOnTouch;
  clockOnTouch = undefined;
  clockChange = vm.setGuestClockRate(0.125)
    .then(clock => appendLog('First-touch guest clock ' + JSON.stringify(clock) + '\n'))
    .catch(e => appendLog('Guest clock switch failed ' + e.message + '\n'))
    .finally(() => { clockChange = undefined; });
}
async function send(packet) {
  const link = writer;
  if (!link) return;
  try {
    if (clockChange) await clockChange;
    if (writer === link) await link.write(packet);
  } catch (e) { appendLog('Input failed: ' + e.message + '\n'); }
}
const keyboard = installKeyboardInput(canvas, () =>
  writer && frame !== undefined ? packet => send(packet) : undefined);
const cancelWheel = installWheelInput(canvas, () =>
  writer && frame !== undefined && activePointer === undefined ? packet => {
    beginTouch();
    return send(packet);
  } : undefined);
window.addEventListener('blur', cancelWheel);
for (const [type, phase] of [['pointerdown', 0], ['pointermove', 1], ['pointerup', 2], ['pointercancel', 3]]) {
  canvas.addEventListener(type, event => {
    if (!writer || frame === undefined) return;
    if (phase === 0 && activePointer === undefined && event.button === 0) {
      cancelWheel();
      beginTouch();
      activePointer = event.pointerId;
      canvas.setPointerCapture(activePointer);
    }
    if (activePointer !== event.pointerId) return;
    const rect = canvas.getBoundingClientRect();
    const clamp = n => Math.max(0, Math.min(1, n));
    send(touch(phase, clamp((event.clientX - rect.left) / rect.width), clamp((event.clientY - rect.top) / rect.height)));
    if (phase >= 2) activePointer = undefined;
  });
}
homeButton.addEventListener('click', async () => {
  const link = writer;
  if (!link) return;
  homeButton.disabled = true;
  send(home(true));
  await wait(80);
  if (writer === link) {
    send(home(false));
    homeButton.disabled = false;
  }
});
saveButton.addEventListener('click', () => {
  const name = 'unios-frame-' + frame + '.png';
  canvas.toBlob(blob => {
    if (!blob) return appendLog('PNG export failed\n');
    const link = document.createElement('a');
    link.download = name;
    link.href = URL.createObjectURL(blob);
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  }, 'image/png');
});

async function followPanel(vm, signal, preferShared) {
  const power = (on, hz) => {
    canvas.dataset.refreshHz = String(hz);
    canvas.dataset.power = on ? 'on' : 'off';
    updatePanelStatus();
  };
  const retryable = e => ['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET'].includes(e.code);
  while (!signal.aborted) {
    let socket, shared = false;
    try {
      if (preferShared && vm.shm?.inPlace) {
        try {
          socket = await vm.connect(27044, { timeout: 5000, signal });
          shared = true;
        } catch (e) {
          if (!retryable(e)) throw e;
        }
      }
      socket ??= await vm.connect(27042, { timeout: 5000, signal });
      if (signal.aborted) return;
      writer = socket.writable.getWriter();
      keyboard.connected();
      homeButton.disabled = false;
      updatePanelStatus();
      canvas.dataset.transport = shared ? 'shm' : 'tcp';
      if (shared) {
        const { readSharedPanel } = await import('./scanout.mjs');
        await readSharedPanel(vm, socket.readable, writer, power, showFrame);
      } else {
        await readPanel(socket.readable, power, showFrame);
      }
    } catch (e) {
      if (signal.aborted) return;
      if (!socket && !retryable(e)) throw e;
      if (socket) appendLog('Panel disconnected: ' + e.message + '\n');
      if (shared) preferShared = false;
    } finally {
      cancelWheel();
      keyboard.disconnected();
      writer?.releaseLock();
      writer = undefined;
      homeButton.disabled = true;
      activePointer = undefined;
      await socket?.close().catch(() => {});
    }
    if (!signal.aborted) {
      status.textContent = 'Waiting for iDroid panel on port 27042...';
      await wait(1200);
    }
  }
}

let inspectGuest, lastInspection, activeVM;
let initializingVM;

export async function finishInitialization() {
  const vm = initializingVM;
  if (!vm || vm !== activeVM) throw new Error('No setup VM is running');
  // Open iOS files prevent a normal read-only remount. SysRq-u drains outstanding writes in this disposable VM.
  const mounted = await vm.exec('/bin/sh', ['-ec', `
    sync
    echo u > /proc/sysrq-trigger
    for i in $(seq 1 30); do
      device=$(awk '$2 == "/ios" && $3 == "ext4" && $4 ~ /^ro(,|$)/ { print $1 }' /proc/mounts)
      if test -b "$device"; then echo "$device"; exit 0; fi
      sleep 1
    done
    exit 1
  `], { timeout: 45000 });
  if (mounted.exitCode !== 0 || mounted.signal) throw new Error('Could not remount the initialized iOS disk read-only');
  // Once ext4 is read-only, sync alone may issue no new device flush for the SDK to acknowledge.
  const [persisted, deviceFlush] = await Promise.all([
    vm.sync({ timeout: 60000 }),
    vm.exec('/bin/fsync', [mounted.stdout.trim()], { timeout: 60000 }),
  ]);
  if (!persisted || deviceFlush.exitCode !== 0 || deviceFlush.signal) throw new Error('Initialized disk did not flush');
  return true;
}

export async function setGuestSpeed(rate) {
  if (rate !== 1 && rate !== 0.125) throw new Error('Unsupported guest clock rate');
  if (!activeVM?.setGuestClockRate) throw new Error('Guest clock unavailable');
  clockOnTouch = undefined;
  if (clockChange) await clockChange;
  return activeVM.setGuestClockRate(rate);
}

export async function syncDisk() {
  if (!activeVM) return false;
  return activeVM.sync({ timeout: 60000 });
}
syncButton.addEventListener('click', async () => {
  syncButton.disabled = true;
  try {
    appendLog(await syncDisk() ? 'Guest changes saved\n' : 'Guest disk flush timed out\n');
  } catch (error) {
    appendLog('Guest disk flush failed: ' + error.message + '\n');
  } finally { syncButton.disabled = !activeVM; }
});
export async function inspectBoot() {
  if (!inspectGuest) return lastInspection ?? { phase: 'vm unavailable' };
  lastInspection = await inspectGuest();
  return lastInspection;
}
let inspectImportedApp, inspectGuestInstaller;
export async function inspectAppImport(app) {
  if (!inspectImportedApp) throw new Error('Guest app diagnostics unavailable');
  return inspectImportedApp(app);
}
export async function inspectInstaller(dump = false) {
  if (!inspectGuestInstaller) throw new Error('Guest app diagnostics unavailable');
  return inspectGuestInstaller(dump);
}
export async function inspectExecution() {
  if (!activeVM || !new URLSearchParams(location.search).has('diagnostics')) return undefined;
  const { cpus, jit, cpuLimit } = await activeVM.stats();
  return { cpus, jit, cpuLimit };
}

export async function readLaunchProfile() {
  if (!activeVM || !new URLSearchParams(location.search).has('sampleCpu')) return undefined;
  const report = await activeVM.profile();
  if (!report?.timeSampling) throw new Error('Unkernel CPU sampler unavailable');
  return {
    hz: report.hz, durationMs: report.durationMs, totals: report.totals,
    processes: report.comms,
    mainThreadSamples: report.mainThreadSamples,
    rows: report.rows.filter(r => r.timeSamples || r.kernelSamples)
      .map(r => [r.pid, r.comm, r.pc, r.timeSamples, r.kernelSamples]),
  };
}

export async function inspectLaunch() {
  if (!activeVM || !new URLSearchParams(location.search).has('launchTrace')) {
    throw new Error('Launch tracing requires an active diagnostic run');
  }
  return activeVM.exec('/bin/sh', ['-c', `
    cat /proc/uptime
    for key in sched_schedstats task_delayacct; do
      printf '%s ' "$key"; cat "/proc/sys/kernel/$key" 2>/dev/null || echo unavailable
    done
    awk '$3 ~ /^(vd|wd)[a-z]$|^zram[0-9]+$/ {print "disk", $0}' /proc/diskstats
    for name in Preferences backboardd SpringBoard; do
      for pid in $(pidof "$name"); do
        echo "process $name $pid"
        awk '/^(read_bytes|write_bytes):/' /proc/"$pid"/io
        awk '{
          path=FILENAME; sub(/stat$/, "", path)
          tid=$1; sub(/^.*\\) /, "")
          sched="unavailable"; wait="unavailable"
          if ((getline line < (path "schedstat")) > 0) sched=line
          close(path "schedstat")
          if ((getline line < (path "wchan")) > 0) wait=line
          close(path "wchan")
          print "thread", tid, $20, $1, $12, $13, $10, $40, wait, sched
        }' /proc/"$pid"/task/*/stat
      done
    done
    cat /proc/uptime
  `], { timeout: 10000 });
}

const daemonsWithoutHardware = ['com.apple.audiomxd', 'com.apple.heard'];

async function mountGuest(vm) {
  const prep = await vm.exec('/bin/sh', ['-ec', `
    mkdir -p /ios /scratch
    disk=$(awk '$4 ~ /^(wd|vd)[a-z]$/ {print "/dev/"$4; exit}' /proc/partitions)
    test -b "$disk"
    mount -t ext4 -o rw "$disk" /ios
    root=/ios
    if test -s /ios/root/sbin/launchd; then root=/ios/root; fi
    test -s "$root/sbin/launchd" || { echo 'Missing /sbin/launchd in firmware root' >&2; exit 1; }
    rm -f "$root/private/var/idroid/home-ready"
    overrides="$root/private/var/db/com.apple.xpc.launchd/disabled.plist"
    if test -f "$overrides" && grep -q '</dict>' "$overrides"; then
      for label in "$@"; do
        grep -q "<key>$label</key>" "$overrides" || sed -i "s|</dict>|<key>$label</key><true/></dict>|" "$overrides"
      done
    fi
    cp /tools/ikernel /tmp/ikernel
    chmod 755 /tmp/ikernel
    ip link set lo up
    echo "$root"
  `, 'mount-guest', ...daemonsWithoutHardware], { timeout: 60000 });
  if (prep.exitCode !== 0 || prep.signal) throw new Error('Firmware setup: ' + JSON.stringify(prep));
  return prep.stdout.trim();
}

async function discardAndReload(store, message) {
  status.textContent = message;
  suspendButton.hidden = false;
  suspendButton.disabled = false;
  suspendButton.textContent = 'Discard saved session and boot';
  await new Promise((resolve, reject) => {
    suspendButton.onclick = () => {
      suspendButton.disabled = true;
      store.discard().then(resolve, reject);
    };
  });
  location.reload();
}

export async function boot(hostedConfig, options = new URLSearchParams(location.search)) {
  const cpus = Number(options.get('cpus') ?? 2);
  if (!Number.isInteger(cpus) || cpus < 1 || cpus > 16) throw new Error('cpus must be an integer from 1 to 16');
  const refresh = options.has('refresh') ? Number(options.get('refresh')) : undefined;
  const scale = options.get('panelScale');
  const synchronousLayers = options.get('syncLayers') === '1';
  if (scale !== null && !/^[123]$/.test(scale)) throw new Error('panelScale must be 1, 2 or 3');
  if (refresh !== undefined && (!Number.isInteger(refresh) || refresh < 10 || refresh > 240)) {
    throw new Error('refresh must be an integer from 10 to 240 Hz');
  }
  const config = hostedConfig ?? await (await fetch('/config')).json();
  if (options.has('setup') && !config.initializing) throw new Error('Setup requires its own asset server');
  const response = await fetch('/ikernel');
  if (!response.ok) throw new Error('Cannot load ikernel: ' + response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const diskName = 'idroid-' + config.diskId;
  await navigator.locks.request(diskName, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('This firmware is open in another tab');
    let store, saved, published = false;
    const canInspectSession = config.buildId && navigator.storage?.getDirectory && typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';
    if (options.has('suspend') || canInspectSession) {
      const { openSuspendStore } = await import('./suspend.mjs');
      if (!config.buildId) throw new Error('Restart the asset server to enable suspend');
      const pin = JSON.stringify([config.buildId, config.memoryMiB, cpus, refresh, scale,
        options.has('sharedPanel'), options.has('sampleCpu'), options.get('diagnostics'),
        ...(synchronousLayers ? ['CA_DISABLE_ASYNCHRONOUS=1'] : [])]);
      try { store = await openSuspendStore({ diskName, pin, encodeSnapshot, decodeSnapshot }); }
      catch (error) { if (options.has('suspend')) throw error; }
      const state = store ? await store.inspect() : 'empty';
      if (!options.has('suspend') && state === 'empty') store = undefined;
      if (state === 'ready') {
        status.textContent = 'Resuming guest memory…';
        try { saved = await store.load(); }
        catch (error) { return discardAndReload(store, 'Cannot read saved session: ' + error.message); }
      } else if (state === 'empty' && config.homeSession) {
        try { saved = await config.homeSession(store); }
        catch (error) { appendLog('Published session unavailable: ' + error.message + '\n'); }
        published = Boolean(saved);
      } else if (state !== 'empty') {
        return discardAndReload(store, 'Saved session ' + state + '. Reopen with its original settings or start from disk.');
      }
    }
    const configuration = {
      restore: saved?.snapshot, transferRestore: true,
      shm: options.has('sharedPanel'),
      kernel: location.origin + '/kernel.wasm', initrd: location.origin + '/base.cpio',
      cmdline: 'console=hvc0 rdinit=/init kw.user=root selinux_permissive',
      profile: options.has('sampleCpu') ? { hz: 49, insns: 0 } : undefined,
      worker: true, cpus, memoryMiB: config.memoryMiB, memoryFallbackMiB: [], zram: true, jit: true,
      mounts: { '/tools': { ikernel: bytes } },
      disks: [{ kind: 'http', url: config.diskURL ?? location.origin + '/root.ext4', persist: diskName, prefetch: false,
        chunkSize: published ? config.sessionReadBytes : undefined }],
    };
    let vm;
    try { vm = await (config.createKernel ?? createKernel)(configuration); }
    catch (error) {
      if (published) return location.reload();
      if (saved) return discardAndReload(store, 'Resume failed: ' + error.message + '. Reload to retry.');
      throw error;
    }
    const connection = new AbortController();
    activeVM = vm;
    if (options.has('setup')) initializingVM = vm;
    if (options.has('adaptiveClock') && typeof vm.setGuestClockRate === 'function') clockOnTouch = vm;
    syncButton.disabled = false;
    const appFile = document.querySelector('#app-bundle');
    const appButton = document.querySelector('#choose-app');
    let panel, ended, saving, restoreError, suspended = false;
    try {
      if (saved && !options.has('adaptiveClock') && typeof vm.setGuestClockRate === 'function') {
        await vm.setGuestClockRate(1);
      }
      appendLog('Linux guest: ' + vm.memoryMiB + ' MiB\n');
      const root = saved?.state.root ?? await mountGuest(vm);
      const diagnostics = options.has('diagnostics');
      if (diagnostics) inspectGuest = async () => {
        const r = await vm.exec('/bin/sh', ['-c', [
          'cd "$1" || exit 1',
          'for f in private/var/idroid/home-ready private/var/tmp/unios-mach-client.log private/var/tmp/unios-mach-service.log; do if test -f "$f"; then echo "$f"; tail -5 "$f"; fi; done',
          'for f in private/var/log/com.apple.xpc.launchd/launchd.log; do if test -f "$f"; then echo "$f"; tail -12 "$f"; fi; done',
          'ls -l private/var/mobile/Library/SpringBoard/IconState.plist 2>/dev/null',
          'for name in lsd SpringBoard backboardd Preferences; do for pid in $(pidof "$name"); do echo "TASK $name $pid"; awk \'{print "state", $3, "user_ticks", $14, "sys_ticks", $15, "minor_faults", $10, "major_faults", $12, "threads", $20}\' /proc/"$pid"/stat; grep -E "^(rchar|wchar|read_bytes|write_bytes):" /proc/"$pid"/io; done; done',
          'echo PROCESSES; ps -o pid,ppid,comm | tail -250',
          'grep -E "^(MemAvailable|MemFree|SwapFree|SwapTotal):" /proc/meminfo',
        ].join('; '), 'inspect', root], { timeout: 30000 });
        return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
      };
      const args = ['--root', root, '--scratch', '/scratch', '--panel-port', '27042'];
      if (synchronousLayers) args.push('--guest-env', 'CA_DISABLE_ASYNCHRONOUS=1');
      if (scale !== null) args.push('--panel-scale', scale);
      if (refresh !== undefined) args.push('--refresh', String(refresh));
      if (diagnostics && options.get('diagnostics') !== 'quiet') {
        args.push('--log', options.get('diagnostics') === 'verbose' ? 'load,missing' : 'load');
      }
      const child = saved ? await vm.attach(saved.state.sessionId) :
        await vm.spawn('/tmp/ikernel', [...args, '/sbin/launchd'], store ? { detachable: true } : { pty: false });
      if (saved) {
        await store.discard();
        canvas.dataset.resumedSession = child.sessionId;
        appendLog('Resumed ikernel session ' + child.sessionId + '\n');
        saved = undefined;
        delete configuration.restore;
      }
      if (store && child.sessionId) {
        suspendButton.hidden = suspendButton.disabled = false;
        suspendButton.textContent = 'Suspend';
        suspendButton.onclick = () => {
          suspendButton.disabled = true;
          if (appButton) appButton.disabled = true;
          status.textContent = 'Saving guest memory…';
          const capture = options.has('capture');
          // Apps map about 1 GB of files that dropCaches cannot free. The kernel stops with an error once none are left.
          const reclaimed = capture ? vm.exec('/bin/sh', ['-c', 'echo 2G > /sys/fs/cgroup/memory.reclaim'], { timeout: 120000 }) : undefined;
          saving = Promise.resolve(reclaimed).then(() => store.save(vm, { sessionId: child.sessionId, root }, { dropCaches: capture })).then(() => {
            suspended = true;
          }, error => {
            appendLog('Suspend failed: ' + error.message + '\n');
            updatePanelStatus();
            saving = undefined;
            suspendButton.disabled = false;
            if (appButton) appButton.disabled = false;
          });
        };
      }
      appendLog('Started ikernel, pid ' + child.pid + ', root ' + root + ', guest program /sbin/launchd\n');
      if (appFile && appButton) {
        if (diagnostics) {
          inspectImportedApp = async app => {
            const { inspectAppBundle } = await import('./app-bundle.mjs');
            return inspectAppBundle(vm, root, app);
          };
          inspectGuestInstaller = async dump => {
            const { inspectAppInstaller } = await import('./app-bundle.mjs');
            return inspectAppInstaller(vm, root, dump);
          };
        }
        appButton.disabled = false;
        appButton.onclick = () => appFile.click();
        appFile.onchange = async () => {
          if (!appFile.files.length || saving || appButton.disabled) return;
          appButton.disabled = true;
          const canSuspend = !suspendButton.disabled;
          suspendButton.disabled = true;
          const notice = document.querySelector('#app-result');
          try {
            delete notice.dataset.ticket;
            delete notice.dataset.wake;
            notice.textContent = 'Copying the app to iOS…';
            const { queueAppBundle } = await import('./app-bundle.mjs');
            const { ticket, wake } = await queueAppBundle(vm, root, appFile.files);
            notice.dataset.ticket = ticket;
            notice.dataset.wake = wake;
            notice.textContent = 'Queued for the iOS app installer.';
          } catch (error) { notice.textContent = error.message; }
          finally {
            appFile.value = '';
            if (vm === activeVM && !saving) {
              appButton.disabled = false;
              if (canSuspend) suspendButton.disabled = false;
            }
          }
        };
      }
      status.textContent = 'Waiting for iDroid panel on port 27042...';
      panel = followPanel(vm, connection.signal, options.has('sharedPanel')).catch(e => {
        status.textContent = 'Panel error: ' + e.message;
        appendLog(status.textContent + '\n');
      });
      const streams = child.output ? [child.output] : [child.stdout, child.stderr];
      try {
        [ended] = await Promise.all([child.ended, ...streams.map(logStream)]);
      } finally {
        if (saving) await saving;
      }
      connection.abort();
      if (diagnostics && !suspended) await inspectBoot().catch(e => appendLog('Final guest inspection: ' + e.message + '\n'));
      if (!suspended) await syncDisk().catch(() => {});
    } catch (error) {
      if (!saved) throw error;
      restoreError = error;
    } finally {
      connection.abort();
      if (appButton) appButton.disabled = true;
      if (appFile) appFile.onchange = null;
      inspectImportedApp = undefined;
      inspectGuestInstaller = undefined;
      inspectGuest = undefined;
      initializingVM = undefined;
      activeVM = undefined;
      clockOnTouch = undefined;
      syncButton.disabled = true;
      await vm.stop();
      await panel;
    }
    if (restoreError && published) return location.reload();
    if (restoreError) return discardAndReload(store, 'Cannot reattach saved session: ' + restoreError.message);
    if (suspended) {
      status.textContent = 'Suspended on this device';
      suspendButton.textContent = 'Resume';
      suspendButton.disabled = false;
      suspendButton.onclick = () => location.reload();
    } else {
      suspendButton.hidden = true;
      status.textContent = 'ikernel ended: ' + JSON.stringify(ended);
    }
  });
}
if (!document.documentElement.hasAttribute('data-hosted')) boot().catch(error => {
  status.textContent = 'Boot failed: ' + error.message;
  appendLog(status.textContent + '\n');
});
