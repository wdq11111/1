/* app.js — 页面逻辑：数据、训练循环、存档/续训、验证、测速、对局 */
(function () {
'use strict';
const VERSION = 'v26.1';
const $ = (id) => document.getElementById(id);
const D = { all: [], train: [], val: [], trainMoves: 0, cached: false };
const T = { dev: null, eng: null, cfg: null, step: 0, samples: 0, hist: [], valHist: [], ema: null, running: false, finishing: false, busy: false, stopRequested: false, spsEma: 0, hasCkpt: false, ckStep: 0 };
const SYNC = 8, CKPT_MS = 30000, STALL_MS = 60000, VAL_BS = 64, VAL_N = 4096, MB = 1048576;     // 验证 4096 个局面：前 2048 个和 v10 起同一套
const SETTING_IDS = ['preset', 'bs', 'lr', 'total', 'valEvery', 'psample', 'loserW', 'vW', 'vRead', 'vBack', 'rlGames', 'rlSteps', 'rlLr', 'rlHuman', 'rlTemp', 'rlTick', 'rlEvalEvery', 'rlEvalGames', 'rlOpp', 'rlBotMoves', 'rlAlgo', 'rlLambda'];
const editedSettings = new Set();
let restarting = false, wakeLock = null, wdTimer = null;

// ---------- 小工具 ----------
function log(s) { const el = $('log'), t = new Date().toLocaleTimeString('zh-CN', { hour12: false }); el.value += '[' + t + '] ' + s + '\n'; el.scrollTop = el.scrollHeight; }
const fmt = (x, d) => (x == null || !isFinite(x)) ? '–' : x.toFixed(d == null ? 3 : d);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const _mc = new MessageChannel(), _mq = []; _mc.port1.onmessage = () => { const f = _mq.shift(); if (f) f(); };
// 让出主线程。平时用 MessageChannel（不会像 setTimeout 那样被限流）；但连续这样让出时 iPad Safari 可能一直轮不到刷新画面和处理点击，
// 所以每过 50 ms 改用一次真正的定时器，保证页面有空隙响应（v26.1）
let _breath = 0;
const yieldNow = () => new Promise(r => { if (performance.now() - _breath > 50) setTimeout(() => { _breath = performance.now(); r(); }, 0); else { _mq.push(r); _mc.port2.postMessage(0); } });
const esc = (s) => String(s).replace(/[<&]/g, c => c === '<' ? '&lt;' : '&amp;');
function setBusy(b) { T.busy = b; refreshButtons(); }
function refreshButtons() {
  const hasData = D.train.length > 0, run = T.running || T.finishing, busy = T.busy || restarting, gpu = !!T.dev;
  $('btnTrain').disabled = !gpu || !hasData || run || busy; $('btnResume').disabled = !gpu || !hasData || run || busy || !T.hasCkpt;
  $('btnStop').disabled = !T.running || busy; $('btnBench').disabled = !gpu || !hasData || run || busy;
  $('btnPlay').disabled = !T.eng || !hasData || run || busy; $('btnPlayBot').disabled = $('btnPlay').disabled; $('btnExport').disabled = !T.eng || run || busy; $('btnSave').disabled = !T.eng || run || busy;
  $('btnRL').disabled = !gpu || !hasData || run || busy || (!T.eng && !T.hasCkpt); $('btnRLRef').disabled = !T.eng || run || busy; $('btnRLStop').disabled = !T.running || busy;
  for (const id of [...SETTING_IDS, 'dataFile', 'maxGames', 'impFile', 'btnClear', 'btnCached', 'btnHF']) $(id).disabled = run || busy;
}
function getSettings() { const o = {}; SETTING_IDS.forEach(k => o[k] = $(k).value); o.ver = VERSION; return o; }
function applySettings(o) {
  if (!o) return;
  if (o.ver === 'v21') { o = Object.assign({}, o); delete o.vBack; }      // v21 的“价值回传进主干”默认是 1；v22 起默认 0（价值不再影响策略主干）
  for (const k of SETTING_IDS) if (o[k] != null && o[k] !== '') { if (k === 'preset' && !(o[k] in GEngine.PRESETS)) continue; $(k).value = o[k]; }
  showModelInfo(); applyValueCfg();      // 续跑时设置在建好引擎之后才恢复，这里同步一下
}
const batchSize = () => Math.max(16, Math.min(256, parseInt($('bs').value) || 64));
const currentCfg = () => { const k = $('preset').value; return Object.assign({ name: k }, GEngine.PRESETS[k]); };
function lrAt(step, base, total) { const w = 100; if (step < w) return base * (step + 1) / w; const p = Math.min(1, (step - w) / Math.max(1, total - w)); return base * (0.1 + 0.9 * 0.5 * (1 + Math.cos(Math.PI * p))); }
function showModelInfo() {
  const cfg = currentCfg(), bs = batchSize(), n = GEngine.paramCount(cfg), mem = GEngine.memEstimate(cfg, Math.max(bs, VAL_BS)) / MB;
  $('modelInfo').innerHTML = '参数 ' + (n / 1e4).toFixed(1) + ' 万 · 卷积 ' + (2 * cfg.N + 2) + ' 层' + (cfg.gp ? ' · 全局池化在第 ' + cfg.gp.map(x => x + 1).join('、') + ' 块后' : '') + ' · 输入 ' + GEngine.inC(cfg) + ' 通道' + (cfg.feat === 2 ? '（规则特征 + 10 个判断）' : cfg.feat ? '（含规则特征）' : '') + ' · GPU 缓冲约 ' + mem.toFixed(0) + ' MB（批 ' + bs + '）' + (mem > 900 ? ' <span class="bad">太大，请减小批大小</span>' : '');
}

// ---------- GPU ----------
async function initGPU() {
  try {
    const r = await GEngine.createDevice(); T.dev = r.device; T.gpuInfo = r.info; T.limits = r.limits; let nErr = 0;
    r.device.lost.then(info => { if (T.dev !== r.device) return; T.gpuLost = true; log('⚠ GPU 设备丢失：' + (info.reason || '?') + (info.message ? '（' + info.message + '）' : ''));
      if (T.running || T.finishing) autoRestart('GPU 设备丢失：' + (info.message || info.reason)); });
    r.device.addEventListener('uncapturederror', ev => { const msg = (ev.error && ev.error.message) || String(ev.error); if (nErr++ < 3) log('⚠ GPU 报错：' + msg); if (T.running) autoRestart('GPU 报错：' + msg); });
    $('backend').textContent = 'WebGPU（GPU）'; return true;
  } catch (e) { $('backend').textContent = '没有 WebGPU'; $('backend').style.background = 'var(--bad)'; $('backend').style.color = '#fff'; log('✖ ' + (e.message || e)); return false; }
}
function envInfo() {
  const rows = [['GPU', T.gpuInfo || '?'], ['设备限制', T.limits ? JSON.stringify(T.limits) : '—'], ['DecompressionStream', typeof DecompressionStream !== 'undefined' ? '有' : '无'],
    ['屏幕常亮 wakeLock', navigator.wakeLock ? '有' : '无'], ['CPU 线程', navigator.hardwareConcurrency || '?'], ['UA', navigator.userAgent]];
  $('env').innerHTML = rows.map(r => '<div><b>' + r[0] + '</b>：' + esc(r[1]) + '</div>').join('');
}
function disposeEngine() { if (T.eng) { T.eng.destroy(); T.eng = null; } }
// 价值头设置 → 引擎。vRead：价值头读主干特征的强度（0 = 只读兵力/地盘/回合等全局量）；vBack：价值梯度回传进主干的比例；vW：价值损失权重
function valueCfg() { const g = (id, d) => { const x = parseFloat($(id).value); return isFinite(x) && x >= 0 ? x : d; }; return { vw: g('vW', 1), vb: g('vBack', 0), vp: g('vRead', 0) }; }
function applyValueCfg() { if (!T.eng) return; const c = valueCfg(); T.eng.setValueCfg(c.vw, c.vb, c.vp); }
async function makeEngine(cfg, bs) {
  disposeEngine();
  const cap = Math.max(bs, VAL_BS), mem = GEngine.memEstimate(cfg, cap);
  if (mem > 1100 * MB) throw Error('这个模型在批 ' + bs + ' 时需要约 ' + (mem / MB).toFixed(0) + ' MB GPU 缓冲，太大了，请减小批大小');
  const t0 = performance.now();
  T.eng = await GEngine.Engine.create(T.dev, cfg, cap); T.cfg = GD.cleanCfg(cfg); applyValueCfg();
  log('建好模型 ' + cfg.name + '：参数 ' + T.eng.n + '，GPU 缓冲 ' + (T.eng.bytes / MB).toFixed(0) + ' MB，用时 ' + ((performance.now() - t0) / 1000).toFixed(1) + ' 秒');
}
async function newModel(cfg) {
  await makeEngine(cfg, batchSize()); T.rlMode = false; await rlReset(true);
  T.step = 0; T.samples = 0; T.hist = []; T.valHist = []; T.ema = null; T.nEma = 0; refreshStats(); drawChart();     // nEma = 0：新训练头几个读数直接取均值，曲线不从 0 爬起
}
async function ensureCapacity(bs) {          // 批大小比引擎容量大：带着权重和 Adam 重建
  if (T.eng && T.eng.Bcap >= bs) return;
  const snap = await T.eng.snapshot(), cfg = T.cfg;
  await makeEngine(cfg, bs); T.eng.setWeights(snap.w.map(w => w.data)); T.eng.setAdam(snap.adam); T.eng.setEma(snap.ema);
}

// ---------- 数据 ----------
async function loadGames(file, maxGames) {
  let stream = file.stream();
  if (/\.gz$/i.test(file.name)) { if (typeof DecompressionStream === 'undefined') throw Error('这个浏览器不支持 DecompressionStream，请用解压后的 .jsonl'); stream = stream.pipeThrough(new DecompressionStream('gzip')); }
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader(); let buf = '', recs = [], lastUi = 0;
  outer: while (true) {
    const r = await reader.read(); if (r.done) break;
    const parts = (buf + r.value).split('\n'); buf = parts.pop();
    for (const l of parts) { if (!l) continue; recs.push(GIO.prepare(JSON.parse(l))); if (recs.length >= maxGames) { try { reader.cancel(); } catch (e) {} break outer; } }
    if (performance.now() - lastUi > 300) { $('dataInfo').textContent = '载入中… ' + recs.length + ' 局'; lastUi = performance.now(); await sleep(0); }
  }
  if (buf && recs.length < maxGames) { try { recs.push(GIO.prepare(JSON.parse(buf))); } catch (e) {} }
  return recs;
}
// 已载入的对局 → 划分训练/验证（按整局的 id 哈希，合并公开数据后原来的对局仍在原来那一边）
function setData(recs, t0) {
  D.all = recs; const sp = GD.splitByGame(recs, 0.05); D.train = sp.train; D.val = sp.val;
  D.trainMoves = D.train.reduce((s, r) => s + r.nmoves, 0); let mv = 0, minStar = 1e9, nHF = 0;
  for (const r of recs) { mv += r.nmoves; minStar = Math.min(minStar, r.stars[0], r.stars[1]); if (r.hf) nHF++; }
  $('dataInfo').innerHTML = '<span class="ok">已载入 ' + recs.length + ' 局</span>' + (nHF ? '（其中公开高手数据 ' + nHF + ' 局）' : '') + '（训练 ' + D.train.length + ' / 验证 ' + D.val.length + '，按整局划分），共 ' + (mv / 1e6).toFixed(2) + ' 百万步走子，双方星级最低 ' + minStar + (t0 ? '，用时 ' + ((performance.now() - t0) / 1000).toFixed(1) + ' 秒' : '');
  log('数据：' + recs.length + ' 局' + (nHF ? '（公开数据 ' + nHF + '）' : '') + '，训练 ' + D.train.length + '，验证 ' + D.val.length); hfButton();
}
// ---------- v26：公开高手数据（Hugging Face strakammm/generals_io_replays，Apache-2.0）----------
// 双方都 ≥ 55 星、分出胜负的 12209 局，已转成和自己抓的数据同样的格式。下载一次后存在本机，开着的话每次载入数据都会自动合并（按对局 id 去重）
const HF_URL = 'data/hf_games.jsonl.gz?v=1', useHF = () => !!lsGet('gio_hf');
function hfButton() { const b = $('btnHF'); if (b) b.textContent = useHF() ? '公开高手数据：已合并（点这里去掉）' : '合并公开高手数据（1.2 万局）'; }
async function hfRecs() {
  let d = null; try { d = await idbGet('hf'); } catch (e) {}
  if (!d || !d.buf) {
    $('dataInfo').textContent = '下载公开高手数据中…（约 30 MB，只下载一次）';
    const r = await fetch(HF_URL); if (!r.ok) throw Error('下载失败 HTTP ' + r.status);
    d = { buf: await r.arrayBuffer(), at: Date.now() }; try { await idbPut('hf', d); } catch (e) { log('公开数据没能存到本机（下次还要重新下载）：' + (e.message || e)); }
  }
  const recs = await loadGames(new File([d.buf], 'hf_games.jsonl.gz'), 1e9); for (const r of recs) r.hf = 1; return recs;
}
function mergeInto(recs, extra) { const seen = new Set(recs.map(r => r.id)); let add = 0; for (const r of extra) if (!seen.has(r.id)) { seen.add(r.id); recs.push(r); add++; } return add; }
async function loadData(f) {
  setBusy(true); let ok = false;
  try {
    const t0 = performance.now(); let recs = f ? await loadGames(f, parseInt($('maxGames').value) || 20000) : [];
    if (useHF()) { try { const add = mergeInto(recs, await hfRecs()); log('合并公开高手数据：新增 ' + add + ' 局'); } catch (e) { log('⚠ 公开数据没合并上：' + (e.message || e)); } }
    if (!recs.length) throw Error('文件里没有读到对局');
    setData(recs, t0); ok = true;
  } catch (e) { $('dataInfo').innerHTML = '<span class="bad">载入失败：' + esc(e.message || e) + '</span>'; log('载入失败：' + (e.message || e)); }
  setBusy(false); return ok;
}
async function onHF() {
  if (useHF()) {        // 去掉公开数据
    try { localStorage.removeItem('gio_hf'); } catch (e) {}
    if (D.all.length) setData(D.all.filter(r => !r.hf)); hfButton(); log('已去掉公开高手数据'); refreshButtons(); return;
  }
  lsSet('gio_hf', 1); setBusy(true);
  try { const t0 = performance.now(), recs = D.all.slice(), add = mergeInto(recs, await hfRecs()); if (!recs.length) throw Error('没有读到对局'); setData(recs, t0); D.cached = true; log('合并公开高手数据：新增 ' + add + ' 局（以后载入数据会自动合并）'); }
  catch (e) { try { localStorage.removeItem('gio_hf'); } catch (e2) {} $('dataInfo').innerHTML = '<span class="bad">公开数据合并失败：' + esc(e.message || e) + '</span>'; log('公开数据合并失败：' + (e.message || e)); hfButton(); }
  setBusy(false);
}
async function onDataFile(ev) {
  const f = ev.target.files[0]; if (!f) return; const ok = await loadData(f); ev.target.value = '';
  if (!ok) return;
  setBusy(true); D.cached = false;
  try { await idbPut('data', { buf: await f.arrayBuffer(), name: f.name, maxGames: parseInt($('maxGames').value) || 20000, at: Date.now() }); D.cached = true; log('数据已缓存到本机（以后点“载入缓存数据”，出错自动刷新后也不用重新选）'); }
  catch (e) { log('数据没能缓存到本机：' + (e.message || e) + '（出错自动刷新后需要手动重新选文件）'); }
  finally { setBusy(false); }
}
async function loadCachedData(restoreLimit) {
  let d = null; try { d = await idbGet('data'); } catch (e) {}
  if (!d) { if (useHF()) { const ok = await loadData(null); D.cached = ok; return ok; } log('本机没有缓存的训练数据，请先选择文件'); return false; }     // 只用公开数据也能自动续跑
  if (restoreLimit) $('maxGames').value = d.maxGames || 20000;
  const ok = await loadData(new File([d.buf], d.name)); D.cached = ok;
  if (ok && !restoreLimit) { d.maxGames = parseInt($('maxGames').value) || 20000; try { await idbPut('data', d); } catch (e) {} }
  return ok;
}

// ---------- 本机存储 ----------
function idb() { return new Promise((res, rej) => { const q = indexedDB.open('gio-train', 1); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
async function idbOp(mode, action) {
  const db = await idb();
  try { return await new Promise((res, rej) => { const tx = db.transaction('kv', mode), req = action(tx.objectStore('kv')); tx.oncomplete = () => res(req.result); tx.onabort = tx.onerror = () => rej(tx.error || req.error || Error('IndexedDB 出错')); }); } finally { db.close(); }
}
const idbGet = (k) => idbOp('readonly', s => s.get(k)), idbPut = (k, v) => idbOp('readwrite', s => s.put(v, k)), idbDel = (k) => idbOp('readwrite', s => s.delete(k));
const lsGet = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
const autoGet = () => lsGet('gio_auto'), autoSet = (o) => lsSet('gio_auto', o);
function autoOff() { const a = autoGet(); if (a) { a.on = 0; autoSet(a); } }
function setCkInfo(step, at) { $('ckInfo').textContent = '本机存档：第 ' + step + ' 步（' + new Date(at).toLocaleString('zh-CN', { hour12: false }) + '）'; }
// 存档格式和 v14 一样（键 ckpt），v14 的存档可以直接续训
async function checkpoint(quiet) {
  if (!T.eng) return false;
  try {
    const snap = await T.eng.snapshot(), cfg = Object.assign(GD.cleanCfg(T.cfg), { arch: GD.archOf(T.cfg) }), at = Date.now();
    await idbPut('ckpt', { json: GD.snapToJson(snap, T.cfg, { step: T.step, samples: T.samples }), adam: snap.adam, ema: snap.ema, step: T.step, samples: T.samples, cfg,
      hist: T.hist.slice(-3000), valHist: T.valHist.slice(), settings: getSettings(), at, ver: VERSION, mode: T.rlMode ? 'rl' : 'train' });
    T.hasCkpt = true; T.ckStep = T.step; setCkInfo(T.step, at); if (!quiet) log('已存到本机（第 ' + T.step + ' 步）'); refreshButtons(); return true;
  } catch (e) { log('存档失败：' + (e.message || e)); return false; }
}
async function probeCkpt() {
  try { const c = await idbGet('ckpt'); T.hasCkpt = !!c; T.ckStep = c ? c.step : 0; if (c) setCkInfo(c.step, c.at); else $('ckInfo').textContent = '本机存档：没有'; }
  catch (e) { T.hasCkpt = false; $('ckInfo').textContent = '本机存档不可用（可能是隐私模式）：请用“导出权重”备份'; }
  refreshButtons();
}

// ---------- 心跳：页面被系统杀掉后，刷新还能看到最后的状态 ----------
function heartbeat(tag) {
  const o = lsGet('gio_hb') || {}, list = (o.run === 1 && o.list) ? o.list : [];
  list.push(new Date().toLocaleTimeString('zh-CN', { hour12: false }) + ' ' + tag + ' | ' + (T.cfg ? T.cfg.name : '') + ' 第 ' + T.step + ' 步 | GPU 缓冲 ' + (T.eng ? (T.eng.bytes / MB).toFixed(0) : '?') + 'MB | ' + document.visibilityState);
  while (list.length > 8) list.shift(); lsSet('gio_hb', { run: 1, at: Date.now(), list, ver: VERSION });
}
function heartbeatEnd() { const o = lsGet('gio_hb'); if (o) { o.run = 0; lsSet('gio_hb', o); } }
function checkLastRun() { const o = lsGet('gio_hb'); if (o && o.run === 1) log('⚠ 上次训练意外中断（版本 ' + (o.ver || '?') + '），最后的记录：\n  ' + (o.list || []).join('\n  ')); }

// ---------- 看门狗 + 自动刷新续跑 ----------
// Safari 的 WebGPU 偶尔会卡死（读数一直不返回）或丢设备，页面内救不回来：存档已在，刷新拿新 GPU，自动载入缓存数据续跑。
function touch() { T.lastProgress = performance.now(); }
function startWatchdog() {
  stopWatchdog(); touch(); let hiddenSince = 0;
  wdTimer = setInterval(() => {
    if ((!T.running && !T.finishing) || restarting) return;
    if (document.hidden) { hiddenSince = hiddenSince || performance.now(); return; }
    if (hiddenSince) { hiddenSince = 0; touch(); return; }
    const idle = performance.now() - (T.lastProgress || performance.now());
    if (idle > STALL_MS) autoRestart('训练卡住了（' + Math.round(idle / 1000) + ' 秒没有进展）');
  }, 5000);
}
function stopWatchdog() { if (wdTimer) { clearInterval(wdTimer); wdTimer = null; } }
function autoRestart(reason) {
  if (restarting) return; restarting = true; T.running = false; stopWatchdog(); stopWake(); refreshButtons();
  heartbeat('恢复：' + reason);
  const a = autoGet() || {}; a.why = reason; a.on = T.hasCkpt && D.cached && !T.stopRequested ? 1 : 0; autoSet(a);
  log('⚠ ' + reason + ' → ' + (a.on ? '刷新页面后从最近的存档（第 ' + T.ckStep + ' 步）自动接着练' : '刷新页面（没有可用的存档或缓存数据，需要手动继续）'));
  setTimeout(() => location.reload(), 800);
}
async function autoResumeIfNeeded() {
  const a = autoGet(); if (!a || !a.on) return false;
  let c = null; try { c = await idbGet('ckpt'); } catch (e) {}
  if (!c) { log('上次训练没有正常结束，但本机没有存档，没法续跑。'); autoOff(); return false; }
  a.tries = c.step > (a.lastStep == null ? -1 : a.lastStep) ? 1 : (a.tries || 0) + 1; a.lastStep = c.step; a.restarts = (a.restarts || 0) + 1;
  if (a.tries > 3 || a.restarts > 12) { log('✖ 自动恢复次数太多（同一个存档连续失败 ' + a.tries + ' 次），先停下。可以手动点“从存档继续”。'); a.on = 0; autoSet(a); return false; }
  const why = a.why; a.why = ''; autoSet(a);
  log('⟳ 自动续跑（第 ' + a.restarts + ' 次）：从第 ' + c.step + ' 步恢复' + (why ? '。上次中断原因：' + why : ''));
  if (!(await loadCachedData(true))) { autoOff(); return false; }
  applySettings(a.settings || c.settings); await onResume(true, a.mode); return true;
}
async function startWake() { try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { log('屏幕常亮没拿到：' + (e.message || e)); } }
function stopWake() { try { if (wakeLock) { wakeLock.release(); wakeLock = null; } } catch (e) {} }
document.addEventListener('visibilitychange', () => { if (document.hidden && T.running) log('⚠ 页面进了后台，训练会暂停'); else if (T.running) startWake(); });

// ---------- 训练 ----------
// 用哪份权重：最近一次验证里 top-1 更高的那份（平均权重 / 当前权重）
const rawBetter = () => { if (T.rlMode) return true; const v = T.valHist[T.valHist.length - 1]; return !!(v && v.raw1 != null && v.raw1 > v.top1); };
const withBest = (fn) => rawBetter() ? fn() : T.eng.withEma(fn);
function onMetrics(m) {
  if (!m) return;
  if (m.bad > 0) { T.bad = (T.bad || 0) + m.bad; log('⚠ 有 ' + m.bad + ' 步出现 NaN/Inf，GPU 跳过了这些步的更新'); if (T.bad > 16) throw Error('反复出现 NaN/Inf'); }
  // 损失曲线按约 150 步平滑（每批只来自一种地图尺寸，批与批之间损失本来就差得多，平滑太少看起来像大起大落）
  if (m.steps > 0) { T.nEma = (T.nEma || 0) + 1; const a = Math.max(1 - Math.exp(-m.steps / 150), 1 / T.nEma);
    T.ema = T.ema == null ? m.pol : T.ema + a * (m.pol - T.ema); T.lastGn = m.gnorm; T.lastGnV = m.gnV; T.hist.push({ s: T.step, l: T.ema });
    const up = (k, x) => { if (isFinite(x)) T[k] = T[k] == null ? x : T[k] + a * (x - T[k]); }; up('vlEma', m.val); up('actEma', m.act); up('absVEma', m.absV);     // 价值头：训练损失(MSE)、d1 活跃比例、平均 |v|
    if (T.hist.length > 3000) T.hist.shift(); }
}
// 验证两次：平均权重（主要成绩，导出/对局也用它）和当前权重（对照）
async function validate(valSet) {
  heartbeat('验证开始'); touch();
  const cancel = () => { touch(); return T.stopRequested || restarting; }, t0 = performance.now();     // 每批都告诉看门狗还在跑
  const both = await T.eng.evaluateBoth(valSet, cancel); if (!both) return;
  const ev = both.ema, raw = both.raw;
  T.valHist.push({ s: T.step, top1: ev.top1, top5: ev.top5, vAcc: ev.vAcc, raw1: raw.top1, vMse: ev.vMse, bA: ev.base && ev.base.army, bT: ev.base && ev.base.land, rawV: raw.vAcc });
  log('第 ' + T.step + ' 步 验证 top1 ' + (ev.top1 * 100).toFixed(1) + '% top5 ' + (ev.top5 * 100).toFixed(1) + '% 价值 ' + (ev.vAcc * 100).toFixed(1) + '% 策略损失 ' + ev.pol.toFixed(3) + '（平均权重）｜当前权重 top1 ' + (raw.top1 * 100).toFixed(1) + '% 损失 ' + raw.pol.toFixed(3) + '（' + ev.n + ' 个局面，其中赢家走法 ' + ev.nPol + ' 个，' + ((performance.now() - t0) / 1000).toFixed(1) + ' 秒）');
  if (ev.base) log('   价值头：准确率 ' + (ev.vAcc * 100).toFixed(1) + '%（当前权重 ' + (raw.vAcc * 100).toFixed(1) + '%）｜验证 MSE ' + ev.vMse.toFixed(3) + '（训练 ' + fmt(T.vlEma) + '，全猜 0 是 1.000）｜对照：只看谁兵多 ' + (ev.base.army * 100).toFixed(1) + '%，只看谁地多 ' + (ev.base.land * 100).toFixed(1) + '%｜d1 活跃 ' + fmt((T.actEma || 0) * 100, 0) + '%，平均 |v| ' + fmt(T.absVEma, 2));
  refreshStats(); drawChart(); touch(); heartbeat('验证结束');
}
// v26.1：训练数据在后台线程（Web Worker，sampler-worker.js）里取，主线程只录 GPU 命令，训练时页面不卡、取数据和 GPU 也能同时进行。
// Worker 起不来或出错就自动退回主线程取数据（和 v26 一样）。
function makeFeeder(recs, opts, bs) {
  const nc = GIO.ncOf(opts.feat), q = [], waiters = []; let w = null, local = null;
  const fallback = (why) => { if (local) return; log('⚠ 后台取数据没起来（' + why + '），改回主线程取数据，页面可能会卡'); local = new GD.Sampler(recs, opts); try { if (w) w.terminate(); } catch (e) {} w = null;
    while (waiters.length) waiters.shift()(local.nextBatch(bs)); };
  try {
    w = new Worker('sampler-worker.js?v=26.1');
    w.onmessage = (ev) => { const m = ev.data;
      if (m.type === 'batch') { const b = { cap: bs, nc, B: m.B, hh: m.hh, ww: m.ww, denom: m.denom, x: new Float32Array(m.x), sm: new Uint32Array(m.s), worker: true }; if (waiters.length) waiters.shift()(b); else q.push(b); }
      else if (m.type === 'error') fallback(m.msg); };
    w.onerror = (ev) => { ev.preventDefault && ev.preventDefault(); fallback(ev.message || '脚本错误'); };
    w.postMessage({ type: 'init', recs, opts, bs, depth: 3 });
  } catch (e) { fallback(e.message || String(e)); }
  return {
    next() { if (q.length) return q.shift(); if (local) return local.nextBatch(bs); return new Promise(r => waiters.push(r)); },
    recycle(b) { if (b && b.worker && w) w.postMessage({ type: 'recycle', x: b.x.buffer, s: b.sm.buffer }, [b.x.buffer, b.sm.buffer]); },
    close() { try { if (w) w.terminate(); } catch (e) {} w = null; q.length = 0; },
    get bg() { return !!w && !local; }
  };
}
async function trainLoop() {
  if (T.running || T.finishing || restarting) return;
  T.running = true; T.stopRequested = false; T.gpuLost = false; T.bad = 0; T.rlMode = false; refreshButtons();
  const bs = batchSize(), total = parseInt($('total').value) || 30000, valEvery = Math.max(50, parseInt($('valEvery').value) || 500);
  const lrBase = (parseFloat($('lr').value) || 1e-3) * Math.sqrt(bs / 64);
  $('bs').value = bs;
  let failed = false, tStart = 0, F = null; const s0 = T.samples;
  try {
    heartbeat('初始化'); startWatchdog(); await startWake();
    await ensureCapacity(bs);
    applyValueCfg(); const vc = valueCfg();       // 重建过引擎也要重新设
    const feat = GIO.featOf(T.cfg);
    // 同时推进 256 局；每局最多取 96 个样本就换一局（随机起点），对局阶段的分布从头到尾保持不变，和验证集接近
    const sOpts = { pSample: parseFloat($('psample').value) || 0.3, poolSize: 256, maxTake: 96, loserW: parseFloat($('loserW').value) || 0, seed: Date.now() & 0xffff, feat, aug: true, clean: true };     // v26：旋转/翻转增强 + 清洗（输家最后一段不学，回防局面加重）
    const saved = await checkpoint(true);       // 先存一次，之后出错才能自动续跑
    const prev = autoGet() || {}; autoSet(Object.assign(prev, { on: saved && D.cached && !T.stopRequested ? 1 : 0, mode: 'train', settings: getSettings(), ver: VERSION }));
    if (!saved) log('⚠ 初始存档没写进去，这次出错不会自动续跑；请注意导出权重。');
    const valSet = D.val.length ? GD.makeValSet(D.val, VAL_N / VAL_BS, VAL_BS, 777, feat) : null;
    F = makeFeeder(D.train, sOpts, bs);
    log('开始训练：' + T.cfg.name + '（' + T.eng.n + ' 参数），批 ' + bs + '，学习率 ' + lrBase.toPrecision(3) + '，从第 ' + T.step + ' 步到第 ' + total + ' 步');
    log('价值头：' + (vc.vp > 0 ? '读主干特征 ×' + vc.vp + '，回传进主干 ×' + vc.vb : '只读全局量（兵力、地盘、回合、城数），不读主干特征，策略主干完全不受价值影响') + '；价值损失权重 ' + vc.vw + '；价值头和策略各自裁剪梯度');
    tStart = performance.now(); let tPrev = tStart, sPrev = T.step, lastCk = tStart, tSample = 0, tEnc = 0, tWin = tStart, wStep = T.step;
    T.spsEma = 0;
    while (T.running && T.step < total) {
      if (document.hidden) { while (document.hidden && T.running) { touch(); await sleep(500); } tPrev = performance.now(); sPrev = T.step; if (!T.running) break; }
      const t0 = performance.now(), batch = await F.next(), t1 = performance.now();
      T.eng.trainStep(batch, lrAt(T.step, lrBase, total), 1); F.recycle(batch);      // 数据已经拷进 GPU，缓冲马上还给后台线程
      const t2 = performance.now(); tSample += t1 - t0; tEnc += t2 - t1;
      T.step++; T.samples += bs;
      if (T.step % SYNC === 0 || T.step === total || T.step <= 2) {
        const m = await T.eng.sync();             // 流水线：拿到的是上一段的读数，GPU 不空等
        if (restarting) return;
        onMetrics(m);
        const now = performance.now(), sps = (T.step - sPrev) * bs / Math.max(1e-3, (now - tPrev) / 1000);
        if (T.step > 2 * SYNC) T.spsEma = T.spsEma ? T.spsEma * 0.8 + sps * 0.2 : sps;
        tPrev = now; sPrev = T.step; touch(); refreshStats();
        if (T.step % (SYNC * 4) === 0) { heartbeat('训练'); drawChart(); }
      }
      if (T.step % 400 === 0) {
        const now = performance.now(), n = T.step - wStep;
        log('第 ' + T.step + ' 步 | 损失 ' + fmt(T.ema) + ' | 价值损失 ' + fmt(T.vlEma) + '（d1 活跃 ' + fmt((T.actEma || 0) * 100, 0) + '%，|v| ' + fmt(T.absVEma, 2) + '）| 梯度范数 ' + fmt(T.lastGn, 2) + '（价值头 ' + fmt(T.lastGnV, 2) + '）' + ' | 每步 ' + ((now - tWin) / n).toFixed(1) + ' ms，其中' + (F.bg ? '等后台数据 ' : ' CPU 采样 ') + (tSample / n).toFixed(1) + ' ms、录命令 ' + (tEnc / n).toFixed(1) + ' ms（其余是等 GPU、验证和存档）');
        tWin = now; wStep = T.step; tSample = 0; tEnc = 0;
      }
      if (performance.now() - lastCk > CKPT_MS) { heartbeat('存档'); await checkpoint(true); lastCk = performance.now(); touch(); }
      if (valSet && T.step % valEvery === 0 && T.running) {
        heartbeat('验证前存档'); await checkpoint(true);      // 先存档：万一验证时页面挂了，续跑从这里开始，不会卡在同一段反复重来
        await validate(valSet); await checkpoint(true); lastCk = tPrev = performance.now(); sPrev = T.step;
      }
      await yieldNow();
    }
  } catch (e) {
    failed = true; log('✖ 训练出错：' + (e.message || e)); console.error(e);
    if (!restarting) autoRestart(e.message || String(e)); return;
  } finally {
    if (F) F.close();
    if (!restarting) {
      T.running = false; T.finishing = true; refreshButtons(); stopWake(); touch();
      try { if (!failed && T.eng) { onMetrics(await T.eng.finish()); await checkpoint(true); } } catch (e) { log('最后一次存档失败，保留上一次存档：' + (e.message || e)); }
      if (tStart && T.samples > s0) log('本次平均 ' + (1000 * (T.samples - s0) / (performance.now() - tStart)).toFixed(0) + ' 样本/秒（' + (T.samples - s0) + ' 个样本，含采样、验证和存档）');
      autoOff(); heartbeatEnd(); stopWatchdog(); T.finishing = false; drawChart(); refreshStats();
      log(T.step >= total ? '训练完成（第 ' + T.step + ' 步）' : '已停止（第 ' + T.step + ' 步），存档已更新');
      refreshButtons();
    }
  }
}
let trainArmed = 0;
async function onTrain() {
  if (T.running || T.finishing || T.busy || restarting) return;
  if (T.hasCkpt && T.ckStep > 0 && !trainArmed) {
    trainArmed = 1; $('btnTrain').textContent = '再点一次：覆盖第 ' + T.ckStep + ' 步的存档';
    setTimeout(() => { trainArmed = 0; $('btnTrain').textContent = '开始新训练'; }, 4000); return;
  }
  trainArmed = 0; $('btnTrain').textContent = '开始新训练';
  setBusy(true);
  try { await newModel(currentCfg()); autoSet({ on: 0, tries: 0, restarts: 0 }); }
  catch (e) { log('✖ 建模型失败：' + (e.message || e)); setBusy(false); return; }
  setBusy(false); trainLoop();
}
// 从本机存档载入模型（不开始训练）
async function loadCkpt(automatic) {
    const c = await idbGet('ckpt'); if (!c) { log('本机没有存档'); return false; }
    if (automatic !== true && c.settings) { const s = Object.assign({}, c.settings), cur = getSettings(); for (const k of editedSettings) s[k] = cur[k]; applySettings(s); }
    const pw = GD.parseWeights(c.json);
    await makeEngine(pw.cfg, batchSize()); T.eng.setWeights(pw.weights);
    let adamOk = false; if (c.adam) { try { T.eng.setAdam(c.adam); adamOk = true; } catch (e) { log('Adam 动量没能恢复：' + (e.message || e)); } }
    if (c.ema) { try { T.eng.setEma(c.ema); } catch (e) { log('平均权重没能恢复，从当前权重重新开始平均：' + (e.message || e)); } }
    T.step = c.step || 0; T.samples = c.samples || 0; T.hist = c.hist || []; T.valHist = c.valHist || []; T.ema = T.hist.length ? T.hist[T.hist.length - 1].l : null; T.nEma = 1e9;     // 续跑：平滑从存档里的最后一个值接着走（nEma 大 → 不会因“刚开始”而跳一下）
    if (pw.cfg.name in GEngine.PRESETS) $('preset').value = pw.cfg.name; showModelInfo();
    if (pw.arch && pw.arch !== GD.archOf(pw.cfg)) log('提示：这是旧版（v1）权重，能载入，但效果会和原来略有不同。');
    log('已从存档恢复到第 ' + T.step + ' 步（' + pw.cfg.name + (adamOk ? '，含 Adam 动量' : '，没有 Adam 动量') + (c.ver ? '，存档版本 ' + c.ver : '，v14 或更早的存档') + '）');
    if (automatic !== true) autoSet({ on: 0, tries: 0, restarts: 0 });
    T.rlMode = c.mode === 'rl';
    drawChart(); refreshStats(); return true;
}
async function onResume(automatic, mode) {
  if (T.running || T.finishing || T.busy || restarting) return;
  setBusy(true); let ok = false;
  try { ok = await loadCkpt(automatic); } catch (e) { autoOff(); log('✖ 恢复失败：' + (e.message || e)); }
  finally { setBusy(false); }
  if (ok) { if (mode === 'rl') onRL(true); else trainLoop(); }
}

// ---------- 自我对弈（强化学习，实验） ----------
// 第一版求稳：当前模型自己和自己下（按温度采样），分出胜负的对局放进缓冲（最近几轮的）。训练时只学赢家的走法（输家的局面只训练价值头），
// 并按比例混入人类数据，免得越练越偏、把人类的下法忘掉。每隔几轮和“起点模型”（开始自我对弈时的权重）对打，胜率 > 50% 才说明变强了。
const RL = { ref: null, refStep: 0, refName: '', n: 0, round: 0, buf: [], evalHist: [], refEng: null };
const RL_BUF_ROUNDS = 4, RL_EVAL_TEMP = 0.5, RL_EVAL_SEED = 4242;
function rlCfg() {
  const g = (id, d, lo, hi) => { const x = parseFloat($(id).value); return isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
  return { games: Math.round(g('rlGames', 32, 2, 256)), steps: Math.round(g('rlSteps', 100, 0, 5000)), lr: g('rlLr', 1e-4, 1e-6, 1e-2), human: g('rlHuman', 0.5, 0, 1), temp: g('rlTemp', 1, 0, 3),
    maxTick: Math.round(g('rlTick', 1000, 100, 5000)), evalEvery: Math.round(g('rlEvalEvery', 5, 1, 1000)), evalGames: Math.round(g('rlEvalGames', 32, 2, 256)),
    opp: ['self', 'bot', 'mix'].indexOf($('rlOpp').value) >= 0 ? $('rlOpp').value : 'self', learnBot: $('rlBotMoves').value === '1',
    algo: $('rlAlgo').value === 'win' ? 'win' : 'ppo', lambda: g('rlLambda', 0.95, 0, 1) };
}
const rlRate = (e) => e.win + e.lose ? (100 * e.win / (e.win + e.lose)).toFixed(0) + '%' : '–';
function rlShow() {
  const e = RL.evalHist[RL.evalHist.length - 1];
  $('rlOut').textContent = !RL.ref ? '还没开始。开始时会把当前模型存成“起点模型”，之后定期和它对打看胜率。'
    : '起点模型：第 ' + RL.refStep + ' 步 · 已进行 ' + RL.round + ' 轮 · 缓冲 ' + RL.buf.length + ' 局' + (e ? ' · 最近一次评估（第 ' + e.round + ' 轮）：对起点模型胜 ' + e.win + ' / 负 ' + e.lose + ' / 超时 ' + (e.ta + e.tb) + '，胜率 ' + rlRate(e) + (e.bot ? '；对规则 bot 胜 ' + e.bot.win + ' / 负 ' + e.bot.lose + ' / 超时 ' + (e.bot.ta + e.bot.tb) + '，胜率 ' + rlRate(e.bot) : '') : ' · 还没评估过');
}
async function rlProbe() {          // 启动时显示上次自我对弈的进度
  try { const st = await idbGet('rl'); if (st && st.ref) { RL.ref = st.ref instanceof Float32Array ? st.ref : Float32Array.from(st.ref); RL.refStep = st.refStep; RL.refName = st.refName; RL.n = st.n; RL.round = st.round || 0; RL.evalHist = st.evalHist || []; } } catch (e) {}
  rlShow();
}
async function rlSave() { if (!RL.ref) return; try { await idbPut('rl', { ref: RL.ref, refStep: RL.refStep, refName: RL.refName, n: RL.n, round: RL.round, evalHist: RL.evalHist.slice(-500), at: Date.now(), ver: VERSION }); } catch (e) { log('自我对弈的进度没存上：' + (e.message || e)); } }
async function rlReset(clearIdb) {
  RL.ref = null; RL.refStep = 0; RL.refName = ''; RL.n = 0; RL.round = 0; RL.buf = []; RL.evalHist = []; if (RL.refEng) { RL.refEng.destroy(); RL.refEng = null; }
  if (clearIdb) { try { await idbDel('rl'); } catch (e) {} } rlShow();
}
async function rlSetRef() {          // 当前权重 → 起点模型（之后的评估都和它对打）
  const snap = await T.eng.snapshot(), w = new Float32Array(T.eng.n); snap.w.forEach((t, i) => w.set(t.data, T.eng.lay.tensors[i].off));
  await rlReset(false); RL.ref = w; RL.refStep = T.step; RL.refName = T.cfg.name; RL.n = T.eng.n;
}
async function onRLRef() {
  if (!T.eng || T.running || T.busy) return; setBusy(true);
  try { await rlSetRef(); await rlSave(); log('起点模型改成当前权重（第 ' + T.step + ' 步），评估记录清空'); } catch (e) { log('设置起点失败：' + (e.message || e)); }
  setBusy(false); rlShow();
}
async function onRL(automatic) {
  if (T.running || T.finishing || T.busy || restarting) return;
  if (!D.train.length) { log('先载入数据：自我对弈用里面的真实地图，训练时还要混人类数据'); return; }
  setBusy(true); let ok = false;
  try {
    if (!T.eng) { if (!T.hasCkpt) { log('先训练一个模型（或导入权重）再开始自我对弈'); return; } if (!(await loadCkpt(automatic))) return; }
    if (!(RL.ref && RL.refName === T.cfg.name && RL.n === T.eng.n)) {
      let st = null; try { st = await idbGet('rl'); } catch (e) {}
      if (st && st.ref && st.refName === T.cfg.name && st.n === T.eng.n) {
        RL.ref = st.ref instanceof Float32Array ? st.ref : Float32Array.from(st.ref); RL.refStep = st.refStep; RL.refName = st.refName; RL.n = st.n; RL.round = st.round || 0; RL.evalHist = st.evalHist || []; RL.buf = [];
        log('接着上次的自我对弈：已进行 ' + RL.round + ' 轮，起点模型是第 ' + RL.refStep + ' 步（对局缓冲会重新攒）');
      } else {
        if (!T.rlMode && !rawBetter()) { const snap = await T.eng.snapshot(); T.eng.setWeights(snap.emaW.map(t => t.data)); log('从平均权重开始（最近一次验证它的 top-1 更高）'); }
        await rlSetRef(); await rlSave(); log('起点模型 = 当前权重（第 ' + T.step + ' 步）。之后的评估都是和它对打。');
      }
    }
    ok = true;
  } catch (e) { log('✖ 自我对弈没能开始：' + (e.message || e)); }
  finally { setBusy(false); }
  if (ok) { rlShow(); rlLoop(); }
}
async function rlEval(c, maps, prog) {
  if (!RL.refEng) {
    const cap = Math.min(64, Math.max(16, c.evalGames)), mem = GEngine.memEstimate(T.cfg, cap);
    if (T.eng.bytes + mem > 1500 * MB) { log('⚠ 评估跳过：再建一个起点模型需要约 ' + (mem / MB).toFixed(0) + ' MB GPU 缓冲，太多了'); return; }
    RL.refEng = await GEngine.Engine.create(T.dev, T.cfg, cap); RL.refEng.setWeights(RL.ref);
  }
  const v = valueCfg(); RL.refEng.setValueCfg(v.vw, v.vb, v.vp);
  const t0 = performance.now();
  const r = await GD.playGames(T.eng, RL.refEng, maps, c.evalGames, { temp: RL_EVAL_TEMP, maxTick: c.maxTick, seed: RL_EVAL_SEED, onProgress: prog, stop: () => !T.running });
  if (!T.running) return;
  const e = { round: RL.round, step: T.step, win: r.winA, lose: r.loseA, ta: r.timeoutAhead, tb: r.timeoutBehind, n: r.n, ticks: r.ticks };
  const rb = await GD.playGames(T.eng, BOT, maps, c.evalGames, { temp: RL_EVAL_TEMP, maxTick: c.maxTick, seed: RL_EVAL_SEED + 1, onProgress: prog, stop: () => !T.running });
  if (!T.running) return;
  e.bot = { win: rb.winA, lose: rb.loseA, ta: rb.timeoutAhead, tb: rb.timeoutBehind, n: rb.n };
  RL.evalHist.push(e);
  log('评估（当前模型 vs ' + BOT.name + '，' + rb.n + ' 局，先后手各一半，温度 ' + RL_EVAL_TEMP + '）：胜 ' + rb.winA + ' / 负 ' + rb.loseA + ' / 超时领先 ' + rb.timeoutAhead + ' / 超时落后 ' + rb.timeoutBehind + ' → 胜率 ' + rlRate(e.bot) + '，平均 ' + rb.ticks + ' tick');
  log('评估（当前模型 vs 起点模型，' + r.n + ' 局，先后手各一半，温度 ' + RL_EVAL_TEMP + '，每次同一批地图）：胜 ' + e.win + ' / 负 ' + e.lose + ' / 超时领先 ' + e.ta + ' / 超时落后 ' + e.tb + ' → 胜率 ' + rlRate(e) + '（只算分出胜负的；50% = 和起点一样强），平均 ' + r.ticks + ' tick，' + ((performance.now() - t0) / 1000).toFixed(0) + ' 秒');
}
async function rlLoop() {
  if (T.running || T.finishing || restarting) return;
  T.running = true; T.stopRequested = false; T.gpuLost = false; T.bad = 0; T.rlMode = true; refreshButtons();
  const c = rlCfg(), bs = batchSize(), lr = c.lr * Math.sqrt(bs / 64), rng = GEngine.mulberry32((Date.now() & 0xffff) + 1);
  $('bs').value = bs;
  let failed = false;
  const prog = async () => { touch(); while (document.hidden && T.running) { touch(); await sleep(500); } await yieldNow(); };
  try {
    heartbeat('自我对弈开始'); startWatchdog(); await startWake();
    await ensureCapacity(bs); applyValueCfg();
    const feat = GIO.featOf(T.cfg), maps = D.train, evalMaps = D.val.length ? D.val : D.train;
    const human = new GD.Sampler(D.train, { pSample: parseFloat($('psample').value) || 0.3, poolSize: 256, maxTake: 96, loserW: parseFloat($('loserW').value) || 0, seed: Date.now() & 0xffff, feat, aug: true, clean: true });
    const saved = await checkpoint(true);
    autoSet(Object.assign(autoGet() || {}, { on: saved && D.cached && !T.stopRequested ? 1 : 0, mode: 'rl', settings: getSettings(), ver: VERSION }));
    const valSet = D.val.length ? GD.makeValSet(D.val, VAL_N / VAL_BS, VAL_BS, 777, feat) : null;
    log('开始自我对弈（' + (c.algo === 'ppo' ? 'PPO：按优势加强或减弱每一步，比值裁剪 ±' + GEngine.PPO_EPS : '只学赢家的走法') + '）：每轮 ' + c.games + ' 局（对手：' + ({ self: '自己', bot: BOT.name + (c.learnBot ? '，也学 bot 赢的走法' : '，只学模型自己赢的走法'), mix: '一半自己、一半' + BOT.name }[c.opp]) + '；温度 ' + c.temp + '，最长 ' + c.maxTick + ' tick）→ 训练 ' + c.steps + ' 步（批 ' + bs + '，学习率 ' + lr.toPrecision(2) + '，约 ' + Math.round(c.human * 100) + '% 的批来自人类数据）；每 ' + c.evalEvery + ' 轮和起点模型（第 ' + RL.refStep + ' 步）对打 ' + c.evalGames + ' 局');
    while (T.running) {
      const round = RL.round + 1, t0 = performance.now(); heartbeat('自我对弈第 ' + round + ' 轮');
      const nBot = c.opp === 'bot' ? c.games : c.opp === 'mix' ? Math.round(c.games / 2) : 0, nSelf = c.games - nBot, seed = ((Date.now() & 0xfffff) * 31 + round) | 0;
      const recs = [], r = { n: 0, ticks: 0 }; let botMsg = '';
      if (nSelf) { const rs = await GD.playGames(T.eng, T.eng, maps, nSelf, { temp: c.temp, maxTick: c.maxTick, seed, record: true, onProgress: prog, stop: () => !T.running });
        for (const G of rs.games) if (G.rec) recs.push(G.rec); r.n += rs.n; r.ticks += rs.ticks * rs.n; }
      if (nBot && T.running) { const rb = await GD.playGames(T.eng, BOT, maps, nBot, { temp: c.temp, maxTick: c.maxTick, seed: seed + 1, record: true, onProgress: prog, stop: () => !T.running });
        for (const G of rb.games) if (G.rec) { if (!c.learnBot) G.rec.onlyP = G.aSide; recs.push(G.rec); } r.n += rb.n; r.ticks += rb.ticks * rb.n;
        botMsg = '｜对 bot：胜 ' + rb.winA + ' 负 ' + rb.loseA + ' 超时 ' + (rb.timeoutAhead + rb.timeoutBehind); }
      r.ticks = Math.round(r.ticks / Math.max(1, r.n));
      if (!T.running || restarting) break;
      RL.buf.push(...recs); while (RL.buf.length > c.games * RL_BUF_ROUNDS) RL.buf.shift();
      const t1 = performance.now(); let nTrain = 0, clipN = 0, ppoN = 0, advMsg = '';
      const ppo = c.algo === 'ppo', trainRecs = ppo ? recs : RL.buf;
      if (ppo && recs.length) { const st = GD.computeAdvantages(recs, c.lambda); advMsg = '｜PPO：' + st.n + ' 步有优势值（λ ' + c.lambda + '，标准化前均值 ' + st.mean.toFixed(3) + '、标准差 ' + st.std.toFixed(3) + '）'; }
      if (trainRecs.length && c.steps > 0) {
        const sp = new GD.Sampler(trainRecs, ppo ? { pSample: 0.5, poolSize: 64, maxTake: 48, seed: (round * 7919) & 0xffff, feat, ppo: true, learnBotWin: c.learnBot }
          : { pSample: 0.3, poolSize: 64, maxTake: 48, loserW: 0, seed: (round * 7919) & 0xffff, feat });
        for (let i = 0; i < c.steps && T.running; i++) {
          const batch = (rng() < c.human ? human : sp).nextBatch(bs);
          T.eng.trainStep(batch, lr, 1); T.step++; T.samples += bs; nTrain++;
          if (T.step % SYNC === 0) { const m = await T.eng.sync(); if (restarting) return; onMetrics(m); if (m) { clipN += m.clipN || 0; ppoN += m.ppoN || 0; } touch(); refreshStats(); }
          await yieldNow();
        }
        if (nTrain) { const m = await T.eng.finish(); if (restarting) return; onMetrics(m); if (m) { clipN += m.clipN || 0; ppoN += m.ppoN || 0; } refreshStats(); }      // 每轮结束拿一次读数（日志里的损失）
        if (ppo && ppoN) advMsg += '，被裁剪 ' + (100 * clipN / ppoN).toFixed(1) + '%（长期超过 20–30% 说明学习率偏大）';
      }
      RL.round = round;
      log('自我对弈第 ' + round + ' 轮：分出胜负 ' + recs.length + ' 局，超时 ' + (r.n - recs.length) + ' 局（超时的不学），平均 ' + r.ticks + ' tick，下棋 ' + ((t1 - t0) / 1000).toFixed(0) + ' 秒｜训练 ' + nTrain + ' 步，' + ((performance.now() - t1) / 1000).toFixed(0) + ' 秒｜缓冲 ' + RL.buf.length + ' 局｜损失 ' + fmt(T.ema) + botMsg + advMsg);
      if (!recs.length && r.n) log('⚠ 这一轮一局都没分出胜负：可以加大“最长 tick”');
      if (T.running && round % c.evalEvery === 0) { await rlEval(c, evalMaps, prog); if (valSet && T.running) await validate(valSet); }
      await checkpoint(true); await rlSave(); rlShow(); drawChart(); touch();
    }
  } catch (e) {
    failed = true; log('✖ 自我对弈出错：' + (e.message || e)); console.error(e);
    if (!restarting) autoRestart(e.message || String(e)); return;
  } finally {
    if (RL.refEng) { RL.refEng.destroy(); RL.refEng = null; }
    if (!restarting) {
      T.running = false; T.finishing = true; refreshButtons(); stopWake(); touch();
      try { if (!failed && T.eng) { onMetrics(await T.eng.finish()); await checkpoint(true); await rlSave(); } } catch (e) { log('最后一次存档失败，保留上一次存档：' + (e.message || e)); }
      autoOff(); heartbeatEnd(); stopWatchdog(); T.finishing = false; drawChart(); refreshStats(); rlShow();
      log('自我对弈已停止（第 ' + RL.round + ' 轮，第 ' + T.step + ' 步），存档已更新');
      refreshButtons();
    }
  }
}

// ---------- 测速：每个模型用同样的真实数据批训练约 2 秒 ----------
async function onBench() {
  if (T.running || T.busy || restarting || !D.train.length) return;
  setBusy(true);
  try {
    const bs = batchSize(), sets = {};
    for (const feat of [0, 1, 2]) {          // 三种输入各 4 批（同一个种子 → 同样的局面和裁剪）
      const S = new GD.Sampler(D.train, { seed: 9, feat }), bl = [], t0 = performance.now();
      for (let i = 0; i < 4; i++) bl.push(S.nextBatch(bs, GD.newBatch(bs, S.nc)));
      sets[feat] = { bl, ms: (performance.now() - t0) / 4 };
    }
    const batches = sets[0].bl;
    log('测速：批 ' + bs + '，每个模型用同样 4 批真实数据（裁剪 ' + batches.map(b => b.hh + '×' + b.ww).join('、') + '），预热 3 步后连续训练约 2 秒，结果不含 CPU 采样。CPU 采样一批：旧输入 ' + sets[0].ms.toFixed(1) + ' ms，规则特征 ' + sets[1].ms.toFixed(1) + ' ms。');
    const rows = [], names = ['mid', 'deep', 'deep48', 'f32', 'f48', 'f64', 'f96'];
    $('benchOut').innerHTML = '<div class="mut">测速中…</div>';
    for (const name of names) {
      const cfg = Object.assign({ name }, GEngine.PRESETS[name]);
      if (GEngine.memEstimate(cfg, bs) > 1100 * MB) { log(name + ' 跳过：批 ' + bs + ' 显存太大'); continue; }
      let eng = null;
      try {
        eng = await GEngine.Engine.create(T.dev, cfg, bs);
        const batches = sets[GIO.featOf(cfg)].bl;
        for (let i = 0; i < 3; i++) eng.trainStep(batches[i % 4], 1e-4, 1);
        await eng.finish();
        let n = 0; const t0 = performance.now();
        while (performance.now() - t0 < 2000 && n < 2000) { eng.trainStep(batches[n % 4], 1e-4, 1); n++; if (n % SYNC === 0) await eng.sync(); }
        await eng.finish(); const ms = (performance.now() - t0) / n;
        rows.push({ name, cfg, ms, sps: bs * 1000 / ms, n: eng.n, mb: eng.bytes / MB });
        log(name + '：' + ms.toFixed(1) + ' ms/步，' + (bs * 1000 / ms).toFixed(0) + ' 样本/秒（' + n + ' 步，GPU 缓冲 ' + (eng.bytes / MB).toFixed(0) + ' MB）');
      } catch (e) { log(name + ' 测速失败：' + (e.message || e)); }
      finally { if (eng) eng.destroy(); }
      await sleep(50);
    }
    $('benchOut').innerHTML = rows.length ? '<table><tr><th>模型</th><th>结构</th><th>参数</th><th>ms/步</th><th>样本/秒</th><th>GPU MB</th></tr>' + rows.map(r =>
      '<tr><td>' + r.name + '</td><td>' + r.cfg.C + '×' + r.cfg.N + (r.cfg.gp ? '+池化' : '') + (r.cfg.feat === 2 ? '+判断' : r.cfg.feat ? '+规则' : '') + '</td><td>' + (r.n / 1e4).toFixed(1) + '万</td><td>' + r.ms.toFixed(1) + '</td><td><b>' + r.sps.toFixed(0) + '</b></td><td>' + r.mb.toFixed(0) + '</td></tr>').join('') + '</table><div class="mut">批 ' + bs + '。实际训练还要加上 CPU 采样（和 GPU 并行）、验证和存档，通常会低一些。</div>' : '';
  } catch (e) { log('✖ 测速出错：' + (e.message || e)); }
  finally { setBusy(false); }
}

// ---------- 对局测试 ----------
async function onPlay() {
  setBusy(true); $('playOut').textContent = '对局中…';
  try {
    const pool = D.val.length ? D.val : D.train, n = parseInt($('pgames').value) || 8, temp = parseFloat($('ptemp').value), t0 = performance.now();
    const r = await withBest(() => GD.playVsRandom(T.eng, pool, n, { temp: isNaN(temp) ? 0.7 : temp, seed: Date.now() & 0xffff, maxTick: parseInt($('ptick').value) || 1000, onProgress: yieldNow }));
    const msg = '模型 vs 随机：胜 ' + r.win + ' / 负 ' + r.lose + ' / 超时领先 ' + r.timeoutAhead + ' / 超时落后 ' + r.timeoutBehind + '（共 ' + r.n + ' 局，平均 ' + r.ticks + ' tick，' + ((performance.now() - t0) / 1000).toFixed(0) + ' 秒）';
    $('playOut').textContent = msg; log(msg);
  } catch (e) { $('playOut').textContent = '对局出错：' + (e.message || e); log('✖ 对局出错：' + (e.message || e)); }
  setBusy(false);
}

const BOT = GBOT.create();         // 规则 bot（bot.js）：对局测试、自我对弈的对手、评估都用它
async function onPlayBot() {
  setBusy(true); $('playOut').textContent = '对局中…';
  try {
    const pool = D.val.length ? D.val : D.train, n = parseInt($('pgames').value) || 8, temp = parseFloat($('ptemp').value), t0 = performance.now();
    const r = await withBest(() => GD.playGames(T.eng, BOT, pool, n, { temp: isNaN(temp) ? 0.7 : temp, seed: Date.now() & 0xffff, maxTick: parseInt($('ptick').value) || 1000, onProgress: yieldNow }));
    const msg = '模型 vs ' + BOT.name + '：胜 ' + r.winA + ' / 负 ' + r.loseA + ' / 超时领先 ' + r.timeoutAhead + ' / 超时落后 ' + r.timeoutBehind + '（共 ' + r.n + ' 局，先后手各一半，平均 ' + r.ticks + ' tick，' + ((performance.now() - t0) / 1000).toFixed(0) + ' 秒）';
    $('playOut').textContent = msg; log(msg);
  } catch (e) { $('playOut').textContent = '对局出错：' + (e.message || e); log('✖ 对局出错：' + (e.message || e)); }
  setBusy(false);
}

// ---------- 导出 / 导入 ----------
async function saveFile(name, text) {
  let dl = null; try { dl = window.claude && window.claude.use ? await window.claude.use('downloads') : null; } catch (e) {}
  if (dl) { await dl.save({ filename: name, data: text }); return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' })); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}
function bakeValueRead(ws) {      // 导出用：价值头“读主干特征”的强度乘进 d1 的权重（文件格式不变，按 v21 的公式算出的价值和页面里一样）
  const vp = T.eng.vp, lay = T.eng.lay, i = lay.tensors.indexOf(lay.net.d1.w); if (vp === 1 || i < 0) return ws;
  return ws.map((w, k) => k === i ? { shape: w.shape, data: w.data.map(x => x * vp) } : w);
}
async function onExport() {
  try { const snap = await T.eng.snapshot(), raw = rawBetter(), json = GD.snapToJson({ w: bakeValueRead(raw ? snap.w : snap.emaW) }, T.cfg, { step: T.step, samples: T.samples, time: new Date().toISOString(), weights: raw ? 'current' : 'ema', valueRead: T.eng.vp, rl: T.rlMode ? { round: RL.round, refStep: RL.refStep, lastEval: RL.evalHist[RL.evalHist.length - 1] || null } : undefined }), name = 'gio-weights-' + T.cfg.name + '-step' + T.step + '.json';
    await saveFile(name, json); log('已导出 ' + name + '（' + (json.length / MB).toFixed(2) + ' MB）'); }
  catch (e) { log('导出没有完成：' + ((e && (e.message || e.code)) || e)); }
}
async function onImport(ev) {
  const f = ev.target.files[0]; if (!f) return; setBusy(true);
  try { const pw = GD.parseWeights(await f.text()); await makeEngine(pw.cfg, batchSize()); T.eng.setWeights(pw.weights); T.rlMode = !!(pw.meta && pw.meta.rl); await rlReset(true);
    T.step = pw.meta.step || 0; T.samples = pw.meta.samples || 0; T.hist = []; T.valHist = []; T.ema = null; T.nEma = 0;
    if (pw.cfg.name in GEngine.PRESETS) $('preset').value = pw.cfg.name; showModelInfo();
    log('已导入权重：' + f.name + '（' + pw.cfg.name + '，第 ' + T.step + ' 步）。可以对局测试；要接着训练，先“存到本机”再“从存档继续”。'); refreshStats(); drawChart(); }
  catch (e) { log('✖ 导入失败：' + (e.message || e)); }
  setBusy(false); ev.target.value = '';
}
let clearArmed = 0;
async function onClear() {
  const b = $('btnClear'); if (!clearArmed) { clearArmed = 1; b.textContent = '再点一次确认清除'; setTimeout(() => { clearArmed = 0; b.textContent = '清除本机存档'; }, 3000); return; }
  clearArmed = 0; b.textContent = '清除本机存档'; try { await idbDel('ckpt'); } catch (e) {} await rlReset(true); T.hasCkpt = false; T.ckStep = 0; autoOff(); $('ckInfo').textContent = '本机存档：已清除'; refreshButtons(); log('已清除本机存档');
}

// ---------- 界面 ----------
function refreshStats() {
  $('sStep').textContent = T.step; $('sEpoch').textContent = (D.trainMoves ? T.samples / D.trainMoves : 0).toFixed(2);
  $('sSps').textContent = T.spsEma ? Math.round(T.spsEma) : '–'; $('sLoss').textContent = fmt(T.ema);
  const v = T.valHist[T.valHist.length - 1];
  $('sTop1').textContent = v ? (Math.max(v.top1, v.raw1 || 0) * 100).toFixed(1) + '%' : '–'; $('sTop5').textContent = v ? (v.top5 * 100).toFixed(1) + '%' : '–'; $('sVal').textContent = v ? (v.vAcc * 100).toFixed(1) + '%' : '–'; $('sVal').nextElementSibling.textContent = '价值判断准确率' + (v && v.bA != null ? '（只看兵多 ' + (v.bA * 100).toFixed(1) + '%）' : '');
  $('sMem').textContent = T.eng ? (T.eng.bytes / MB).toFixed(0) : '–';
}
function drawChart() {
  const c = $('chart'), g = c.getContext('2d'), W = c.width, H = c.height, dark = matchMedia('(prefers-color-scheme: dark)').matches;
  g.clearRect(0, 0, W, H); const ink = dark ? '#98a2b3' : '#667085', pad = { l: 46, r: 46, t: 14, b: 28 };
  const pts = T.hist.filter(p => p.l != null && isFinite(p.l)); if (pts.length < 2) { g.fillStyle = ink; g.font = '24px sans-serif'; g.fillText('训练开始后这里显示曲线', 20, H / 2); return; }
  const x0 = pts[0].s, x1 = Math.max(pts[pts.length - 1].s, x0 + 1), sx = s => pad.l + (s - x0) / (x1 - x0) * (W - pad.l - pad.r);
  // 纵轴：去掉开头 10% 的步数（刚开始损失很高）和两端各 1% 的点，避免被极端值撑开或压扁
  const body = pts.filter(p => p.s >= x0 + 0.1 * (x1 - x0)), ys = (body.length > 20 ? body : pts).map(p => p.l).sort((a, b) => a - b);
  let lo = ys[Math.floor(ys.length * 0.01)], hi = ys[Math.min(ys.length - 1, Math.ceil(ys.length * 0.99))]; const padY = Math.max(0.02, (hi - lo) * 0.15); lo -= padY; hi += padY;
  const syL = l => H - pad.b - (Math.min(hi, Math.max(lo, l)) - lo) / Math.max(1e-6, hi - lo) * (H - pad.t - pad.b), syA = a => H - pad.b - a * (H - pad.t - pad.b);
  g.strokeStyle = dark ? '#2a2f3a' : '#e3e6ec'; g.lineWidth = 1; g.fillStyle = ink; g.font = '20px sans-serif';
  for (let i = 0; i <= 4; i++) { const y = pad.t + i * (H - pad.t - pad.b) / 4; g.beginPath(); g.moveTo(pad.l, y); g.lineTo(W - pad.r, y); g.stroke();
    g.fillText((hi - i * (hi - lo) / 4).toFixed(2), 2, y + 6); g.fillText(((1 - i / 4) * 100).toFixed(0) + '%', W - pad.r + 4, y + 6); }
  g.strokeStyle = '#2f6df6'; g.lineWidth = 3; g.beginPath(); pts.forEach((p, i) => { const x = sx(p.s), y = syL(p.l); i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.stroke();
  for (const v of T.valHist) { if (v.s < x0) continue; const x = sx(v.s); if (v.raw1 != null) { g.fillStyle = ink; g.beginPath(); g.arc(x, syA(v.raw1), 3.5, 0, 7); g.fill(); } g.fillStyle = '#12a150'; g.beginPath(); g.arc(x, syA(v.top1), 6, 0, 7); g.fill(); g.fillStyle = '#f08a24'; g.beginPath(); g.arc(x, syA(v.top5), 6, 0, 7); g.fill(); }
  g.fillStyle = ink; g.fillText('步数 ' + x0 + ' → ' + x1, pad.l, H - 4);
}

// ---------- 启动 ----------
async function main() {
  for (const k of ['gio_backend', 'gio_v13_speed', 'gio_v13_recovery', 'gio_load_cached']) { try { localStorage.removeItem(k); } catch (e) {} }   // v13/v14 的旧设置，已不再使用
  for (const id of SETTING_IDS) $(id).addEventListener('input', () => { editedSettings.add(id); lsSet('gio_ui', getSettings()); showModelInfo(); if (id === 'vW' || id === 'vRead' || id === 'vBack') applyValueCfg(); });
  const ui = lsGet('gio_ui'); if (ui && !/^v(2[6-9]|[3-9]\d)(\.\d+)?$/.test(ui.ver || '')) delete ui.preset;      // 从 v25 或更早升级：默认换成 v26 的守家版 f48d
  applySettings(ui);
  $('dataFile').addEventListener('change', onDataFile); $('btnCached').onclick = () => loadCachedData(false).catch(e => log('缓存读取失败：' + e.message));
  $('btnHF').onclick = () => onHF().catch(e => log('公开数据：' + e.message)); hfButton();
  $('btnTrain').onclick = onTrain; $('btnResume').onclick = () => onResume(false); $('btnBench').onclick = onBench;
  $('btnStop').onclick = () => { T.stopRequested = true; T.running = false; autoOff(); refreshButtons(); log('正在停止：等 GPU 做完已排队的几步，然后存档…'); };
  $('btnPlay').onclick = onPlay; $('btnPlayBot').onclick = onPlayBot; $('btnRL').onclick = () => onRL(false); $('btnRLRef').onclick = onRLRef; $('btnRLStop').onclick = () => $('btnStop').onclick(); $('btnExport').onclick = onExport; $('impFile').addEventListener('change', onImport); $('btnSave').onclick = () => checkpoint(false); $('btnClear').onclick = onClear;
  showModelInfo(); drawChart();
  const ok = await initGPU();
  log('版本 ' + VERSION + ' · 手写 WebGPU 训练引擎 · 规则特征模型 · 平均权重验证' + (ok ? ' · GPU：' + (T.gpuInfo || '未知') : ''));
  envInfo(); await probeCkpt(); await rlProbe(); refreshButtons(); checkLastRun();
  window.__gio = { D, T, log };
  if (ok) await autoResumeIfNeeded();
}
main().catch(e => { log('✖ 启动失败：' + (e && e.message || e)); console.error(e); });
})();
