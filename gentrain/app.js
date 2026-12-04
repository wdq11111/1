/* app.js — 页面逻辑 */
(function () {
'use strict';
const $ = (id) => document.getElementById(id);
const D = { all: [], train: [], val: [], trainMoves: 0, valSet: null };
const T = { model: null, cfg: null, trainer: null, step: 0, samples: 0, total: 30000, running: false, hist: [], ema: null, valHist: [], busy: false, spsEma: 0 };
let wakeLock = null;

// ---------- 崩溃诊断 / 自动恢复 ----------
const SNAP_EVERY = 50;          // 每 50 步保存权重 + Adam；前 1/5/10 步额外保存
const mb = (x) => x == null ? '?' : (x / 1048576).toFixed(0) + 'MB';
const dbg = [];                  // 最近几次心跳；崩溃时一起打印
function gpuState() {
  let m = {}, peak = {}; try { m = tf.memory(); peak = (tf.getBackend() === 'webgpu' && tf.backend().bufferManager.gioBudget) || {}; } catch (e) {}
  return (T.cfg ? T.cfg.name + ' ' : '') + 'step ' + T.step + ' | ' + tf.getBackend() + ' | 张量 ' + m.numTensors + ' | 张量字节 ' + mb(m.numBytes) + ' | GPU 在用 ' + mb(m.numBytesInGPU) + ' 已分配 ' + mb(m.numBytesAllocatedInGPU) + ' | 峰值在用 ' + mb(peak.peakUsed) + ' / 已分配 ' + mb(peak.peakAllocated) + ' | 拒绝分配 ' + (peak.denied || 0) + ' | 释放缓冲 ' + (T.trims || 0) + ' 次 | 形状 ' + (T.lastShape || '?') + ' | ' + document.visibilityState + ' | 已跑 ' + (((performance.now() - (T.t0 || performance.now())) / 1000) | 0) + 's';
}
const VERSION = 'v12';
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
  log('⚠ 上次训练意外中断（可能是 GPU 丢失、浏览器刷新或系统回收）。版本 ' + (o.ver || '?') + '，最后的记录：\n  ' + ((o.list && o.list.length) ? o.list.slice(-8).join('\n  ') : (o.s || '（没有记录）')));
}
let devGen = 0;
function watchDevice() {          // 记录 GPU 设备丢失 / 未捕获错误（真正的崩溃原因多半在这里）
  const gen = ++devGen; if (tf.getBackend() !== 'webgpu') return;
  try { const dev = tf.backend().device; let nErr = 0;
    dev.lost.then(info => { if (gen !== devGen) return; T.gpuLost = true; log('⚠ GPU 设备丢失：' + (info.reason || '?') + (info.message ? '（' + info.message + '）' : '') + ' | ' + gpuState()); if (T.running) { heartbeat('GPU 设备丢失：' + info.reason); autoRestart('GPU 设备丢失：' + info.reason); } });
    dev.addEventListener('uncapturederror', ev => { if (gen !== devGen) return; if (nErr++ < 3) log('⚠ GPU 报错：' + ((ev.error && ev.error.message) || ev.error) + ' | ' + gpuState()); if (T.running) { T.gpuLost = true; heartbeat('GPU 报错：' + ((ev.error && ev.error.message) || ev.error)); autoRestart('GPU 未捕获错误'); } });
  } catch (e) { log('（没法监听 GPU 设备事件：' + (e.message || e) + '）'); }
}
// The vendor buffer manager is pinned to TF.js 4.22. Guard every new allocation,
// not just memory after a logical optimizer step. Never trim before the GPU fence.
function installBudget() {
  if (tf.getBackend() !== 'webgpu') return null;
  return GIOGpuBudget.install(tf.backend(), message => { if (T.running) heartbeat(message); });
}
async function gpuBarrier(plan, phase, end, total) {
  if (tf.getBackend() === 'webgpu') {
    const state = installBudget(); state.hard = plan.hard * GIOGpuBudget.MiB;
    const freed = await GIOGpuBudget.drain(tf.backend(), plan.cap * GIOGpuBudget.MiB);
    if (freed) T.trims = (T.trims || 0) + 1;
    if (T.gpuLost || restarting) throw Error('GPU device lost / restarting');
  } else if (tf.getBackend() === 'webgl') {
    // WebGL draws are asynchronous. Read a scalar sentinel dependent on the
    // previous commands rather than scheduling a second batch on the same queue.
    const sentinel = tf.scalar(0); try { await sentinel.data(); } finally { sentinel.dispose(); }
    const gl = tf.backend().gpgpu && tf.backend().gpgpu.gl;
    if (gl) { gl.finish(); if (gl.isContextLost()) throw Error('WebGL context lost'); }
  }
  if (T.running) { touch(); if (phase === 'micro' && (T.step < 10 || end === total) || phase === 'validation' && end % 32 === 0 || phase === 'update') heartbeat(phase + ' ' + end + '/' + (total || '?')); }
  await yieldNow();
}
async function takeSnap() {
  const s = await GM.snapshot(T.model, T.trainer, T.trainer?.name === 'splitk');
  T.snap = Object.assign(s, { step: T.step, samples: T.samples, ema: T.ema, cfg: T.cfg, hist: T.hist.slice(-600), valHist: T.valHist.slice() }); return T.snap;
}

function log(s) { const el = $('log'); const t = new Date().toLocaleTimeString('zh-CN', { hour12: false }); el.value += '[' + t + '] ' + s + '\n'; el.scrollTop = el.scrollHeight; }
const fmt = (x, d) => (x == null || !isFinite(x)) ? '–' : x.toFixed(d == null ? 3 : d);
const sleep0 = () => new Promise(r => setTimeout(r, 0));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const _mc = new MessageChannel(), _mq = []; _mc.port1.onmessage = () => { const f = _mq.shift(); if (f) f(); };
const yieldNow = () => new Promise(r => { _mq.push(r); _mc.port2.postMessage(0); });   // 让出主线程，但不像 setTimeout 那样被限流到 4ms
function setBusy(b) { T.busy = b; refreshButtons(); }
function refreshButtons() {
  const hasData = D.train.length > 0, run = T.running, busy = T.busy || T.finishing || restarting;
  $('btnBench').disabled = !hasData || run || busy; $('btnTrain').disabled = !hasData || run || busy;
  $('btnStop').disabled = !run || busy; $('btnPlay').disabled = !T.model || run || busy; $('btnExport').disabled = !T.model || run || busy;
  $('btnSave').disabled = !T.model || run || busy; $('btnResume').disabled = !hasData || run || busy || !T.hasCkpt;
  for (const id of ['preset','bs','lr','total','valEvery','psample','grad','memMode','backendMode','dataFile','maxGames','impFile','imitAll','btnClear','btnCached']) $(id).disabled = run || busy;
}

// ---------- 后端 ----------
async function initBackend() {
  let pref = null; try { pref = localStorage.getItem('gio_backend'); } catch (e) {}
  const order = pref === 'cpu' ? ['cpu'] : pref === 'webgl' ? ['webgl', 'cpu'] : ['webgpu', 'webgl', 'cpu'];
  for (const b of order) {
    try {
      if (b === 'webgpu' && !navigator.gpu) continue;
      if (b === 'webgpu') { const ad = await navigator.gpu.requestAdapter(); if (!ad) { log('WebGPU 没有可用的 GPU 适配器，跳过'); continue; } T.adapter = { maxBufferSize: ad.limits.maxBufferSize, maxStorageBufferBindingSize: ad.limits.maxStorageBufferBindingSize, info: ad.info && [ad.info.vendor, ad.info.architecture, ad.info.device].filter(Boolean).join(' '), shaderF16: !!ad.features?.has('shader-f16') }; tf.env().set('WEBGPU_DEFERRED_SUBMIT_BATCH_SIZE', 4); }
      const ok = await tf.setBackend(b); await tf.ready(); if (ok && tf.getBackend() === b) { if(b === 'webgl') tf.env().set('WEBGL_DELETE_TEXTURE_THRESHOLD', 256 * 1048576); return b; }
    } catch (e) { log('后端 ' + b + ' 初始化失败：' + (e && e.message || e)); }
  }
  return tf.getBackend();
}
function envInfo() {
  const rows = [['后端', tf.getBackend()], ['navigator.gpu(WebGPU)', navigator.gpu ? '有' : '无'], ['DecompressionStream', typeof DecompressionStream !== 'undefined' ? '有' : '无'],
    ['屏幕常亮 wakeLock', navigator.wakeLock ? '有' : '无'], ['IndexedDB', window.indexedDB ? '有' : '无'], ['CPU 线程', navigator.hardwareConcurrency || '?'], ['GPU 适配器限制（不是总显存）', T.adapter ? JSON.stringify(T.adapter) : '—'], ['UA', navigator.userAgent]];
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
  if (ok) { setBusy(true); D.cached = false; try { const buf = await f.arrayBuffer(); await idbPut('data', { buf, name: f.name, maxGames: parseInt($('maxGames').value) || 5000, at: Date.now() }); D.cached = true; log('数据已缓存到本机（自动刷新后不用重新选文件）'); }
    catch (e) { log('数据没能缓存到本机：' + (e.message || e) + '（自动刷新后需要手动重新选文件）'); } finally { setBusy(false); } }
}
async function loadCachedData(restoreLimit = false) {
  const d = await idbGet('data'); if (!d) { log('没有缓存的训练数据，请手动选择文件'); return false; }
  if (restoreLimit) $('maxGames').value = d.maxGames || 5000;
  const ok = await loadData(new File([d.buf], d.name)); D.cached = ok; if (ok && !restoreLimit) { d.maxGames = parseInt($('maxGames').value) || 5000; await idbPut('data', d); } return ok;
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
  T.cfg = Object.assign({}, cfg, { arch: GM.ARCH }); T.model = GM.buildModel(cfg); T.trainer = mkTrainer(); T.step = 0; T.samples = 0; T.hist = []; T.valHist = []; T.ema = null; T.snap = null; T.durable = false;
  log('新建模型 C=' + cfg.C + ' N=' + cfg.N + '，参数 ' + (GM.paramCount(T.model) / 1e3).toFixed(0) + 'k');
}
function gradKind(cfg = T.cfg) {
  const mode = $('grad').value, b = tf.getBackend();
  if (mode === 'splitk' && splitkQualified(cfg, batchSize(), memPlan(cfg))) return 'splitk';
  if (mode === 'cpu' && b !== 'cpu' || mode === 'tiled' && b !== 'webgpu' || mode === 'splitk' || !mode || mode === 'auto') return b === 'cpu' ? 'cpu' : cfg && cfg.C * cfg.N > 192 ? 'packed' : b === 'webgpu' ? 'builtin' : 'custom';
  return mode;
}
function batchSize() { return Math.max(1, Math.min(256, parseInt($('bs').value) || 64)); }
function canSplitk(cfg, bs) {
  return !!cfg && cfg.C === 48 && cfg.N === 4 && bs <= 64 &&
    tf.getBackend() === 'webgpu' && GIOWebGPUSpeed.available(tf);
}
let qualification = null;
const qualificationKey = (bs, plan) => [bs, plan.micro, plan.crop, !!plan.turbo].join('/');
function splitkQualified(cfg, bs, plan) {
  return canSplitk(cfg, bs) && qualification && qualification.device === tf.backend().device &&
    qualification.key === qualificationKey(bs, plan);
}
// Explicit fast mode remains available for small/tiny, but never bypasses the
// conservative medium/large cap. Logical batch and model dimensions stay unchanged.
const PLANS = {
  turbo: { name: '极速（裁剪尺寸，每 10 步同步一次）', crop: true, micro: 0, valBs: 64, cap: 768, hard: 1152, turbo: true },
  fast: { name: '快速（裁剪尺寸，逐步等待）', crop: true, micro: 0, valBs: 16, cap: 512, hard: 1024 },
  fixed16: { name: '兼容旧设置（最多8个一份）', crop: false, micro: 8, valBs: 8, cap: 384, hard: 768 },
  fixed8: { name: '固定 26×26 / 8', crop: false, micro: 8, valBs: 8, cap: 384, hard: 768 },
  fixed4: { name: '安全 26×26 / 4', crop: false, micro: 4, valBs: 4, cap: 320, hard: 640 },
  fixed2: { name: '极省 26×26 / 2', crop: false, micro: 2, valBs: 2, cap: 256, hard: 512 },
  fixed1: { name: '保底 26×26 / 1', crop: false, micro: 1, valBs: 1, cap: 256, hard: 512 }
};
function memPlan(cfg) {
  const m = $('memMode').value || 'auto', big = cfg && cfg.C * cfg.N > 192, large = cfg && cfg.C >= 96;
  let p = PLANS[m] || (big ? PLANS[large ? 'fixed2' : 'fixed4'] : PLANS.turbo);
  if (big && (!p.micro || p.micro > (large ? 4 : 8))) p = PLANS[large ? 'fixed2' : 'fixed4'];
  if (tf.getBackend() === 'cpu' && !p.micro) p = PLANS.fixed4;
  return p;
}
function microFor(cfg) { return memPlan(cfg).micro; }
function mkTrainer() { return GM.makeTrainer(T.model, { grad: gradKind(), micro: microFor(T.cfg) }); }
async function ensureTrainer() {
  if (T.trainer && T.trainer.name === gradKind() && (T.trainer.micro || 0) === microFor(T.cfg)) return;
  let state = null; if (T.trainer) { if (T.trainer.opt) state = await T.trainer.opt.exportState(); T.trainer.dispose(); }
  T.trainer = mkTrainer(); if (state) T.trainer.opt.importState(state);
  log('卷积梯度实现：' + T.trainer.name + (state ? '（Adam 动量保留）' : ''));
}
function currentCfg() { const k = $('preset').value; return Object.assign({ name: k }, GM.PRESETS[k]); }
const VAL_N = 2048;
function ensureValSet() {
  const vb = memPlan(T.cfg).valBs; if (D.valSet && D.valBs === vb) return D.valSet; if (!D.val.length) { log('没有验证局，验证指标不可用'); return null; }
  D.valSet = GM.makeValSet(D.val, Math.ceil(VAL_N / vb), vb, 777, true); D.valBs = vb; log('验证集：' + Math.ceil(VAL_N / vb) * vb + ' 样本（v10 起从 512 加到 2048，成绩更稳；和以前的数字不是同一套题），按需逐批生成'); return D.valSet;
}
function lrAt(step, base, total) { const w = 100; if (step < w) return base * (step + 1) / w; const p = Math.min(1, (step - w) / Math.max(1, total - w)); return base * (0.1 + 0.9 * 0.5 * (1 + Math.cos(Math.PI * p))); }

// ---------- UI 刷新 / 图表 ----------
function refreshStats(extra) {
  $('sStep').textContent = T.step; $('sEpoch').textContent = (D.trainMoves ? T.samples / D.trainMoves : 0).toFixed(2);
  if (T.spsEma) $('sSps').textContent = Math.round(T.spsEma); if (T.ema != null) $('sLoss').textContent = fmt(T.ema);
  const v = T.valHist[T.valHist.length - 1]; if (v) { $('sTop1').textContent = (v.top1 * 100).toFixed(1) + '%'; $('sTop5').textContent = (v.top5 * 100).toFixed(1) + '%'; $('sVal').textContent = (v.vAcc * 100).toFixed(1) + '%'; }
  try { const m = tf.memory(); $('sMem').textContent = ((m.numBytesAllocatedInGPU ?? m.numBytes) / 1048576).toFixed(0); } catch (e) {}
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
    if ((!T.running && !T.finishing) || restarting) return;
    if (document.hidden) { hiddenSince = hiddenSince || performance.now(); return; }
    if (hiddenSince) { hiddenSince = 0; touch(); return; }       // 刚回到前台，重新计时
    const idle = performance.now() - (T.lastProgress || performance.now());
    if (idle > STALL_MS) autoRestart('训练卡住了（' + Math.round(idle / 1000) + ' 秒没有进展）');
  }, 5000);
}
function stopWatchdog() { if (wdTimer) { clearInterval(wdTimer); wdTimer = null; } }
async function autoRestart(reason) {
  if (restarting) return; restarting = true; T.running = false; stopWatchdog(); stopWake(); refreshButtons();
  log('⚠ ' + reason + ' | ' + gpuState()); heartbeat('恢复：' + reason);
  const a = autoGet() || {}; a.why = reason + ' | ' + gpuState(); a.failedBackend = tf.getBackend(); a.failedVersion = VERSION; a.on = T.durable && D.cached && !T.stopRequested ? 1 : 0; autoSet(a);
  // Checkpoints are committed before the first update and periodically thereafter.
  // Never read from a failed device or overwrite a known-good checkpoint here.
  if (!a.data) log('数据未缓存，请在刷新后重新选择文件，再从存档继续。');
  log('⟳ 正在刷新恢复（保留最近已提交的存档）'); setTimeout(() => location.reload(), 500);
}
async function autoResumeIfNeeded() {
  const a = autoGet(); if (!a || !a.on) return;
  let c = null; try { c = await idbGet('ckpt'); } catch (e) {}
  if (!c) { log('上次训练没有正常结束，但本机没有存档，没法续跑。'); autoOff(); return; }
  a.tries = (c.step > (a.lastStep == null ? -1 : a.lastStep)) ? 1 : (a.tries || 0) + 1; a.lastStep = c.step; a.restarts = (a.restarts || 0) + 1;
  if (a.tries > 4 || (a.restarts || 0) > 8) { log('✖ 自动恢复次数已达上限，保留存档。请手动选择更省的显存模式或 WebGL 后端再继续。'); a.on = 0; autoSet(a); return; }
  autoSet(a);
  if (a.why) log('上次中断原因：' + a.why); a.why = ''; autoSet(a);
  log('⟳ 检测到上次训练中断（第 ' + a.restarts + ' 次自动续跑），正在从第 ' + c.step + ' 步恢复 …');
  let d = null; try { d = await idbGet('data'); } catch (e) {}
  if (!d) { log('本机没有缓存数据：请重新选数据文件，再点“从存档恢复”。'); autoOff(); return; }
  $('maxGames').value = d.maxGames || 5000;
  const ok = await loadData(new File([d.buf], d.name)); if (!ok) { autoOff(); return; } D.cached = true;
  applySettings(a.settings || c.settings); if (a.safeMode) $('memMode').value = a.safeMode; if (a.forceAutoGrad) $('grad').value = 'auto'; await onResume(true);
}

