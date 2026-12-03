/* Scroll-scrubbed film portfolio.
   One timeline of segments (play a frame range of a shot, or cross-fade between shots)
   is mapped onto the page scroll. Lenis smooths the scroll; every rAF we draw the frame
   for the current position on a canvas and pin the in-world text to the tracked quads. */
(() => {
  "use strict";

  // ---------------------------------------------------------------- timeline
  // [id, shot, fromFrame, toFrame, lengthInVh]
  // One continuous film: shots follow each other with straight cuts (no transitions), and the
  // playback speed is eased between sections so it never lurches or freezes — scenes that carry
  // text just run in smooth slow motion (adjacent frames are blended).
  const EDL = [
    ["s01a", "s01_drone", 0, 93, 260],
    ["s02a", "s02_window", 0, 34, 70],
    ["s02b", "s02_window", 34, 82, 260],      // six shots, one line of text each
    ["s03", "s03_walk", 0, 191, 280],
    ["s04a", "s04_board", 2, 22, 80],
    ["s04b", "s04_board", 22, 34, 200],
    ["s05a", "s05_roof", 0, 32, 70],
    ["s05b", "s05_roof", 32, 93, 300],        // eight shots, one stat each
    ["s06hold", "s06_drive", 0, 6, 160],
    ["s06play", "s06_drive", 6, 189, 320],    // one continuous drive...
    ["s07a", "s07_neon", 0, 26, 100],         // ...straight into the neon storefronts
    ["s07b", "s07_neon", 26, 49, 240],
    ["s08", "s08_marina", 0, 153, 260],
    ["s09a", "s09_screen", 0, 14, 70],
    ["s09b", "s09_screen", 14, 36, 400],
    ["s10a", "s10_blimp", 0, 112, 260],
    ["s10b", "s10_blimp", 112, 191, 380],
    ["s11", "s11_contact", 0, 35, 300],
  ];
  const SCALE = 0.85;     // global scroll length multiplier
  const EASE_VH = 26;     // how gently the playback speed changes between sections
  // sun flare that hides the storefronts popping into the drive (frames of s06_drive)
  const FLARES = [{ shot: "s06_drive", f0: 154, peak: 166, f1: 180 }];
  const CHAPTERS = [
    ["", "s01a"], ["About", "s03"], ["Achievements", "s05a"], ["Skills", "s06hold"],
    ["Projects", "s08"], ["Experience", "s10a"], ["Contact", "s11"],
  ];

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = t => t * t * (3 - 2 * t);

  // build absolute segment ranges in vh
  const segs = [];
  let acc = 0;
  let facc = 0;
  EDL.forEach((e, i) => {
    const len = e[4] * SCALE;
    const s = { type: "play", id: e[0], shot: e[1], f0: e[2], f1: e[3], len };
    s.start = acc; s.end = acc + len; s.i = i; acc += len;
    s.g0 = facc; facc += e[3] - e[2]; s.g1 = facc;   // position on the film's global frame line
    segs.push(s);
  });
  const TOTAL = acc, GTOTAL = facc;
  // scroll (vh) -> film position: integrate the per-section speed after easing it
  const STEP = 0.5, N = Math.ceil(TOTAL / STEP) + 1;
  const G = new Float64Array(N);
  {
    const rate = new Float64Array(N);
    for (let k = 0; k < N; k++) {
      const v = Math.min(k * STEP, TOTAL - 1e-6);
      const s = segs.find(x => v >= x.start && v < x.end) || segs[segs.length - 1];
      rate[k] = (s.g1 - s.g0) / s.len;
    }
    const r = Math.max(1, Math.round(EASE_VH / STEP));
    let cur = rate;
    for (let pass = 0; pass < 3; pass++) {            // 3 box blurs ~ a gaussian
      const nxt = new Float64Array(N);
      let sum = 0, cnt = 0;
      for (let k = -r; k < N + r; k++) {
        const add = k + r < N ? cur[Math.min(N - 1, Math.max(0, k + r))] : cur[N - 1];
        sum += add; cnt++;
        if (k - r - 1 >= 0) { sum -= cur[Math.max(0, k - r - 1)]; cnt--; }
        if (k >= 0 && k < N) nxt[k] = sum / cnt;
      }
      cur = nxt;
    }
    for (let k = 1; k < N; k++) G[k] = G[k - 1] + cur[k] * STEP;
    const kfix = GTOTAL / G[N - 1];
    for (let k = 0; k < N; k++) G[k] *= kfix;
  }
  const filmAt = v => { const x = clamp(v, 0, TOTAL) / STEP, k = Math.min(N - 2, Math.floor(x)); return lerp(G[k], G[k + 1], x - k); };
  const segById = Object.fromEntries(segs.filter(s => s.id).map(s => [s.id, s]));
  const at = ref => { const [id, t] = ref.split(":"); const s = segById[id]; return lerp(s.start, s.end, parseFloat(t)); };

  // ---------------------------------------------------------------- data
  let manifest, tracks;
  const canvas = $("#film"), ctx = canvas.getContext("2d", { alpha: false });
  const stage = $("#stage");
  const frames = {};      // shot -> Array<HTMLImageElement|null>
  let tier = 1920;

  // 1920 = the native source frames. Screens that draw the film wider than ~2300 device
  // pixels (1440p+ monitors, retina laptops) get the sharpened 2560 upscale instead.
  function chooseTier() {
    const w = innerWidth * (devicePixelRatio || 1);
    tier = w > 2300 ? 2560 : 1920;
    document.documentElement.classList.toggle("lite-glass", tier === 2560);
  }

  // ---------------------------------------------------------------- loading
  function src(shot, i) { return `frames/${shot}/${tier}/${String(i).padStart(4, "0")}.webp`; }

  function loadQueue(list, conc, onEach) {
    return new Promise(resolve => {
      let next = 0, active = 0, done = 0;
      if (!list.length) return resolve();
      const pump = () => {
        while (active < conc && next < list.length) {
          const [shot, i] = list[next++];
          if (frames[shot][i]) { done++; onEach && onEach(done, list.length); continue; }
          active++;
          const fin = ok => {
            if (ok) frames[shot][i] = true;   // bytes are in the HTTP cache; decoding happens on demand
            active--; done++;
            onEach && onEach(done, list.length);
            if (done >= list.length) resolve(); else pump();
          };
          fetch(src(shot, i), { priority: "low" }).then(r => r.ok ? r.arrayBuffer() : Promise.reject()).then(() => fin(true), () => fin(false));
        }
        if (done >= list.length) resolve();
      };
      pump();
    });
  }

  function passList(step, offset = 0) {
    const out = [];
    manifest.shots.forEach(s => { for (let i = offset; i < s.frames; i += step) out.push([s.id, i]); });
    return out;
  }

  async function load() {
    chooseTier();
    [manifest, tracks] = await Promise.all([
      fetch("data/manifest.json").then(r => r.json()),
      fetch("data/tracks.json").then(r => r.json()),
    ]);
    manifest.shots.forEach(s => (frames[s.id] = new Array(s.frames).fill(null)));
    // pass 1 (behind the loader): every 2nd frame of the opening shot + every 12th everywhere
    // -> the whole film can already be scrubbed; later passes fill in coarse to fine
    const s0 = manifest.shots[0], first = [], rest = [];
    for (let i = 0; i < s0.frames; i++) (i % 2 ? rest : first).push([s0.id, i]);
    const p1 = first.concat(passList(12));
    const bar = $(".ld-bar i"), pct = $("#ld-pct");
    await loadQueue(p1, 10, (d, n) => { const k = d / n; bar.style.transform = `scaleX(${k})`; pct.textContent = Math.round(k * 100) + "%"; });
    start();
    // background passes stay low priority and leave connections free for the frames being looked at
    await loadQueue(rest.concat(passList(12, 6)), 3);
    await loadQueue(passList(6, 3), 3);
    await loadQueue(passList(2, 1).concat(passList(6, 2), passList(6, 4)), 3);
    await loadQueue(passList(1), 2);
  }

  // ---------------------------------------------------------------- decoded-frame window
  // Big near-lossless frames are decoded off the main thread (createImageBitmap on a blob)
  // for a window around the scroll position, so drawing never waits on a decode.
  const bmp = new Map();        // "shot|i" -> ImageBitmap
  const pending = new Set();
  const MAX_BMP = 72, MAX_PENDING = Math.min(12, Math.max(4, (navigator.hardwareConcurrency || 8) - 2));
  let wantList = [];
  function want(shot, i) {
    const k = shot + "|" + i;
    if (bmp.has(k) || pending.has(k) || !frames[shot] || i < 0 || i >= frames[shot].length || pending.size >= MAX_PENDING) return;
    pending.add(k);
    fetch(src(shot, i), { priority: "high" }).then(r => r.blob()).then(b => createImageBitmap(b, { premultiplyAlpha: "none", colorSpaceConversion: "none" })).then(bm => {
      pending.delete(k); bmp.set(k, bm); needsDraw = true; trim();
    }, () => pending.delete(k));
  }
  function trim() {
    if (bmp.size <= MAX_BMP) return;
    const keep = new Set(wantList.map(([s, i]) => s + "|" + i));
    for (const [k, bm] of bmp) {
      if (bmp.size <= MAX_BMP) break;
      if (!keep.has(k)) { bm.close && bm.close(); bmp.delete(k); }
    }
  }
  // frames the next/previous few vh of scroll will need, nearest first, ahead of the scroll direction
  let lastPos = 0, dir = 1;
  function prefetch() {
    if (Math.abs(pos - lastPos) > 0.01) dir = pos > lastPos ? 1 : -1;
    lastPos = pos;
    const seen = new Set(); wantList = [];
    for (let k = 0; k <= 36; k++) {
      const dv = k % 3 === 2 ? -dir * Math.ceil(k / 3) : dir * k * 0.6;
      for (const l of stateAt(pos + dv).layers) {
        for (const i of [Math.floor(l.f), Math.floor(l.f) + 1]) {   // both frames of a blend
          const key = l.shot + "|" + i;
          if (!seen.has(key)) { seen.add(key); wantList.push([l.shot, i]); }
        }
      }
    }
    for (const [s, i] of wantList) want(s, i);
  }

  // What to draw for fractional frame f: the two neighbouring frames blended (smooth slow
  // motion) when both are decoded, else the nearest decoded one. Returns the frame position
  // actually shown, so the screens can be pinned to exactly that picture.
  function pick(shot, f) {
    const n = frames[shot].length;
    f = clamp(f, 0, n - 1);
    const i0 = Math.floor(f), i1 = Math.min(n - 1, i0 + 1), t = f - i0;
    const a = bmp.get(shot + "|" + i0), b = bmp.get(shot + "|" + i1);
    // no blending: in fast camera moves two neighbouring frames are far apart and a blend reads as
    // a ghosted double image, so always show one crisp frame
    void a; void b; void t;
    const i = Math.round(f);
    for (let d = 0; d < n; d++) {
      for (const j of [i - d, i + d]) { const c = bmp.get(shot + "|" + j); if (c) return { a: c, b: null, t: 0, shown: j }; }
    }
    return null;
  }

  // ---------------------------------------------------------------- geometry
  let SW = 0, SH = 0, DPR = 1; // stage size in css px
  let fit = { s: 1, dx: 0, dy: 0 };
  let portrait = false;
  function resize() {
    portrait = innerWidth / innerHeight < 0.85;
    document.body.classList.toggle("portrait", portrait);
    const r = stage.getBoundingClientRect();
    SW = r.width; SH = r.height;
    DPR = Math.min(devicePixelRatio || 1, 3);   // render at the screen's real pixel density
    canvas.width = Math.round(SW * DPR); canvas.height = Math.round(SH * DPR);
    const s = Math.max(SW / 1920, SH / 1080);
    fit = { s, dx: (SW - 1920 * s) / 2, dy: (SH - 1080 * s) / 2 };
    $("#scroller").style.height = `calc(${TOTAL}vh + 100vh)`;
    needsDraw = true;
  }

  // 4-point homography -> CSS matrix3d (maps 0,0 w,0 w,h 0,h onto the quad)
  function adj(m) { return [m[4] * m[8] - m[5] * m[7], m[2] * m[7] - m[1] * m[8], m[1] * m[5] - m[2] * m[4], m[5] * m[6] - m[3] * m[8], m[0] * m[8] - m[2] * m[6], m[2] * m[3] - m[0] * m[5], m[3] * m[7] - m[4] * m[6], m[1] * m[6] - m[0] * m[7], m[0] * m[4] - m[1] * m[3]]; }
  function mm(a, b) { const c = []; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { let s = 0; for (let k = 0; k < 3; k++) s += a[3 * i + k] * b[3 * k + j]; c[3 * i + j] = s; } return c; }
  function mv(m, v) { return [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]]; }
  function basis(p) { const m = [p[0], p[2], p[4], p[1], p[3], p[5], 1, 1, 1]; const v = mv(adj(m), [p[6], p[7], 1]); return mm(m, [v[0], 0, 0, 0, v[1], 0, 0, 0, v[2]]); }
  function matrix3d(w, h, q) {
    const s = basis([0, 0, w, 0, w, h, 0, h]), d = basis(q);
    const t = mm(d, adj(s));
    for (let i = 0; i < 9; i++) t[i] /= t[8];
    return `matrix3d(${t[0]},${t[3]},0,${t[6]},${t[1]},${t[4]},0,${t[7]},0,0,1,0,${t[2]},${t[5]},0,${t[8]})`;
  }
  function quadAt(shot, surf, f) {
    const arr = tracks[shot] && tracks[shot][surf];
    if (!arr) return null;
    const i0 = Math.floor(clamp(f, 0, arr.length - 1)), i1 = Math.min(arr.length - 1, i0 + 1), t = f - i0;
    const a = arr[i0], b = arr[i1] || a;
    if (!a) return null;
    return a.map((v, k) => lerp(v, b[k], t));
  }
  // a sub-rectangle of a tracked surface, in that surface's own (u,v) space (u,v may go past 0..1)
  const UNIT = basis([0, 0, 1, 0, 1, 1, 0, 1]);
  function subQuad(q, sub) {
    const Hm = mm(basis(q), adj(UNIT));
    const P = (u, v) => { const r = mv(Hm, [u, v, 1]); return [r[0] / r[2], r[1] / r[2]]; };
    const [u0, v0, u1, v1] = sub;
    return [...P(u0, v0), ...P(u1, v0), ...P(u1, v1), ...P(u0, v1)];
  }
  function quadFor(o, f) {
    const q = quadAt(o.shot, o.surf, f);
    return q && o.sub ? subQuad(q, o.sub) : q;
  }
  function toStage(q) {
    const out = [];
    for (let k = 0; k < 8; k += 2) out.push(fit.dx + q[k] * 1920 * fit.s, fit.dy + q[k + 1] * 1080 * fit.s);
    return out;
  }

  // ---------------------------------------------------------------- overlays
  const overlays = [];
  function setupOverlays() {
    $$("[data-from]").forEach(el => {
      const o = {
        el, from: at(el.dataset.from), to: at(el.dataset.to),
        fin: el.dataset.in !== undefined ? parseFloat(el.dataset.in) : 0.14,
        fout: el.dataset.out !== undefined ? parseFloat(el.dataset.out) : 0.1,
        shot: el.dataset.shot, surf: el.dataset.surf, on: false, last: "",
        slides: $$(".slide", el).map(s => {
          const [a, b] = s.dataset.range.split(",").map(Number);
          return { el: s, a, b, hold: s.hasAttribute("data-hold-end") };
        }),
        counters: $$("[data-count]", el),
        led: el.classList.contains("led"),
        sub: el.dataset.sub ? el.dataset.sub.split(",").map(Number) : null,
        sync: el.dataset.sync || null,
        hits: $$("[data-frame]", el).map(h => ({ el: h, f: +h.dataset.frame, on: false })),
        mask: el.dataset.mask || null, maskFrame: -1,
      };
      if (o.mask) {   // warm the cache so mask swaps are instant
        const n = (manifest.shots.find(s => s.id === o.shot) || { frames: 0 }).frames;
        for (let i = 0; i < n; i++) new Image().src = `${o.mask}${String(i).padStart(4, "0")}.png`;
      }
      if (o.shot) {
        // surface box aspect from the reference frame quad (in 1920x1080 px)
        let q = tracks[o.shot][o.surf][parseInt(el.dataset.ref, 10)] || tracks[o.shot][o.surf].find(Boolean);
        if (o.sub) q = subQuad(q, o.sub);
        const P = i => [q[i * 2] * 1920, q[i * 2 + 1] * 1080];
        const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
        const wpx = (d(P(0), P(1)) + d(P(3), P(2))) / 2, hpx = (d(P(0), P(3)) + d(P(1), P(2))) / 2;
        o.w = 1000; o.h = Math.round(1000 * hpx / wpx);
        el.style.height = o.h + "px";
        // neon lettering: size it to sit inside the sign box
        $$(".nt, .nl", el).forEach(t => {
          const nl = t.classList.contains("nl"), hk = el.querySelector(".nl") ? (nl ? 0.2 : 0.46) : 0.62;
          const fitIt = () => {
            t.style.fontSize = "200px";
            const k = Math.min((o.w * (nl ? 0.9 : 0.84)) / t.scrollWidth, (o.h * hk) / t.offsetHeight);
            t.style.fontSize = Math.floor(200 * k) + "px";
          };
          fitIt();
          document.fonts && document.fonts.ready.then(fitIt);
        });
      }
      overlays.push(o);
    });
  }

  function alphaFor(p, fin, fout) {
    let a = 1;
    if (fin > 0) a = Math.min(a, smooth(clamp(p / fin, 0, 1)));
    if (fout > 0) a = Math.min(a, smooth(clamp((1 - p) / fout, 0, 1)));
    return a;
  }

  // ---------------------------------------------------------------- state from scroll position
  function stateAt(v) {
    const g = clamp(filmAt(v), 0, GTOTAL - 1e-4);
    const s = segs.find(x => g >= x.g0 && g < x.g1) || segs[segs.length - 1];
    return { layers: [{ shot: s.shot, f: Math.min(s.f0 + (g - s.g0), frames[s.shot].length - 1), a: 1 }], seg: s, flash: 0 };
  }

  // ---------------------------------------------------------------- render
  let pos = 0, needsDraw = true, lastKey = "", shown = null;
  function draw(st) {
    const W = canvas.width, H = canvas.height;
    const s = fit.s * DPR, dx = fit.dx * DPR, dy = fit.dy * DPR;
    const key = st.layers.map(l => l.shot + (Math.round(l.f * 4) / 4) + l.a.toFixed(3)).join("|") + W + "x" + H;
    if (key === lastKey && !needsDraw) return;
    lastKey = key; needsDraw = false;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    const l0 = st.layers[0];
    const pk = pick(l0.shot, l0.f);
    if (!pk) { lastKey = ""; return; }   // nothing decoded yet: keep the last picture
    shown = { shot: l0.shot, f: pk.shown };
    const fw = 1920 * s, fh = 1080 * s;
    ctx.drawImage(pk.a, dx, dy, fw, fh);
    // short crossfade between neighbouring frames: crisp single frames most of the time, no stepping
    const bt = smooth(clamp((pk.t - 0.35) / 0.3, 0, 1));
    if (pk.b && bt > 0.01) { ctx.globalAlpha = bt; ctx.drawImage(pk.b, dx, dy, fw, fh); ctx.globalAlpha = 1; }
    // the sun flare that hides the storefront pop-in (part of the shot, not a transition)
    let flash = 0;
    for (const fl of FLARES) {
      const l = st.layers.find(x => x.shot === fl.shot);
      if (l && l.f > fl.f0 && l.f < fl.f1) flash = Math.max(flash, l.f < fl.peak ? smooth((l.f - fl.f0) / (fl.peak - fl.f0)) : smooth((fl.f1 - l.f) / (fl.f1 - fl.peak)));
    }
    if (flash > 0.01) {
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = flash * 0.75;
      const g = ctx.createRadialGradient(W * 0.72, H * 0.28, 0, W * 0.72, H * 0.28, Math.max(W, H) * 0.85);
      g.addColorStop(0, "rgba(255,214,150,1)"); g.addColorStop(0.25, "rgba(255,150,80,0.75)"); g.addColorStop(0.6, "rgba(255,61,139,0.25)"); g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      ctx.globalCompositeOperation = "source-over"; ctx.globalAlpha = 1;
    }
  }

  function updateOverlays(st) {
    for (const o of overlays) {
      const span = o.to - o.from;
      const p = (pos - o.from) / span;
      let a = p >= 0 && p <= 1 ? alphaFor(p, o.fin, o.fout) : (o.fout === 0 && p > 1 ? 1 : 0);
      if (o.fin === 0 && p < 0) a = 1;
      let transform = "", layerA = 1, layer = null;
      if (a > 0 && o.shot) {
        // pin to the picture actually on the canvas (same frame, same blend), never the target
        layer = shown && shown.shot === o.shot ? { shot: o.shot, f: shown.f, a: 1 } : null;
        const q = layer && quadFor(o, layer.f);
        if (!q) a = 0;
        else if (portrait) {
          // phones: the board is wider than the screen, so lift its content into a card
          layerA = layer.a;
          const k = Math.min(innerWidth * 0.92 / o.w, innerHeight * 0.5 / o.h), inset = (SW - innerWidth) / 2;
          transform = `translate3d(${inset + (innerWidth - o.w * k) / 2}px, ${(SH - innerHeight) / 2 + innerHeight - o.h * k - 96}px, 0) scale(${k})`;
        } else { layerA = layer.a; transform = matrix3d(o.w, o.h, toStage(q)); }
      }
      if (!o.led) a *= layerA;
      const vis = a > 0.002;
      if (vis !== o.on) { o.on = vis; o.el.classList.toggle("on", vis); }
      if (!vis) {
        if (o.hits.length) o.hits.forEach(h => { if (h.on) { h.on = false; h.el.classList.remove("hit-on"); } });
        continue;
      }
      const pc = clamp(p, 0, 1);
      o.el.style.setProperty("--a", a.toFixed(4));
      o.el.style.setProperty("--p", pc.toFixed(4));
      if (o.led) o.el.style.setProperty("--la", layerA.toFixed(4));   // LED panel: opaque, its power is --a
      if (transform) o.el.style.transform = transform;
      if (o.mask && layer && !portrait) {
        const mf = Math.round(clamp(layer.f, 0, frames[o.shot].length - 1));
        if (mf !== o.maskFrame) {
          o.maskFrame = mf;
          const url = `url(${o.mask}${String(mf).padStart(4, "0")}.png)`;
          o.el.style.webkitMaskImage = url; o.el.style.maskImage = url;
        }
      }
      if (o.sync) {   // bullet-synced lines: each appears on its muzzle-flash frame
        const l = st.layers.find(x => x.shot === o.sync);
        const f = l ? l.f : -1;
        for (const h of o.hits) {
          const on = f >= h.f - 0.25;
          if (on !== h.on) { h.on = on; h.el.classList.toggle("hit-on", on); }
        }
      }
      for (const sl of o.slides) {
        const sp = (pc - sl.a) / (sl.b - sl.a);
        const sa = sp < 0 || sp > 1 ? (sl.hold && sp > 1 ? 1 : 0) : alphaFor(sp, 0.12, sl.hold ? 0 : 0.12);
        sl.el.style.setProperty("--a", sa.toFixed(4));
        sl.el.style.setProperty("--p", clamp(sp * 1.25, 0, 1).toFixed(4));
      }
      for (const c of o.counters) {
        const n = +c.dataset.count;
        c.textContent = Math.round(n * smooth(clamp((pc - 0.08) / 0.45, 0, 1)));
      }
    }
  }

  // HUD
  const chapterStarts = CHAPTERS.map(c => segById[c[1]].start);
  let curCh = -1;
  function updateHUD() {
    let c = 0;
    chapterStarts.forEach((s, i) => { if (pos >= s - 1) c = i; });
    if (c !== curCh) { curCh = c; $("#hud-name").textContent = CHAPTERS[c][0]; }
  }
  function bindHUD() {
    $("[data-jump]").addEventListener("click", e => { e.preventDefault(); jumpTo(0); });
  }
  function jumpTo(vh) { lenis.scrollTo(vh * innerHeight / 100, { duration: 2.4, easing: t => 1 - Math.pow(1 - t, 4) }); }

  // ---------------------------------------------------------------- cursor + parallax
  let mx = 0, my = 0, cmx = 0, cmy = 0, cx = innerWidth / 2, cy = innerHeight / 2, ccx = cx, ccy = cy;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  addEventListener("pointermove", e => {
    cx = e.clientX; cy = e.clientY;
    mx = (e.clientX / innerWidth - 0.5) * 2; my = (e.clientY / innerHeight - 0.5) * 2;
    const hot = e.target.closest && e.target.closest("a, button, .rail");
    $("#cursor").classList.toggle("hot", !!hot);
  }, { passive: true });

  // ---------------------------------------------------------------- loop
  let lenis;
  function tick(time) {
    lenis.raf(time);
    pos = (lenis.animatedScroll || window.scrollY) / innerHeight * 100;
    if (!reduce) {
      cmx = lerp(cmx, mx, 0.06); cmy = lerp(cmy, my, 0.06);
      // whole-pixel sway so the footage is never resampled at a sub-pixel offset (keeps it crisp)
      stage.style.setProperty("--mx", Math.round(-cmx * 10) + "px");
      stage.style.setProperty("--my", Math.round(-cmy * 7) + "px");
    }
    ccx = lerp(ccx, cx, 0.22); ccy = lerp(ccy, cy, 0.22);
    $("#cursor").style.transform = `translate3d(${ccx}px, ${ccy}px, 0)`;
    const st = stateAt(pos);
    prefetch();
    draw(st);
    updateOverlays(st);
    updateHUD();
    requestAnimationFrame(tick);
  }

  function start() {
    resize();
    setupOverlays();
    bindHUD();
    lenis = new Lenis({ lerp: 0.065, wheelMultiplier: 0.8, touchMultiplier: 1.3, smoothWheel: true, syncTouch: true, syncTouchLerp: 0.07 });
    if (window.gsap && window.ScrollTrigger) {
      gsap.registerPlugin(ScrollTrigger);
      lenis.on("scroll", ScrollTrigger.update);
    }
    requestAnimationFrame(tick);
    // handy for checking a moment of the film from the console: __film.go("s09b", .5)
    window.__film = { dbg: () => ({ shown, pos, g: filmAt(pos), bmps: bmp.size }), go: (id, t) => lenis.scrollTo(at(`${id}:${t}`) * innerHeight / 100, { immediate: true, force: true }) };
    setTimeout(() => $("#loader").classList.add("done"), 250);
  }

  let rz;
  addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(resize, 120); });
  // the stage can change size without a window resize (e.g. a scrollbar appearing once the page
  // gets its scroll height) — re-fit immediately or the screens end up offset from the boards
  if (window.ResizeObserver) new ResizeObserver(() => { if (manifest) resize(); }).observe(stage);
  if ("scrollRestoration" in history) history.scrollRestoration = "manual";
  scrollTo(0, 0);
  load().catch(err => { console.error(err); $("#ld-pct").textContent = "Run from a local server (see README)"; });
})();
