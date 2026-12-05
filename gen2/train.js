/* train.js — gen2 主线程：GPU、界面、训练调度（模仿 → 自我对弈自动接力）、自动存档续跑、评估与结论。 */
(function () {
'use strict';
const VER = window.GEN2_VER, $ = (id) => document.getElementById(id), GE = window.GE;
const B = 64;
const CFG = {
  bcEpochs: 0.5, bcLr: 3e-4, bcLrMin: 1e-5, bcWarm: 300, bcClip: 2, valEvery: 1000, botEvery: 5000, valBatches: 32,
  rlGames: 64, rlLr: 1e-4, rlLrMin: 1e-5, rlRounds: 120, rlFrozen: 10, rlClip: 0.5, eps: 0.2, vcoef: 0.5, lambda: 0.9, topFrac: 0.25, epochs: 2,
  evalEvery: 10, evalGames: 64, promote: 0.6, poolMax: 3, tau: 0.999, saveSecs: 180,
};
// ---------- 训练参数（界面上选，存在 localStorage）----------
const PRESET = { vfast: { model: 'S', bc: 0.1, rl: 20, g: 32 }, fast: { model: 'S', bc: 0.25, rl: 50, g: 32 }, std: { model: 'S', bc: 0.5, rl: 120, g: 64 }, strong: { model: 'M', bc: 2, rl: 0, g: 64, rlInf: 1 } };
let PRM = { preset: 'fast', model: 'S', bc: 0.25, rl: 50, g: 32 };
try { const j = JSON.parse(localStorage.getItem('gen2_params') || 'null'); if (j && j.model) PRM = Object.assign(PRM, j); } catch (e) {}
const rlTotal = () => PRM.rl < 0 ? Infinity : PRM.rl;      // rl = -1 表示不停
function applyParams() { CFG.bcEpochs = PRM.bc; CFG.rlRounds = rlTotal(); CFG.rlGames = PRM.g; if (M && DATA && !TEST) M.bcTarget = Math.max(1, Math.ceil(CFG.bcEpochs * DATA.epochSamples / B)); }
const TEST = /[?&]test=1/.test(location.search);      // 只给开发自测用：极小的模型、极短的流程
if (TEST) { GE.PRESETS.T = { name: 'T', C: [8, 8, 8] }; Object.assign(CFG, { valEvery: 20, botEvery: 40, valBatches: 2, rlGames: 4, evalGames: 4, evalEvery: 1, rlFrozen: 1, saveSecs: 20 }); }
const fmt = (x, d) => x == null || !isFinite(x) ? '—' : x.toLocaleString('zh-CN', { maximumFractionDigits: d == null ? 0 : d, minimumFractionDigits: d == null ? 0 : d });
const pct = (x) => x == null || !isFinite(x) ? '—' : (x * 100).toFixed(1) + '%';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function dur(s) { if (!isFinite(s) || s < 0) return '—'; const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return h ? h + ' 小时 ' + m + ' 分' : m + ' 分钟'; }
function log(...a) { const t = $('log'); t.textContent += new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '  ' + a.join(' ') + '\n'; if (t.textContent.length > 60000) t.textContent = t.textContent.slice(-40000); t.scrollTop = t.scrollHeight; console.log(...a); }

// ---------- 本机存档（IndexedDB）----------
let dbp = null;
function db() { return dbp || (dbp = new Promise((res, rej) => { const q = indexedDB.open('gen2', 1); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); })); }
async function put(k, v) { const d = await db(); return new Promise((res, rej) => { const tx = d.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); }
async function get(k) { const d = await db(); return new Promise((res, rej) => { const r = d.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function clearAll() { const d = await db(); return new Promise((res, rej) => { const tx = d.transaction('kv', 'readwrite'); tx.objectStore('kv').clear(); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); }

// ---------- Worker ----------
const W = { w: null, rid: 0, wait: new Map() };
W.call = (cmd, args, tr) => new Promise((res, rej) => { const rid = ++W.rid; W.wait.set(rid, { res, rej }); W.w.postMessage(Object.assign({ cmd, rid }, args || {}), tr || []); });
function startWorker() {
  W.w = new Worker('worker.js?v=' + VER);
  W.w.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === 'progress') { setLine(m.text); return; }
    if (m.type === 'need') { onNeed(m); return; }
    const p = W.wait.get(m.rid); if (!p) return; W.wait.delete(m.rid);
    if (m.error) { const e = Error(m.error); e.stack = m.stack; p.rej(e); } else p.res(m);
  };
  W.w.onerror = (e) => crash('后台线程出错：' + (e.message || e));
}

// ---------- 引擎锁（训练、下棋、观看共用一个 GPU 引擎，按顺序来）----------
let eng = null, device = null;
// 简单的优先队列：观看（hi）先算，训练步排后面
const EQ = { busy: false, hi: [], lo: [] };
function withEng(fn, hi) { return new Promise((res, rej) => { (hi ? EQ.hi : EQ.lo).push({ fn, res, rej }); pumpEng(); }); }
async function pumpEng() {
  if (EQ.busy) return; const it = EQ.hi.shift() || EQ.lo.shift(); if (!it) return; EQ.busy = true;
  try { it.res(await it.fn()); } catch (e) { it.rej(e); } finally { EQ.busy = false; pumpEng(); }
}
let needMode = 'rl';
async function onNeed(m) {
  try {
    const out = await withEng(async () => {
      const r = await eng.act2(m.L, needMode === 'rl' ? 'W' : 'E', needMode === 'rl' ? 0 : 1, m.O, 'O', 1, 1);
      return { aL: r[0], aO: r[1] || null };
    });
    W.w.postMessage({ cmd: 'acts', nid: m.nid, aL: out.aL, aO: out.aO });
    beat();
  } catch (e) { crash('下棋时出错：' + (e.message || e)); }
}

// ---------- 状态 ----------
let M = null;          // 进度（存 IndexedDB 'meta'）
const RUN = { on: false, stopping: false, lastSave: 0, lastBeat: Date.now(), t0: 0, speed: 0, line: '' };
function newMeta(cfgName) { return { ver: VER, cfg: cfgName, phase: 'bc', step: 0, samples: 0, round: 0, secs: 0, hist: { val: [], bot: [], prev: [] }, verdict: null, running: false, poolN: 0, bcTarget: 0, epochSamples: 0 }; }
function beat() { RUN.lastBeat = Date.now(); }
async function save(why) {
  if (!eng || !M) return;
  const [w, e, ad] = await withEng(async () => [await eng.getWeights('W'), await eng.getWeights('E'), await eng.getAdam()]);
  await put('W', w); await put('E', e); await put('M1', ad.m1); await put('M2', ad.m2); M.adamT = ad.t; M.savedAt = Date.now();
  await put('meta', M); RUN.lastSave = Date.now(); if (why) log('已存档（' + why + '）');
}

// ---------- 数据 ----------
let DATA = null;
async function loadData() {
  const files = (await get('files')) || [];
  const sources = [{ url: 'data/hf_games.jsonl.gz', name: '公开高手对局' }, ...files.map(f => ({ file: f.blob, name: f.name }))];
  setLine('读数据…');
  const r = await W.call('load', { sources }); DATA = r.stats;
  const mine = DATA.per.slice(1).reduce((a, p) => a + p.kept, 0);
  $('dataInfo').textContent = '公开高手对局 ' + fmt(DATA.per[0].kept) + ' 局' + (files.length ? ' · 我的对局 ' + fmt(mine) + ' 局' : '') + '（双方都在 80% 以上的回合里走子，地图 ≤ 24）';
  log('数据：读了 ' + DATA.read + ' 局，留下 ' + DATA.kept + ' 局（训练 ' + DATA.train + '，验证 ' + DATA.val + '），每遍约 ' + fmt(DATA.epochSamples) + ' 个样本');
  setLine('');
}
// 预取：同时保持 3 个批次在路上
const PF = { q: [] };
function prefetch() { while (PF.q.length < 3) PF.q.push(W.call('bc', { B })); }
async function nextBatch() { prefetch(); const r = await PF.q.shift(); prefetch(); return r.batch; }

// ---------- 模型 ----------
async function buildEngine(name) {
  if (!device) { device = await GE.createDevice(); device.lost.then((info) => crash('GPU 断开了：' + (info && info.message || ''))); }
  if (eng) eng.destroy();
  eng = await GE.Engine.create(device, GE.PRESETS[name], B);
  $('modelInfo').textContent = name + ' · ' + fmt(GE.paramCount(GE.PRESETS[name]) / 1e4) + ' 万参数 · 显存约 ' + fmt(eng.bytes / 1048576) + ' MB';
  return eng;
}
async function bench(name) {      // 用真数据测 12 步的速度（样本/秒）
  await buildEngine(name);
  const bts = []; for (let i = 0; i < 4; i++) bts.push(await nextBatch());
  const o = { mode: 0, lr: 0, clip: 1, vcoef: 1 };
  for (let i = 0; i < 2; i++) eng.trainStep(bts[i % 4], o); await eng.done();
  const t0 = performance.now(); for (let i = 0; i < 12; i++) { eng.trainStep(bts[i % 4], o); if (i % 3 === 2) await eng.done(); } await eng.done();
  return 12 * B / ((performance.now() - t0) / 1000);
}
async function restoreOrCreate() {
  const meta = await get('meta');
  if (meta && meta.cfg && GE.PRESETS[meta.cfg]) {
    await buildEngine(meta.cfg);
    const w = await get('W'), e = await get('E'), m1 = await get('M1'), m2 = await get('M2');
    if (w && w.length === eng.n) { eng.setWeights('W', w); eng.setWeights('E', e && e.length === eng.n ? e : w); if (m1 && m2) eng.setAdam({ m1, m2, t: meta.adamT || 0 }); M = meta; log('读到本机存档：' + phaseName() + '，第 ' + fmt(M.step) + ' 步' + (M.phase === 'rl' ? '，第 ' + M.round + ' 轮' : '')); return; }
  }
  M = null;
}
function phaseName() { return !M ? '准备中' : M.phase === 'bc' ? '第 1 阶段 · 模仿高手' : M.phase === 'done' ? '训练完成' : '第 2 阶段 · 自我对弈'; }

// ---------- 训练 ----------
let lastDone = Promise.resolve(), lastYield = 0;
async function maybeYield() { if (performance.now() - lastYield > 50) { await sleep(0); lastYield = performance.now(); } }
async function step(bt, o) {
  await withEng(async () => { eng.trainStep(bt, o); const p = eng.done(); await lastDone; lastDone = p; });
}
const cosLr = (t, T, a, b) => b + (a - b) * 0.5 * (1 + Math.cos(Math.PI * Math.min(1, t / Math.max(1, T))));

async function start() {
  if (RUN.on) return; RUN.on = true; RUN.stopping = false; $('btnRun').textContent = '暂停'; $('status').textContent = '训练中';
  wake(true);
  try {
    if (!M) {
      if (TEST) { await buildEngine('T'); M = newMeta('T'); } else {
      await buildEngine(PRM.model); M = newMeta(PRM.model); log('开始：' + PRM.model + ' 档模型，模仿 ' + PRM.bc + ' 遍数据，自我对弈 ' + (isFinite(rlTotal()) ? rlTotal() + ' 轮' : '不停') + '，每轮 ' + PRM.g + ' 局'); }
    }
    M.running = true; M.epochSamples = DATA.epochSamples; applyParams(); if (TEST) M.bcTarget = 60; if (M.phase === 'done' && M.round < CFG.rlRounds) M.phase = 'rl';
    await put('meta', M); RUN.t0 = performance.now(); RUN.lastSave = Date.now();
    while (RUN.on && !RUN.stopping && M.phase !== 'done') { if (M.phase === 'bc') await bcLoop(); else if (M.round >= CFG.rlRounds) { M.phase = 'done'; log('训练完成：自我对弈 ' + M.round + ' 轮'); } else await rlRound(); }
  } catch (e) { crash('训练出错：' + (e.message || e) + (e.stack ? '\n' + e.stack : '')); return; }
  RUN.on = false; M.running = false; const fin = M.phase === 'done'; await save(fin ? '训练完成' : '暂停'); $('btnRun').textContent = fin ? '已练完' : '继续训练'; $('btnRun').disabled = false; $('status').textContent = fin ? '练完了' : '已暂停'; setLine(''); wake(false); render();
}
function stop() { if (!RUN.on) return; RUN.stopping = true; $('btnRun').disabled = true; $('btnRun').textContent = '正在停…'; setTimeout(() => { $('btnRun').disabled = false; }, 1500); }

async function bcLoop() {
  let tS = performance.now(), nS = 0;
  while (!RUN.stopping && M.phase === 'bc') {
    const bt = await nextBatch(); if (!bt.B) continue;
    const t = M.step, lr = t < CFG.bcWarm ? CFG.bcLr * (t + 1) / CFG.bcWarm : cosLr(t - CFG.bcWarm, M.bcTarget - CFG.bcWarm, CFG.bcLr, CFG.bcLrMin);
    await step(bt, { mode: 0, lr, clip: CFG.bcClip, vcoef: 1, tau: CFG.tau });
    M.step++; M.samples += bt.B; nS += bt.B; beat();
    if (M.step % 50 === 0) {
      const now = performance.now(); RUN.speed = nS / ((now - tS) / 1000); try { localStorage.setItem('gen2_sp_' + M.cfg, String(Math.round(RUN.speed))); } catch (e) {} M.secs += (now - tS) / 1000; tS = now; nS = 0;
      const met = await withEng(() => eng.readMetrics());
      if (met[4] > 0) { RUN.trainAcc = met[1] / met[4]; RUN.loss = met[0] / met[4]; RUN.gnorm = met[5] / Math.max(1, met[6]); }
      if (M.step % 1000 === 0) log('第 ' + M.step + ' 步：策略损失 ' + fmt(RUN.loss, 3) + '，训练猜中 ' + pct(RUN.trainAcc) + '，梯度范数 ' + fmt(RUN.gnorm, 2) + '，学习率 ' + lr.toExponential(1));
      render();
    }
    if (M.step % CFG.valEvery === 0) await validate();
    if (M.step % CFG.botEvery === 0) await evalBot(32);
    if (Date.now() - RUN.lastSave > CFG.saveSecs * 1000) await save();
    if (M.step >= M.bcTarget) {
      log('模仿阶段完成：' + fmt(M.step) + ' 步');
      await validate(); await evalBot();
      const e = await withEng(() => eng.getWeights('E'));
      await put('pool', [e]); M.poolN = 1; M.phase = 'rl'; M.round = 0;
      await withEng(async () => { eng.copyWeights('E', 'W'); eng.resetAdam(); });
      await W.call('rlReset'); await save('进入自我对弈'); render(); return;
    }
    await maybeYield();
  }
}
async function validate() {
  setLine('验证中…'); await W.call('valReset'); let n = 0, c = 0, v = 0;
  for (let k = 0; k < CFG.valBatches; k++) {
    const r = await W.call('valNext', { B }); const bt = r.batch; if (!bt.B) continue;
    const st = await withEng(() => eng.evalBatch(bt, 'E'));
    for (let i = 0; i < bt.B; i++) { c += st[i * 4 + 1]; v += st[i * 4 + 3]; } n += bt.B; beat();
  }
  const top1 = c / Math.max(1, n), vm = v / Math.max(1, n);
  M.hist.val.push({ x: M.step, top1, vmse: vm }); log('验证（平均权重，' + n + ' 个局面）：猜中 ' + pct(top1) + '，价值误差 ' + fmt(vm, 3));
  bcVerdict(); setLine(''); render();
}
function wilson(w, n) { if (!n) return [0, 1]; const z = 1.96, p = w / n, d = 1 + z * z / n, c = p + z * z / (2 * n), r = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [(c - r) / d, (c + r) / d]; }
async function evalGames(opp, label, n) {
  setLine('评估：' + label + '…'); needMode = 'eval';
  try { const r = (await W.call('eval', { opp, n: n || CFG.evalGames })).res; const w = r.wins + 0.5 * r.draws, [lo, hi] = wilson(w, r.n); return { x: M.phase === 'bc' ? M.step : M.round, phase: M.phase, wr: w / r.n, lo, hi, ...r }; }
  finally { needMode = 'rl'; setLine(''); }
}
async function evalBot(n) {
  n = n || CFG.evalGames; const r = await evalGames('bot', '对规则 bot ' + n + ' 局', n); M.hist.bot.push(r);
  log('对规则 bot：' + r.wins + ' 胜 ' + r.losses + ' 负 ' + r.draws + ' 平，胜率 ' + pct(r.wr) + '（95% 区间 ' + pct(r.lo) + '–' + pct(r.hi) + '）'); render();
}
function bcVerdict() {
  const h = M.hist.val; if (h.length < 2) { M.verdict = { word: '还看不出来', cls: '', why: '再验证一次就能比较。' }; return; }
  const a = h[h.length - 2].top1, b = h[h.length - 1].top1, d = (b - a) * 100;
  M.verdict = d >= 0.3 ? { word: '变强了', cls: 'good', why: '猜中高手走法的比例从 ' + pct(a) + ' 到 ' + pct(b) + '（模仿阶段看这个）。' }
    : d <= -0.3 ? { word: '变弱了', cls: 'bad', why: '猜中率从 ' + pct(a) + ' 掉到 ' + pct(b) + '。偶尔一次没关系，连着掉就该看看日志。' }
    : { word: '没变化', cls: '', why: '猜中率 ' + pct(b) + '，和上次差不到 0.3 个百分点。模仿后期涨得慢是正常的。' };
}

async function rlRound() {
  const pool = (await get('pool')) || [];
  if (!pool.length) { pool.push(await withEng(() => eng.getWeights('E'))); await put('pool', pool); }
  const k = Math.floor(Math.random() * pool.length); await withEng(async () => eng.setWeights('O', pool[k]));
  const frozen = M.round < CFG.rlFrozen, lr = cosLr(M.round, isFinite(CFG.rlRounds) ? CFG.rlRounds : 1000, CFG.rlLr, CFG.rlLrMin) * (M.lrScale || 1);
  setLine('第 ' + (M.round + 1) + ' 轮：自我对弈（对手：池子里第 ' + (k + 1) + ' 个）');
  needMode = 'rl'; const t0 = performance.now();
  const st = (await W.call('rlRound', { target: CFG.rlGames, G: CFG.rlGames, opp: 'net', lambda: CFG.lambda, topFrac: CFG.topFrac })).stats;
  const tot = (await W.call('ppoStart', { epochs: CFG.epochs })).total; let n = 0, tS = performance.now();
  setLine('第 ' + (M.round + 1) + ' 轮：更新模型' + (frozen ? '（主干冻结，只调输出头）' : ''));
  for (;;) {
    if (RUN.stopping) break;
    const bt = (await W.call('ppoNext', { B })).batch; if (!bt.B) break;
    await step(bt, { mode: 1, lr, clip: CFG.rlClip, eps: CFG.eps, vcoef: CFG.vcoef, frozen, tau: CFG.tau }); n += bt.B; M.step++; beat(); await maybeYield();
    if (bt.B < B) break;
  }
  const met = await withEng(() => eng.readMetrics()); const secs = (performance.now() - t0) / 1000; M.secs += secs;
  RUN.speed = n / Math.max(0.001, (performance.now() - tS) / 1000); try { localStorage.setItem('gen2_rlg_' + M.cfg, String(secs / Math.max(1, st.games))); } catch (e) {}
  if (RUN.stopping) return;
  M.round++;
  const clipF = met[4] ? met[2] / met[4] : 0;
  log('第 ' + M.round + ' 轮：' + st.games + ' 局（胜 ' + st.wins + ' 负 ' + st.losses + ' 平 ' + st.draws + '，平均 ' + fmt(st.avgLen / 2) + ' 回合），选了 ' + st.selected + ' / ' + st.steps + ' 步，训练 ' + n + ' 个样本，裁剪 ' + pct(clipF) + '，用时 ' + fmt(secs) + ' 秒' + (frozen ? '（主干冻结）' : ''));
  if (M.round % CFG.evalEvery === 0) {
    const pool2 = (await get('pool')) || []; await withEng(async () => eng.setWeights('O', pool2[pool2.length - 1]));
    const rp = await evalGames('net', '对上一版 ' + CFG.evalGames + ' 局'); M.hist.prev.push(rp);
    log('对上一版：' + rp.wins + ' 胜 ' + rp.losses + ' 负 ' + rp.draws + ' 平，胜率 ' + pct(rp.wr) + '（' + pct(rp.lo) + '–' + pct(rp.hi) + '）');
    await evalBot(); rlVerdict(rp);
    if (rp.hi < 0.5) {     // 明显比上一版差：退回上一版，学习率减半（自我对弈不会把模型越练越差）
      const best = pool2[pool2.length - 1]; await withEng(async () => { eng.setWeights('W', best); eng.setWeights('E', best); eng.resetAdam(); });
      M.lrScale = Math.max(0.125, (M.lrScale || 1) * 0.5); M.rollbacks = (M.rollbacks || 0) + 1;
      log('这 ' + CFG.evalEvery + ' 轮练坏了（对上一版胜率 ' + pct(rp.wr) + '），退回上一版，学习率减半');
      M.verdict = { word: '退回上一版', cls: 'bad', why: '最近 ' + CFG.evalEvery + ' 轮让它变弱了（对上一版胜率 ' + pct(rp.wr) + '，区间整体低于 50%），已经退回去，学习率减半接着练。' };
    }
    if (rp.wr >= CFG.promote) { const e = await withEng(() => eng.getWeights('E')); pool2.push(e); while (pool2.length > CFG.poolMax) pool2.shift(); await put('pool', pool2); M.poolN = pool2.length; log('新版本胜率过 ' + pct(CFG.promote) + '，进对手池（现在 ' + pool2.length + ' 个）'); }
  }
  if (M.round % 5 === 0 || Date.now() - RUN.lastSave > CFG.saveSecs * 1000) await save();
  render();
}
function rlVerdict(rp) {
  const b = M.hist.bot, bt = b.length ? b[b.length - 1] : null;
  const extra = bt ? ' 对规则 bot 胜率 ' + pct(bt.wr) + '。' : '';
  M.verdict = rp.lo > 0.5 ? { word: '变强了', cls: 'good', why: '对上一版胜率 ' + pct(rp.wr) + '，95% 区间 ' + pct(rp.lo) + '–' + pct(rp.hi) + ' 整体高于 50%。' + extra }
    : rp.hi < 0.5 ? { word: '变弱了', cls: 'bad', why: '对上一版胜率 ' + pct(rp.wr) + '，区间整体低于 50%。' + extra }
    : { word: '没变化', cls: '', why: '对上一版胜率 ' + pct(rp.wr) + '（' + pct(rp.lo) + '–' + pct(rp.hi) + '），还分不出高下。' + extra };
}

// ---------- 参数界面 ----------
function estimate() {
  if (!DATA) return '读数据中…';
  const model = M ? M.cfg : PRM.model, sp = +localStorage.getItem('gen2_sp_' + model) || 0, sg = +localStorage.getItem('gen2_rlg_' + model) || 0;
  const bcN = Math.ceil(PRM.bc * DATA.epochSamples), bcLeft = Math.max(0, bcN - (M && M.phase === 'bc' ? M.samples : M ? bcN : 0));
  const rlLeft = isFinite(rlTotal()) ? Math.max(0, rlTotal() - (M ? M.round : 0)) : Infinity;
  const head = '模仿 ' + fmt(bcN / 1e4) + ' 万个样本 · 自我对弈 ' + (isFinite(rlTotal()) ? rlTotal() + ' 轮 × ' + PRM.g + ' 局' : '不停（每轮 ' + PRM.g + ' 局）');
  if (!sp) return head + '。第一次跑，开始后会按实际速度估时间。';
  const t1 = bcLeft / sp; if (!isFinite(rlLeft)) return head + '。模仿还要约 ' + dur(t1) + '，之后一直练，想停就点暂停。';
  if (!sg) return head + '。模仿还要约 ' + dur(t1) + '；自我对弈的速度第一轮后才知道。';
  return head + '。还要约 ' + dur(t1 + rlLeft * PRM.g * sg) + '（按这台 iPad 上次的速度）。';
}
function paramUI() {
  const set = (id, v) => { for (const b of $(id).children) b.classList.toggle('on', b.dataset.v === String(v)); };
  set('pPreset', PRM.preset); set('pModel', M ? M.cfg : PRM.model); set('pBc', PRM.bc); set('pRl', PRM.rl); set('pG', PRM.g);
  for (const b of $('pModel').children) b.disabled = !!M;
  $('pModelNote').textContent = M ? '换模型要先点下面的“重来”' : '';
  $('pEst').textContent = estimate();
  if (!RUN.on && M && !crashing) { const fin = M.phase === 'done' && M.round >= rlTotal(); $('btnRun').disabled = fin; $('btnRun').textContent = fin ? '已练完' : '继续训练'; }
}
function onParam(id, key) {
  $(id).onclick = (e) => { const b = e.target.closest('button'); if (!b || b.disabled) return; const v = b.dataset.v;
    if (key === 'preset') { if (v !== 'custom') { const p = PRESET[v]; PRM = { preset: v, model: M ? M.cfg : p.model, bc: p.bc, rl: p.rlInf ? -1 : p.rl, g: p.g }; } else PRM.preset = 'custom'; }
    else { PRM[key] = key === 'model' ? v : +v; PRM.preset = 'custom'; }
    try { localStorage.setItem('gen2_params', JSON.stringify(PRM)); } catch (err) {}
    applyParams(); paramUI(); render(); };
}

// ---------- 界面 ----------
function setLine(t) { RUN.line = t || ''; render(); }
function render() {
  if ($('pEst')) paramUI();
  $('phase').textContent = phaseName();
  if (!M) { $('progL').textContent = RUN.line || (DATA ? '左下角选好参数，点“开始训练”：先模仿高手，学完自动进自我对弈，练够轮数自动停。' : '—'); $('prog').style.width = '0'; return; }
  let p = 0, rem = NaN;
  if (M.phase === 'bc') { p = M.step / Math.max(1, M.bcTarget); if (RUN.speed > 0) rem = (M.bcTarget - M.step) * B / RUN.speed; }
  else p = M.phase === 'done' ? 1 : isFinite(CFG.rlRounds) ? M.round / CFG.rlRounds : 0;
  $('prog').style.width = (Math.min(1, p) * 100).toFixed(2) + '%';
  $('progL').textContent = RUN.line || (M.phase === 'bc' ? '模仿进度 ' + (p * 100).toFixed(1) + '%' : M.phase === 'done' ? '练完了，可以去“观看”看它下，或者导出权重' : '自我对弈 第 ' + M.round + (isFinite(CFG.rlRounds) ? ' / ' + CFG.rlRounds : '') + ' 轮 · 对手池 ' + (M.poolN || 1) + ' 个');
  $('progR').textContent = M.phase === 'bc' && RUN.on ? '还要约 ' + dur(rem) : (M.secs ? '累计 ' + dur(M.secs) : '');
  $('sSpeed').textContent = RUN.speed ? fmt(RUN.speed) : '—';
  const v = M.hist.val[M.hist.val.length - 1];
  $('sAcc').textContent = v ? pct(v.top1) : '—';
  const bt = M.hist.bot[M.hist.bot.length - 1]; $('sBot').textContent = bt ? pct(bt.wr) : '—'; $('sBotU').textContent = bt ? '±' + ((bt.hi - bt.lo) * 50).toFixed(0) + ' 个百分点' : '胜率';
  $('sDone').textContent = M.phase === 'bc' ? fmt(M.step) : fmt(M.round); $('sDoneU').textContent = M.phase === 'bc' ? '步（每步 ' + B + ' 个局面）' : '轮自我对弈';
  const vd = M.verdict; $('verdict').textContent = vd ? vd.word : '—'; $('verdict').className = 'verdict ' + (vd ? vd.cls : ''); $('verdictWhy').textContent = vd ? vd.why : '开始训练后，每隔一段会自动评估一次。';
  chart();
}
function chart() {
  const cv = $('chart'), dpr = Math.min(2, devicePixelRatio || 1), w = cv.clientWidth, h = cv.clientHeight; if (!w) return;
  cv.width = w * dpr; cv.height = h * dpr; const c = cv.getContext('2d'); c.scale(dpr, dpr); c.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement), ink = css.getPropertyValue('--ink').trim(), mut = css.getPropertyValue('--mut').trim(), line = css.getPropertyValue('--line').trim();
  const rl = M && M.phase === 'rl' && M.hist.prev.length;
  const series = rl ? [{ name: '对上一版', color: ink, pts: M.hist.prev.map(p => [p.x, p.wr]) }, { name: '对规则 bot', color: '#3e63dd', pts: M.hist.bot.filter(p => p.phase === 'rl').map(p => [p.x, p.wr]) }]
    : [{ name: '猜中高手（验证集）', color: ink, pts: M ? M.hist.val.map(p => [p.x, p.top1]) : [] }, { name: '对规则 bot 胜率', color: '#3e63dd', pts: M ? M.hist.bot.filter(p => p.phase !== 'rl').map(p => [p.x, p.wr]) : [] }];
  $('legend').innerHTML = series.map(s => '<span><i style="background:' + s.color + '"></i>' + s.name + '</span>').join('') + (rl ? '<span>横轴：轮</span>' : '<span>横轴：步</span>');
  const all = series.flatMap(s => s.pts); const L = 34, R = 8, T = 8, Bm = 18;
  c.font = '11px -apple-system, system-ui'; c.fillStyle = mut; c.strokeStyle = line; c.lineWidth = 1;
  for (const y of [0, 0.25, 0.5, 0.75, 1]) { const yy = T + (1 - y) * (h - T - Bm); c.beginPath(); c.setLineDash(y === 0.5 && rl ? [4, 4] : []); c.moveTo(L, yy); c.lineTo(w - R, yy); c.stroke(); c.fillText((y * 100) + '%', 2, yy + 4); }
  c.setLineDash([]);
  if (!all.length) { c.fillText('还没有数据', L + 8, h / 2); return; }
  const x0 = Math.min(...all.map(p => p[0])), x1 = Math.max(...all.map(p => p[0]), x0 + 1);
  const X = (x) => L + (x - x0) / (x1 - x0) * (w - L - R), Y = (y) => T + (1 - y) * (h - T - Bm);
  c.fillText(fmt(x0), L, h - 4); const t1 = fmt(x1); c.fillText(t1, w - R - c.measureText(t1).width, h - 4);
  for (const s of series) { if (!s.pts.length) continue; c.strokeStyle = s.color; c.fillStyle = s.color; c.lineWidth = 2; c.beginPath(); s.pts.forEach((p, i) => i ? c.lineTo(X(p[0]), Y(p[1])) : c.moveTo(X(p[0]), Y(p[1]))); c.stroke();
    const lp = s.pts[s.pts.length - 1]; c.beginPath(); c.arc(X(lp[0]), Y(lp[1]), 3, 0, 7); c.fill(); }
}

// ---------- 防锁屏 / 出错自动续跑 ----------
let wl = null;
async function wake(on) { try { if (on && 'wakeLock' in navigator) { wl = await navigator.wakeLock.request('screen'); } else if (!on && wl) { await wl.release(); wl = null; } } catch (e) {} }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && RUN.on) wake(true); });
let crashing = false;
function crash(msg) {
  if (crashing) return; crashing = true; log('✖ ' + msg);
  let c = []; try { c = JSON.parse(localStorage.getItem('gen2_crash') || '[]'); } catch (e) {}
  c = c.filter(t => Date.now() - t < 10 * 60 * 1000); c.push(Date.now()); localStorage.setItem('gen2_crash', JSON.stringify(c));
  $('status').textContent = '出错了';
  if (M && M.running && c.length <= 4) { setLine('出错了，3 秒后自动刷新并接着练（最近的存档）'); setTimeout(() => location.reload(), 3000); }
  else { setLine('出错了，连续出错太多次，先停下。看看日志，然后点“继续训练”。'); RUN.on = false; $('btnRun').textContent = '继续训练'; $('btnRun').disabled = false; if (M) { M.running = false; put('meta', M); } }
}
window.addEventListener('error', (e) => { if (RUN.on) crash('页面出错：' + (e.message || e)); });
window.addEventListener('unhandledrejection', (e) => { if (RUN.on) crash('页面出错：' + ((e.reason && e.reason.message) || e.reason)); });
setInterval(() => { if (RUN.on && !RUN.stopping && Date.now() - RUN.lastBeat > 150000) crash('超过 2.5 分钟没有进展'); }, 15000);

