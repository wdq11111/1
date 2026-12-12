/* app.js — gen6 页面：MCTS 对 gen5 冠军的后台对战、战绩、观看、导出 MP4 */
(function () {
'use strict';
const V = '6.3.0', KEY = 'gen6-state-v1-6.3.0', LEVELS = [50, 100, 200, 400];
const $ = (id) => document.getElementById(id), sleep = (ms) => new Promise(r => setTimeout(r, ms));
$('ver').textContent = 'v' + V;

// ---- 存档：每档一份 { jobs, w, d, l, s, ss, t, ms } ----
const blank = () => ({ jobs: 0, w: 0, d: 0, l: 0, s: 0, ss: 0, t: 0, ms: 0 });
let S = null;
try { S = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { S = null; }
if (!S || S.v !== 1 || !S.lv) S = { v: 1, sel: 100, lv: {} };
for (const b of LEVELS) if (!S.lv[b]) S.lv[b] = blank();
if (LEVELS.indexOf(S.sel) < 0) S.sel = 100;
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {} };
let maps = null;
const mapsReady = fetch('maps.json?v=' + V).then(r => r.json()).then(m => { maps = m; });
const rnd = () => (Math.random() * 2 ** 31) | 0;

// ---- Worker 池：一个 worker 一次一个任务（两局），暂停后在途任务照样记账 ----
const NW = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));
let workers = null, running = false, wake = null, fail = '';
const rate = { g: 0, t: performance.now(), v: 0 };
function makePool() {
  workers = [];
  for (let i = 0; i < NW; i++) {
    const w = new Worker('worker.js?v=' + V); w.busy = false; w.cur = null;
    w.onmessage = (e) => onJobDone(w, e.data);
    w.onerror = (e) => { w.busy = false; stopWith('后台出错：' + (e.message || '读不到脚本（mcts.js 还没就位？）')); };
    workers.push(w);
  }
}
function pump() {
  if (!running || !maps) return;
  if (!workers) makePool();
  for (const w of workers) if (!w.busy) {
    const budget = S.sel; w.busy = true; w.cur = budget;
    w.postMessage({ kind: 'job', j: { a: { mcts: { budget } }, map: (Math.random() * maps.length) | 0, sym: (Math.random() * 8) | 0, seed: rnd() } });
  }
}
function onJobDone(w, d) {
  w.busy = false;
  if (d.err) { stopWith('出错了：' + d.err); return; }
  const L = S.lv[w.cur], s = d.res.s;
  // 一个任务 = 两局。s=2 两胜；1.5 一胜一平；1 按一胜一负算（两平很少见）；0.5 一平一负；0 两负
  const wins = s >= 2 ? 2 : s >= 1 ? 1 : 0, draws = (s === 1.5 || s === 0.5) ? 1 : 0, loss = 2 - wins - draws;
  L.jobs++; L.w += wins; L.d += draws; L.l += loss; L.s += s; L.ss += (s / 2) * (s / 2); L.t += d.res.t; L.ms += d.ms;
  rate.g += 2; save(); render(); pump();
}
function stopWith(msg) { fail = msg; running = false; releaseWake(); render(); }
async function getWake() { try { if ('wakeLock' in navigator) wake = await navigator.wakeLock.request('screen'); } catch (e) {} }
function releaseWake() { try { wake && wake.release(); } catch (e) {} wake = null; }
$('go').onclick = async () => {
  if (running) { running = false; releaseWake(); render(); return; }
  fail = ''; await mapsReady; running = true; rate.g = 0; rate.t = performance.now(); rate.v = 0; render(); getWake(); pump();
};
document.addEventListener('visibilitychange', () => { if (running && document.visibilityState === 'visible') getWake(); });
$('lvSeg').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; S.sel = +b.dataset.b; save(); render(); };
$('reset').onclick = () => {
  if (!confirm('清空所有档的战绩？')) return;
  S.lv = {}; for (const b of LEVELS) S.lv[b] = blank(); save(); render();
};
setInterval(() => { const now = performance.now(); if (now - rate.t >= 3000) { rate.v = rate.g * 1000 / (now - rate.t); rate.g = 0; rate.t = now; if (running) render(); } }, 1000);

