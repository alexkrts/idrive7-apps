'use strict';
/**
 * cluster_bench.js - Engine Config's "hold Cancel" exhaust flap shortcut and its message in the cluster, on a computer.
 *
 *   node kit/tools/cluster_bench.js [--port 8078]   ->  http://localhost:8078 (this computer only)
 *   node kit/tools/cluster_bench.js --check         the same, pressed by itself; exit code 0 when all is well
 *
 * The app's own main.js runs unchanged. Stood in for: the engine unit (2F 60FD), the body controller (22 E4B4: the
 * Cancel key), the car's signals, and the cluster-render service (its socket, what the 'panel' target is sent).
 * The gauges on the page are a sketch. It shows what the app sends and when, not how the cluster itself behaves.
 */
const EventEmitter = require('events');
const fs = require('fs'), os = require('os'), net = require('net'), http = require('http'), path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..', '..'), KIT = path.join(ROOT, 'kit', 'runtime'), APP = path.join(ROOT, 'apps', 'live_adjustments');
const args = process.argv.slice(2), CHECK = args.indexOf('--check') >= 0;
const PORT = args.indexOf('--port') >= 0 ? Number(args[args.indexOf('--port') + 1]) : 8078;
const SOCK = path.join(os.tmpdir(), 'cluster-bench-' + process.pid + '.sock');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (a) => a.map((b) => ('0' + b.toString(16)).slice(-2).toUpperCase()).join(' ');

/* what the page sets */
const car = { cancel: false, dme: 'ok', rpm: 900, busy: false };      // dme: ok | refuse | silent; busy: BMW has the slot
const S = {}, changed = [], clicks = {}, lines = [];
let flap = 'OEM (the car)', shownAt = 0;
const say = (s) => { lines.push(new Date().toTimeString().slice(0, 8) + '  ' + s); if (lines.length > 200) lines.shift(); if (CHECK && args.indexOf('-v') >= 0) console.log('     ' + s); };

/* ---- the diagnostic link: the engine unit 0x12 and the body controller 0x40 ---- */
const realDiag = require(path.join(KIT, 'diag'));
class FakeDiag extends EventEmitter {
    async init() { this.available = true; return this; }
    parked() { return false; }
    async physical(to, sid, d) {
        await wait(15);
        const did = (d[0] << 8) | d[1];
        if (to === 0x40) {
            if (sid === 0x22 && did === 0xF150) return [0x62, 0xF1, 0x50, 0x0F, 0x24, 0x10];
            if (sid === 0x22 && did === 0xE4B4) { const b = new Array(18).fill(0); b[5] = car.cancel ? 1 : 0; return [0x62, 0xE4, 0xB4].concat(b); }
            return [0x7F, sid, 0x31];
        }
        if (to !== 0x12) return null;
        if (sid === 0x2F) {
            const what = d[2] === 0 ? 'OEM (the car)' : ((d[3] << 8) | d[4]) === 1000 ? 'OPEN' : 'CLOSED';
            say('engine unit  <- 2F ' + hex(d) + '  (' + what + ')  ' + { ok: 'accepted', refuse: 'refused: 7F 2F 22', silent: 'no answer' }[car.dme]);
            if (car.dme === 'silent') { await wait(300); return null; }
            if (car.dme === 'refuse') return [0x7F, 0x2F, 0x22];
            flap = what;
            return [0x6F].concat(d);
        }
        if (sid === 0x22 && did === 0xF150) return [0x62, 0xF1, 0x50, 0x0F, 0x23, 0x00];
        if (sid === 0x22 && (did === 0x62FD || did === 0x64FD)) return [0x62, d[0], d[1], 0, 0];
        return [0x7F, sid, 0x31];
    }
}

