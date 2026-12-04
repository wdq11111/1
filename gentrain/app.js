/* app.js — 页面逻辑 */
(function () {
'use strict';
const $ = (id) => document.getElementById(id);
const D = { all: [], train: [], val: [], trainMoves: 0, valSet: null };
const T = { model: null, cfg: null, trainer: null, step: 0, samples: 0, total: 30000, running: false, hist: [], ema: null, valHist: [], busy: false, spsEma: 0 };
let wakeLock = null;

// ---------- 崩溃诊断 / 自动恢复 ----------
const SNAP_EVERY = 250;          // 每 250 步把权重 + Adam 状态读到普通内存（崩了就回到这里）
const POOL_CAP_MB = 512;         // WebGPU 缓冲池超过这个大小就把空闲缓冲释放掉（裁剪尺寸有 9 种，不释放会越攒越多，medium 第 10 步就到 2.4GB）
const mb = (x) => x == null ? '?' : (x / 1048576).toFixed(0) + 'MB';
const dbg = [];                  // 最近几次心跳；崩溃时一起打印
function gpuState() {
  let m = {}; try { m = tf.memory(); } catch (e) {}
  return (T.cfg ? T.cfg.name + ' ' : '') + 'step ' + T.step + ' | 张量 ' + m.numTensors + ' | GPU 在用 ' + mb(m.numBytesInGPU) + ' 已分配 ' + mb(m.numBytesAllocatedInGPU) + ' | 释放缓冲 ' + (T.trims || 0) + ' 次 | 形状 ' + (T.lastShape || '?') + ' | ' + document.visibilityState + ' | 已跑 ' + (((performance.now() - (T.t0 || performance.now())) / 1000) | 0) + 's';
}
const VERSION = 'v8';
function hbLoad() { try { return JSON.parse(localStorage.getItem('gio_hb') || 'null'); } catch (e) { return null; } }
function heartbeat(tag) {          // 心跳写进 localStorage：页面被系统直接杀掉时，刷新后还能看到最后的显存记录
  const st = (tag ? tag + ' | ' : '') + gpuState(); dbg.push(st); if (dbg.length > 8) dbg.shift();
  try { const o = hbLoad() || {}; const list = (o.run === 1 && o.list) ? o.list : []; list.push(new Date().toLocaleTimeString('zh-CN', { hour12: false }) + ' ' + st); while (list.length > 12) list.shift();
    localStorage.setItem('gio_hb', JSON.stringify({ run: 1, at: Date.now(), list, s: st, ver: VERSION })); } catch (e) {}
}
function heartbeatStart() { try { localStorage.setItem('gio_hb', JSON.stringify({ run: 1, at: Date.now(), list: [], ver: VERSION })); } catch (e) {} }
function heartbeatEnd() { try { const o = hbLoad(); if (o) { o.run = 0; localStorage.setItem('gio_hb', JSON.stringify(o)); } } catch (e) {} }
function checkLastRun() {
  const o = hbLoad(); if (!o || o.run !== 1) return;
  log('⚠ 上次训练意外中断（页面被系统直接关掉了，没来得及报错）。版本 ' + (o.ver || '?') + '，最后的记录：\n  ' + ((o.list && o.list.length) ? o.list.slice(-8).join('\n  ') : (o.s || '（没有记录）')));
}
let devGen = 0;
function watchDevice() {          // 记录 GPU 设备丢失 / 未捕获错误（真正的崩溃原因多半在这里）
  const gen = ++devGen; if (tf.getBackend() !== 'webgpu') return;
  try { const dev = tf.backend().device; let nErr = 0;
    dev.lost.then(info => { if (gen !== devGen) return; T.gpuLost = true; log('⚠ GPU 设备丢失：' + (info.reason || '?') + (info.message ? '（' + info.message + '）' : '') + ' | ' + gpuState()); });
    dev.addEventListener('uncapturederror', ev => { if (gen !== devGen) return; if (nErr++ < 3) log('⚠ GPU 报错：' + ((ev.error && ev.error.message) || ev.error) + ' | ' + gpuState()); });
  } catch (e) { log('（没法监听 GPU 设备事件：' + (e.message || e) + '）'); }
}
function trimGpuPool(capMB) {     // 把 WebGPU 缓冲池里“空闲”的缓冲销毁掉（不碰正在用的）；返回释放的字节数
  if (tf.getBackend() !== 'webgpu') return 0;
  try { const be = tf.backend(), bm = be.bufferManager; if (!bm || !bm.freeBuffers || bm.numBytesAllocated < capMB * 1048576) return 0;
    if (be.commandEncoder) { be.endComputePassEncoder(); be.submitQueue(); }      // 先把还没提交的命令交给 GPU，才能安全销毁缓冲
    let freed = 0; bm.freeBuffers.forEach(arr => { arr.forEach(b => { freed += b.size; try { b.destroy(); } catch (e) {} }); arr.length = 0; });
    bm.numFreeBuffers = 0; bm.numBytesAllocated -= freed; return freed; } catch (e) { return 0; }
}
const GUARD_MB = 1200;            // 显存护栏（之前 medium 在 2473MB 时被杀，small 在 713MB 时没事）
function gpuAlloc() { try { return tf.getBackend() === 'webgpu' ? tf.backend().bufferManager.numBytesAllocated : 0; } catch (e) { return 0; } }
function gpuUsed() { try { return tf.getBackend() === 'webgpu' ? tf.backend().bufferManager.numBytesUsed : 0; } catch (e) { return 0; } }
async function takeSnap() {
  const s = await GM.snapshot(T.model, T.trainer);
  T.snap = Object.assign(s, { step: T.step, samples: T.samples, ema: T.ema, cfg: T.cfg, hist: T.hist.slice(-600), valHist: T.valHist.slice() }); return T.snap;
}
async function recoverGpu() {     // 丢掉旧 GPU 状态 → 重建后端 → 用内存快照还原模型和 Adam
  const snap = T.snap; devGen++;
  try { if (T.trainer) T.trainer.dispose(); } catch (e) {} try { if (T.model) T.model.dispose(); } catch (e) {} T.trainer = null; T.model = null;
  if (D.valSet) { try { D.valSet.forEach(b => Object.values(b.tensors).forEach(x => { try { x.dispose(); } catch (e) {} })); } catch (e) {} D.valSet = null; }
  const name = tf.getBackend();
  if (name !== 'cpu') {
    const eng = tf.engine(), ent = eng.registryFactory[name];
    try { tf.removeBackend(name); } catch (e) { try { delete eng.registry[name]; if (eng.backendName === name) { eng.backendName = null; eng.backendInstance = null; } } catch (e2) {} }
    if (!(name in eng.registryFactory)) tf.registerBackend(name, ent.factory, ent.priority);
    await sleep(600); const ok = await tf.setBackend(name); await tf.ready(); if (!ok || tf.getBackend() !== name) throw new Error('重新初始化 ' + name + ' 后端失败');
  }
  const zt = tf.add(tf.tensor1d([1, 2, 3]), 1), z = await zt.data(); zt.dispose(); if (z[2] !== 4) throw new Error('新 GPU 自检没通过');
  T.model = GM.buildModel(snap.cfg); T.cfg = snap.cfg; T.trainer = mkTrainer(); GM.restoreSnapshot(T.model, T.trainer, snap);
  T.step = snap.step; T.samples = snap.samples; T.ema = snap.ema; T.hist = snap.hist.slice(); T.valHist = snap.valHist.slice(); T.gpuLost = false;
}

function log(s) { const el = $('log'); const t = new Date().toLocaleTimeString('zh-CN', { hour12: false }); el.value += '[' + t + '] ' + s + '\n'; el.scrollTop = el.scrollHeight; }
const fmt = (x, d) => (x == null || !isFinite(x)) ? '–' : x.toFixed(d == null ? 3 : d);
const sleep0 = () => new Promise(r => setTimeout(r, 0));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const _mc = new MessageChannel(), _mq = []; _mc.port1.onmessage = () => { const f = _mq.shift(); if (f) f(); };
const yieldNow = () => new Promise(r => { _mq.push(r); _mc.port2.postMessage(0); });   // 让出主线程，但不像 setTimeout 那样被限流到 4ms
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
  const f = ev.target.files[0]; if (!f) return; const ok = await loadData(f); ev.target.value = '';
  if (ok) { try { const buf = await f.arrayBuffer(); await idbPut('data', { buf, name: f.name, maxGames: parseInt($('maxGames').value) || 5000, at: Date.now() }); log('数据已缓存到本机（自动刷新后不用重新选文件）'); }
    catch (e) { log('数据没能缓存到本机：' + (e.message || e) + '（自动刷新后需要手动重新选文件）'); } }
}
async function loadData(f) {
  setBusy(true); let ok = false;
  try {
    const t0 = performance.now(); const recs = await loadGames(f, parseInt($('maxGames').value) || 5000);
    if (!recs.length) throw new Error('文件里没有读到对局');
    D.all = recs; const sp = GM.splitByGame(recs, 0.05); D.train = sp.train; D.val = sp.val; D.valSet = null;
    D.trainMoves = D.train.reduce((s, r) => s + r.nmoves, 0); let mv = recs.reduce((s, r) => s + r.nmoves, 0);
    const minStar = Math.min.apply(null, recs.map(r => Math.min(r.stars[0], r.stars[1])));
    $('dataInfo').innerHTML = '<span class="ok">已载入 ' + recs.length + ' 局</span>（训练 ' + D.train.length + ' / 验证 ' + D.val.length + '，按整局划分），共 ' + (mv / 1e6).toFixed(2) + ' 百万步走子，双方星级最低 ' + minStar + '，用时 ' + ((performance.now() - t0) / 1000).toFixed(1) + ' 秒';
    log('数据载入完成：' + recs.length + ' 局，训练 ' + D.train.length + '，验证 ' + D.val.length); ok = true;
  } catch (e) { $('dataInfo').innerHTML = '<span class="bad">载入失败：' + String(e.message || e).replace(/</g, '&lt;') + '</span>'; log('载入失败：' + (e.message || e)); }
  setBusy(false); return ok;
}

// ---------- 模型 ----------
function newModel(cfg) {
  if (T.model) { T.model.dispose(); T.model = null; } if (T.trainer) { try { T.trainer.dispose(); } catch (e) {} T.trainer = null; }
  T.cfg = Object.assign({}, cfg, { arch: GM.ARCH }); T.model = GM.buildModel(cfg); T.trainer = mkTrainer(); T.step = 0; T.samples = 0; T.hist = []; T.valHist = []; T.ema = null; T.snap = null;
  log('新建模型 C=' + cfg.C + ' N=' + cfg.N + '，参数 ' + (GM.paramCount(T.model) / 1e3).toFixed(0) + 'k');
}
function gradKind() { return $('grad').value; }
// 显存方案。比 small 大的模型：只用一种地图尺寸（26×26），显存需求固定、缓存不会越攒越多；每 16 个样本算一份梯度再相加（结果等价）。
// small 及以下：沿用已在 iPad 上跑通的方案（9 种裁剪尺寸，更快）。
const PLANS = { fast: { name: '快速（9 种裁剪尺寸）', big: false, crop: true, micro: 0, valBs: 128, cap: 640 },
  fixed16: { name: '省显存（固定 26×26，16 个一份）', big: true, crop: false, micro: 16, valBs: 16, cap: 1024 },
  fixed8: { name: '极省（固定 26×26，8 个一份）', big: true, crop: false, micro: 8, valBs: 8, cap: 1024 } };
function memPlan(cfg) { const m = ($('memMode') && $('memMode').value) || 'auto'; if (PLANS[m]) return PLANS[m]; return (cfg && cfg.C * cfg.N > 192) ? PLANS.fixed16 : PLANS.fast; }
function microFor(cfg) { return memPlan(cfg).micro; }
function mkTrainer() { return GM.makeTrainer(T.model, { grad: gradKind(), micro: microFor(T.cfg) }); }
function ensureTrainer() { if (!T.trainer || T.trainer.name !== gradKind() || (T.trainer.micro || 0) !== microFor(T.cfg)) { if (T.trainer) T.trainer.dispose(); T.trainer = mkTrainer(); log('卷积梯度实现：' + $('grad').selectedOptions[0].textContent + '（Adam 动量已重置）'); } }
function currentCfg() { const k = $('preset').value; return Object.assign({ name: k }, GM.PRESETS[k]); }
function ensureValSet() {
  const vb = memPlan(T.cfg).valBs; if (D.valSet && D.valBs === vb) return D.valSet; if (!D.val.length) { log('没有验证局，验证指标不可用'); return null; }
  if (D.valSet) { D.valSet.forEach(b => Object.values(b.tensors).forEach(x => x.dispose())); D.valSet = null; }
  const t0 = performance.now(); D.valSet = GM.makeValSet(D.val, 512 / vb, vb, 777); D.valBs = vb; log('验证集准备完成（' + D.valSet.length * vb + ' 个样本，' + ((performance.now() - t0) / 1000).toFixed(1) + ' 秒）'); return D.valSet;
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

// ---------- 看门狗 + 自动刷新续跑 ----------
// Safari 的 WebGPU 出错时有时直接卡死（读数一直不返回，也不报错），页面内没法救。
// 办法：步数长时间不动或出错 → 把最近的快照存进本机 → 刷新页面（拿到全新的 GPU）→ 自动载入缓存数据并从存档续跑。
const STALL_MS = 60000;           // 60 秒步数不动就算卡死（正常一步不到 1 秒）
const SETTING_IDS = ['preset', 'bs', 'lr', 'total', 'valEvery', 'psample', 'grad', 'memMode'];
function getSettings() { const o = {}; SETTING_IDS.forEach(k => o[k] = $(k).value); o.imitAll = $('imitAll').checked; return o; }
function applySettings(o) { if (!o) return; SETTING_IDS.forEach(k => { if (o[k] != null) $(k).value = o[k]; }); if (o.imitAll != null) $('imitAll').checked = o.imitAll; }
function autoGet() { try { return JSON.parse(localStorage.getItem('gio_auto') || 'null'); } catch (e) { return null; } }
function autoSet(o) { try { localStorage.setItem('gio_auto', JSON.stringify(o)); } catch (e) {} }
function autoOff() { const a = autoGet(); if (a) { a.on = 0; autoSet(a); } }
let restarting = false, wdTimer = null;
function touch() { T.lastProgress = performance.now(); }
function startWatchdog() {
  stopWatchdog(); touch(); let hiddenSince = 0;
  wdTimer = setInterval(() => {
    if (!T.running || restarting) return;
    if (document.hidden) { hiddenSince = hiddenSince || performance.now(); return; }
    if (hiddenSince) { hiddenSince = 0; touch(); return; }       // 刚回到前台，重新计时
    const idle = performance.now() - (T.lastProgress || performance.now());
    if (idle > STALL_MS) autoRestart('训练卡住了（' + Math.round(idle / 1000) + ' 秒没有进展）');
  }, 5000);
}
function stopWatchdog() { if (wdTimer) { clearInterval(wdTimer); wdTimer = null; } }
async function autoRestart(reason) {
  if (restarting) return; restarting = true; T.running = false; stopWatchdog();
  log('⚠ ' + reason + ' | ' + gpuState()); if (dbg.length) log('出事前最后几次记录：\n  ' + dbg.slice(-4).join('\n  '));
  const a = autoGet() || {}; a.why = reason + ' | ' + gpuState() + (dbg.length ? ' | 之前：' + dbg.slice(-2).join(' / ') : ''); autoSet(a);
  if (a.data === false) { log('数据没有缓存在本机，没法自动续跑。请手动刷新页面、重新选数据文件，再点“从存档恢复”。'); restarting = false; return; }
  try { if (T.snap) await saveCkpt(true, true); } catch (e) {}
  log('⟳ 3 秒后自动刷新页面，然后从第 ' + (T.snap ? T.snap.step : '?') + ' 步接着跑 …');
  setTimeout(() => location.reload(), 3000);
}
async function autoResumeIfNeeded() {
  const a = autoGet(); if (!a || !a.on) return;
  let c = null; try { c = await idbGet('ckpt'); } catch (e) {}
  if (!c) { log('上次训练没有正常结束，但本机没有存档，没法续跑。'); autoOff(); return; }
  a.tries = (c.step > (a.lastStep == null ? -1 : a.lastStep)) ? 1 : (a.tries || 0) + 1; a.lastStep = c.step; a.restarts = (a.restarts || 0) + 1;
  if (a.tries > 3) { log('✖ 连续 3 次刷新后都卡在第 ' + c.step + ' 步，已停止自动续跑。建议把“卷积梯度”换一个，或把后端换成 WebGL 再试。'); a.on = 0; autoSet(a); return; }
  autoSet(a);
  if (a.why) log('上次中断原因：' + a.why); a.why = ''; autoSet(a);
  log('⟳ 检测到上次训练中断（第 ' + a.restarts + ' 次自动续跑），正在从第 ' + c.step + ' 步恢复 …');
  let d = null; try { d = await idbGet('data'); } catch (e) {}
  if (!d) { log('本机没有缓存数据：请重新选数据文件，再点“从存档恢复”。'); return; }
  $('maxGames').value = d.maxGames || 5000;
  const ok = await loadData(new File([d.buf], d.name)); if (!ok) return;
  applySettings(a.settings || c.settings); await onResume();
}

async function trainLoop() {
  if (T.running) return; T.running = true; refreshButtons(); await startWake();
  const bs = parseInt($('bs').value) || 64, base = parseFloat($('lr').value) || 1e-3; T.total = parseInt($('total').value) || 30000; const valEvery = Math.max(10, parseInt($('valEvery').value) || 500);
  ensureTrainer(); const S = new GM.Sampler(D.train, { pSample: parseFloat($('psample').value) || 0.3, poolSize: 64, imitateAll: $('imitAll').checked, seed: (Date.now() & 0xffff), crop: memPlan(T.cfg).crop });
  const plan = memPlan(T.cfg);
  let valSet = ensureValSet(); const hadAdam = T.step > 0 && T.trainer.opt && T.trainer.opt.t > 0;
  log('开始训练：' + T.cfg.name + '，批大小 ' + bs + '，学习率 ' + base + '，总步数 ' + T.total + '，梯度 ' + T.trainer.name + '，显存模式 ' + plan.name + (T.step ? '（从第 ' + T.step + ' 步继续' + (hadAdam ? '' : '，Adam 动量已重置') + '）' : ''));
  let tPrev = performance.now(), sPrev = T.step, lastCk = T.step, lastSnap = T.step, consec = 0, recovered = 0, restoredAt = -1;
  T.t0 = performance.now(); T.trims = 0; T.memLogFrom = T.step; T.snap = null; dbg.length = 0; watchDevice(); restarting = false;
  { const a = autoGet() || {}; let hasData = false; try { hasData = !!(await idbGet('data')); } catch (e) {}
    autoSet(Object.assign(a, { on: 1, settings: getSettings(), data: hasData })); if (!hasData) log('（数据没缓存到本机：万一卡住只能手动续跑）'); }
  startWatchdog(); heartbeatStart(); heartbeat('开始 ' + plan.name + ' 批 ' + bs);
  // 出错时：打印崩溃前的记录 → 重建 GPU → 回到最近的内存快照 → 接着跑
  const handleCrash = async (e) => {
    log('✖ 训练出错：' + ((e && e.message) || e)); console.error(e);
    if (dbg.length) log('崩溃前最后几次记录：\n  ' + dbg.slice(-4).join('\n  ')); log('崩溃时：' + gpuState() + (T.gpuLost ? ' | GPU 设备已丢失' : ''));
    if (!T.running) return false;
    if (!T.snap) { log('没有可用的内存快照，没法自动恢复。'); return false; }
    consec = T.snap.step > restoredAt ? 1 : consec + 1; if (consec > 3) { log('连续 3 次恢复后都没能往前走，已停止（进度已存）。'); return false; }
    recovered++; log('⟳ 自动恢复（第 ' + recovered + ' 次）：重建 GPU，回到第 ' + T.snap.step + ' 步 …');
    try { await sleep(800 * consec); await recoverGpu(); } catch (e2) { log('✖ 恢复失败：' + ((e2 && e2.message) || e2)); return false; }
    restoredAt = T.step; valSet = ensureValSet(); lastCk = T.step; lastSnap = T.step; tPrev = performance.now(); sPrev = T.step; watchDevice();
    log('✔ 已恢复，从第 ' + T.step + ' 步继续（权重和 Adam 动量都已还原）'); return true;
  };
  while (T.running && T.step < T.total) {
    try {
      if (!T.snap) { await takeSnap(); heartbeat('快照'); }
      const t = GM.toTensors(S.nextBatch(bs)); T.lastShape = t.x.shape.join('×'); let r;
      try { r = T.trainer.step(t, lrAt(T.step, base, T.total), 1.0); } finally { Object.values(t).forEach(x => x.dispose()); }
      T.step++; T.samples += bs; touch();
      if (T.step - T.memLogFrom <= 5) heartbeat('前几步');
      { const al = gpuAlloc(); if (al > GUARD_MB * 1048576) {             // 显存护栏：快到危险线时先释放空闲缓冲；真在用的都超了就停下，不让系统把页面杀掉
          trimGpuPool(0); T.trims++; const used = gpuUsed(); heartbeat('护栏');
          if (used > GUARD_MB * 1048576) { log('✖ 显存护栏：这一步真正在用的显存就有 ' + mb(used) + '，超过安全线 ' + GUARD_MB + 'MB，已停下来（没让系统杀掉页面）。请把“显存模式”换成更省的一档，或把批大小减半。'); T.running = false; autoOff(); Object.values(r).forEach(x => x.dispose()); break; } } }
      if (T.step % 10 === 0) {
        const p = (await r.pol.data())[0], g = (await r.gnorm.data())[0]; Object.values(r).forEach(x => x.dispose());
        if (!isFinite(p) || !isFinite(g)) { log('✖ 损失出现 NaN/Inf，已停止。建议降低学习率或换 WebGL 后端重试。'); T.running = false; break; }
        if (trimGpuPool(plan.cap)) T.trims++;
        if (T.step % 100 === 0 && T.step - (T.memLogFrom || 0) <= 1000) { let gm = {}; try { gm = tf.memory(); } catch (e) {} log('第 ' + T.step + ' 步 | GPU 已分配 ' + mb(gm.numBytesAllocatedInGPU) + ' | 张量 ' + gm.numTensors + ' | 释放缓冲 ' + T.trims + ' 次'); }
        T.ema = T.ema == null ? p : T.ema * 0.95 + p * 0.05; T.hist.push({ s: T.step, l: T.ema });
        const now = performance.now(), sps = (T.step - sPrev) * bs / ((now - tPrev) / 1000); T.spsEma = T.spsEma ? T.spsEma * 0.7 + sps * 0.3 : sps; tPrev = now; sPrev = T.step;
        refreshStats(); heartbeat(); if (T.step % 50 === 0) drawChart();
        if (T.step % valEvery === 0 && valSet) { const ev = await GM.evaluate(T.model, valSet); T.valHist.push({ s: T.step, top1: ev.top1, top5: ev.top5, vAcc: ev.vAcc });
          let gm = {}; try { gm = tf.memory(); } catch (e) {}
          log('第 ' + T.step + ' 步 验证 top1 ' + (ev.top1 * 100).toFixed(1) + '% top5 ' + (ev.top5 * 100).toFixed(1) + '% 价值 ' + (ev.vAcc * 100).toFixed(1) + '% 训练损失 ' + fmt(T.ema) + (gm.numBytesAllocatedInGPU != null ? ' | GPU 已分配 ' + mb(gm.numBytesAllocatedInGPU) : '')); refreshStats(); drawChart(); }
        if (T.step - lastCk >= 1000) { lastCk = T.step; lastSnap = T.step; await saveCkpt(true); }          // 存档里同时有权重和 Adam
        else if (T.step - lastSnap >= SNAP_EVERY) { lastSnap = T.step; await takeSnap(); await saveCkpt(true, true); }   // 快照也写进本机，页面被杀也只丢 ≤250 步
        await yieldNow();
      } else { Object.values(r).forEach(x => x.dispose()); await yieldNow(); }
    } catch (e) {
      if (restarting) break;
      log('✖ 训练出错：' + ((e && e.message) || e)); console.error(e);
      if (T.running && T.snap) { await autoRestart('训练出错，准备刷新页面换一个新的 GPU'); return; }
      break;
    }
  }
  if (restarting) return;
  stopWatchdog(); autoOff();
  T.running = false; stopWake(); heartbeatEnd(); if (!T.model && T.snap) { T.step = T.snap.step; T.samples = T.snap.samples; }
  drawChart(); refreshStats(); await saveCkpt(true); log(T.step >= T.total ? '训练完成' : '已停止（第 ' + T.step + ' 步）'); refreshButtons();
}
function onTrain() { if (!T.model || T.cfg.name !== $('preset').value || T.fresh !== false || T.step >= (parseInt($('total').value) || 30000)) { newModel(currentCfg()); } T.fresh = false; trainLoop(); }

// Include pending updates in timing. A loss read alone can finish before Adam.
async function finishUpdates(model) {
  if (tf.getBackend() === 'webgpu') {
    const backend = tf.backend();
    if (backend.commandEncoder) {
      backend.endComputePassEncoder();
      backend.submitQueue();
    }
    await backend.device.queue.onSubmittedWorkDone();
  } else await model.trainableWeights.at(-1).val.data();
}

async function verifyGradient(model, batch, kind) {
  const t = GM.toTensors(batch), vars = model.trainableWeights.map(w => w.val);
  const grad = mode => tf.tidy(() => tf.variableGrads(
    () => GM.lossFrom(GM.forward(model, t.x, t.crop, mode), t).total, vars).grads);
  const refs = [], gpu = tf.getBackend() === 'webgpu' ? tf.backend().device : null;
  let worst = 0;
  if (gpu) gpu.pushErrorScope('validation');
  try {
    const a = grad('builtin'); refs.push(a);
    const b = grad(kind); refs.push(b);
    for (const v of vars) {
      const [left, right] = await Promise.all([a[v.name].data(), b[v.name].data()]);
      let err = 0, mag = 0;
      for (let i = 0; i < left.length; i++) {
        err = Math.max(err, Math.abs(left[i] - right[i]));
        mag = Math.max(mag, Math.abs(left[i]));
      }
      if (!(err <= 1e-5 + 1e-3 * mag)) throw Error(v.name + ' 梯度误差 ' + err);
      worst = Math.max(worst, err);
    }
  } finally {
    tf.dispose(refs); tf.dispose(t);
    if (gpu) { const e = await gpu.popErrorScope(); if (e) throw Error(e.message); }
  }
  return worst;
}

async function onBench() {
  setBusy(true);
  let m, init;
  try {
    const bs = parseInt($('bs').value) || 64, cfg = currentCfg();
    const candidates = ['builtin', 'custom', 'packed'];
    const tiledOption = $('grad').querySelector('[value=tiled]');
    tiledOption.disabled = true;
    if ($('grad').value === 'tiled') $('grad').value = 'custom';
    if (tf.getBackend() === 'webgpu') candidates.push('tiled');
    if (tf.getBackend() === 'cpu') candidates.push('cpu');
    m = GM.buildModel(cfg); init = m.getWeights().map(w => w.clone());
    const sampler = () => new GM.Sampler(D.train, { seed: 7, poolSize: 32 });
    const probe = sampler().nextBatch(Math.min(bs, 4));
    const labels = { cpu: 'CPU 稀疏卷积', legacy: 'v1 原版', builtin: 'v2 自带梯度', custom: 'v2 im2col', packed: '正向卷积反传', tiled: 'WebGPU 分块反传' };
    log('测速 ' + cfg.name + '，后端 ' + tf.getBackend() + '，批大小 ' + bs + '。各实现使用相同初始权重和采样序列。');
    async function run(kind, B) {
      m.setWeights(init);
      const options = { grad: kind, legacy: kind === 'legacy' };
      const step = (trainer, raw) => {
        const t = GM.toTensors(raw);
        try { tf.dispose(trainer.step(t, 1e-4, 1)); } finally { tf.dispose(t); }
      };
      const warm = sampler(), seen = new Set(), n = 8;
      const warmTrainer = GM.makeTrainer(m, options);
      try {
        for (let i = 0; i < n; i++) {
          const raw = warm.nextBatch(B), key = raw.crop.join('x');
          if (!seen.has(key)) { step(warmTrainer, raw); await finishUpdates(m); seen.add(key); }
        }
      } finally { warmTrainer.dispose(); }
      m.setWeights(init);
      const actual = GM.makeTrainer(m, options);
      try {
        const stream = sampler();
        await finishUpdates(m);
        const start = performance.now();
        for (let i = 0; i < n; i++) {
          step(actual, stream.nextBatch(B));
          if ((i + 1) % 4 === 0) { await finishUpdates(m); await yieldNow(); }
        }
        const per = (performance.now() - start) / n;
        return { kind, B, per, sps: 1000 * B / per };
      } finally { actual.dispose(); }
    }
    const show = r => log(labels[r.kind] + ' · 批 ' + r.B + ' · ' + r.per.toFixed(1) + ' ms/步 · ' + r.sps.toFixed(1) + ' 样本/秒');
    const old = await run('legacy', bs); show(old);
    const rows = [];
    for (const kind of candidates) {
      try {
        if (kind === 'packed' || kind === 'tiled' || kind === 'cpu') {
          m.setWeights(init);
          const diff = await verifyGradient(m, probe, kind);
          log(labels[kind] + ' 逐层梯度已核对，最大绝对差 ' + diff.toExponential(2));
        }
        const r = await run(kind, bs); rows.push(r); show(r);
        if (kind === 'tiled') tiledOption.disabled = false;
        if (kind === 'cpu') $('grad').querySelector('[value=cpu]').disabled = false;
      } catch (e) { log(labels[kind] + ' 跳过：' + (e.message || e)); }
      await yieldNow();
    }
    if (!rows.length) throw Error('没有可用的 v2 兼容实现');
    const best = rows.reduce((a, b) => a.sps > b.sps ? a : b);
    $('grad').value = best.kind; $('sSps').textContent = Math.round(best.sps);
    const v2 = rows.filter(r => r.kind === 'custom' || r.kind === 'builtin');
    log('测速结论：同批最快为 ' + labels[best.kind] + '，相对 v1 为 ' + (best.sps / old.sps).toFixed(2) + '×' +
      (v2.length ? '，相对同采样器下最快的 v2 卷积实现为 ' + (best.sps / Math.max(...v2.map(r => r.sps))).toFixed(2) + '×' : '') + '。已选用。');
    for (const k of [2, 4]) {
      const B = bs * k, estMB = B * 26 * 26 * cfg.C * 4 * (10 + 4 * cfg.N) / 1048576 + 256;
      if (estMB > 1400) { log('批 ' + B + ' 显存估算超限，跳过'); continue; }
      try { show(await run(best.kind, B)); } catch (e) { log('批 ' + B + ' 跳过：' + (e.message || e)); }
    }
  } catch (e) { log('✖ 测速失败：' + (e.message || e)); }
  finally { if (init) tf.dispose(init); if (m) m.dispose(); setBusy(false); }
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
function archNote(cfg) { if (!cfg || cfg.arch !== GM.ARCH) log('提示：这是旧版（v1）权重。新版模型会把地图外的格子清零，旧权重能载入，但效果会和原来略有不同，建议用新版重新训练。'); }
function idb() { return new Promise((res, rej) => { const q = indexedDB.open('gio-train', 1); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
async function idbGet(k) { const db = await idb(); return new Promise((res, rej) => { const r = db.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function idbPut(k, v) { const db = await idb(); return new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }); }
async function idbDel(k) { const db = await idb(); return new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').delete(k); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }); }
async function saveCkpt(quiet, useCached) {
  if (!T.model && !T.snap) return;
  try {
    let snap = null;
    if (T.model && !useCached) { try { snap = await takeSnap(); } catch (e) { if (T.snap) log('（这次没能从 GPU 读权重，改存上一个内存快照：第 ' + T.snap.step + ' 步）'); else throw e; } }
    snap = snap || T.snap;
    await idbPut('ckpt', { json: GM.snapToJson(snap, snap.cfg, { step: snap.step, samples: snap.samples }), adam: snap.adam, step: snap.step, samples: snap.samples, cfg: snap.cfg, hist: snap.hist, valHist: snap.valHist, settings: getSettings(), at: Date.now() }); T.hasCkpt = true;
    $('ckInfo').textContent = '本机存档：第 ' + snap.step + ' 步（' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '）'; if (!quiet) log('已存到本机浏览器（第 ' + snap.step + ' 步）'); }
  catch (e) { $('ckInfo').textContent = '本机存档不可用：' + (e.message || e); if (!quiet) log('存档失败：' + (e.message || e)); }
  refreshButtons();
}
async function probeCkpt() {
  try { const c = await idbGet('ckpt'); T.hasCkpt = !!c; $('ckInfo').textContent = c ? '本机存档：第 ' + c.step + ' 步（' + new Date(c.at).toLocaleString('zh-CN', { hour12: false }) + '）' : '本机存档：没有'; }
  catch (e) { T.hasCkpt = false; $('ckInfo').textContent = '本机存档不可用（可能是隐私模式）：请用“导出权重”备份'; }
  refreshButtons();
}
async function onResume() {
  try { const c = await idbGet('ckpt'); if (!c) return; newModel(c.cfg); GM.importWeights(T.model, c.json); archNote(c.cfg); let adamOk = false;
    if (c.adam && T.trainer.opt && T.trainer.opt.importState) { try { T.trainer.opt.importState(c.adam); adamOk = true; } catch (e) { log('Adam 动量没能恢复：' + (e.message || e)); } }
    T.step = c.step; T.samples = c.samples || 0; T.hist = c.hist || []; T.valHist = c.valHist || []; T.fresh = false;
    if (T.hist.length) T.ema = T.hist[T.hist.length - 1].l; $('preset').value = c.cfg.name in GM.PRESETS ? c.cfg.name : $('preset').value; log('已从存档恢复到第 ' + T.step + ' 步' + (adamOk ? '（含 Adam 动量）' : '（旧存档没有 Adam 动量）')); drawChart(); refreshStats(); refreshButtons(); trainLoop(); }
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
  try { const o = JSON.parse(await f.text()); if (o.format !== 'gio-imitation-v1') throw new Error('不是本工具导出的权重文件'); newModel(o.cfg); GM.importWeights(T.model, o); archNote(o.cfg); T.step = (o.meta && o.meta.step) || 0; T.fresh = false;
    log('已导入权重：' + f.name + '（第 ' + T.step + ' 步，' + o.cfg.name + '）'); $('preset').value = o.cfg.name in GM.PRESETS ? o.cfg.name : $('preset').value; refreshStats(); }
  catch (e) { log('✖ 导入失败：' + (e.message || e)); }
  refreshButtons(); ev.target.value = '';
}
let clearArmed = 0;
async function onClear() { const b = $('btnClear'); if (!clearArmed) { clearArmed = 1; b.textContent = '再点一次确认清除'; setTimeout(() => { clearArmed = 0; b.textContent = '清除本机存档'; }, 3000); return; }
  clearArmed = 0; b.textContent = '清除本机存档'; try { await idbDel('ckpt'); } catch (e) {} T.hasCkpt = false; $('ckInfo').textContent = '本机存档：已清除'; refreshButtons(); log('已清除本机存档'); }

// ---------- 启动 ----------
async function main() {
  $('dataFile').addEventListener('change', onDataFile); $('btnBench').onclick = onBench; $('btnTrain').onclick = onTrain; $('btnStop').onclick = () => { T.running = false; autoOff(); };
  $('btnResume').onclick = onResume; $('btnPlay').onclick = onPlay; $('btnExport').onclick = onExport; $('impFile').addEventListener('change', onImport); $('btnSave').onclick = () => saveCkpt(false, T.running); $('btnClear').onclick = onClear;
  const b = await initBackend();
  if (b === 'cpu') {
    $('grad').querySelector('[value=cpu]').disabled = false;
    $('grad').value = 'cpu';
  }
  const be = $('backend'); be.textContent = '后端：' + b + (b === 'webgpu' ? '（GPU）' : b === 'webgl' ? '（GPU，WebGL）' : '（CPU，很慢）'); if (b === 'cpu') be.style.background = 'var(--bad)', be.style.color = '#fff';
  log('后端：' + b + ' | 版本 ' + VERSION); envInfo(); drawChart(); await probeCkpt(); refreshButtons(); checkLastRun(); { const a = autoGet(); if (a && a.on) await autoResumeIfNeeded(); }
  window.__gio = { D, T, log };      // 方便调试
}
main().catch(e => { log('✖ 启动失败：' + (e && e.message || e)); console.error(e); });
})();
