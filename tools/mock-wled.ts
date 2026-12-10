// Fake WLED controllers for development and testing without real hardware.
//
//   npm run mock               -> 2 devices on ports 9001, 9002
//   npm run mock -- 3 9100     -> 3 devices on ports 9100-9102
//   MOCK_MDNS=false            -> don't advertise them (the browser tests)
//
// Each device speaks enough of the WLED JSON API, WebSocket and /upload to
// exercise the conductor, and is advertised over mDNS as _wled._tcp.
// To simulate a power cut:  curl -X POST http://127.0.0.1:9002/mock/reboot?down=8

import http from 'node:http';
import Bonjour from 'bonjour-service';
import { WebSocketServer, type WebSocket } from 'ws';

type Json = Record<string, any>;

const EFFECTS = ['Solid', 'Blink', 'Breathe', 'Wipe', 'Wipe Random', 'Random Colors', 'Sweep', 'Dynamic', 'Colorloop', 'Rainbow', 'Scan', 'Scan Dual', 'Fade', 'Theater', 'Theater Rainbow', 'Running', 'Saw', 'Twinkle', 'Dissolve', 'Dissolve Rnd', 'Sparkle', 'Sparkle Dark', 'Sparkle+', 'Strobe', 'Strobe Rainbow', 'Strobe Mega', 'Blink Rainbow', 'Android', 'Chase', 'Chase Random', 'Chase Rainbow', 'Chase Flash', 'Chase Flash Rnd', 'Rainbow Runner', 'Colorful', 'Traffic Light', 'Sweep Random', 'Chase 2', 'Aurora', 'Stream', 'Scanner', 'Lighthouse', 'Fireworks', 'Rain', 'Tetrix', 'Fire Flicker', 'Gradient', 'Loading', 'Rolling Balls', 'Fairy', 'Two Dots', 'Fairytwinkle', 'Running Dual', 'RSVD', 'Chase 3', 'Tri Wipe', 'Tri Fade', 'Lightning', 'ICU', 'Multi Comet', 'Scanner Dual', 'Stream 2', 'Oscillate', 'Pride 2015', 'Juggle', 'Palette', 'Fire 2012', 'Colorwaves', 'Bpm', 'Fill Noise', 'Noise 1', 'Noise 2', 'Noise 3', 'Noise 4', 'Colortwinkles', 'Lake', 'Meteor', 'Meteor Smooth', 'Railway', 'Ripple', 'Twinklefox'];
const PALETTES = ['Default', '* Random Cycle', '* Color 1', '* Colors 1&2', '* Color Gradient', '* Colors Only', 'Party', 'Cloud', 'Lava', 'Ocean', 'Forest', 'Rainbow', 'Rainbow Bands', 'Sunset', 'Rivendell', 'Breeze', 'Red & Blue', 'Yellowout', 'Analogous', 'Splash', 'Pastel', 'Sunset 2', 'Beach', 'Vintage', 'Departure', 'Landscape', 'Beech', 'Sherbet', 'Hult', 'Hult 64', 'Drywet', 'Jul', 'Grintage', 'Rewhi', 'Tertiary', 'Fire', 'Icefire', 'Cyane', 'Light Pink', 'Autumn', 'Magenta', 'Magred', 'Yelmag', 'Yelblu', 'Orange & Teal', 'Tiamat', 'April Night', 'Orangery', 'C9', 'Sakura'];
const FXDATA = EFFECTS.map((n, i) => (i === 0 ? '' : n === 'Running' ? '!,Wave width;!,!;!' : n === 'Fireworks' ? '!,Frequency;!,!;!;12;ix=192,pal=11' : '!,!;!,!,!;!'));

const seg = (fx: number, col: number[][], pal = 0, extra: Json = {}) => ({ fx, sx: 128, ix: 128, pal, col, c1: 128, c2: 128, c3: 16, o1: false, o2: false, o3: false, ...extra });

function makePresets(kind: 'tree' | 'garage'): Json {
  const red = [255, 0, 0], white = [255, 255, 255], green = [0, 255, 0], gold = [255, 170, 0];
  const looks: Record<number, [string, Json]> = {
    1: ['Peppermint', kind === 'tree' ? seg(15, [red, white, [0, 0, 0]]) : seg(37, [red, white, [0, 0, 0]])],
    2: ['Old-School Twinkle', seg(80, [gold, [0, 0, 0], [0, 0, 0]], 48)],
    3: ['Build-Up', seg(55, [red, green, white])],
    4: ['Snowfall', seg(20, [white, [0, 0, 40], [0, 0, 0]])],
    5: ['Celebration', seg(42, [red, green, white], 6)],
    7: ['Merry Christmas Text', seg(kind === 'tree' ? 9 : 22, [green, red, [0, 0, 0]])],
  };
  const out: Json = { '0': {} };
  for (const [id, [n, s]] of Object.entries(looks)) out[id] = { n, on: true, bri: 180, transition: 7, mainseg: 0, seg: [s] };
  out['6'] = { n: 'Christmas Show', on: true, playlist: { ps: [1, 7, 2, 3, 4, 7, 5], dur: [900, 300, 900, 600, 900, 300, 600], transition: [7, 7, 7, 7, 7, 7, 7], repeat: 0, end: 0 } };
  out['8'] = { n: 'Off', on: false };
  return out;
}

