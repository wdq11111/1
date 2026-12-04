/* app.js — 页面逻辑 */
(function () {
'use strict';
const $ = (id) => document.getElementById(id);
const D = { all: [], train: [], val: [], trainMoves: 0, valSet: null };
const T = { model: null, cfg: null, opt: null, step: 0, samples: 0, total: 30000, running: false, hist: [], ema: null, valHist: [], busy: false, spsEma: 0 };
let wakeLock = null;

function log(s) { const el = $('log'); const t = new Date().toLocaleTimeString('zh-CN', { hour12: false }); el.value += '[' + t + '] ' + s + '\n'; el.scrollTop = el.scrollHeight; }
const fmt = (x, d) => (x == null || !isFinite(x)) ? '–' : x.toFixed(d == null ? 3 : d);
const sleep0 = () => new Promise(r => setTimeout(r, 0));
function setBusy(b) { T.busy = b; refreshButtons(); }
function refreshButtons() {
  const hasData = D.train.length > 0, run = T.running, busy = T.busy;
  $('btnBench').disabled = !hasData || run || busy; $('btnTrain').disabled = !hasData || run || busy;
  $('btnStop').disabled = !run; $('btnPlay').disabled = !T.model || run || busy; $('btnExport').disabled = !T.model || busy;
  $('btnSave').disabled = !T.model || busy; $('btnResume').disabled = !hasData || run || busy || !T.hasCkpt;
}

// ---------- 后端 ----------
async function initBackend() {
  let pref = null; try { pref = localStorage.getItem('gio_backend'); } catch (e) {}
  const order = []; if (pref) order.push(pref); for (const b of ['webgpu', 'webgl', 'cpu']) if (order.indexOf(b) < 0) order.push(b);
  for (const b of order) {
    try {
      if (b === 'webgpu' && !navigator.gpu) continue;
      if (b === 'webgpu') { const ad = await navigator.gpu.requestAdapter(); if (!ad) { log('WebGPU 没有可用的 GPU 适配器，跳过'); continue; } }
      const ok = await tf.setBackend(b); await tf.ready(); if (ok && tf.getBackend() === b) { return b; }
    } catch (e) { log('后端 ' + b + ' 初始化失败：' + (e && e.message || e)); }
  }
  return tf.getBackend();
}
function envInfo() {
  const rows = [['后端', tf.getBackend()], ['navigator.gpu(WebGPU)', navigator.gpu ? '有' : '无'], ['DecompressionStream', typeof DecompressionStream !== 'undefined' ? '有' : '无'],
    ['屏幕常亮 wakeLock', navigator.wakeLock ? '有' : '无'], ['IndexedDB', window.indexedDB ? '有' : '无'], ['CPU 线程', navigator.hardwareConcurrency || '?'], ['UA', navigator.userAgent]];
  $('env').innerHTML = rows.map(r => '<div><b>' + r[0] + '</b>：' + String(r[1]).replace(/</g, '&lt;') + '</div>').join('');
}

// ---------- 数据 ----------
async function loadGames(file, maxGames) {
  let stream = file.stream();
  if (/\.gz$/i.test(file.name)) { if (typeof DecompressionStream === 'undefined') throw new Error('这个浏览器不支持 DecompressionStream，请用解压后的 .jsonl'); stream = stream.pipeThrough(new DecompressionStream('gzip')); }
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader(); let buf = '', recs = [], lastUi = 0;
  outer: while (true) {
    const r = await reader.read(); if (r.done) break;
    const parts = (buf + r.value).split('\n'); buf = parts.pop();
    for (const l of parts) { if (!l) continue; recs.push(GIO.prepare(JSON.parse(l))); if (recs.length >= maxGames) { try { reader.cancel(); } catch (e) {} break outer; } }
    if (performance.now() - lastUi > 300) { $('dataInfo').textContent = '载入中… ' + recs.length + ' 局'; lastUi = performance.now(); await sleep0(); }
  }
  if (buf && recs.length < maxGames) { try { recs.push(GIO.prepare(JSON.parse(buf))); } catch (e) {} }
  return recs;
}
async function onDataFile(ev) {
  const f = ev.target.files[0]; if (!f) return; setBusy(true);
  try {
    const t0 = performance.now(); const recs = await loadGames(f, parseInt($('maxGames').value) || 5000);
    if (!recs.length) throw new Error('文件里没有读到对局');
    D.all = recs; const sp = GM.splitByGame(recs, 0.05); D.train = sp.train; D.val = sp.val; D.valSet = null;
    D.trainMoves = D.train.reduce((s, r) => s + r.nmoves, 0); let mv = recs.reduce((s, r) => s + r.nmoves, 0);
    const minStar = Math.min.apply(null, recs.map(r => Math.min(r.stars[0], r.stars[1])));
    $('dataInfo').innerHTML = '<span class="ok">已载入 ' + recs.length + ' 局</span>（训练 ' + D.train.length + ' / 验证 ' + D.val.length + '，按整局划分），共 ' + (mv / 1e6).toFixed(2) + ' 百万步走子，双方星级最低 ' + minStar + '，用时 ' + ((performance.now() - t0) / 1000).toFixed(1) + ' 秒';
    log('数据载入完成：' + recs.length + ' 局，训练 ' + D.train.length + '，验证 ' + D.val.length);
  } catch (e) { $('dataInfo').innerHTML = '<span class="bad">载入失败：' + String(e.message || e).replace(/</g, '&lt;') + '</span>'; log('载入失败：' + (e.message || e)); }
  setBusy(false); ev.target.value = '';
}

// ---------- 模型 ----------
function newModel(cfg) {
  if (T.model) { T.model.dispose(); T.model = null; } if (T.opt) { try { T.opt.dispose(); } catch (e) {} }
  T.cfg = cfg; T.model = GM.buildModel(cfg); T.opt = tf.train.adam(1e-3); T.step = 0; T.samples = 0; T.hist = []; T.valHist = []; T.ema = null;
  log('新建模型 C=' + cfg.C + ' N=' + cfg.N + '，参数 ' + (GM.paramCount(T.model) / 1e3).toFixed(0) + 'k');
}
function currentCfg() { const k = $('preset').value; return Object.assign({ name: k }, GM.PRESETS[k]); }
function ensureValSet() {
  if (D.valSet) return D.valSet; if (!D.val.length) { log('没有验证局，验证指标不可用'); return null; }
  const t0 = performance.now(); D.valSet = GM.makeValSet(D.val, 4, 128, 777); log('验证集准备完成（' + D.valSet.length * 128 + ' 个样本，' + ((performance.now() - t0) / 1000).toFixed(1) + ' 秒）'); return D.valSet;
}
function lrAt(step, base, total) { const w = 100; if (step < w) return base * (step + 1) / w; const p = Math.min(1, (step - w) / Math.max(1, total - w)); return base * (0.1 + 0.9 * 0.5 * (1 + Math.cos(Math.PI * p))); }

// ---------- UI 刷新 / 图表 ----------
function refreshStats(extra) {
  $('sStep').textContent = T.step; $('sEpoch').textContent = (D.trainMoves ? T.samples / D.trainMoves : 0).toFixed(2);
  if (T.spsEma) $('sSps').textContent = Math.round(T.spsEma); if (T.ema != null) $('sLoss').textContent = fmt(T.ema);
  const v = T.valHist[T.valHist.length - 1]; if (v) { $('sTop1').textContent = (v.top1 * 100).toFixed(1) + '%'; $('sTop5').textContent = (v.top5 * 100).toFixed(1) + '%'; $('sVal').textContent = (v.vAcc * 100).toFixed(1) + '%'; }
  try { $('sMem').textContent = (tf.memory().numBytes / 1048576).toFixed(0); } catch (e) {}
}
function drawChart() {
  const c = $('chart'), g = c.getContext('2d'), W = c.width, H = c.height, dark = matchMedia('(prefers-color-scheme: dark)').matches;
  g.clearRect(0, 0, W, H); const ink = dark ? '#98a2b3' : '#667085', pad = { l: 46, r: 46, t: 14, b: 28 };
  const pts = T.hist; if (pts.length < 2) { g.fillStyle = ink; g.font = '24px sans-serif'; g.fillText('训练开始后这里显示曲线', 20, H / 2); return; }
  const x0 = pts[0].s, x1 = Math.max(pts[pts.length - 1].s, x0 + 1), ys = pts.map(p => p.l), lo = Math.min.apply(null, ys), hi = Math.max.apply(null, ys), sx = s => pad.l + (s - x0) / (x1 - x0) * (W - pad.l - pad.r);
  const syL = l => H - pad.b - (l - lo) / Math.max(1e-6, hi - lo) * (H - pad.t - pad.b), syA = a => H - pad.b - a * (H - pad.t - pad.b);
  g.strokeStyle = dark ? '#2a2f3a' : '#e3e6ec'; g.lineWidth = 1; g.fillStyle = ink; g.font = '20px sans-serif';
  for (let i = 0; i <= 4; i++) { const y = pad.t + i * (H - pad.t - pad.b) / 4; g.beginPath(); g.moveTo(pad.l, y); g.lineTo(W - pad.r, y); g.stroke();
    g.fillText((hi - i * (hi - lo) / 4).toFixed(2), 2, y + 6); g.fillText(((1 - i / 4) * 100).toFixed(0) + '%', W - pad.r + 4, y + 6); }
  g.strokeStyle = '#2f6df6'; g.lineWidth = 3; g.beginPath(); pts.forEach((p, i) => { const x = sx(p.s), y = syL(p.l); i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.stroke();
  for (const v of T.valHist) { const x = sx(v.s); g.fillStyle = '#12a150'; g.beginPath(); g.arc(x, syA(v.top1), 6, 0, 7); g.fill(); g.fillStyle = '#f08a24'; g.beginPath(); g.arc(x, syA(v.top5), 6, 0, 7); g.fill(); }
  g.fillStyle = ink; g.fillText('步数 ' + x0 + ' → ' + x1, pad.l, H - 4);
}

// ---------- 训练 ----------
async function startWake() { try { if (navigator.wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); } } catch (e) { log('屏幕常亮没拿到：' + (e.message || e)); } }
function stopWake() { try { if (wakeLock) { wakeLock.release(); wakeLock = null; } } catch (e) {} }
document.addEventListener('visibilitychange', () => { if (document.hidden && T.running) log('⚠ 页面进了后台，训练可能被系统暂停'); else if (T.running) startWake(); });

async function trainLoop() {
  if (T.running) return; T.running = true; refreshButtons(); await startWake();
  const bs = parseInt($('bs').value) || 64, base = parseFloat($('lr').value) || 1e-3; T.total = parseInt($('total').value) || 30000; const valEvery = Math.max(10, parseInt($('valEvery').value) || 500);
  const S = new GM.Sampler(D.train, { pSample: parseFloat($('psample').value) || 0.3, poolSize: 64, imitateAll: $('imitAll').checked, seed: (Date.now() & 0xffff) });
  const valSet = ensureValSet(); log('开始训练：批大小 ' + bs + '，学习率 ' + base + '，总步数 ' + T.total + (T.step ? '（从第 ' + T.step + ' 步继续，Adam 动量已重置）' : ''));
  let tPrev = performance.now(), sPrev = T.step, lastCk = T.step;
  try {
    while (T.running && T.step < T.total) {
      const t = GM.toTensors(S.nextBatch(bs)), r = GM.trainStep(T.model, T.opt, t, lrAt(T.step, base, T.total), 1.0);
      T.step++; T.samples += bs; Object.values(t).forEach(x => x.dispose());
      if (T.step % 10 === 0) {
        const p = (await r.pol.data())[0], g = (await r.gnorm.data())[0]; Object.values(r).forEach(x => x.dispose());
        if (!isFinite(p) || !isFinite(g)) { log('✖ 损失出现 NaN/Inf，已停止。建议降低学习率或换 WebGL 后端重试。'); T.running = false; break; }
        T.ema = T.ema == null ? p : T.ema * 0.95 + p * 0.05; T.hist.push({ s: T.step, l: T.ema });
        const now = performance.now(), sps = (T.step - sPrev) * bs / ((now - tPrev) / 1000); T.spsEma = T.spsEma ? T.spsEma * 0.7 + sps * 0.3 : sps; tPrev = now; sPrev = T.step;
        refreshStats(); if (T.step % 50 === 0) drawChart();
        if (T.step % valEvery === 0 && valSet) { const ev = await GM.evaluate(T.model, valSet); T.valHist.push({ s: T.step, top1: ev.top1, top5: ev.top5, vAcc: ev.vAcc });
          log('第 ' + T.step + ' 步 验证 top1 ' + (ev.top1 * 100).toFixed(1) + '% top5 ' + (ev.top5 * 100).toFixed(1) + '% 价值 ' + (ev.vAcc * 100).toFixed(1) + '% 训练损失 ' + fmt(T.ema)); refreshStats(); drawChart(); }
        if (T.step - lastCk >= 1000) { lastCk = T.step; await saveCkpt(true); }
        await sleep0();
      } else { Object.values(r).forEach(x => x.dispose()); await sleep0(); }
    }
  } catch (e) { log('✖ 训练出错：' + (e && e.message || e)); console.error(e); }
  T.running = false; stopWake(); drawChart(); refreshStats(); await saveCkpt(true); log(T.step >= T.total ? '训练完成' : '已停止（第 ' + T.step + ' 步）'); refreshButtons();
}
function onTrain() { if (!T.model || T.cfg.name !== $('preset').value || T.fresh !== false || T.step >= (parseInt($('total').value) || 30000)) { newModel(currentCfg()); } T.fresh = false; trainLoop(); }

async function onBench() {
  setBusy(true);
  try {
    const bs = parseInt($('bs').value) || 64, cfg = currentCfg(); log('测速：' + cfg.name + '，批大小 ' + bs + '（含 3 步热身，WebGPU 首次要编译着色器，会慢一点）');
    const m = GM.buildModel(cfg), opt = tf.train.adam(1e-3), S = new GM.Sampler(D.train, { seed: 1, poolSize: 32 });
    let t0 = performance.now(); for (let i = 0; i < 5; i++) S.nextBatch(bs); const tSamp = (performance.now() - t0) / 5;
    const step = async () => { const t = GM.toTensors(S.nextBatch(bs)), r = GM.trainStep(m, opt, t, 1e-3, 1); await r.pol.data(); Object.values(r).forEach(x => x.dispose()); Object.values(t).forEach(x => x.dispose()); };
    for (let i = 0; i < 3; i++) await step(); t0 = performance.now(); const n = 12; for (let i = 0; i < n; i++) await step();
    const per = (performance.now() - t0) / n, sps = bs / (per / 1000), epochH = D.trainMoves / sps / 3600;
    log('测速结果：每步 ' + per.toFixed(0) + ' ms（其中采样 ' + tSamp.toFixed(0) + ' ms），约 ' + Math.round(sps) + ' 样本/秒，参数 ' + (GM.paramCount(m) / 1e3).toFixed(0) + 'k；遍历一遍训练数据约 ' + epochH.toFixed(1) + ' 小时；30000 步约 ' + (30000 * per / 3600000).toFixed(1) + ' 小时');
    $('sSps').textContent = Math.round(sps); m.dispose(); opt.dispose(); refreshStats();
  } catch (e) { log('✖ 测速失败：' + (e && e.message || e)); console.error(e); }
  setBusy(false);
}

// ---------- 对局测试 ----------
async function onPlay() {
  setBusy(true); $('playOut').textContent = '对局中…（每局最多 1000 tick）';
  try {
    const pool = D.val.length ? D.val : D.train, n = parseInt($('pgames').value) || 8, temp = parseFloat($('ptemp').value);
    const t0 = performance.now(), r = await GM.playVsRandom(T.model, pool, n, { temp: isNaN(temp) ? 0.7 : temp, seed: (Date.now() & 0xffff), maxTick: parseInt($('ptick').value) || 1000 });
    const msg = '模型 vs 随机：胜 ' + r.win + ' / 负 ' + r.lose + ' / 超时领先 ' + r.timeoutAhead + ' / 超时落后 ' + r.timeoutBehind + '（共 ' + r.n + ' 局，平均 ' + r.ticks + ' tick，' + ((performance.now() - t0) / 1000).toFixed(0) + ' 秒）';
    $('playOut').textContent = msg; log(msg);
  } catch (e) { $('playOut').textContent = '对局出错：' + (e.message || e); log('✖ 对局出错：' + (e && e.message || e)); console.error(e); }
  setBusy(false);
}

// ---------- 存档 / 导出 ----------
function idb() { return new Promise((res, rej) => { const q = indexedDB.open('gio-train', 1); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
async function idbGet(k) { const db = await idb(); return new Promise((res, rej) => { const r = db.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function idbPut(k, v) { const db = await idb(); return new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }); }
async function idbDel(k) { const db = await idb(); return new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').delete(k); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }); }
async function saveCkpt(quiet) {
  if (!T.model) return;
  try { const json = await GM.exportWeights(T.model, T.cfg, { step: T.step, samples: T.samples });
    await idbPut('ckpt', { json, step: T.step, samples: T.samples, cfg: T.cfg, hist: T.hist.slice(-600), valHist: T.valHist, at: Date.now() }); T.hasCkpt = true;
    $('ckInfo').textContent = '本机存档：第 ' + T.step + ' 步（' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '）'; if (!quiet) log('已存到本机浏览器'); }
  catch (e) { $('ckInfo').textContent = '本机存档不可用：' + (e.message || e); if (!quiet) log('存档失败：' + (e.message || e)); }
  refreshButtons();
}
async function probeCkpt() {
  try { const c = await idbGet('ckpt'); T.hasCkpt = !!c; $('ckInfo').textContent = c ? '本机存档：第 ' + c.step + ' 步（' + new Date(c.at).toLocaleString('zh-CN', { hour12: false }) + '）' : '本机存档：没有'; }
  catch (e) { T.hasCkpt = false; $('ckInfo').textContent = '本机存档不可用（可能是隐私模式）：请用“导出权重”备份'; }
  refreshButtons();
}
async function onResume() {
  try { const c = await idbGet('ckpt'); if (!c) return; newModel(c.cfg); GM.importWeights(T.model, c.json); T.step = c.step; T.samples = c.samples || 0; T.hist = c.hist || []; T.valHist = c.valHist || []; T.fresh = false;
    if (T.hist.length) T.ema = T.hist[T.hist.length - 1].l; $('preset').value = c.cfg.name in GM.PRESETS ? c.cfg.name : $('preset').value; log('已从存档恢复到第 ' + T.step + ' 步'); drawChart(); refreshStats(); refreshButtons(); trainLoop(); }
  catch (e) { log('✖ 恢复失败：' + (e.message || e)); }
}
async function saveFile(name, text) {
  let dl = null; try { dl = window.claude && window.claude.use ? await window.claude.use('downloads') : null; } catch (e) {}
  if (dl) { await dl.save({ filename: name, data: text }); return 'cap'; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' })); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000); return 'anchor';
}
async function onExport() {
  try { const json = await GM.exportWeights(T.model, T.cfg, { step: T.step, samples: T.samples, time: new Date().toISOString() }); const name = 'gio-weights-' + T.cfg.name + '-step' + T.step + '.json';
    await saveFile(name, json); log('已导出 ' + name + '（' + (json.length / 1048576).toFixed(2) + ' MB）'); }
  catch (e) { log('导出没有完成：' + ((e && (e.message || e.code)) || e)); }
}
async function onImport(ev) {
  const f = ev.target.files[0]; if (!f) return;
  try { const o = JSON.parse(await f.text()); if (o.format !== 'gio-imitation-v1') throw new Error('不是本工具导出的权重文件'); newModel(o.cfg); GM.importWeights(T.model, o); T.step = (o.meta && o.meta.step) || 0; T.fresh = false;
    log('已导入权重：' + f.name + '（第 ' + T.step + ' 步，' + o.cfg.name + '）'); $('preset').value = o.cfg.name in GM.PRESETS ? o.cfg.name : $('preset').value; refreshStats(); }
  catch (e) { log('✖ 导入失败：' + (e.message || e)); }
  refreshButtons(); ev.target.value = '';
}
let clearArmed = 0;
async function onClear() { const b = $('btnClear'); if (!clearArmed) { clearArmed = 1; b.textContent = '再点一次确认清除'; setTimeout(() => { clearArmed = 0; b.textContent = '清除本机存档'; }, 3000); return; }
  clearArmed = 0; b.textContent = '清除本机存档'; try { await idbDel('ckpt'); } catch (e) {} T.hasCkpt = false; $('ckInfo').textContent = '本机存档：已清除'; refreshButtons(); log('已清除本机存档'); }

// ---------- 启动 ----------
async function main() {
  $('dataFile').addEventListener('change', onDataFile); $('btnBench').onclick = onBench; $('btnTrain').onclick = onTrain; $('btnStop').onclick = () => { T.running = false; };
  $('btnResume').onclick = onResume; $('btnPlay').onclick = onPlay; $('btnExport').onclick = onExport; $('impFile').addEventListener('change', onImport); $('btnSave').onclick = () => saveCkpt(false); $('btnClear').onclick = onClear;
  const b = await initBackend(); const be = $('backend'); be.textContent = '后端：' + b + (b === 'webgpu' ? '（GPU）' : b === 'webgl' ? '（GPU，WebGL）' : '（CPU，很慢）'); if (b === 'cpu') be.style.background = 'var(--bad)', be.style.color = '#fff';
  log('后端：' + b); envInfo(); drawChart(); await probeCkpt(); refreshButtons();
  window.__gio = { D, T, log };      // 方便调试
}
main().catch(e => { log('✖ 启动失败：' + (e && e.message || e)); console.error(e); });
})();