// ---- 战绩显示 ----
const pct1 = (x) => (x * 100).toFixed(1) + '%';
function stat(L) {   // 得分率 + 95% 区间（以“一个任务的平均得分”为样本，正态近似）
  if (!L.jobs) return null;
  const p = L.s / (2 * L.jobs), v = Math.max(0, L.ss / L.jobs - p * p), se = L.jobs < 2 ? 0.5 : Math.sqrt(v / L.jobs);
  return { p, lo: Math.max(0, p - 1.96 * se), hi: Math.min(1, p + 1.96 * se), games: 2 * L.jobs, sec: L.ms / 1000 / (2 * L.jobs) };
}
function render() {
  const L = S.lv[S.sel], st = stat(L);
  for (const b of $('lvSeg').children) b.classList.toggle('on', +b.dataset.b === S.sel);
  $('go').textContent = running ? '暂停' : '开始对战';
  $('phase').textContent = fail || (running ? '对战中 · ' + NW + ' 个后台同时下' + (rate.v ? ' · ' + rate.v.toFixed(2) + ' 局/秒' : '') : (L.jobs ? '已暂停，战绩已存' : '还没开始'));
  const v = $('verdict'); v.className = 'verdict';
  if (!st || L.jobs < 3) { v.textContent = '还没开始'; $('vnote').textContent = '点“开始对战”。每一局都换地图、两边各坐一次。'; }
  else {
    if (st.lo > 0.5) { v.textContent = '比 gen5 冠军强'; v.className = 'verdict good'; }
    else if (st.hi < 0.5) { v.textContent = '比 gen5 冠军弱'; v.className = 'verdict bad'; }
    else v.textContent = '还看不出，继续打';
    $('vnote').textContent = '每步 ' + S.sel + ' 次推演：打了 ' + st.games + ' 局，得分率 ' + pct1(st.p) + '，95% 区间 ' + pct1(st.lo) + ' – ' + pct1(st.hi) + '。区间整体高于 50% 才算强，整体低于才算弱。';
  }
  $('sN').textContent = st ? st.games.toLocaleString('zh-CN') : '0';
  $('sWDL').textContent = '胜 ' + L.w + ' · 平 ' + L.d + ' · 负 ' + L.l;
  $('sP').textContent = st ? pct1(st.p) : '–';
  $('sCI').textContent = st ? '95% 区间 ' + Math.round(st.lo * 100) + '–' + Math.round(st.hi * 100) + '%' : '95% 区间 –';
  $('sSec').textContent = st ? st.sec.toFixed(1) + ' 秒' : '–';
  $('sSpeed').textContent = st ? '单核计算时间 · 平均 ' + Math.round(L.t / L.jobs / 4) + ' 回合' : ' ';
  $('lvBody').innerHTML = LEVELS.map(b => { const l = S.lv[b], s = stat(l);
    return '<tr class="' + (b === S.sel ? 'cur' : '') + '"><td>' + b + ' 次</td><td>' + (s ? s.games : 0) + '</td><td>' + (s ? pct1(s.p) : '–') + '</td><td>' + (s ? Math.round(s.lo * 100) + '–' + Math.round(s.hi * 100) + '%' : '–') + '</td><td>' + (s ? s.sec.toFixed(1) + ' 秒' : '–') + '</td></tr>'; }).join('');
}

