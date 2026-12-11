/* app.js — 页面：一键进化、存档续跑、曲线、观看 */
(function () {
'use strict';
const V = '4.3.0', KEY = 'gen4-state-v1';
const $ = (id) => document.getElementById(id);
$('ver').textContent = 'v' + V;

let maps = null, S = null, running = false, stopAsked = false, wake = null;
try { S = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { S = null; }
if (!S || S.v !== 1) S = EVO.fresh((Math.random() * 2 ** 31) | 0);
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {} };
const mapsReady = fetch('maps.json?v=' + V).then(r => r.json()).then(m => { maps = m; });

// ---- Worker 池 ----
const NW = Math.max(2, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));
let workers = null, rate = { g: 0, t: performance.now(), v: 0 };
function pool() {
  if (workers) return workers;
  workers = [];
  for (let i = 0; i < NW; i++) { const w = new Worker('worker.js?v=' + V); w.busy = false; workers.push(w); }
  return workers;
}
// 每个 Worker 同时压着 2 批任务（跑完一批立刻接下一批，不等主线程回话），批量随剩余任务数缩小，收尾时各线程差不多同时跑完。
function runJobs(js, label) {
  return new Promise((resolve, reject) => {
    const ws = pool(), out = new Array(js.length), N = js.length, DEPTH = 2; let next = 0, done = 0, id = 0, dead = false;
    const take = () => {
      const left = N - next; if (left <= 0) return null;
      const size = Math.max(1, Math.min(8, Math.ceil(left / (ws.length * 3)))), a = next; next = a + size > N ? N : a + size;
      return { a, b: next, id: ++id };
    };
    const send = (w) => {
      while (!dead && w.pend.length < DEPTH) {
        const c = take(); if (!c) break;
        w.pend.push(c); w.postMessage({ id: c.id, js: js.slice(c.a, c.b) });
      }
    };
    const fail = (m) => { if (!dead) { dead = true; reject(Error(m)); } };
    for (const w of ws) {
      w.pend = [];
      w.onmessage = (e) => {
        if (dead) return;
        if (e.data.err) { fail(e.data.err); return; }
        const c = w.pend.shift(), res = e.data.res;
        for (let k = 0; k < res.length; k++) out[c.a + k] = res[k];
        done += c.b - c.a; rate.g += 2 * (c.b - c.a);
        progress(label, done / N);
        if (done === N) resolve(out); else send(w);
      };
      w.onerror = (e) => fail(e.message || '后台出错');
    }
    progress(label, 0, true);
    for (const w of ws) send(w);
  });
}
let lastPaint = 0;
function progress(label, f, force) {
  const now = performance.now();
  if (!force && f < 1 && now - lastPaint < 120) { if (now - rate.t > 1500) speedTick(now); return; }   // 界面一秒最多刷几次，别拖慢主线程
  lastPaint = now;
  $('bar').style.width = (f * 100).toFixed(1) + '%';
  $('phase').textContent = '第 ' + (S.tries + 1) + ' 代 · ' + label + (stopAsked ? ' · 跑完这一代就停' : '');
  if (now - rate.t > 1500) speedTick(now);
}
function speedTick(now) { rate.v = rate.g * 1000 / (now - rate.t); rate.g = 0; rate.t = now; $('speed').textContent = rate.v.toFixed(0) + ' 局/秒'; }

// ---- 主循环 ----
async function loop() {
  await mapsReady;
  running = true; stopAsked = false; btn();
  try { if ('wakeLock' in navigator) wake = await navigator.wakeLock.request('screen'); } catch (e) {}
  try {
    while (!stopAsked) {
      const r = await EVO.step(S, maps.length, runJobs);
      save(); render();
      if (r.promoted) newWatch();
    }
  } catch (e) { $('phase').textContent = '出错了：' + e.message + '（进度已存，刷新后再点开始）'; }
  running = false; stopAsked = false; btn(); $('bar').style.width = '0';
  if (!$('phase').textContent.startsWith('出错')) $('phase').textContent = '已暂停，进度已存';
  try { wake && wake.release(); } catch (e) {} wake = null;
}
function btn() { $('go').textContent = running ? (stopAsked ? '正在收尾…' : '暂停') : (S.tries ? '继续进化' : '开始进化'); $('go').disabled = running && stopAsked; }
$('go').onclick = () => { if (running) { stopAsked = true; btn(); } else loop(); };
document.addEventListener('visibilitychange', async () => { if (running && document.visibilityState === 'visible' && 'wakeLock' in navigator) { try { wake = await navigator.wakeLock.request('screen'); } catch (e) {} } });

// ---- 显示 ----
const pct = (x) => x == null ? '–' : Math.round(x * 100) + '%';
function render() {
  const last = S.hist[S.hist.length - 1];
  $('champ').textContent = '第 ' + S.champ.id + ' 代' + (S.champ.id === 1 ? '（= gen3 第 59 代 + 新本事）' : '');
  $('sElo').textContent = (S.elo >= 0 ? '+' : '') + Math.round(S.elo);
  $('sOld').textContent = pct(last.vsOld); $('s59').textContent = pct(last.vs59);
  $('sHof').textContent = S.hof.length;
  $('sTry').textContent = S.tries + ' 代';
  $('sGames').textContent = S.games.toLocaleString('zh-CN') + ' 局' + (S.secs ? ' · ' + (S.secs < 90 ? Math.round(S.secs) + ' 秒' : Math.round(S.secs / 60) + ' 分钟') : '');
  // 结论：看冠军对 gen3 第 59 代的 100 局（95% 区间）
  const v = $('verdict'), vn = $('vnote');
  v.className = 'verdict';
  if (!S.tries) { v.textContent = '还没开始'; }
  else if (last.vs59 == null) { v.textContent = '还没开始'; }
  else {
    const p = last.vs59, n = 100, lo = EVO.wilsonLow(p, n, 1.96), hi = 1 - EVO.wilsonLow(1 - p, n, 1.96);
    if (lo > 0.5) { v.textContent = '比第 59 代强'; v.className = 'verdict good'; }
    else if (hi < 0.5) { v.textContent = '比第 59 代弱'; v.className = 'verdict bad'; }
    else v.textContent = '和第 59 代差不多';
    vn.textContent = '第 ' + S.champ.id + ' 代冠军对 gen3 第 59 代赢了 ' + pct(p) + '，对原规则 bot 赢了 ' + pct(last.vsOld) + '（各 100 局）。已经换过 ' + (S.champ.id - 1) + ' 次冠军。' +
      (S.fails >= 20 ? ' 最近 ' + S.fails + ' 代都没人打赢冠军，可能快到这套规则的上限了。' : '');
  }
  // 日志
  $('log').innerHTML = S.log.length ? S.log.map(l => {
    const ch = l.changes.length ? l.changes.map(c => c.name + ' ' + c.from + '→' + c.to).join('；') : '没改动';
    return l.promoted
      ? '<li><div class="t up">第 ' + l.tries + ' 代：新冠军 #' + l.id + '</div><div class="m">确认赛对上任 ' + pct(l.pCh) + '，对名人堂 ' + pct(l.pH) + '，对第 59 代 ' + pct(l.vs59) + '，对原 bot ' + pct(l.vsOld) + '</div><div class="m">改了：' + esc(ch) + '</div></li>'
      : '<li><div class="t">第 ' + l.tries + ' 代：冠军守住了</div><div class="m">最好的挑战者对冠军 ' + pct(l.pCh) + '，对名人堂 ' + pct(l.pH) + '</div></li>';
  }).join('') : '<li class="m">还没有记录</li>';
  // 基因
  const d0 = GENE.seed6(), g = GENE.fill(S.champ.genome);
  $('genes').innerHTML = GENE.GENES.map(d => { const a = GENE.show(d, d0[d.k]), b = GENE.show(d, g[d.k]), chg = a !== b;
    return '<tr class="' + (chg ? 'chg' : '') + '"><td>' + d.name + '</td><td>' + (chg ? '<span class="was">' + a + ' →</span>' : '') + b + '</td></tr>'; }).join('');
  charts(); btn();
}
function esc(s) { return s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }
function css(n) { return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); }
function setup(cv) { const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1; cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr); const x = cv.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); return { x, w: r.width, h: r.height }; }
function axes(c, x0, x1, y0, y1, fmt) {
  const L = 44, R = 10, T = 8, B = 22, { x, w, h } = c, ink = css('--mut'), line = css('--line');
  x.clearRect(0, 0, w, h); x.font = '11px -apple-system, system-ui'; x.fillStyle = ink; x.strokeStyle = line; x.lineWidth = 1;
  const X = (v) => L + (w - L - R) * (x1 > x0 ? (v - x0) / (x1 - x0) : 0), Y = (v) => T + (h - T - B) * (1 - (v - y0) / (y1 - y0));
  for (let i = 0; i <= 4; i++) { const v = y0 + (y1 - y0) * i / 4, yy = Y(v); x.beginPath(); x.moveTo(L, yy); x.lineTo(w - R, yy); x.stroke(); x.textAlign = 'right'; x.fillText(fmt(v), L - 6, yy + 4); }
  x.textAlign = 'center'; x.fillText('第 ' + Math.round(x0) + ' 代', X(x0) + 18, h - 6); x.fillText('第 ' + Math.round(x1) + ' 代', X(x1) - 18, h - 6);
  return { X, Y };
}
function endLabel(x, c, px, py, text, col) {   // 曲线最后一个点旁边标数值，靠边时翻到点的左上
  x.font = '600 12px -apple-system, system-ui'; x.fillStyle = col; const w = x.measureText(text).width; x.textAlign = 'left';
  const lx = px + 6 + w > c.w ? px - 6 - w : px + 6, ly = Math.min(c.h - 28, Math.max(12, py - 9)); x.fillText(text, lx, ly); x.font = '11px -apple-system, system-ui';
}
function charts() {
  const xmax = Math.max(1, S.tries);
  // 天梯分：阶梯线
  { const c = setup($('cElo')), H = S.hist; let lo = 0, hi = 50; for (const h of H) { lo = Math.min(lo, h.elo); hi = Math.max(hi, h.elo); }
    const pad = (hi - lo) * 0.1 + 1, { X, Y } = axes(c, 0, xmax, lo - pad, hi + pad, v => Math.round(v)), x = c.x;
    x.strokeStyle = css('--ink'); x.lineWidth = 2; x.beginPath(); x.moveTo(X(0), Y(H[0].elo));
    for (let i = 1; i < H.length; i++) { x.lineTo(X(H[i].tries), Y(H[i - 1].elo)); x.lineTo(X(H[i].tries), Y(H[i].elo)); }
    x.lineTo(X(xmax), Y(H[H.length - 1].elo)); x.stroke();
    x.fillStyle = css('--good'); for (let i = 1; i < H.length; i++) { x.beginPath(); x.arc(X(H[i].tries), Y(H[i].elo), 3, 0, 7); x.fill(); }
    chartPts.cElo = H.map(h => ({ px: X(h.tries), h })); endLabel(x, c, X(xmax), Y(H[H.length - 1].elo), (H[H.length - 1].elo >= 0 ? '+' : '') + Math.round(H[H.length - 1].elo), css('--ink')); $('capElo').dataset.def = ''; }
  // 对第 59 代 / 对原 bot 胜率
  { const c = setup($('cOld')), H = S.hist.filter(h => h.vsOld != null), { X, Y } = axes(c, 0, xmax, 0, 1, v => Math.round(v * 100) + '%'), x = c.x;
    x.strokeStyle = css('--mut'); x.setLineDash([4, 4]); x.beginPath(); x.moveTo(X(0), Y(0.5)); x.lineTo(X(xmax), Y(0.5)); x.stroke(); x.setLineDash([]);
    for (const [key, col] of [['vsOld', '--blue'], ['vs59', '--red']]) { const P = H.filter(h => h[key] != null); if (!P.length) continue;
      x.strokeStyle = css(col); x.lineWidth = 2; x.beginPath(); P.forEach((h, i) => { const px = X(h.tries), py = Y(h[key]); if (i) x.lineTo(px, py); else x.moveTo(px, py); }); x.stroke();
      x.fillStyle = css(col); for (const h of P) { x.beginPath(); x.arc(X(h.tries), Y(h[key]), 3, 0, 7); x.fill(); }
      const l = P[P.length - 1]; endLabel(x, c, X(l.tries), Y(l[key]), pct(l[key]), css(col)); }
    chartPts.cOld = H.map(h => ({ px: X(h.tries), h })); x.fillStyle = css('--mut'); x.textAlign = 'left'; x.fillText('50%', 48, Y(0.5) - 4); }
}
window.addEventListener('resize', () => { charts(); drawBoard(); });