// ---------- 导入 / 导出 / 加数据 / 重来 ----------
function f32ToB64(f) { const u8 = new Uint8Array(f.buffer, f.byteOffset, f.byteLength); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
function b64ToF32(b) { const s = atob(b), u8 = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i); return new Float32Array(u8.buffer); }
async function onExport() {
  if (!eng || !M) { alert('还没有模型。'); return; }
  const e = await withEng(() => eng.getWeights('E'));
  const j = { format: 'gen2-weights', ver: VER, cfg: GE.PRESETS[M.cfg], phase: M.phase, step: M.step, round: M.round, note: '平均权重（EMA）', w: f32ToB64(e) };
  const blob = new Blob([JSON.stringify(j)], { type: 'application/json' }), name = 'gen2-' + M.cfg + '-' + (M.phase === 'bc' ? 'step' + M.step : 'round' + M.round) + '.json';
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file] }); return; } catch (err) { if (err.name === 'AbortError') return; } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
async function onImport(ev) {
  const f = ev.target.files[0]; ev.target.value = ''; if (!f) return;
  if (RUN.on) { alert('先暂停训练再导入。'); return; }
  try {
    const j = JSON.parse(await f.text()); if (j.format !== 'gen2-weights' || !j.cfg) throw Error('不是 gen2 导出的权重文件');
    const name = j.cfg.name; if (!GE.PRESETS[name]) throw Error('不认识的模型大小 ' + name);
    const w = b64ToF32(j.w); await buildEngine(name); if (w.length !== eng.n) throw Error('权重大小不对');
    eng.setWeights('W', w); eng.setWeights('E', w); eng.resetAdam();
    M = newMeta(name); M.phase = j.phase === 'rl' ? 'rl' : 'bc'; M.step = j.step || 0; M.round = j.round || 0;
    if (M.phase === 'rl') { await put('pool', [w]); M.poolN = 1; await W.call('rlReset'); }
    await save('导入 ' + f.name); log('导入完成：' + f.name); render();
  } catch (e) { alert('导入失败：' + e.message); }
}
async function onAdd(ev) {
  const fs = Array.from(ev.target.files || []); ev.target.value = ''; if (!fs.length) return;
  if (RUN.on) { alert('先暂停训练再加数据。'); return; }
  const files = (await get('files')) || []; for (const f of fs) files.push({ name: f.name, blob: f });
  await put('files', files); log('加入 ' + fs.length + ' 个文件，重新读数据'); await loadData(); render();
}
async function onReset() {
  if (RUN.on) { alert('先暂停训练。'); return; }
  if (!confirm('清掉本机的模型和训练进度，从头开始？（你加的对局文件会保留）')) return;
  const files = await get('files'); await clearAll(); if (files) await put('files', files);
  M = null; if (eng) { eng.destroy(); eng = null; } await W.call('rlReset'); log('已清空，从头开始'); render();
}