// ---- 观看：整局在专用 Worker 里下完，再回放 ----
const PAL_PAGE = () => { const c = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(); return { bg: null, empty: c('--card'), city: c('--soft'), mount: c('--mut'), red: c('--red'), blue: c('--blue'), ink: c('--ink'), mut: c('--mut') }; };
const PAL_VIDEO = { bg: '#0f1012', empty: '#1f2024', city: '#3a3b41', mount: '#2c2d32', red: '#e5484d', blue: '#3e63dd', ink: '#f2f2f3', mut: '#8d8e94' };
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", system-ui, sans-serif';
let ww = null, wid = 0, W8 = null, wBusy = false, wPlaying = true, wSpeed = 4, wAcc = 0, wLast = 0, wBudget = 100;
function watchWorker() {
  if (ww) return ww;
  ww = new Worker('worker.js?v=' + V);
  ww.onmessage = (e) => {
    const d = e.data; if (d.id !== wid) return; wBusy = false;
    if (d.err) { W8 = null; $('dir').textContent = '这一局没下成：' + d.err; $('wNew').disabled = false; return; }
    W8 = { R: d.R, log: d.log, info: d.info, g: new GIO.Game(d.R), k: 0, res: d.r, ticks: d.t, budget: wBudget };
    wAcc = 0; $('wNew').disabled = false; $('exp').disabled = false; $('expInfo').textContent = '把正在看的这一局导出成 4K 60 帧视频，按当前倍速出片。'; drawBoard(); dirText();
  };
  ww.onerror = (e) => { wBusy = false; W8 = null; $('wNew').disabled = false; $('dir').textContent = '这一局没下成：' + (e.message || '读不到脚本（mcts.js 还没就位？）'); };
  return ww;
}
async function newWatch() {
  await mapsReady; const w = watchWorker();
  W8 = null; wBusy = true; wBudget = S.sel; $('wNew').disabled = true; $('exp').disabled = true; $('wInfo').textContent = '';
  $('dir').textContent = '正在下这一局…（每步 ' + wBudget + ' 次推演）'; clearBoard();
  w.postMessage({ id: ++wid, kind: 'watch', w: { budget: wBudget, map: (Math.random() * maps.length) | 0, sym: (Math.random() * 8) | 0, seed: rnd() } });
}
function stepG(g, log, k) {   // 和 match.js 同样的先后手：偶数 tick 甲先，奇数 tick 乙先
  const acts = [log[2 * k], log[2 * k + 1]], order = (g.turn % 2 === 0) ? [0, 1] : [1, 0];
  for (const p of order) { const a = acts[p]; if (a < 0) continue; const d = GIO.decodeAction(g.W, a); g.move(p, d.s, d.e, d.f); }
  g.tick();
}
function wStep() { const w = W8; if (!w || w.k * 2 >= w.log.length) return false; stepG(w.g, w.log, w.k); w.k++; return true; }
function infoAt(w, k) { const a = w.info; if (!a) return null; for (let i = Math.min(k, a.length - 1); i >= 0; i--) if (a[i]) return a[i]; return null; }
function dirText() {
  const w = W8; if (!w) return;
  const t = infoAt(w, w.k), done = w.k * 2 >= w.log.length;
  $('dir').innerHTML = '<span class="label">搜索 bot 现在的大方向</span><br><b>' + esc(t || (w.info ? '（还在观察）' : '（这局没有记录方向）')) + '</b>';
  const g = w.g, res = (!g.over() && done ? '到 300 回合，按兵力和地盘算 · ' : '') + (w.res === 1 ? '搜索 bot 赢' : w.res === 0 ? 'gen5 冠军赢' : '平局');
  $('wInfo').textContent = '第 ' + Math.floor(g.turn / 2) + ' 回合 · 每步 ' + w.budget + ' 次' + (done ? ' · ' + res : '');
}
function esc(s) { return String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }
function setup(cv) { const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1; cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr); const x = cv.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); return { x, w: r.width, h: r.height }; }
function clearBoard() { const c = setup($('board')); c.x.clearRect(0, 0, c.w, c.h); }
// 把棋盘画进 (ox,oy,bw,bh) 这块区域
function paintBoard(x, g, ox, oy, bw, bh, pal) {
  const W = g.W, H = g.H, cs = Math.min(bw / W, bh / H), sx = ox + (bw - cs * W) / 2, sy = oy + (bh - cs * H) / 2, gap = Math.max(0.5, cs * 0.04);
  x.textAlign = 'center'; x.textBaseline = 'middle'; x.font = '600 ' + Math.max(8, Math.floor(cs * 0.36)) + 'px ' + FONT;
  for (let i = 0; i < g.n; i++) {
    const r = (i / W) | 0, cc = i - r * W, px = sx + cc * cs, py = sy + r * cs, o = g.owner[i];
    let fill = pal.empty; if (o === 0) fill = pal.red; else if (o === 1) fill = pal.blue; else if (g.mount[i]) fill = pal.mount; else if (g.cityMask[i]) fill = pal.city;
    x.fillStyle = fill; x.fillRect(px + gap, py + gap, cs - 2 * gap, cs - 2 * gap);
    if (g.cityMask[i] && o < 0 && !g.mount[i]) { x.strokeStyle = pal.mut; x.lineWidth = Math.max(1, cs * 0.05); x.strokeRect(px + cs * 0.2, py + cs * 0.2, cs * 0.6, cs * 0.6); }
    if (g.generals.indexOf(i) >= 0) { x.strokeStyle = o >= 0 ? '#fff' : pal.ink; x.lineWidth = Math.max(1.5, cs * 0.08); x.beginPath(); x.arc(px + cs / 2, py + cs / 2, cs * 0.42, 0, 7); x.stroke(); }
    if (g.army[i] > 0 && !g.mount[i]) { x.fillStyle = o >= 0 ? '#fff' : pal.ink; x.fillText(g.army[i] > 999 ? Math.round(g.army[i] / 100) / 10 + 'k' : String(g.army[i]), px + cs / 2, py + cs / 2 + 0.5); }
  }
}
function drawBoard() {
  if (!W8) return; const c = setup($('board'));
  c.x.clearRect(0, 0, c.w, c.h); paintBoard(c.x, W8.g, 0, 0, c.w, c.h, PAL_PAGE()); dirText();
}
window.addEventListener('resize', drawBoard);
let expBusy = false;
function frame(t) {
  if (wLast && !expBusy) { const dt = Math.min(0.25, (t - wLast) / 1000); if (wPlaying && W8) { wAcc += dt * 2 * wSpeed; let moved = false; while (wAcc >= 1) { wAcc -= 1; if (!wStep()) { wAcc = 0; break; } moved = true; } if (moved) drawBoard(); } }
  wLast = t; requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
$('wNew').onclick = () => { wPlaying = true; $('wPlay').textContent = '暂停'; if (!wBusy) newWatch(); };
$('wPlay').onclick = () => { if (W8 && !wPlaying && W8.k * 2 >= W8.log.length) { W8.g = new GIO.Game(W8.R); W8.k = 0; } wPlaying = !wPlaying; $('wPlay').textContent = wPlaying ? '暂停' : '播放'; };
$('wSpeed').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; wSpeed = +b.dataset.s; for (const x of $('wSpeed').children) x.classList.toggle('on', x === b); };

