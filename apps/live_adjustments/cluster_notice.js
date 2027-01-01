'use strict';
/**
 * cluster_notice.js - EXPERIMENTAL, ships Off (setting "clusterNotice"): a short message in the instrument cluster
 * when the steering wheel's shortcut (cancel_hold.js, #342) moved the exhaust flap, for when this app is not on screen.
 *
 * Drawn by cluster-render (robertnisipeanu/idrive-apps, the service behind Redline's HUD and the cluster's map) on its
 * 'panel' target: the whole cluster, 1920x720, over the gauges. iDrive 7 only (iDrive 8 has no 'panel').
 *   - One small still picture, no shader of ours, sent once a message.
 *   - Connected only while a message is up: otherwise nothing of this app is on the cluster, or mapped again with it.
 *   - It does not contend for the slot: what BMW shows there stays, and a message that could not show within WAIT_MS
 *     is dropped, never shown late.
 *   - Without cluster-render nothing happens, but a line in the log. Never throws: the flap goes on without it.
 */
const { Canvas } = require('./kit/canvas');
let ClusterRender = null;
try { ClusterRender = require('./cluster_render_client').ClusterRender; } catch (e) { /* logged at the first message */ }

const SETTING = 'clusterNotice';
const W = 440, H = 104;
// lower centre, between the gauges: where SpeedCam UA's card stands (seen on a G01). Not the top: the driver camera's
// housing is in front of it. Class alert, over a cluster theme, but under SpeedCam UA's warnings (z 50)
const PLACE = { klass: 'alert', z: 0, x: (1920 - W) / 2, y: 532 };
const SHOW_MS = 1000;                  // on the glass this long
const WAIT_MS = 5000;                  // not on the glass by then: dropped
const FADE_MS = 400;                   // the service fades it out (250 ms) before the connection goes
const WHITE = '#ffffff', DIM = '#aeb8c6', LINE = '#e9e4e2', AMBER = '#ffb31a', GROUND = [9, 13, 30, 242];

/**
 * What to say once the shortcut's command is through: { text, color }. auto: AutoFlap, state: the controller's.
 * A command the DME did not take is never shown as done.
 */
function flapMessage(auto, state, simulated) {
    if (!state || state.accepted !== true) return { text: 'No answer', color: AMBER };
    return { text: auto.sent, sub: simulated ? 'Simulated' : auto.linkOn ? 'Drive mode' : null, color: WHITE };
}

/** The flap in its pipe, seen from behind: open = edge on, closed = across the pipe, OEM = between. */
function pipe(cv, cx, cy, r, m) {
    cv.arc(cx, cy, r - 4, r, 0, 360, m.color);
    const half = { OPEN: 0.09, CLOSED: 0.74, OEM: 0.38 }[m.text];
    if (!half) { cv.fillRect(cx - 2.5, cy - 13, 5, 16, m.color); cv.fillRect(cx - 2.5, cy + 8, 5, 5, m.color); return; }
    const pts = [];
    for (let i = 0; i < 40; i++) { const t = i * Math.PI / 20; pts.push([cx + Math.sin(t) * (r - 8) * half, cy - Math.cos(t) * (r - 8)]); }
    cv.fill(pts, m.color);
}

/**
 * As BMW's own cluster: no box, a navy ground that fades out at its edges, white type, under it the thin off-white line
 * with its turned-up ends. Colour only for what needs attention (amber: no answer, simulated).
 */