async function trainLoop() {
  if (T.running || T.finishing || restarting) return;
  T.running = true; T.stopRequested = false; T.gpuLost = false; T.t0 = performance.now(); T.trims = 0; dbg.length = 0; T.snap = null; refreshButtons();
  const bs = batchSize(), base = parseFloat($('lr').value) || 1e-3;
  $('bs').value = bs; T.total = parseInt($('total').value) || 30000;
  const valEvery = Math.max(10, parseInt($('valEvery').value) || 500);
  let plan = memPlan(T.cfg);
  const barrier = (phase, end, total) => gpuBarrier(plan, phase, end, total);
  let lastCk = T.step, tPrev = performance.now(), sPrev = T.step, failed = false; T.tWin = performance.now(); T.tWinStep = T.step; T.tSample = 0;
  try {
    // A previous listener must not restart the page on a scoped qualification
    // error. Install the live training listener after selecting the trainer.
    devGen++;
    heartbeatStart(); heartbeat('初始化 ' + plan.name); startWatchdog(); await startWake();
    if ($('grad').value === 'splitk') await qualifySplitk(T.cfg, bs, plan);
    await ensureTrainer();
    const accelerated = T.trainer.name === 'splitk';
    if (accelerated) plan = GIOTrainerBench.speedPlan(plan, T.trainer.name);
    const shapePlan = accelerated ? { ...plan, cap: Math.min(304, plan.cap) } : plan;
    const shapeEpochs = new Map();
    if (tf.getBackend() === 'webgpu') { const b = installBudget(); b.hard = plan.hard * GIOGpuBudget.MiB; b.peakUsed = gpuUsed(); b.peakAllocated = gpuAlloc(); b.denied = 0; }
    watchDevice();
    const S = new GM.Sampler(D.train, { pSample: parseFloat($('psample').value) || 0.3, poolSize: 64, imitateAll: $('imitAll').checked, seed: Date.now() & 0xffff, crop: plan.crop });
    const valSet = ensureValSet();
    log('开始训练：' + T.cfg.name + '，逻辑批 ' + bs + '，实际分批 ' + Math.min(bs, plan.micro || bs) + '，梯度 ' + T.trainer.name + '，显存模式 ' + plan.name + '，GPU 缓冲上限 ' + plan.hard + ' MiB');
    await gpuBarrier(shapePlan, 'startup', 0, 0);
    if (accelerated) { const b = installBudget(); b.peakUsed = gpuUsed(); b.peakAllocated = gpuAlloc(); }
    await takeSnap();
    // First save must be durable before enabling automatic recovery. It includes Adam.
    const saved = await saveCkpt(true, true); T.durable = saved || T.durable;
    const prev = autoGet() || {}; autoSet(Object.assign(prev, { on: T.durable && D.cached && !T.stopRequested ? 1 : 0, v9: 1, settings: getSettings(), data: !!D.cached, failedBackend: null, failedVersion: null, safeMode: null, forceAutoGrad: false }));
    if (!saved) log('⚠ 初始存档写入失败，本次不会自动续训；请先导出权重或检查浏览器存储。');
    while (T.running && T.step < T.total) {
      while (document.hidden && T.running) { touch(); await sleep(500); }
      if (!T.running) break;
      const tS0 = performance.now(); const raw = S.nextBatch(bs); T.tSample = (T.tSample || 0) + performance.now() - tS0; T.lastShape = [Math.min(bs, plan.micro || bs), ...raw.crop, GIO.NC].join('×');
      // A newly encountered shape may need a full set of buffers while the
      // inactive shape's pool is still resident. Leave room before dispatch.
      if (accelerated && shapeEpochs.get(T.lastShape) !== T.trims) {
        const pixels = Math.min(bs, plan.micro || bs) * raw.crop[0] * raw.crop[1];
        // A full 64 x 26 x 26 step allocated 381 MiB in the WebGPU test.
        // Reserve 400 MiB at that shape and scale the spatial portion.
        const reserve = Math.ceil(32 + 368 * pixels / (64 * GIO.NT));
        const cap = Math.min(plan.cap, plan.hard - reserve);
        if (gpuAlloc() > cap * GIOGpuBudget.MiB) await gpuBarrier({ ...plan, cap }, 'shape', bs, bs);
      }
      const beforeStepTrims = T.trims;
      let r, p = null, g, v;
      if (plan.turbo) {
        // 极速：连续提交，不逐步等 GPU；每 10 步读一次损失并做一次 GPU 栅栏（显存护栏仍在每次分配前生效）
        let sync = T.step < 10 || (T.step + 1) % 10 === 0 || T.step + 1 === T.total;
        const tt = GM.toTensors(raw);
        try { r = T.trainer.step(tt, lrAt(T.step, base, T.total), 1); } finally { tf.dispose(Object.values(tt)); }
        if (accelerated && gpuAlloc() >= plan.cap * GIOGpuBudget.MiB) sync = true;
        try { if (sync) [p, v, g] = await GM.readStep(r, tf.getBackend() === 'webgpu'); } finally { tf.dispose(r); r = null; }
        if (sync) { if (![p,g,v].every(Number.isFinite)) throw Error('NaN/Inf: 取消本步，保留最近有效存档'); await barrier('update', bs, bs); }
      } else {
        try {
          r = await T.trainer.stepBounded(raw, lrAt(T.step, base, T.total), 1, { barrier, before: (start, end, total) => { if (restarting || T.gpuLost) throw Error('GPU restart pending'); if (T.step < 10 || start === 0) heartbeat('开始分批 ' + start + '-' + end + '/' + total); } });
          [p, v, g] = await GM.readStep(r, accelerated);
          if (![p,g,v].every(Number.isFinite)) throw Error('NaN/Inf: 取消本步，保留最近有效存档');
        } finally { if (r) tf.dispose(r); }
      }
      if (restarting || T.gpuLost) return;
      if (accelerated && beforeStepTrims === T.trims) shapeEpochs.set(T.lastShape, T.trims);
      T.step++; T.samples += bs; touch(); if (p != null) T.ema = T.ema == null ? p : T.ema * 0.95 + p * 0.05;
      if (T.step <= 10 || T.step % 10 === 0 || T.step === T.total) { T.hist.push({ s: T.step, l: T.ema }); if (T.hist.length > 3000) T.hist.shift(); const now = performance.now(); const sps = (T.step - sPrev) * bs / Math.max(0.001, (now - tPrev) / 1000); T.spsEma = T.spsEma ? T.spsEma * 0.7 + sps * 0.3 : sps; tPrev = now; sPrev = T.step; refreshStats(); heartbeat('步已完成'); if (T.step % 50 === 0 || T.step <= 10) drawChart(); }
      if (T.step <= 5 || T.step % 100 === 0) log('第 ' + T.step + ' 步 | loss ' + fmt(p) + ' | ' + gpuState());
      if (T.step % 100 === 0) { const now = performance.now(), n = T.step - (T.tWinStep || 0); if (T.tWin && n > 0) log('耗时拆解（最近 ' + n + ' 步）：每步共 ' + ((now - T.tWin) / n).toFixed(0) + ' ms，其中 CPU 准备数据 ' + (T.tSample / n).toFixed(0) + ' ms，其余（GPU 计算/等待/存档/验证）' + ((now - T.tWin - T.tSample) / n).toFixed(0) + ' ms'); T.tWin = now; T.tWinStep = T.step; T.tSample = 0; }
      if (T.step === 1 || T.step === 5 || T.step === 10 || T.step - lastCk >= SNAP_EVERY || T.step === T.total) { heartbeat('存档开始'); await takeSnap(); if (await saveCkpt(true, true)) { lastCk = T.step; T.durable = true; } touch(); heartbeat('存档结束'); }
      if (T.running && T.step % valEvery === 0 && valSet) {
        if (accelerated && gpuAlloc() > shapePlan.cap * GIOGpuBudget.MiB) await gpuBarrier(shapePlan, 'pre-validation', 0, 0);
        heartbeat('验证开始'); const ev = await GM.evaluate(T.model, valSet, barrier, () => T.stopRequested); if (!ev) break; T.valHist.push({ s: T.step, top1: ev.top1, top5: ev.top5, vAcc: ev.vAcc });
        log('第 ' + T.step + ' 步 验证 top1 ' + (ev.top1 * 100).toFixed(1) + '% top5 ' + (ev.top5 * 100).toFixed(1) + '% 价值 ' + (ev.vAcc * 100).toFixed(1) + '%'); refreshStats(); drawChart(); touch(); heartbeat('验证结束');
      }
      await yieldNow();
    }
  } catch (e) {
    failed = true; log('✖ 训练出错：' + (e.message || e)); console.error(e);
    if (!restarting) await autoRestart((e.message || String(e))); return;
  } finally {
    if (!restarting) {
      T.running = false; T.finishing = true; refreshButtons(); stopWake(); autoOff(); touch();
      try { if (!failed) { await takeSnap(); await saveCkpt(true, true); } } catch(e) { log('最后一次存档失败，保留上一次存档：' + (e.message || e)); }
      stopWatchdog(); if (restarting) return; heartbeatEnd(); T.finishing = false; drawChart(); refreshStats(); log(T.step >= T.total ? '训练完成' : '已停止（第 ' + T.step + ' 步）'); refreshButtons();
    }
  }
}
function gpuUsed() { try { return tf.backend().bufferManager.numBytesUsed; } catch(e) { return 0; } }
function gpuAlloc() { try { return tf.backend().bufferManager.numBytesAllocated; } catch(e) { return 0; } }
function onTrain() { if (T.running || T.finishing || T.busy || restarting) return; try { if (!T.model || T.cfg.name !== $('preset').value || T.fresh !== false || T.step >= (parseInt($('total').value) || 30000)) { newModel(currentCfg()); } T.fresh = false; autoSet({on:0,tries:0,restarts:0}); trainLoop(); } catch(e) { log('启动训练失败（保留旧存档）：'+(e.message||e)); refreshButtons(); } }