// ---------- 启动 ----------
async function main() {
  $('tabTrain').onclick = () => { $('tabTrain').classList.add('on'); $('tabWatch').classList.remove('on'); $('pTrain').classList.remove('hide'); $('pWatch').classList.add('hide'); render(); };
  $('tabWatch').onclick = () => { $('tabWatch').classList.add('on'); $('tabTrain').classList.remove('on'); $('pWatch').classList.remove('hide'); $('pTrain').classList.add('hide'); if (window.VIEW) window.VIEW.show(); };
  $('btnRun').onclick = () => RUN.on ? stop() : start();
  onParam('pPreset', 'preset'); onParam('pModel', 'model'); onParam('pBc', 'bc'); onParam('pRl', 'rl'); onParam('pG', 'g');
  $('btnExport').onclick = onExport; $('btnImport').onclick = () => $('fileImport').click(); $('fileImport').onchange = onImport;
  $('btnAdd').onclick = () => $('fileAdd').click(); $('fileAdd').onchange = onAdd; $('btnReset').onclick = onReset;
  window.addEventListener('resize', () => chart());
  log('gen2 v' + VER);
  try {
    startWorker(); await loadData();
    if (!navigator.gpu) throw Error('这个浏览器没有 WebGPU');
    await restoreOrCreate();
    const fin = M && M.phase === 'done' && M.round >= rlTotal(); $('btnRun').disabled = !!fin; $('btnRun').textContent = fin ? '已练完' : M ? '继续训练' : '开始训练'; $('status').textContent = fin ? '练完了' : M ? '已暂停' : '还没开始';
    render();
    if (M && M.running) { log('上次没停就关了（或出错刷新），自动接着练'); start(); }
  } catch (e) { log('✖ ' + (e.message || e)); $('status').textContent = '没法开始'; setLine(e.message || String(e)); }
}
window.APP = { withEng, withEngHi: (fn) => withEng(fn, true), getEng: () => eng, worker: W, log, buildEngineIfNeeded: async () => { if (!eng) { if (!M) throw Error('还没有模型：先在“训练”里开始训练或导入权重'); } return eng; } };
main();
})();