/* ---- cluster-render: one layer at a time is enough here ---- */
let layer = null;                       // { ...its options, px, state }
const cluster = net.createServer((s) => {
    let b = Buffer.alloc(0), mine = null;
    const tell = (o) => { if (s.destroyed) return; const j = Buffer.from(JSON.stringify(o)), h = Buffer.alloc(5); h.writeUInt32LE(j.length + 1, 0); h[4] = 0x4a; s.write(Buffer.concat([h, j])); };
    // the cluster takes a moment to load a scene; BMW's own content there: the layer waits until it goes
    const poll = setInterval(() => {
        if (!mine || !mine.px || mine.state === 'shown' || mine.visible === 0 || Date.now() - mine.since < 400) return;
        const state = car.busy ? 'waiting' : 'shown';
        if (state !== mine.state) { mine.state = state; if (state === 'shown') shownAt = Date.now(); say('cluster      layer ' + state); tell({ ev: 'layer', ref: mine.ref, state }); }
    }, 50);
    s.on('error', () => {});
    s.on('close', () => { clearInterval(poll); if (mine && layer === mine) layer = null; say('cluster      the app let go'); });
    s.on('data', (d) => {
        b = Buffer.concat([b, d]);
        while (b.length >= 5 && b.length >= 4 + b.readUInt32LE(0)) {
            const n = b.readUInt32LE(0), type = b[4], body = b.slice(5, 4 + n); b = b.slice(4 + n);
            if (type === 0x46) { if (mine) { mine.px = Buffer.from(body.slice(14)); mine.since = Date.now(); } continue; }
            const m = JSON.parse(body.toString());
            if (m.op === 'hello') tell({ ev: 'hello', proto: 1, backend: 'id7', targets: 'map:1088x480,panel:1920x720,hud:800x480' });
            else if (m.op === 'layer') { layer = mine = Object.assign({ state: 'stalled' }, m); say('cluster      <- a ' + m.w + 'x' + m.h + ' picture on ' + m.target + ' at ' + m.x + ',' + m.y); }
            else if (m.op === 'set' && mine) Object.assign(mine, m);
        }
    });
});

/* ---- the app, from its own main.js ---- */
const raw = (rpm) => Math.round(rpm / 0.25);            // (car.js SCALE.rpm)
let app = null;
const load = Module._load;
Module._load = function (req, parent, isMain) {
    const from = (parent && parent.filename) || '';
    if (req === './kit/mgu') return { run(a) { app = a; } };
    if (req === './kit/diag' || (req === './diag' && from.startsWith(KIT))) return Object.assign({}, realDiag, { Diag: FakeDiag });
    if (req === './cluster_render_client' && from.startsWith(APP)) {
        const { ClusterRender } = load.call(this, req, parent, isMain);
        return { ClusterRender: class extends ClusterRender { constructor(id) { super(id, SOCK); } } };
    }
    return load.call(this, req.startsWith('./kit/') ? path.join(KIT, req.slice(6)) : req, parent, isMain);
};

async function startApp() {
    const SPEC = JSON.parse(fs.readFileSync(path.join(APP, 'app.json'), 'utf8'));
    SPEC.settings.forEach((s) => { S[s.key] = s.default; });
    Object.assign(S, { arm: 'on', xdriveWheel: 'flap', xdriveWheelHold: '2', clusterNotice: true, demo: 'off' });
    const themes = require(path.join(KIT, 'themes')), { Recorder } = require(path.join(KIT, 'record'));
    const watches = [], put = (k, v) => { S[k] = v; changed.forEach((fn) => fn(k, v)); };
    const log = {}; ['info', 'warn', 'error', 'debug'].forEach((l) => { log[l] = (...a) => { const s = a.map((x) => (x && x.stack) || String(x)).join(' '); if (/^(wheel: Cancel|wheel shortcut|cluster notice|mode |close |manual)/.test(s) || l === 'error') say('app          ' + s); }; });
    const feed = () => watches.forEach((h) => {
        if (h.VehicleCondition) h.VehicleCondition({ statusConditionVehicle: 10 });
        if (h.statusEngineSpeed2) h.statusEngineSpeed2({ actualValueRPMEngineCrankshaft: raw(car.rpm) });
    });
    require(path.join(APP, 'main.js'));
    await app.start({
        app: { startReason: 'ENTRY_POINT' }, spec: SPEC, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-bench-')),
        ui: { image: async () => {}, onClick: (id, fn) => { clicks[id] = fn; }, onVisible() {}, onFocus() {}, isVisible: () => false },
        settings: { get: (k) => S[k], set: put, onChange: (fn) => changed.push(fn) }, log,
        theme: () => themes.theme('m_tricolour'), loop: () => ({ kick() {}, stop() {} }), canvas: (w, h) => new Recorder(w, h),
        signals: { watch: async (iface, inst, hd) => { watches.push(hd); return { iface, available: true, proxy: {}, shutdown: async () => {} }; }, call: async () => null },
        display: {}, sheet: () => false, hideButton() {}, onLayout() {}, onTab() {}, onPanic() {},
    });
    feed(); setInterval(feed, 200);
    return put;
}