const BENCH_STALL_MS = 25000;
function benchWorker(options, checked) {
  return new Promise((resolve, reject) => {
    let worker;
    try { worker = new Worker('bench-worker.js?v=' + VERSION.slice(1)); }
    catch (e) { resolve({ unsupported: String(e.message || e) }); return; }
    let timer, phase = '启动 Worker', started = false;
    const finish = (error, data) => {
      clearTimeout(timer);
      worker.terminate();
      if (error) reject(error); else resolve(data);
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const reason = phase + ' 超过 ' + BENCH_STALL_MS / 1000 + ' 秒';
        if (!started && options.kind === 'builtin') finish(null, { unsupported: reason });
        else finish(Error(reason));
      }, BENCH_STALL_MS);
    };
    worker.onmessage = ({ data }) => {
      if (data.type === 'progress') { started = true; phase = data.phase; arm(); }
      else if (data.type === 'checked') checked(data.check, data.diff);
      else if (data.type === 'done') finish(null, data);
      else if (data.type === 'unsupported') finish(null, { unsupported: data.reason });
      else if (data.type === 'error') finish(Error(data.reason));
    };
    worker.onerror = e => {
      e.preventDefault();
      const reason = e.message || 'Worker 加载或运行失败';
      if (started) finish(Error(reason)); else finish(null, { unsupported: reason });
    };
    worker.onmessageerror = () => finish(Error('Worker 消息无法解码'));
    arm();
    try { worker.postMessage({ ...options, submitBatch: tf.env().get('WEBGPU_DEFERRED_SUBMIT_BATCH_SIZE') }); }
    catch (e) { finish(e); }
  });
}
async function benchDeadline(run) {
  let timer, done = false, rejectDeadline;
  const deadline = new Promise((_, reject) => { rejectDeadline = reject; });
  const fail = (reason) => {
    const e = Error(reason); e.deviceUncertain = true; done = true; rejectDeadline(e);
  };
  const dev = tf.getBackend() === 'webgpu' ? tf.backend().device : null;
  if (dev) dev.lost.then(info => { if (!done) fail('GPU 设备丢失：' + (info.message || info.reason)); });
  const job = run({
    cancelled: () => done,
    progress(phase) {
      if (T.running) touch();
      clearTimeout(timer);
      timer = setTimeout(() => fail(phase + ' 超过 ' + BENCH_STALL_MS / 1000 + ' 秒'), BENCH_STALL_MS);
    }
  });
  try { return await Promise.race([job, deadline]); }
  finally { done = true; clearTimeout(timer); }
}
function benchOnPage(options, checked) {
  return benchDeadline(hooks => GIOTrainerBench.run(tf, GM, GIOGpuBudget, options, { ...hooks, checked }));
}
function checkBatch(bs, plan) {
  return new GM.Sampler(D.train, { seed: 17, poolSize: 16, crop: plan.crop, imitateAll: true }).nextBatch(Math.min(4, bs));
}
async function qualifySplitk(cfg, bs, plan) {
  if (splitkQualified(cfg, bs, plan)) return;
  const fallback = reason => { log('splitk 跳过，使用自动安全路径：' + reason); $('grad').value = 'auto'; };
  if (!canSplitk(cfg, bs)) { fallback('需要 WebGPU、small 与批大小 ≤64'); return; }
  try {
    const opts = { cfg, plan, checkRaw: checkBatch(bs, plan) };
    const { check } = await benchOnPage({ ...opts, kind: 'builtin' });
    const { diff } = await benchOnPage({ ...opts, kind: 'splitk', reference: check });
    const report = GIOTrainerBench.checkDiff(diff);
    qualification = { device: tf.backend().device, key: qualificationKey(bs, plan) };
    log('训练设备 FP32 自检通过 · ' + report);
  } catch (e) {
    fallback(e.message || e);
    if (e.deviceUncertain) throw e;  // let the existing checkpoint recovery refresh a stalled device
  }
}
async function onBench() {
  if (T.busy || T.running || T.finishing || restarting || !D.train.length) return;
  setBusy(true);
  try {
    const cfg = currentCfg(), plan = memPlan(cfg), bs = batchSize(), b = tf.getBackend();
    const testNew = canSplitk(cfg, bs);
    const modes = b === 'cpu' ? ['cpu'] : testNew ? ['builtin', 'splitk'] : ['builtin', 'packed', 'custom'];
    const s = new GM.Sampler(D.train, { seed: 7, poolSize: 16, crop: plan.crop });
    const start = performance.now(), timedRaw = s.nextBatch(bs), sampleMs = performance.now() - start;
    const checkRaw = b === 'cpu' ? null : checkBatch(bs, plan);
    const rows = [];
    let reference = null, useWorker = b === 'webgpu' && typeof Worker !== 'undefined';
    if (useWorker) {
      // Keep the current model, release the idle page's free pool before
      // opening a second device. Only one benchmark device exists at a time.
      await benchDeadline(async ({ progress, cancelled }) => {
        progress('清理页面空闲 GPU 缓冲');
        await GIOGpuBudget.drain(tf.backend(), 0, cancelled);
      });
    }
    log('测速：同样初始权重、同一批 ' + bs + '×' + timedRaw.crop.join('×') + '，2 步预热、4 步逐步计时。');
    log('本次采样 ' + sampleMs.toFixed(1) + ' ms，计时含张量上传、训练和等待，采样与存档另计。');
    if (checkRaw) log('数值自检使用独立的 ' + checkRaw.B + ' 样本批，全参数与 Adam m/v 门槛 ' + GIOTrainerBench.TOLERANCE);
    for (const kind of modes) {
      if (kind !== 'builtin' && checkRaw && !reference) { log(kind + ' 跳过：builtin 没有返回可用的自检基准'); continue; }
      const options = { cfg, plan, kind, timedRaw, checkRaw, reference: kind === 'builtin' ? null : reference };
      const checked = (check, diff) => {
        if (kind === 'builtin') reference = check;
        if (diff) log(kind + ' 自检通过 · ' + GIOTrainerBench.checkDiff(diff));
      };
      try {
        log('开始测速 ' + kind);
        let result = useWorker ? await benchWorker(options, checked) : null;
        if (result && result.unsupported) {
          log('测速 Worker 不可用（' + result.unsupported + '），在当前设备执行，等待有超时保护。');
          useWorker = false;
          result = null;
        }
        if (!result) result = await benchOnPage(options, checked);
        if (kind === 'splitk' && !useWorker) qualification = { device: tf.backend().device, key: qualificationKey(bs, plan) };
        const { ms, sps, peakUsed, peakAllocated } = result.stats;
        rows.push({ kind, sps });
        log(kind + ' · ' + ms.toFixed(2) + ' ms/步 · ' + sps.toFixed(1) + ' 样本/秒' +
          (peakAllocated == null ? '' : ' · TF.js 峰值在用 ' + mb(peakUsed) + ' / 已分配 ' + mb(peakAllocated)));
      } catch (e) {
        log(kind + ' 跳过：' + (e.message || e));
        if (e.deviceUncertain) { log('当前 WebGPU 设备未响应，跳过其余依赖该设备的路径。'); break; }
      }
    }
    if (!rows.length) { if (testNew) $('grad').value = 'builtin'; log('测速结束：没有通过的路径'); return; }
    const best = rows.reduce((a, b) => b.sps > a.sps ? b : a);
    $('grad').value = best.kind; $('sSps').textContent = Math.round(best.sps);
    log('测速完成，已选择 ' + best.kind);
  } catch (e) { log('✖ 测速出错：' + (e.message || e)); }
  finally { setBusy(false); }
}