function draw(m) {
    const cv = new Canvas(W, H);
    const soft = (d, n) => { const f = Math.max(0, Math.min(1, d / n)); return f * f * (3 - 2 * f); };
    for (let y = 0, i = 0; y < H; y++) {
        for (let x = 0; x < W; x++, i += 4) {
            cv.d[i] = GROUND[0]; cv.d[i + 1] = GROUND[1]; cv.d[i + 2] = GROUND[2];
            cv.d[i + 3] = Math.round(GROUND[3] * soft(Math.min(x, W - 1 - x), 70) * soft(Math.min(y, H - 1 - y), 16));
        }
    }
    const y = H - 12, l = 58, r = W - 58;
    cv.polyline([[l - 20, y - 18], [l - 8, y - 4], [l + 6, y]], 3, LINE);
    cv.polyline([[l + 10, y], [r - 10, y]], 3, LINE);
    cv.polyline([[r - 6, y], [r + 8, y - 4], [r + 20, y - 18]], 3, LINE);
    pipe(cv, 104, 48, 26, m);
    const x = 152, room = W - 44 - x;
    const fit = (s, size, font) => { while (size > 14 && cv.textWidth(s, size, { font }) > room) size--; return size; };
    const w = cv.text('Exhaust Flap', x, 32, fit('Exhaust Flap', 20, 'label'), DIM, { font: 'label' });
    if (m.sub && w + 14 + cv.textWidth(m.sub, 20, { font: 'label' }) <= room) cv.text(m.sub, x + w + 14, 32, 20, m.sub === 'Simulated' ? AMBER : LINE, { font: 'label' });
    const size = fit(m.text, 44, 'light');
    cv.text(m.text, x, 76, size, m.color, { font: 'light' });
    return cv;
}

class ClusterNotice {
    /** opts: { get, log, may?: () => bool (the cluster is up), make?: () => a ClusterRender (the tests) } */
    constructor(opts) {
        this.get = opts.get;
        this.log = opts.log;
        this.may = opts.may || (() => true);
        this.make = opts.make || (() => (ClusterRender ? new ClusterRender('live_adjustments') : null));
        this.times = Object.assign({ show: SHOW_MS, wait: WAIT_MS, fade: FADE_MS }, opts.times);
        this.cr = null;
        this.layer = 0;
        this.timer = null;
        this.up = false;               // on the glass
    }

    get enabled() { return this.get(SETTING) === true; }

    /** m: flapMessage(). A message while one is up takes its place. */
    show(m) {
        if (!this.enabled || !m || !this.may()) return;
        try {
            const d = draw(m).d, px = Buffer.from(d.buffer, d.byteOffset, d.length);
            this._close();
            const cr = this.cr = this.make();
            if (!cr) { this.log.warn('cluster notice: cluster_render_client.js is missing from the app'); return; }
            const mine = (fn) => (...a) => { if (this.cr !== cr) return; try { fn(...a); } catch (e) { this._failed(e); } };
            cr.on('ready', mine(() => {
                // (an older service names no targets: asked anyway, it refuses what it has not)
                if (cr.targets && String(cr.targets).indexOf('panel:') < 0) { this.log.info('cluster notice: no panel on this cluster (' + cr.targets + ')'); this._close(); }
            }));
            cr.on('layer', mine((ref, state, reason) => {
                if (ref !== this.layer) return;
                if (state === 'shown' && !this.up) { this.up = true; this._after(this.times.show, () => this._hide()); }
                else if (state === 'error') { this.log.warn('cluster notice: layer failed' + (reason ? ' (' + reason + ')' : '')); this._close(); }
            }));
            cr.on('refused', mine((op, ref, reason) => { this.log.warn('cluster notice: refused ' + op + ': ' + reason); this._close(); }));
            this.layer = cr.image({ target: 'panel', klass: PLACE.klass, z: PLACE.z, x: PLACE.x, y: PLACE.y, w: W, h: H, iw: W, ih: H, fps: 1 });
            cr.pixels(this.layer, null, px);
            this._after(this.times.wait, () => { this.log.info('cluster notice: not shown (' + (cr.ready ? 'the cluster has other content there' : 'cluster-render not running') + ')'); this._close(); });
            cr.connect();
            this.log.info('cluster notice: ' + m.text);
        } catch (e) { this._failed(e); }
    }

    _after(ms, fn) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => { try { fn(); } catch (e) { this._failed(e); } }, ms);
    }
    _hide() { this.cr.set(this.layer, { visible: false }); this._after(this.times.fade, () => this._close()); }
    _failed(e) { this.log.warn('cluster notice: ' + (e && e.message || e)); try { this._close(); } catch (x) { /* gone already */ } }
    _close() {
        clearTimeout(this.timer); this.timer = null;
        const cr = this.cr;
        this.cr = null; this.layer = 0; this.up = false;
        if (cr) cr.close();
    }
}

module.exports = { ClusterNotice, flapMessage, draw, SETTING };