/* ---- the page ---- */
const PAGE = `<!doctype html><meta charset="utf-8"><title>Cluster bench</title><style>
body{margin:0;background:#15181d;color:#dfe5ec;font:15px system-ui;padding:16px}#c{width:100%;max-width:1400px;border-radius:14px;display:block;background:#000}
.r{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:12px 0}button,select{font:inherit;padding:8px 14px;border-radius:8px;border:1px solid #3a424d;background:#232932;color:inherit}
#h{background:#1c69d4;border-color:#1c69d4;font-weight:600;touch-action:none;user-select:none}#h.d{background:#e07b00}pre{background:#0c0e11;padding:10px;border-radius:8px;height:230px;overflow:auto;font-size:13px}label{display:flex;gap:6px;align-items:center}</style>
<canvas id="c" width="1920" height="720"></canvas>
<div class="r"><button id="h">Steering wheel: hold CANCEL (2 s)</button><b id="f"></b></div>
<div class="r">In the app: <button data-c="BTN_OPEN">Open</button><button data-c="BTN_CLOSE">Close</button><button data-c="BTN_OEM">OEM</button><button data-c="BTN_DRIVE">Drive mode</button>
<label>Engine unit <select id="dme"><option value="ok">accepts<option value="refuse">refuses<option value="silent">does not answer</select></label>
<label><input type="checkbox" id="arm" checked>Armed</label><label><input type="checkbox" id="on" checked>Message in the cluster</label>
<label><input type="checkbox" id="busy">BMW uses that place</label><label>rpm <input type="range" id="rpm" min="700" max="6500" step="100" value="900"><span id="rv">900</span></label></div><pre id="l"></pre>
<script>const $=i=>document.getElementById(i),x=$('c').getContext('2d'),post=o=>fetch('/do',{method:'POST',body:JSON.stringify(o)});
const H=$('h'),hold=v=>{H.classList.toggle('d',v);post({cancel:v})};H.onpointerdown=e=>{H.setPointerCapture(e.pointerId);hold(true)};H.onpointerup=H.onpointercancel=()=>hold(false);
document.querySelectorAll('[data-c]').forEach(b=>b.onclick=()=>post({click:b.dataset.c}));$('dme').onchange=e=>post({dme:e.target.value});$('busy').onchange=e=>post({busy:e.target.checked});
$('arm').onchange=e=>post({set:['arm',e.target.checked?'on':'off']});$('on').onchange=e=>post({set:['clusterNotice',e.target.checked]});$('rpm').oninput=e=>{$('rv').textContent=e.target.value;post({rpm:+e.target.value})};
let pic=null,key='',a=0;function draw(s){const g=x.createLinearGradient(0,0,0,720);g.addColorStop(0,'#0b1220');g.addColorStop(1,'#05070b');x.fillStyle=g;x.fillRect(0,0,1920,720);
x.fillStyle='#27324a';x.fillRect(460,150,1000,430);x.strokeStyle='#5f86c9';x.lineWidth=8;x.beginPath();x.moveTo(960,580);x.lineTo(960,330);x.lineTo(700,330);x.stroke();
x.fillStyle='#111';x.fillRect(640,0,640,110);x.fillStyle='#666';x.font='24px system-ui';x.textAlign='center';x.fillText('driver camera housing',960,62);
x.strokeStyle='#8fb4e8';x.lineWidth=14;x.beginPath();x.moveTo(420,110);x.lineTo(120,360);x.lineTo(420,640);x.stroke();x.beginPath();x.moveTo(1500,110);x.lineTo(1800,360);x.lineTo(1500,640);x.stroke();
x.fillStyle='#fff';x.font='90px system-ui';x.fillText('0',300,390);x.fillText((s.rpm/1000).toFixed(1),1620,390);x.font='26px system-ui';x.fillText('km/h',300,430);x.fillText('x1000 rpm',1620,430);
if(s.busy){x.fillStyle='#402a10';x.fillRect(640,500,640,150);x.fillStyle='#ffb31a';x.fillText("BMW's own content",960,585)}
if(s.layer){const k=s.layer.px.length+s.layer.px.slice(2000,60000);if(k!==key){key=k;const r=atob(s.layer.px),d=new ImageData(s.layer.iw,s.layer.ih);for(let i=0;i<r.length;i++)d.data[i]=r.charCodeAt(i);pic=document.createElement('canvas');pic.width=s.layer.iw;pic.height=s.layer.ih;pic.getContext('2d').putImageData(d,0,0)}x.drawImage(pic,s.layer.x,s.layer.y,s.layer.w,s.layer.h)}}
async function go(){try{const s=await(await fetch('/state')).json();draw(s);$('f').textContent='Flap (fake engine unit): '+s.flap;const l=$('l'),t=s.lines.join('\\n');if(l.textContent!==t){l.textContent=t;l.scrollTop=1e9}}catch(e){$('f').textContent='the bench has stopped'}setTimeout(go,100)}go()</script>`;
const onGlass = () => !!(layer && layer.state === 'shown' && layer.visible !== 0);
const mine = (req) => ['localhost:' + PORT, '127.0.0.1:' + PORT].indexOf(String(req.headers.host)) >= 0 && (!req.headers.origin || /^http:\/\/(localhost|127\.0\.0\.1):/.test(req.headers.origin));
const web = (put) => http.createServer((req, res) => {
    if (!mine(req)) { res.writeHead(403); return res.end(); }
    if (req.url === '/state') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ flap, rpm: car.rpm, busy: car.busy, lines, layer: onGlass() ? { x: layer.x, y: layer.y, w: layer.w, h: layer.h, iw: layer.iw, ih: layer.ih, px: layer.px.toString('base64') } : null }));
    }
    if (req.url === '/do' && req.method === 'POST') {
        let t = ''; req.on('data', (d) => { t += d; });
        return req.on('end', () => {
            try {
                const m = JSON.parse(t);
                ['cancel', 'dme', 'rpm', 'busy'].forEach((k) => { if (m[k] !== undefined) car[k] = m[k]; });
                if (m.click && clicks[m.click]) clicks[m.click]();
                if (m.set && ['arm', 'clusterNotice'].indexOf(m.set[0]) >= 0) put(m.set[0], m.set[1]);
            } catch (e) { say('bench        ' + e.message); }
            res.end('{}');
        });
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(PAGE);
});