// ---------- 对局测试 ----------
async function onPlay() {
  setBusy(true); $('playOut').textContent = '对局中…（每局最多 1000 tick）';
  try {
    const pool = D.val.length ? D.val : D.train, n = parseInt($('pgames').value) || 8, temp = parseFloat($('ptemp').value);
    const t0 = performance.now(), r = await GM.playVsRandom(T.model, pool, n, { temp: isNaN(temp) ? 0.7 : temp, seed: (Date.now() & 0xffff), maxTick: parseInt($('ptick').value) || 1000, batchSize: memPlan(T.cfg).valBs, barrier: (phase,end,total) => gpuBarrier(memPlan(T.cfg),phase,end,total) });
    const msg = '模型 vs 随机：胜 ' + r.win + ' / 负 ' + r.lose + ' / 超时领先 ' + r.timeoutAhead + ' / 超时落后 ' + r.timeoutBehind + '（共 ' + r.n + ' 局，平均 ' + r.ticks + ' tick，' + ((performance.now() - t0) / 1000).toFixed(0) + ' 秒）';
    $('playOut').textContent = msg; log(msg);
  } catch (e) { $('playOut').textContent = '对局出错：' + (e.message || e); log('✖ 对局出错：' + (e && e.message || e)); console.error(e); }
  setBusy(false);
}

