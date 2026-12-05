/* view.js — gen2 观看：AI（平均权重）/ 规则 bot 对局，边算边播、倍速、视角，导出 MP4（默认 4K 60 帧）。
 * MP4 封装（Mp4Writer）和 WebCodecs 导出流程来自旧版 gentrain/viewer/viewer.js。 */
(function () {
'use strict';
const $ = (id) => document.getElementById(id), GIO = window.GIO, GO = window.GOBS, APP = window.APP;
const { S, N, NC, MW, Agent, encodeMove, stepTick } = GO;
const MAXT = 1200, sleep = (ms) => new Promise(r => setTimeout(r, ms));
const V = { game: null, pos: 0, playing: false, speed: 4, view: -1, sides: ['ai', 'bot'], exporting: false, token: 0, dirty: true, drawnFi: -1 };
const COL = { bg: '#0f1012', panel: '#17181b', empty: '#1f2024', fog: '#141517', fogObst: '#1c1d21', mount: '#2c2d32', city: '#3a3b41', ink: '#f2f2f3', mut: '#8d8e94', line: 'rgba(255,255,255,.08)', p: ['#e5484d', '#3e63dd'], pName: ['红方', '蓝方'] };
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", system-ui, sans-serif';

// ---------- 对局 ----------
function snap(g, mv, v) {
  let a = [0, 0], t = [0, 0]; for (let i = 0; i < g.n; i++) { const o = g.owner[i]; if (o >= 0) { a[o] += g.army[i]; t[o]++; } }
  return { owner: g.owner.slice(), army: g.army.slice(), city: g.cityMask.slice(), gens: g.generals.slice(), turn: g.turn, st: [a[0], a[1], t[0], t[1]], mv, v };
}
function newBatch(n) { return { B: n, x: new Float32Array(n * N * NC), mk: new Uint32Array(n * MW), si: new Float32Array(n * 8) }; }
async function newGame() {
  const tok = ++V.token, sides = V.sides.slice();
  if (sides.includes('ai') && !APP.getEng()) { info('还没有模型：先在“训练”里开始训练，或者导入权重。'); return; }
  info('正在开局…');
  let map; try { map = (await APP.worker.call('randMap')).map; } catch (e) { info('没拿到地图：' + e.message); return; }
  const R = { w: map.w, h: map.h, generals: map.generals, mountains: Int16Array.from(map.mountains), cities: Int16Array.from(map.cities), cityArmies: Int32Array.from(map.cityArmies) };
  const g = new GIO.Game(R), ag = [0, 1].map(p => sides[p] === 'ai' ? new Agent(g, p) : null);
  const bots = [0, 1].map(p => sides[p] === 'bot' ? { bot: window.GBOT.create(), st: null, mem: GIO.newMem(g.n) } : null); bots.forEach(b => { if (b) b.st = b.bot.newState(); });
  const rng = window.GE.mulberry32(12345);
  const game = { W: g.W, H: g.H, mount: g.mount.slice(), frames: [snap(g, [null, null], [NaN, NaN])], done: false, winner: -1, sides, label: map.id };
  V.game = game; V.pos = 0; V.dirty = true; setPlaying(true); info('');
  let lastV = [NaN, NaN];
  while (!g.over() && g.turn < MAXT) {
    if (tok !== V.token) return;
    const acts = [-1, -1], ai = [0, 1].filter(p => ag[p]);
    if (ai.length) {
      const bt = newBatch(ai.length); ai.forEach((p, i) => { ag[p].update(g); ag[p].mask(g, bt.mk, i * MW); ag[p].write(g, bt.x, i * N * NC); });
      const out = await APP.withEngHi(() => APP.getEng().act(bt, 'E', 1, 1));
      ai.forEach((p, i) => { acts[p] = out[i * 4] | 0; lastV[p] = out[i * 4 + 2]; });
    }
    for (let p = 0; p < 2; p++) if (bots[p]) { GIO.updateMemF(g, p, bots[p].mem); const a = bots[p].bot.act(bots[p].st, g, p, bots[p].mem, rng); if (a >= 0) { const d = GIO.decodeAction(g.W, a); acts[p] = encodeMove(g.W, d.s, d.e, d.f); } }
    const mv = acts.map(a => { if (a < 0) return null; const d = GO.decodeMove(g.W, a); return d ? [d.s, d.e] : null; });
    stepTick(g, acts, ag);
    game.frames.push(snap(g, mv, lastV.slice()));
    if (g.turn % 8 === 0) await sleep(0);
  }
  if (tok !== V.token) return;
  game.done = true; game.winner = g.winner(); updateExportInfo();
}

// ---------- 画面 ----------
function layoutFor(CW, CH, W, H) {
  const m = Math.round(CH * 0.05), pw = Math.round(CW * 0.28), bw = CW - pw - 3 * m, bh = CH - 2 * m;
  const cs = Math.max(3, Math.floor(Math.min(bw / W, bh / H))), ox = m + Math.floor((bw - cs * W) / 2), oy = m + Math.floor((bh - cs * H) / 2);
  return { CW, CH, m, cs, ox, oy, px: CW - pw - m, pw, W, H };
}
function rr(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
const VIS = new Uint8Array(S * S);
function drawBoard(ctx, game, fi, L, opt) {
  const fr = game.frames[fi], W = game.W, H = game.H, n = W * H, cs = L.cs, gap = Math.max(1, Math.round(cs * 0.08)), inner = cs - gap, rad = Math.max(1, cs * 0.16);
  const fog = opt.view === 0 || opt.view === 1; if (fog) GIO.computeVis({ W, H, n, owner: fr.owner }, opt.view, VIS);
  const nums = [];
  for (let i = 0; i < n; i++) {
    const r = (i / W) | 0, c = i - r * W, x = L.ox + c * cs, y = L.oy + r * cs, o = fr.owner[i]; let fill;
    const hidden = fog && !VIS[i];
    if (hidden) fill = (game.mount[i] || fr.city[i]) ? COL.fogObst : COL.fog;
    else if (game.mount[i]) fill = COL.mount; else if (o >= 0) fill = COL.p[o]; else if (fr.city[i]) fill = COL.city; else fill = COL.empty;
    ctx.fillStyle = fill; rr(ctx, x, y, inner, inner, rad); ctx.fill();
    if (!hidden && game.mount[i]) { ctx.fillStyle = 'rgba(255,255,255,.14)'; ctx.beginPath(); ctx.moveTo(x + inner * 0.2, y + inner * 0.74); ctx.lineTo(x + inner * 0.5, y + inner * 0.26); ctx.lineTo(x + inner * 0.8, y + inner * 0.74); ctx.closePath(); ctx.fill(); }
    if (hidden && (game.mount[i] || fr.city[i])) { ctx.strokeStyle = 'rgba(255,255,255,.08)'; ctx.lineWidth = Math.max(1, cs * 0.05); rr(ctx, x + inner * 0.3, y + inner * 0.3, inner * 0.4, inner * 0.4, rad * 0.5); ctx.stroke(); }
    if (!hidden && fr.city[i] && !game.mount[i]) { ctx.strokeStyle = 'rgba(255,255,255,.55)'; ctx.lineWidth = Math.max(1, cs * 0.06); rr(ctx, x + inner * 0.14, y + inner * 0.14, inner * 0.72, inner * 0.72, rad * 0.7); ctx.stroke(); }
    if (!hidden && (fr.gens[0] === i || fr.gens[1] === i)) { ctx.strokeStyle = '#fff'; ctx.lineWidth = Math.max(1.5, cs * 0.09); rr(ctx, x + inner * 0.1, y + inner * 0.1, inner * 0.8, inner * 0.8, rad * 0.8); ctx.stroke(); }
    if (!hidden && !game.mount[i] && fr.army[i] > 0) nums.push(i);
  }
  if (cs >= 10) {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff';
    for (const i of nums) { const a = fr.army[i], t = a >= 10000 ? Math.round(a / 1000) + 'k' : String(a), sz = cs * (t.length <= 2 ? 0.42 : t.length === 3 ? 0.34 : 0.27);
      ctx.font = '600 ' + Math.round(sz) + 'px ' + FONT; const r = (i / W) | 0; ctx.fillText(t, L.ox + (i - r * W) * cs + inner / 2, L.oy + r * cs + inner / 2 + cs * 0.02); }
  }
  if (fr.mv) fr.mv.forEach((m, p) => { if (!m || (fog && p !== opt.view)) return; arrow(ctx, L, W, m[0], m[1], inner); });
  if (opt.end) {
    const t = game.winner >= 0 ? COL.pName[game.winner] + '胜' : '平局', bh = Math.max(cs * 2.2, L.CH * 0.1), y = L.oy + (cs * H - bh) / 2;
    ctx.fillStyle = 'rgba(15,16,18,.82)'; ctx.fillRect(L.ox, y, cs * W, bh);
    ctx.fillStyle = game.winner >= 0 ? COL.p[game.winner] : COL.ink; ctx.font = '700 ' + Math.round(bh * 0.5) + 'px ' + FONT; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(t, L.ox + cs * W / 2, y + bh / 2);
  }
}
function arrow(ctx, L, W, s, e, inner) {
  const cs = L.cs, cx = (k) => L.ox + (k % W) * cs + inner / 2, cy = (k) => L.oy + ((k / W) | 0) * cs + inner / 2;
  const x1 = cx(s), y1 = cy(s), x2 = cx(e), y2 = cy(e), len = Math.hypot(x2 - x1, y2 - y1) || 1, ux = (x2 - x1) / len, uy = (y2 - y1) / len, mx = (x1 + x2) / 2, my = (y1 + y2) / 2, tip = 0.18 * cs, back = 0.12 * cs, hw = 0.17 * cs;
  ctx.beginPath(); ctx.moveTo(mx + ux * tip, my + uy * tip); ctx.lineTo(mx - ux * back - uy * hw, my - uy * back + ux * hw); ctx.lineTo(mx - ux * back + uy * hw, my - uy * back - ux * hw); ctx.closePath();
  ctx.fillStyle = 'rgba(255,255,255,.92)'; ctx.fill();
}
function fit(ctx, s, w) { if (ctx.measureText(s).width <= w) return s; while (s.length > 1 && ctx.measureText(s + '…').width > w) s = s.slice(0, -1); return s + '…'; }
function drawPanel(ctx, game, fi, L, opt) {
  const fr = game.frames[fi], u = L.CH / 100, X = L.px, IW = L.pw; let y = L.m;
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = COL.mut; ctx.font = '500 ' + (2.2 * u) + 'px ' + FONT; y += 2.4 * u; ctx.fillText('generals.io · 1v1', X, y);
  ctx.fillStyle = COL.ink; ctx.font = '600 ' + (7.5 * u) + 'px ' + FONT; y += 9 * u; ctx.fillText('回合 ' + Math.floor(fr.turn / 2), X, y);
  y += 3 * u;
  for (let p = 0; p < 2; p++) {
    y += 6 * u; ctx.fillStyle = COL.p[p]; rr(ctx, X, y - 2.3 * u, 2.4 * u, 2.4 * u, 0.6 * u); ctx.fill();
    ctx.fillStyle = COL.ink; ctx.font = '600 ' + (2.6 * u) + 'px ' + FONT; ctx.fillText(fit(ctx, COL.pName[p] + '  ' + (game.sides[p] === 'ai' ? 'AI' : '规则 bot'), IW - 3.4 * u), X + 3.4 * u, y);
    y += 4 * u; ctx.fillStyle = COL.mut; ctx.font = '500 ' + (2.3 * u) + 'px ' + FONT; ctx.fillText('兵力 ' + fr.st[p].toLocaleString() + '   地盘 ' + fr.st[2 + p], X, y);
    const v = fr.v ? fr.v[p] : NaN;
    if (game.sides[p] === 'ai' && isFinite(v)) {
      const pr = Math.max(0, Math.min(1, (v + 1) / 2)); y += 3.6 * u; ctx.fillText('自评胜率 ' + Math.round(pr * 100) + '%', X, y);
      y += 1.4 * u; ctx.fillStyle = COL.line; rr(ctx, X, y, IW, 0.8 * u, 0.4 * u); ctx.fill(); ctx.fillStyle = COL.p[p]; rr(ctx, X, y, Math.max(0.8 * u, IW * pr), 0.8 * u, 0.4 * u); ctx.fill(); y += 0.8 * u;
    }
  }
  const s0 = fr.st[0], s1 = fr.st[1], f0 = s0 + s1 > 0 ? s0 / (s0 + s1) : 0.5;
  y += 7 * u; ctx.fillStyle = COL.mut; ctx.font = '500 ' + (2.1 * u) + 'px ' + FONT; ctx.fillText('兵力对比', X, y); y += 1.6 * u;
  ctx.fillStyle = COL.p[1]; rr(ctx, X, y, IW, 1.2 * u, 0.6 * u); ctx.fill(); ctx.fillStyle = COL.p[0]; rr(ctx, X, y, Math.max(1.2 * u, IW * f0), 1.2 * u, 0.6 * u); ctx.fill();
  ctx.fillStyle = COL.mut; ctx.font = '500 ' + (2 * u) + 'px ' + FONT; ctx.fillText('×' + opt.speed + (opt.view >= 0 ? ' · ' + COL.pName[opt.view] + '视角' : ''), X, L.CH - L.m);
}
function drawFrame(ctx, game, fi, CW, CH, opt) {
  ctx.fillStyle = COL.bg; ctx.fillRect(0, 0, CW, CH);
  if (!game) { ctx.fillStyle = COL.mut; ctx.font = '500 ' + Math.round(CH * 0.035) + 'px ' + FONT; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('点“开一局”', CW / 2, CH / 2); return; }
  const L = layoutFor(CW, CH, game.W, game.H); drawBoard(ctx, game, fi, L, opt); drawPanel(ctx, game, fi, L, opt);
}
const viewOpt = (fi, game) => ({ view: V.view, end: !!game && game.done && fi === game.frames.length - 1, speed: V.speed });

// ---------- 播放 ----------
const cv = $('board'), ctx2 = cv.getContext('2d', { alpha: false });
function resize() { const dpr = Math.min(2, devicePixelRatio || 1), w = Math.max(320, Math.round(cv.clientWidth * dpr)); if (cv.width !== w) { cv.width = w; cv.height = Math.round(w * 9 / 16); V.dirty = true; } }
function setPlaying(on) { V.playing = on; $('btnPlay').textContent = on ? '暂停' : '播放'; }
function info(t) { $('posInfo').textContent = t || '—'; }
let lastTs = 0;
function loop(ts) {
  requestAnimationFrame(loop);
  const dt = lastTs ? Math.min(0.1, (ts - lastTs) / 1000) : 0; lastTs = ts;
  if (V.exporting || $('pWatch').classList.contains('hide')) return;
  resize(); const g = V.game;
  if (!g) { if (V.dirty) { drawFrame(ctx2, null, 0, cv.width, cv.height, {}); V.dirty = false; } return; }
  const last = g.frames.length - 1;
  if (V.playing && !V.seeking) { V.pos += dt * 2 * V.speed; if (V.pos >= last) { V.pos = last; if (g.done) setPlaying(false); } }
  const fi = Math.max(0, Math.min(last, Math.floor(V.pos)));
  if (fi !== V.drawnFi || V.dirty || last !== V.drawnLast) {
    drawFrame(ctx2, g, fi, cv.width, cv.height, viewOpt(fi, g)); V.drawnFi = fi; V.dirty = false;
    if (last !== V.drawnLast) { $('seek').max = last; V.drawnLast = last; } if (!V.seeking) $('seek').value = fi;
    info('回合 ' + Math.floor(g.frames[fi].turn / 2) + ' / ' + Math.floor(g.frames[last].turn / 2) + (g.done ? '' : '（还在算）'));
  }
}
function seg(id, cb) { const el = $(id); el.onclick = (e) => { const b = e.target.closest('button'); if (!b) return; for (const x of el.children) x.classList.toggle('on', x === b); cb(b.dataset.v); }; }

// ---------- 导出 MP4 ----------
function u32(v) { return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]; }
function u16(v) { return [(v >>> 8) & 255, v & 255]; }
const str4 = (s) => [s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)];
function box(type, ...parts) { const arrs = parts.map(p => p instanceof Uint8Array ? p : Uint8Array.from(p)); let len = 8; for (const a of arrs) len += a.length; const out = new Uint8Array(len); out.set(u32(len), 0); out.set(str4(type), 4); let o = 8; for (const a of arrs) { out.set(a, o); o += a.length; } return out; }
const fbox = (type, ver, flags, ...parts) => box(type, [ver, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...parts);
const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].flatMap(u32);
class Mp4Writer {
  constructor(w, h, fps) { this.w = w; this.h = h; this.fps = fps; this.ts = fps * 1000; this.dur = 1000; this.samples = []; this.sizes = []; this.pts = []; this.keys = []; this.avcC = null; this.bytes = 0; }
  add(chunk, meta) {
    if (!this.avcC && meta && meta.decoderConfig && meta.decoderConfig.description) { const d = meta.decoderConfig.description; this.avcC = d instanceof ArrayBuffer ? new Uint8Array(d.slice(0)) : new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength)); }
    const b = new Uint8Array(chunk.byteLength); chunk.copyTo(b); this.samples.push(b); this.sizes.push(b.length); this.pts.push(Math.round(chunk.timestamp * this.ts / 1e6)); if (chunk.type === 'key') this.keys.push(this.samples.length); this.bytes += b.length;
  }
  finish() {
    if (!this.avcC) throw Error('编码器没有给出 H.264 参数（avcC）');
    const N = this.samples.length, D = this.dur, dts = (i) => i * D; let minOff = 0, need = false;
    for (let i = 0; i < N; i++) { const o = this.pts[i] - dts(i); if (o !== 0) need = true; if (o < minOff) minOff = o; }
    const shift = -minOff, total = N * D;
    const stts = fbox('stts', 0, 0, u32(1), u32(N), u32(D));
    const ctts = need ? fbox('ctts', 0, 0, u32(N), ...this.pts.map((p, i) => [...u32(1), ...u32(p + shift - dts(i))])) : null;
    const stss = fbox('stss', 0, 0, u32(this.keys.length), ...this.keys.map(u32));
    const stsc = fbox('stsc', 0, 0, u32(1), u32(1), u32(N), u32(1));
    const stszArr = new Uint8Array(12 + 4 * N); stszArr.set([0, 0, 0, 0, 0, 0, 0, 0, ...u32(N)]); for (let i = 0; i < N; i++) stszArr.set(u32(this.sizes[i]), 12 + 4 * i);
    const stsz = box('stsz', stszArr);
    const avc1 = box('avc1', [0, 0, 0, 0, 0, 0], u16(1), u16(0), u16(0), u32(0), u32(0), u32(0), u16(this.w), u16(this.h), u32(0x00480000), u32(0x00480000), u32(0), u16(1), new Uint8Array(32), u16(0x18), u16(0xffff), box('avcC', this.avcC));
    const stsd = fbox('stsd', 0, 0, u32(1), avc1);
    const build = (mdatOff) => {
      const stco = fbox('stco', 0, 0, u32(1), u32(mdatOff));
      const stbl = box('stbl', stsd, stts, ...(ctts ? [ctts] : []), stss, stsc, stsz, stco);
      const minf = box('minf', fbox('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0)), box('dinf', fbox('dref', 0, 0, u32(1), fbox('url ', 0, 1))), stbl);
      const mdia = box('mdia', fbox('mdhd', 0, 0, u32(0), u32(0), u32(this.ts), u32(total), u16(0x55c4), u16(0)), fbox('hdlr', 0, 0, u32(0), str4('vide'), u32(0), u32(0), u32(0), [...'VideoHandler'].map(c => c.charCodeAt(0)), [0]), minf);
      const edts = need && shift ? box('edts', fbox('elst', 0, 0, u32(1), u32(total), u32(shift), u16(1), u16(0))) : null;
      const tkhd = fbox('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(total), u32(0), u32(0), u16(0), u16(0), u16(0), u16(0), MATRIX, u32(this.w << 16), u32(this.h << 16));
      const trak = box('trak', tkhd, ...(edts ? [edts] : []), mdia);
      const mvhd = fbox('mvhd', 0, 0, u32(0), u32(0), u32(this.ts), u32(total), u32(0x00010000), u16(0x0100), u16(0), u32(0), u32(0), MATRIX, new Uint8Array(24), u32(2));
      return box('moov', mvhd, trak);
    };
    const ftyp = box('ftyp', str4('isom'), u32(512), str4('isom'), str4('iso2'), str4('avc1'), str4('mp41'));
    const moovLen = build(0).length, mdatOff = ftyp.length + moovLen + 8, moov = build(mdatOff);
    if (this.bytes + 8 > 0xffffffff) throw Error('视频超过 4 GB，请提高倍速');
    return new Blob([ftyp, moov, new Uint8Array([...u32(this.bytes + 8), ...str4('mdat')]), ...this.samples], { type: 'video/mp4' });
  }
}
const PRESETS = [[3840, 2160, 60], [2560, 1440, 60], [1920, 1080, 60], [1920, 1080, 30]], BITRATE = { 3840: 14e6, 2560: 9e6, 1920: 7e6 };
async function pickEncoder(w, h, fps) {
  const codecs = ['avc1.640034', 'avc1.640033', 'avc1.640032', 'avc1.64002a', 'avc1.4d0034', 'avc1.4d0033', 'avc1.4d002a', 'avc1.42e034', 'avc1.42e02a', 'avc1.42e01f'];
  const br = (BITRATE[w] || 7e6) * (fps >= 50 ? 1 : 0.7);
  for (const hw of ['prefer-hardware', 'no-preference']) for (const codec of codecs) {
    const cfg = { codec, width: w, height: h, bitrate: Math.round(br), framerate: fps, bitrateMode: 'variable', avc: { format: 'avc' }, hardwareAcceleration: hw };
    try { const s = await VideoEncoder.isConfigSupported(cfg); if (s && s.supported) return s.config || cfg; } catch (e) {}
  }
  return null;
}
function plan(w, h, fps) { const g = V.game, last = g.frames.length - 1, tps = 2 * V.speed, d = last / tps + 2; return { w, h, fps, last, tps, dur: d, nFrames: Math.ceil(d * fps) }; }
function updateExportInfo() { if (V.exporting) return; const g = V.game; $('expInfo').textContent = !g ? '先开一局。默认 4K 60 帧，按当前倍速出片。' : !g.done ? '这局还在算，算完就能导出。' : '按 ×' + V.speed + ' 出片：约 ' + Math.round(plan(3840, 2160, 60).dur) + ' 秒，4K 60 帧（设备不支持会自动降一档）。'; }
async function onExport() {
  const g = V.game; if (!g || !g.done || V.exporting) return;
  if (typeof VideoEncoder === 'undefined') { $('expInfo').textContent = '这个浏览器没有 WebCodecs，导不了 MP4。'; return; }
  V.exporting = true; setPlaying(false); $('btnExp').disabled = true; $('expBarW').classList.remove('hide'); $('dl').classList.add('hide'); $('btnShare').classList.add('hide');
  const t0 = performance.now();
  try {
    let cfg = null, p = null;
    for (const [w, h, fps] of PRESETS) { cfg = await pickEncoder(w, h, fps); if (cfg) { p = plan(w, h, fps); break; } }
    if (!cfg) throw Error('没有可用的 H.264 编码器');
    const c = document.createElement('canvas'); c.width = p.w; c.height = p.h; const ctx = c.getContext('2d', { alpha: false });
    const mux = new Mp4Writer(p.w, p.h, p.fps); let err = null;
    const enc = new VideoEncoder({ output: (ch, meta) => { try { mux.add(ch, meta); } catch (e) { err = e; } }, error: (e) => { err = e; } }); enc.configure(cfg);
    let lastFi = -1, lastVF = null; const us = 1e6 / p.fps, gop = p.fps * 2;
    for (let f = 0; f < p.nFrames && !err; f++) {
      const fi = Math.min(p.last, Math.floor(f / p.fps * p.tps)), ts = Math.round(f * us), du = Math.round((f + 1) * us) - ts, key = f % gop === 0;
      if (fi !== lastFi || !lastVF) { drawFrame(ctx, g, fi, p.w, p.h, viewOpt(fi, g)); if (lastVF) lastVF.close(); lastVF = new VideoFrame(c, { timestamp: ts, duration: du }); lastFi = fi; enc.encode(lastVF, { keyFrame: key }); }
      else { let vf; try { vf = new VideoFrame(lastVF, { timestamp: ts, duration: du }); } catch (e) { vf = new VideoFrame(c, { timestamp: ts, duration: du }); } enc.encode(vf, { keyFrame: key }); vf.close(); }
      while (enc.encodeQueueSize > 6 && !err) await sleep(1);
      if (f % 15 === 0) { $('expBar').style.width = (100 * f / p.nFrames).toFixed(1) + '%'; $('expInfo').textContent = '导出中 ' + Math.round(100 * f / p.nFrames) + '%（' + p.w + '×' + p.h + ' ' + p.fps + ' 帧）'; await sleep(0); }
    }
    if (lastVF) lastVF.close(); if (!err) await enc.flush(); try { enc.close(); } catch (e) {} if (err) throw err;
    const blob = mux.finish(), name = 'gen2-' + g.sides.join('-vs-') + '-x' + V.speed + '-' + p.h + 'p' + p.fps + '.mp4';
    V.blob = blob; V.blobName = name; $('expBar').style.width = '100%';
    const a = $('dl'); if (a.href) URL.revokeObjectURL(a.href); a.href = URL.createObjectURL(blob); a.download = name; a.textContent = '下载（' + (blob.size / 1048576).toFixed(1) + ' MB）'; a.classList.remove('hide');
    const file = new File([blob], name, { type: 'video/mp4' }); if (navigator.canShare && navigator.canShare({ files: [file] })) $('btnShare').classList.remove('hide');
    $('expInfo').textContent = '导出完成：' + p.w + '×' + p.h + ' ' + p.fps + ' 帧，用时 ' + Math.round((performance.now() - t0) / 1000) + ' 秒。';
  } catch (e) { $('expInfo').textContent = '导出失败：' + (e.message || e); }
  finally { V.exporting = false; V.dirty = true; $('btnExp').disabled = false; }
}
async function onShare() { if (!V.blob) return; try { await navigator.share({ files: [new File([V.blob], V.blobName, { type: 'video/mp4' })] }); } catch (e) {} }

// ---------- 界面 ----------
seg('side0', (v) => { V.sides[0] = v; }); seg('side1', (v) => { V.sides[1] = v; });
seg('speeds', (v) => { V.speed = +v; V.dirty = true; updateExportInfo(); }); seg('views', (v) => { V.view = +v; V.dirty = true; });
$('btnNew').onclick = () => newGame();
$('btnPlay').onclick = () => { const g = V.game; if (!g) return; if (!V.playing && V.pos >= g.frames.length - 1 && g.done) V.pos = 0; setPlaying(!V.playing); };
$('seek').oninput = () => { V.seeking = true; V.pos = +$('seek').value; V.dirty = true; }; $('seek').onchange = () => { V.seeking = false; };
$('btnExp').onclick = onExport; $('btnShare').onclick = onShare;
window.VIEW = { show() { V.dirty = true; updateExportInfo(); } };
requestAnimationFrame(loop);
})();
