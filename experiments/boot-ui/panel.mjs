const frameTag = 0x42464449, powerTag = 0x57504449;
const touchTag = 0x43544449, keyTag = 0x594b4449;

// TCP can split either the header or a row at any byte.
export async function readPanel(stream, onPower, onFrame) {
  const header = new Uint8Array(16);
  const fields = new DataView(header.buffer);
  let target = header, used = 0, image, sequence;
  for await (const chunk of stream) {
    for (let offset = 0; offset < chunk.length;) {
      const n = Math.min(chunk.length - offset, target.length - used);
      target.set(chunk.subarray(offset, offset + n), used);
      offset += n;
      used += n;
      if (used !== target.length) continue;
      used = 0;
      if (target !== header) {
        onFrame(image, sequence);
        target = header;
        continue;
      }
      const tag = fields.getUint32(0, true);
      if (tag === powerTag) {
        onPower(Boolean(fields.getUint32(4, true)), fields.getUint32(8, true));
        continue;
      }
      const width = fields.getUint32(4, true);
      const height = fields.getUint32(8, true);
      sequence = fields.getUint32(12, true);
      if (tag !== frameTag || !width || !height || width * height > 16 * 1024 * 1024) {
        throw new Error('Invalid iDroid panel header');
      }
      // The canvas consumes each complete frame synchronously.
      if (image?.width !== width || image.height !== height) image = new ImageData(width, height);
      target = image.data;
    }
  }
  if (target !== header || used) throw new Error('Truncated iDroid panel message');
}

export function touch(phase, x, y) {
  const packet = new DataView(new ArrayBuffer(20));
  packet.setUint32(0, touchTag, true);
  packet.setUint32(8, phase, true);
  packet.setFloat32(12, x, true);
  packet.setFloat32(16, y, true);
  return new Uint8Array(packet.buffer);
}

export function home(down) {
  const packet = new DataView(new ArrayBuffer(20));
  packet.setUint32(0, keyTag, true);
  packet.setUint32(4, 0x0c, true);
  packet.setUint32(8, 0x40, true);
  packet.setUint32(12, Number(down), true);
  return new Uint8Array(packet.buffer);
}

export function wake(seq) {
  const packet = new DataView(new ArrayBuffer(20));
  packet.setUint32(0, 0x4b574449, true); // IDWK
  packet.setUint32(4, seq, true);
  return new Uint8Array(packet.buffer);
}

export function installWheelInput(canvas, getLink) {
  let drag, timer;
  function finish(cancel = false) {
    clearTimeout(timer);
    if (!drag) return;
    const { send, x, y } = drag;
    drag = undefined;
    send(touch(cancel ? 3 : 2, x, y));
  }
  function move() {
    if (!drag) return;
    const distance = drag.target - drag.y;
    // A single large wheel delta must cross the digitizer in separate samples.
    drag.y = Math.abs(distance) <= .02 ? drag.target : drag.y + Math.sign(distance) * .02;
    drag.send(touch(1, drag.x, drag.y));
    timer = setTimeout(drag.y === drag.target ? finish : move, drag.y === drag.target ? 240 : 65);
  }
  canvas.addEventListener('wheel', event => {
    if (event.ctrlKey || !event.deltaY) return;
    const send = getLink();
    if (!send) return;
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
    const delta = event.deltaY * unit / rect.height;
    if (!drag) {
      // Start away from iOS screen edges so a long scroll has room to travel.
      const x = Math.max(.08, Math.min(.92, (event.clientX - rect.left) / rect.width));
      const y = delta > 0 ? .78 : .28;
      drag = { send, x, y, target: y };
      send(touch(0, x, y));
    }
    const previous = drag.target;
    drag.target = Math.max(.12, Math.min(.88, previous - delta));
    if (drag.target === previous && drag.y === previous) {
      finish();
      return;
    }
    if (drag.y === previous) {
      clearTimeout(timer);
      timer = setTimeout(move, 30);
    }
  }, { passive: false });
  return () => finish(true);
}