// ---------- 存档 / 导出 ----------
function archNote(cfg) { if (!cfg || cfg.arch !== GM.ARCH) log('提示：这是旧版（v1）权重。新版模型会把地图外的格子清零，旧权重能载入，但效果会和原来略有不同，建议用新版重新训练。'); }
function idb() { return new Promise((res, rej) => { const q = indexedDB.open('gio-train', 1); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
async function idbOp(mode, action) {
  const db = await idb();
  try { return await new Promise((res, rej) => { const tx = db.transaction('kv', mode), req = action(tx.objectStore('kv')); tx.oncomplete = () => res(req.result); tx.onabort = tx.onerror = () => rej(tx.error || req.error || Error('IndexedDB transaction failed')); }); } finally { db.close(); }
}
function idbGet(k) { return idbOp('readonly', s => s.get(k)); }
function idbPut(k,v) { return idbOp('readwrite', s => s.put(v,k)); }
function idbDel(k) { return idbOp('readwrite', s => s.delete(k)); }
async function saveCkpt(quiet, useCached) {
  if (!T.model && !T.snap) return false;
  try {
    let snap = null;
    if (T.model && !useCached) { try { snap = await takeSnap(); } catch (e) { if (T.snap) log('（这次没能从 GPU 读权重，改存上一个内存快照：第 ' + T.snap.step + ' 步）'); else throw e; } }
    snap = snap || T.snap;
    await idbPut('ckpt', { json: GM.snapToJson(snap, snap.cfg, { step: snap.step, samples: snap.samples }), adam: snap.adam, step: snap.step, samples: snap.samples, cfg: snap.cfg, hist: snap.hist, valHist: snap.valHist, settings: getSettings(), at: Date.now() }); T.hasCkpt = true;
    $('ckInfo').textContent = '本机存档：第 ' + snap.step + ' 步（' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '）'; if (!quiet) log('已存到本机浏览器（第 ' + snap.step + ' 步）'); refreshButtons(); return true; }
  catch (e) { $('ckInfo').textContent = '本机存档不可用：' + (e.message || e); log('存档失败：' + (e.message || e)); refreshButtons(); return false; }
}
async function probeCkpt() {
  try { const c = await idbGet('ckpt'); T.hasCkpt = !!c; $('ckInfo').textContent = c ? '本机存档：第 ' + c.step + ' 步（' + new Date(c.at).toLocaleString('zh-CN', { hour12: false }) + '）' : '本机存档：没有'; }
  catch (e) { T.hasCkpt = false; $('ckInfo').textContent = '本机存档不可用（可能是隐私模式）：请用“导出权重”备份'; }
  refreshButtons();
}
async function onResume(automatic = false) {
  if (T.running || T.finishing || T.busy || restarting) return;
  try { const c = await idbGet('ckpt'); if (!c) return; newModel(c.cfg); GM.importWeights(T.model, c.json); T.durable = true; archNote(c.cfg); let adamOk = false;
    if (c.adam && T.trainer.opt && T.trainer.opt.importState) { try { T.trainer.opt.importState(c.adam); adamOk = true; } catch (e) { log('Adam 动量没能恢复：' + (e.message || e)); } }
    T.step = c.step; T.samples = c.samples || 0; T.hist = c.hist || []; T.valHist = c.valHist || []; T.fresh = false;
    if (T.hist.length) T.ema = T.hist[T.hist.length - 1].l; $('preset').value = c.cfg.name in GM.PRESETS ? c.cfg.name : $('preset').value; log('已从存档恢复到第 ' + T.step + ' 步' + (adamOk ? '（含 Adam 动量）' : '（旧存档没有 Adam 动量）')); drawChart(); refreshStats(); refreshButtons(); if (automatic !== true) autoSet({on:0,tries:0,restarts:0}); trainLoop(); }
  catch (e) { autoOff(); log('✖ 恢复失败：' + (e.message || e)); }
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
function prepareRecovery() {
  const a = autoGet(), hb = hbLoad(); if (!a || !a.on) return;
  const old = a.v9 !== 1;
  if (old) { a.tries=0; a.restarts=0; a.safeMode='auto'; a.forceAutoGrad=true; }
  else if (a.cleanExit && Date.now() - a.cleanExit < 30 * 60 * 1000 && a.failedVersion !== VERSION) {
    // 用户自己刷新/关闭页面（浏览器发出了 pagehide）：不是崩溃，不降档，按原设置续跑
    a.tries = 0; a.safeMode = null; a.why = (a.why ? a.why + ' | ' : '') + '上次是手动刷新/关闭页面，按原设置继续';
  }
  else if (hb && hb.run === 1 || a.failedVersion === VERSION) {
    const previous = a.settings && a.settings.memMode || 'auto', name = a.settings && a.settings.preset, small = name !== 'medium' && name !== 'large';
    let current = previous === 'auto' ? (name === 'large' ? 'fixed2' : name === 'medium' ? 'fixed4' : 'turbo') : previous; if (name==='large' && ['fast','fixed8','fixed16'].includes(current)) current='fixed2'; if(name==='medium' && current==='fast') current='fixed4';
    const next = (small ? {turbo:'fast',fast:'fixed8',fixed16:'fixed8',fixed8:'fixed4',fixed4:'fixed2',fixed2:'fixed1',fixed1:'fixed1'} : {fast:'fixed4',fixed16:'fixed4',fixed8:'fixed4',fixed4:'fixed2',fixed2:'fixed1',fixed1:'fixed1'})[current] || 'fixed2';
    a.why = (a.why ? a.why + ' | ' : '') + '因为上次异常中断，显存模式自动降为“' + ((PLANS[next] && PLANS[next].name) || next) + '”。如果其实是你自己刷新的，停止后把显存模式改回“自动”再点“从存档继续”';
    a.safeMode = next; a.forceAutoGrad=true;
    if (current === 'fixed1' && localStorage.getItem('gio_backend') !== 'webgl' && a.failedBackend !== 'webgl') { localStorage.setItem('gio_backend','webgl'); a.why = (a.why||'') + ' | 已改用 WebGL（从同一存档恢复）'; }
  }
  delete a.cleanExit; a.v9=1; if(a.safeMode) { a.settings = Object.assign({},a.settings,{memMode:a.safeMode,grad:'auto'}); } autoSet(a);
}
async function main() {
  $('dataFile').addEventListener('change', onDataFile); $('btnCached').onclick = () => loadCachedData(false).catch(e=>log('缓存读取失败：'+e.message));
  $('btnBench').onclick = onBench; $('btnTrain').onclick = onTrain; $('btnStop').onclick = () => { T.stopRequested = true; T.running = false; T.finishing = true; autoOff(); refreshButtons(); log('正在完成当前逻辑批，随后存档停止…'); };
  $('btnResume').onclick = () => onResume(false); $('btnPlay').onclick = onPlay; $('btnExport').onclick = onExport; $('impFile').addEventListener('change', onImport); $('btnSave').onclick = () => saveCkpt(false, false); $('btnClear').onclick = onClear;
  if (typeof window.addEventListener === 'function') window.addEventListener('pagehide', () => { try { if (T.running || T.finishing) { const a = autoGet(); if (a && a.on) { a.cleanExit = Date.now(); autoSet(a); } } } catch (e) {} });
  prepareRecovery();
  const b = await initBackend();
  $('backendMode').value = b; $('backendMode').onchange = () => { autoOff(); localStorage.setItem('gio_backend',$('backendMode').value); localStorage.setItem('gio_load_cached','1'); location.reload(); };
  $('grad').querySelector('[value=cpu]').disabled = b !== 'cpu';
  $('grad').querySelector('[value=splitk]').disabled = b !== 'webgpu';
  if (b === 'webgpu') {
    installBudget();
    const f16 = !!tf.backend().device.features?.has('shader-f16');
    log('shader-f16：适配器 ' + (T.adapter?.shaderF16 ? '支持' : '未报告支持') + '，TF.js 设备 ' + (f16 ? '已启用' : '未启用') + '。v11 分块反传使用 FP32。');
  }
  const be = $('backend'); be.textContent = '后端：' + b + (b === 'webgpu' ? '（GPU）' : b === 'webgl' ? '（GPU，WebGL）' : '（CPU，很慢）'); if (b === 'cpu') be.style.background = 'var(--bad)', be.style.color = '#fff';
  log('后端：' + b + ' | 版本 ' + VERSION); envInfo(); drawChart(); await probeCkpt(); refreshButtons(); checkLastRun();
  window.__gio = { D, T, log, memPlan, gpuBarrier };
  const a = autoGet(); if (a && a.on) await autoResumeIfNeeded(); else if (localStorage.getItem('gio_load_cached') === '1') { localStorage.removeItem('gio_load_cached'); await loadCachedData(true); }
}
main().catch(e => { log('✖ 启动失败：' + (e && e.message || e)); console.error(e); });
})();