/** WLED's settings file, with its defaults for the parts the conductor checks (the garage has a timer and UDP sending on). */
function makeCfg(name: string, count: number, kind: 'tree' | 'garage'): Json {
  return {
    rev: [1, 0],
    id: { name },
    hw: { led: { total: count } },
    def: { ps: 0, on: true, bri: 128 },
    if: {
      ntp: { en: true, lt: 40.71, ln: -74.01 },
      sync: { port0: 21324, port1: 65506, recv: { bri: true, col: true, fx: true, pal: true, grp: 1, seg: false, sb: false }, send: { en: kind === 'garage', dir: false, btn: false, va: false, hue: true, grp: 1 } },
    },
    timers: { ins: kind === 'garage' ? [{ en: 1, hour: 7, min: 30, macro: 4, dow: 127 }] : [] },
  };
}

class MockDevice {
  state: Json;
  presets: Json;
  info: Json;
  cfg: Json;
  down = false;
  wss: WebSocketServer;
  server: http.Server;
  private pmt = Math.floor(Date.now() / 1000);

  constructor(
    public name: string,
    public port: number,
    kind: 'tree' | 'garage',
    leds: number,
  ) {
    this.presets = makePresets(kind);
    this.info = {
      ver: process.env.MOCK_WLED_VERSION ?? '0.15.0-mock',
      vid: 2412010,
      name,
      brand: 'WLED',
      product: 'FOSS',
      mac: `aabbcc00${port.toString(16).padStart(4, '0')}`,
      ip: '127.0.0.1',
      arch: 'esp32',
      // pwr / maxpwr: WLED's current estimate and brightness-limiter budget, in mA.
      leds: { count: leds, fps: 42, maxseg: 32, pwr: 0, maxpwr: 8000 },
      wifi: { signal: 100 },
      fs: { u: 12, t: 983, pmt: this.pmt },
      uptime: 0,
    };
    this.cfg = makeCfg(name, leds, kind);
    this.state = this.bootState();
    this.server = http.createServer((req, res) => void this.handle(req, res));
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (req, socket, head) => {
      if (this.down || req.url !== '/ws') return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onWs(ws));
    });
    setInterval(() => {
      this.info.uptime = (this.info.uptime as number) + 1;
      // A rough estimate like WLED's: about 30 mA per LED at full brightness plus the board, capped at the budget.
      const l = this.info.leds as { count: number; pwr: number; maxpwr: number };
      const s = this.state as { on: boolean; bri: number };
      l.pwr = Math.min(l.maxpwr, 120 + (s.on ? Math.round((l.count * 30 * s.bri) / 255 / 3) : 0));
      // Wi-Fi: the tree is next to the access point, the garage further away.
      (this.info.wifi as { signal: number }).signal = kind === 'tree' ? 90 + Math.round(Math.random() * 8) : 48 + Math.round(Math.random() * 18);
    }, 1000).unref();
  }

  bootState(): Json {
    return { on: false, bri: 128, transition: 7, ps: -1, pl: -1, mainseg: 0, nl: { on: false, dur: 60, mode: 1, tbri: 0, rem: -1 }, seg: [{ id: 0, start: 0, stop: this.info.leds.count, ...seg(0, [[255, 160, 0], [0, 0, 0], [0, 0, 0]]) }] };
  }

  listen() {
    this.server.listen(this.port, '127.0.0.1');
  }

  full() {
    return { state: this.state, info: this.info };
  }

  broadcast() {
    const msg = JSON.stringify(this.full());
    for (const c of this.wss.clients) if (c.readyState === c.OPEN) c.send(msg);
  }

  onWs(ws: WebSocket) {
    ws.send(JSON.stringify(this.full()));
    ws.on('message', (data) => {
      try {
        const body = JSON.parse(data.toString());
        if (body.v && Object.keys(body).length === 1) return ws.send(JSON.stringify(this.full()));
        this.apply(body);
      } catch {}
    });
  }

  /** Very small subset of WLED's deserializeState. */
  apply(body: Json) {
    let changedLook = false;
    if (body.rb) return this.reboot(3);
    if (body.nl && typeof body.nl.on === 'boolean') this.state.nl = { ...this.state.nl, on: body.nl.on };
    if (typeof body.on === 'boolean') this.state.on = body.on;
    if (body.on === 't') this.state.on = !this.state.on;
    if (typeof body.bri === 'number') {
      this.state.bri = body.bri;
      if (body.bri > 0 && body.on === undefined) this.state.on = true;
    }
    if (body.seg) {
      const segs = Array.isArray(body.seg) ? body.seg : [body.seg];
      for (const s of segs) {
        const targets = s.id !== undefined ? this.state.seg.filter((x: Json) => x.id === s.id) : this.state.seg;
        for (const t of targets) for (const [k, val] of Object.entries(s)) if (k !== 'id') t[k] = val;
      }
      changedLook = true;
    }
    if (changedLook) {
      this.state.ps = -1;
      this.state.pl = -1;
    }
    if (typeof body.psave === 'number') {
      const { on, bri, seg: segs } = this.state;
      this.presets[String(body.psave)] = { n: body.n ?? `Preset ${body.psave}`, on, bri, seg: structuredClone(segs) };
      this.touchPresets();
    }
    if (typeof body.ps === 'number' && body.ps > 0 && body.ps !== this.state.ps) {
      const ps = body.ps;
      setTimeout(() => this.loadPreset(ps), 30); // WLED loads presets asynchronously
    }
    this.broadcast();
  }

  loadPreset(id: number) {
    const p = this.presets[String(id)];
    if (!p || Object.keys(p).length === 0) return;
    if (p.playlist) {
      this.state.pl = id;
      this.loadPreset(p.playlist.ps[0]);
      return;
    }
    if (typeof p.on === 'boolean') this.state.on = p.on;
    if (typeof p.bri === 'number') this.state.bri = p.bri;
    if (Array.isArray(p.seg)) {
      for (const [i, s] of p.seg.entries()) {
        const t = this.state.seg[i] ?? (this.state.seg[i] = { id: i, start: 0, stop: this.info.leds.count });
        Object.assign(t, s);
      }
    }
    this.state.ps = id;
    this.broadcast();
  }

  touchPresets() {
    this.pmt += 1;
    this.info.fs.pmt = this.pmt;
  }

  reboot(downSeconds: number) {
    console.log(`[${this.name}] power cut for ${downSeconds}s`);
    this.down = true;
    for (const c of this.wss.clients) c.terminate();
    setTimeout(() => {
      this.down = false;
      this.info.uptime = 0;
      this.state = this.bootState();
      console.log(`[${this.name}] back up`);
    }, downSeconds * 1000);
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/mock/reboot' && req.method === 'POST') {
      this.reboot(Number(url.searchParams.get('down') ?? 5));
      return send(res, { ok: true });
    }
    if (this.down) return req.socket.destroy();
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);

    if (req.method === 'POST' && (url.pathname === '/json/state' || url.pathname === '/json')) {
      const body = JSON.parse(raw.toString() || '{}');
      this.apply(body);
      return send(res, body.v ? this.state : { success: true });
    }
    if (req.method === 'POST' && url.pathname === '/upload') {
      const form = await new Response(raw, { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
      const file = form.get('data');
      if (file && typeof file !== 'string' && file.name === '/cfg.json') this.cfg = JSON.parse(await file.text());
      if (file && typeof file !== 'string' && file.name === '/presets.json') {
        this.presets = JSON.parse(await file.text());
        this.touchPresets();
        this.broadcast();
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('File Uploaded!');
    }
    switch (url.pathname) {
      case '/json':
        return send(res, { ...this.full(), effects: EFFECTS, palettes: PALETTES });
      case '/json/si':
        return send(res, this.full());
      case '/json/state':
        return send(res, this.state);
      case '/json/info':
        return send(res, this.info);
      case '/json/effects':
        return send(res, EFFECTS);
      case '/json/palettes':
        return send(res, PALETTES);
      case '/json/fxdata':
        return send(res, FXDATA);
      case '/presets.json':
        return send(res, this.presets);
      case '/cfg.json':
      case '/json/cfg':
        return send(res, this.cfg);
      default:
        res.writeHead(404).end('Not Found');
    }
  }
}

function send(res: http.ServerResponse, body: unknown) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const count = Number(process.argv[2] ?? 2);
const basePort = Number(process.argv[3] ?? 9001);
const names = ['Mega Tree', 'Garage', 'Porch', 'Bushes', 'Gable', 'Fence'];
const bonjour = process.env.MOCK_MDNS === 'false' ? null : new Bonjour();
for (let i = 0; i < count; i++) {
  const name = names[i] ?? `Mock ${i + 1}`;
  const dev = new MockDevice(name, basePort + i, i === 0 ? 'tree' : 'garage', i === 0 ? 1400 : 329);
  dev.listen();
  bonjour?.publish({ name: `wled-mock-${i + 1}`, type: 'wled', port: basePort + i, host: 'localhost' });
  console.log(`Mock WLED "${name}" on http://127.0.0.1:${basePort + i}`);
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (!bonjour) process.exit(0);
    bonjour.unpublishAll(() => process.exit(0));
    setTimeout(() => process.exit(0), 500);
  });
}