// ---- 图表悬停/点按：看某一代的具体数字 ----
const chartPts = { cElo: [], cOld: [] };
function hookChart(id, cap, text) {
  const cv = $(id), el = $(cap);
  const show = (e) => {
    const P = chartPts[id]; if (!P.length) return;
    const r = cv.getBoundingClientRect(), mx = e.clientX - r.left; let best = P[0];
    for (const p of P) if (Math.abs(p.px - mx) < Math.abs(best.px - mx)) best = p;
    el.textContent = text(best.h);
  };
  cv.addEventListener('pointermove', show); cv.addEventListener('pointerdown', show);
  cv.addEventListener('pointerleave', () => { el.textContent = el.dataset.def || ''; });
}
hookChart('cElo', 'capElo', h => '第 ' + h.tries + ' 代：天梯分 ' + (h.elo >= 0 ? '+' : '') + Math.round(h.elo) + (h.id ? '，冠军 #' + h.id : ''));
hookChart('cOld', 'capOld', h => '第 ' + h.tries + ' 代：对第 59 代 ' + pct(h.vs59) + '，对原 bot ' + pct(h.vsOld));

// ---- 观看：冠军（红）vs gen3 第 59 代（蓝），上帝视角 ----
let W8 = null, wPlaying = true, wSpeed = 4, wAcc = 0, wLast = 0, wCol = null;
async function newWatch() {
  await mapsReady;
  const mi = (Math.random() * maps.length) | 0, sym = (Math.random() * 8) | 0, seed = (Math.random() * 2 ** 31) | 0;
  const r = MATCH.play(S.champ.genome, { gen3: GENE.C59 }, maps[mi], sym, seed, true);
  W8 = { R: r.R, log: r.log, g: new GIO.Game(r.R), k: 0, res: r.r, n: r.log.length >> 1 };
  const sl = $('wSeek'); sl.max = W8.n; sl.value = 0;
  wCol = null; drawBoard();
}
function wStep() {
  const w = W8; if (!w || w.k >= w.n) return false;
  const g = w.g, acts = [w.log[2 * w.k], w.log[2 * w.k + 1]], order = (g.turn % 2 === 0) ? [0, 1] : [1, 0];
  for (const p of order) { const a = acts[p]; if (a < 0) continue; const d = GIO.decodeAction(g.W, a); g.move(p, d.s, d.e, d.f); }
  g.tick(); w.k++; return true;
}
function wSeek(k) {      // 拖进度条：往回拖就从头重放（一局最多 600 tick，很快）
  const w = W8; if (!w) return; k = Math.max(0, Math.min(w.n, k));
  if (k < w.k) { w.g = new GIO.Game(w.R); w.k = 0; }
  while (w.k < k && wStep());
  wAcc = 0; drawBoard();
}
function drawBoard() {
  const cv = $('board'); if (!W8) return; const c = setup(cv), x = c.x, g = W8.g, W = g.W, H = g.H;
  const cs = Math.min(c.w / W, c.h / H), ox = (c.w - cs * W) / 2, oy = (c.h - cs * H) / 2;
  if (!wCol) wCol = { red: css('--red'), blue: css('--blue'), soft: css('--soft'), card: css('--card'), mut: css('--mut'), ink: css('--ink') };
  const { red, blue, soft, card, mut, ink } = wCol;
  const isGen = new Uint8Array(g.n); for (const gi of g.generals) if (gi >= 0) isGen[gi] = 1;
  const land = [0, 0], troops = [0, 0];
  x.clearRect(0, 0, c.w, c.h);
  x.textAlign = 'center'; x.textBaseline = 'middle'; x.font = '600 ' + Math.max(8, Math.floor(cs * 0.36)) + 'px -apple-system, system-ui';
  for (let i = 0; i < g.n; i++) {
    const r = (i / W) | 0, cc = i - r * W, px = ox + cc * cs, py = oy + r * cs, o = g.owner[i];
    let fill = card; if (o === 0) fill = red; else if (o === 1) fill = blue; else if (g.mount[i]) fill = mut; else if (g.cityMask[i]) fill = soft;
    if (o === 0 || o === 1) { land[o]++; troops[o] += g.army[i]; }
    x.fillStyle = fill; x.fillRect(px + 0.5, py + 0.5, cs - 1, cs - 1);
    if (g.cityMask[i] && o < 0 && !g.mount[i]) { x.strokeStyle = mut; x.lineWidth = 1; x.strokeRect(px + 2.5, py + 2.5, cs - 5, cs - 5); }
    if (isGen[i]) { x.strokeStyle = o >= 0 ? '#fff' : ink; x.lineWidth = 2; x.beginPath(); x.arc(px + cs / 2, py + cs / 2, cs * 0.42, 0, 7); x.stroke(); }
    if (g.army[i] > 0 && !g.mount[i]) { x.fillStyle = o >= 0 ? '#fff' : ink; x.fillText(g.army[i] > 999 ? Math.round(g.army[i] / 100) / 10 + 'k' : String(g.army[i]), px + cs / 2, py + cs / 2 + 0.5); }
  }
  const done = W8.k >= W8.n, cap = !g.over(), res = (cap ? '到 300 回合，按兵力和地盘算 · ' : '') + (W8.res === 1 ? '冠军赢' : W8.res === 0 ? '第 59 代赢' : '平局');
  $('wInfo').textContent = '第 ' + Math.floor(g.turn / 2) + ' 回合' + (done ? ' · ' + res : '');
  $('wStats').innerHTML = '<span class="dot" style="background:var(--red)"></span>地 ' + land[0] + ' · 兵 ' + troops[0] + '　<span class="dot" style="background:var(--blue)"></span>地 ' + land[1] + ' · 兵 ' + troops[1];
  const sl = $('wSeek'); if (+sl.value !== W8.k) sl.value = W8.k;
  if (done && wPlaying) { wPlaying = false; $('wPlay').textContent = '重播'; }
}
function frame(t) {
  if (wLast) { const dt = Math.min(0.25, (t - wLast) / 1000); if (wPlaying && W8) { wAcc += dt * 2 * wSpeed; let moved = false; while (wAcc >= 1) { wAcc -= 1; if (!wStep()) { wAcc = 0; break; } moved = true; } if (moved) drawBoard(); } }
  wLast = t; requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
$('wNew').onclick = () => { wPlaying = true; $('wPlay').textContent = '暂停'; newWatch(); };
$('wPlay').onclick = () => {
  if (W8 && W8.k >= W8.n) { wSeek(0); wPlaying = true; }
  else wPlaying = !wPlaying;
  $('wPlay').textContent = wPlaying ? '暂停' : '播放';
};
$('wSpeed').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; wSpeed = +b.dataset.s; for (const x of $('wSpeed').children) x.classList.toggle('on', x === b); };
$('wSeek').oninput = (e) => { wPlaying = false; $('wPlay').textContent = '播放'; wSeek(+e.target.value); };
$('wBack').onclick = () => { wPlaying = false; $('wPlay').textContent = '播放'; if (W8) wSeek(W8.k - 1); };
$('wFwd').onclick = () => { wPlaying = false; $('wPlay').textContent = '播放'; if (W8) wSeek(W8.k + 1); };
if (window.matchMedia) matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { wCol = null; charts(); drawBoard(); });

// ---- 导出 / 重置 ----
$('exp').onclick = () => {
  const data = { what: '将军 AI gen4 冠军基因', version: V, champion: S.champ.id, tries: S.tries, elo: Math.round(S.elo), vsOld: S.hist[S.hist.length - 1].vsOld, vs59: S.hist[S.hist.length - 1].vs59, genome: S.champ.genome };
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = 'gen4-champion-' + S.champ.id + '.json'; document.body.appendChild(a); a.click(); a.remove();
};
$('copy').onclick = async () => {
  const t = JSON.stringify(S.champ.genome);
  try { await navigator.clipboard.writeText(t); $('copy').textContent = '已复制'; }
  catch (e) { prompt('长按全选后复制：', t); }
  setTimeout(() => { $('copy').textContent = '复制基因'; }, 1500);
};
$('reset').onclick = () => {
  if (running) { alert('先暂停，等这一代跑完再重置。'); return; }
  if (!confirm('从第 1 代重新开始？现在的冠军和名人堂会清空（可以先导出冠军基因）。')) return;
  S = EVO.fresh((Math.random() * 2 ** 31) | 0); save(); render(); newWatch();
};

render(); newWatch();
})();