/* ---- pressed by itself ---- */
async function check(put) {
    let bad = 0;
    const ok = (c, m) => { if (!c) bad++; console.log((c ? 'ok   ' : 'FAIL ') + m); };
    const until = async (fn, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await wait(20); } return false; };
    const hold = async (ms) => { car.cancel = true; await wait(ms); car.cancel = false; };
    const since = (n, re) => lines.slice(n).some((l) => re.test(l));
    await until(() => lines.some((l) => /Cancel hold/.test(l)), 8000); await wait(1200);
    clicks.BTN_CLOSE(); await wait(400);
    ok(flap === 'CLOSED' && !layer, 'Close in the app: the flap closed, no message');
    await hold(700); await wait(500);
    ok(flap === 'CLOSED' && !layer, 'a short press of Cancel: nothing');
    await hold(2700);
    ok(flap === 'OPEN' && await until(onGlass, 1500), 'Cancel held: the flap open, the message on the cluster');
    const t0 = shownAt; ok(await until(() => !onGlass(), 5000) && Math.abs(Date.now() - t0 - 1000) < 400, 'gone after about 1 s (' + (Date.now() - t0) + ' ms)');
    ok(await until(() => !layer, 1500), 'nothing left on the cluster');
    await hold(2700);
    ok(flap === 'CLOSED' && since(0, /cluster notice: CLOSED/) && await until(onGlass, 1500), 'held again: closed, the message says so');
    await until(() => !layer, 6000);
    let n = lines.length; car.dme = 'refuse'; await hold(2700); await wait(600);
    ok(flap === 'CLOSED' && since(n, /cluster notice: No answer/), 'the engine unit refuses: "No answer", not OPEN');
    await until(() => !layer, 6000); car.dme = 'ok';
    n = lines.length; car.busy = true; await hold(2700); await wait(1500);
    ok(layer && !onGlass(), 'BMW uses that place: the message waits'); ok(await until(() => !layer, 6000) && since(n, /not shown/), '...and is dropped');
    car.busy = false; await wait(300); n = lines.length; put('clusterNotice', false); await hold(2700); await wait(600);
    ok(since(n, /wheel shortcut/) && !since(n, /cluster /), 'the setting off: the flap moves, no message');
    console.log(bad ? bad + ' failed' : 'cluster bench: all passed');
    process.exit(bad ? 1 : 0);
}

process.on('exit', () => { try { fs.unlinkSync(SOCK); } catch (e) { /* gone */ } });
process.on('SIGINT', () => process.exit(0)); process.on('SIGTERM', () => process.exit(0));
cluster.listen(SOCK, async () => {
    const put = await startApp();
    if (CHECK) return check(put);
    const s = web(put);
    s.on('error', (e) => { console.error('cluster bench: ' + e.message); process.exit(1); });
    s.listen(PORT, '127.0.0.1', () => console.log('cluster bench: http://localhost:' + PORT));
});