// ---- 导出 MP4（WebCodecs + 自写封装）----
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
function plan(w, h, fps) { const last = W8.log.length / 2, tps = 2 * wSpeed, d = last / tps + 2.5; return { w, h, fps, last, tps, dur: d, nFrames: Math.ceil(d * fps) }; }
function paintVideo(x, w, h, g, W8, k, final) {
  const m = Math.round(h * 0.05), pw = Math.round(w * 0.3), u = h / 100, P = PAL_VIDEO;
  x.fillStyle = P.bg; x.fillRect(0, 0, w, h);
  paintBoard(x, g, m, m, w - pw - 3 * m, h - 2 * m, P);
  const X = w - pw - m; let y = m; x.textAlign = 'left'; x.textBaseline = 'alphabetic';
  x.fillStyle = P.mut; x.font = '500 ' + 2.2 * u + 'px ' + FONT; y += 2.4 * u; x.fillText('generals.io · 1v1 · 搜索 bot 对 gen5 冠军', X, y);
  x.fillStyle = P.ink; x.font = '600 ' + 7.5 * u + 'px ' + FONT; y += 9 * u; x.fillText('回合 ' + Math.floor(g.turn / 2), X, y);
  const a = [0, 0], t = [0, 0]; for (let i = 0; i < g.n; i++) { const o = g.owner[i]; if (o >= 0) { a[o] += g.army[i]; t[o]++; } }
  const names = ['搜索 bot（每步 ' + W8.budget + ' 次）', 'gen5 冠军'], cols = [P.red, P.blue];
  y += 3 * u;
  for (let p = 0; p < 2; p++) {
    y += 6 * u; x.fillStyle = cols[p]; x.fillRect(X, y - 2.3 * u, 2.4 * u, 2.4 * u);
    x.fillStyle = P.ink; x.font = '600 ' + 2.6 * u + 'px ' + FONT; x.fillText(names[p], X + 3.4 * u, y);
    y += 4 * u; x.fillStyle = P.mut; x.font = '500 ' + 2.3 * u + 'px ' + FONT; x.fillText('兵力 ' + a[p].toLocaleString('zh-CN') + '   地盘 ' + t[p], X, y);
  }
  y += 8 * u; x.fillStyle = P.mut; x.font = '500 ' + 2.1 * u + 'px ' + FONT; x.fillText('搜索 bot 现在的大方向', X, y);
  y += 4 * u; x.fillStyle = P.ink; x.font = '600 ' + 3 * u + 'px ' + FONT;
  const txt = infoAt(W8, k) || '—', maxW = pw; let line = '', yy = y;
  for (const ch of txt) { if (x.measureText(line + ch).width > maxW && line) { x.fillText(line, X, yy); yy += 4.2 * u; line = ch; } else line += ch; }
  if (line) x.fillText(line, X, yy);
  x.fillStyle = P.mut; x.font = '500 ' + 2 * u + 'px ' + FONT; x.fillText('×' + wSpeed, X, h - m);
  if (final) {
    const txtR = W8.res === 1 ? '搜索 bot 胜' : W8.res === 0 ? 'gen5 冠军胜' : '平局', bh = h * 0.1, by = (h - bh) / 2, bx = m, bw = w - pw - 3 * m;
    x.fillStyle = 'rgba(15,16,18,.82)'; x.fillRect(bx, by, bw, bh);
    x.fillStyle = W8.res === 1 ? P.red : W8.res === 0 ? P.blue : P.ink; x.font = '700 ' + bh * 0.5 + 'px ' + FONT; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(txtR, bx + bw / 2, by + bh / 2);
  }
}
let blob = null, blobName = '';
async function onExport() {
  if (!W8 || expBusy) return;
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') { $('expInfo').textContent = '这个浏览器不支持 WebCodecs，导不了 MP4（iPad 请用较新的 Safari）。'; return; }
  expBusy = true; wPlaying = false; $('wPlay').textContent = '播放'; $('exp').disabled = true; $('wNew').disabled = true;
  $('expBarW').classList.remove('hide'); $('dl').classList.add('hide'); $('share').classList.add('hide');
  const t0 = performance.now(), w8 = W8, snap = { R: w8.R, log: w8.log, info: w8.info, res: w8.res, budget: w8.budget };
  try {
    let cfg = null, p = null;
    for (const [w, h, fps] of PRESETS) { cfg = await pickEncoder(w, h, fps); if (cfg) { p = plan(w, h, fps); break; } }
    if (!cfg) throw Error('没有可用的 H.264 编码器');
    const c = document.createElement('canvas'); c.width = p.w; c.height = p.h; const ctx = c.getContext('2d', { alpha: false });
    const mux = new Mp4Writer(p.w, p.h, p.fps); let err = null;
    const enc = new VideoEncoder({ output: (ch, meta) => { try { mux.add(ch, meta); } catch (e) { err = e; } }, error: (e) => { err = e; } }); enc.configure(cfg);
    const g = new GIO.Game(snap.R); let k = 0, lastFi = -1, lastVF = null; const us = 1e6 / p.fps, gop = p.fps * 2, total = snap.log.length / 2;
    for (let f = 0; f < p.nFrames && !err; f++) {
      const fi = Math.min(total, Math.floor(f / p.fps * p.tps)), ts = Math.round(f * us), du = Math.round((f + 1) * us) - ts, key = f % gop === 0;
      if (fi !== lastFi || !lastVF) {
        while (k < fi) { stepG(g, snap.log, k); k++; }
        paintVideo(ctx, p.w, p.h, g, snap, k, k >= total);
        if (lastVF) lastVF.close(); lastVF = new VideoFrame(c, { timestamp: ts, duration: du }); lastFi = fi; enc.encode(lastVF, { keyFrame: key });
      } else { let vf; try { vf = new VideoFrame(lastVF, { timestamp: ts, duration: du }); } catch (e) { vf = new VideoFrame(c, { timestamp: ts, duration: du }); } enc.encode(vf, { keyFrame: key }); vf.close(); }
      while (enc.encodeQueueSize > 6 && !err) await sleep(1);
      if (f % 15 === 0) { $('expBar').style.width = (100 * f / p.nFrames).toFixed(1) + '%'; $('expInfo').textContent = '导出中 ' + Math.round(100 * f / p.nFrames) + '%（' + p.w + '×' + p.h + '，' + p.fps + ' 帧）· 请别切走页面'; await sleep(0); }
    }
    if (lastVF) lastVF.close(); if (!err) await enc.flush(); try { enc.close(); } catch (e) {} if (err) throw err;
    blob = mux.finish(); blobName = 'gen6-mcts' + snap.budget + '-x' + wSpeed + '-' + p.h + 'p' + p.fps + '.mp4'; $('expBar').style.width = '100%';
    const a = $('dl'); if (a.href) URL.revokeObjectURL(a.href); a.href = URL.createObjectURL(blob); a.download = blobName; a.textContent = '下载（' + (blob.size / 1048576).toFixed(1) + ' MB）'; a.classList.remove('hide');
    const file = new File([blob], blobName, { type: 'video/mp4' }); if (navigator.canShare && navigator.canShare({ files: [file] })) $('share').classList.remove('hide');
    $('expInfo').textContent = '导出完成：' + p.w + '×' + p.h + '，' + p.fps + ' 帧，用时 ' + Math.round((performance.now() - t0) / 1000) + ' 秒。' + (p.w < 3840 ? '（这台设备编不了 4K，已自动降档）' : '');
  } catch (e) { $('expInfo').textContent = '导出失败：' + (e.message || e); }
  finally { expBusy = false; $('exp').disabled = false; $('wNew').disabled = wBusy; drawBoard(); }
}
$('exp').onclick = onExport;
$('share').onclick = async () => { if (!blob) return; try { await navigator.share({ files: [new File([blob], blobName, { type: 'video/mp4' })] }); } catch (e) {} };

render(); mapsReady.then(newWatch);
})();

