/* viewer.js — 对局观看 / 录像：导入模型权重，在真实地图上让 AI 下棋，倍速回放，导出 MP4（WebCodecs H.264 + 自带的极简 MP4 封装）
 * 依赖训练页的 ../sim.js（模拟器）、../engine.js（WebGPU 推理）、../data.js（权重文件、选步）。 */
(function () {
'use strict';
const $ = (id) => document.getElementById(id);
const { P } = GIO, SMW = GEngine.SMW, SCB = GEngine.SCB;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const _mc = new MessageChannel(), _mq = []; _mc.port1.onmessage = () => { const f = _mq.shift(); if (f) f(); };
const yieldNow = () => new Promise(r => { _mq.push(r); _mc.port2.postMessage(0); });
const FONT = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif';
const SPEEDS = [0.5, 1, 2, 4, 8, 16, 32, 64];
const COL = { bg: '#0f1218', panel: '#181c25', ink: '#eef0f5', mut: '#98a2b3', gap: '#0b0d12', empty: '#c8ccd3', fog: '#262a33', fogObst: '#3b404b', mount: '#9ba1ab', city: '#6c737f',
  p: ['#e8453c', '#3f74f0'], pName: ['红方', '蓝方'] };
const V = { dev: null, models: [null, null], maps: [], mapIdx: -1, game: null, gen: 0, pos: 0, playing: false, speed: 4, view: 'all', arrows: true, dirty: true, drawnFi: -1, drawnLast: -1,
  exporting: false, cancelExport: false, seeking: false, blob: null, blobName: '' };

function log(...a) { const t = $('log'); t.value += '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + a.join(' ') + '\n'; t.scrollTop = t.scrollHeight; }
const esc = (s) => String(s).replace(/[<&]/g, c => c === '<' ? '&lt;' : '&amp;');

// ---------- 本机缓存（和训练页同一个数据库：训练页载入过数据，这里直接用里面的地图）----------
function idb() { return new Promise((res, rej) => { const q = indexedDB.open('gio-train', 1); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
async function idbGet(k) { const db = await idb(); try { return await new Promise((res, rej) => { const r = db.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); } finally { db.close(); } }

// ---------- 地图 ----------
function toMap(rec) {
  if (!rec || !rec.generals || rec.generals.length !== 2 || !(rec.width <= P && rec.height <= P)) return null;
  return { id: String(rec.id || ''), w: rec.width, h: rec.height, generals: rec.generals.slice(), mountains: Int16Array.from(rec.mountains || []), cities: Int16Array.from(rec.cities || []),
    cityArmies: Int32Array.from(rec.city_armies || []), label: '真实地图 ' + rec.width + '×' + rec.height + (rec.id ? ' · 原局 ' + rec.id : '') };
}
async function parseMaps(blob, limit, onProgress) {      // 只读前 limit 局（地图够用就行，不用把整个文件解析完）
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  let stream = blob.stream(); if (head[0] === 0x1f && head[1] === 0x8b) stream = stream.pipeThrough(new DecompressionStream('gzip'));
  const rd = stream.pipeThrough(new TextDecoderStream()).getReader(), out = []; let buf = '';
  const take = (line) => { line = line.trim(); if (!line) return; try { const m = toMap(JSON.parse(line)); if (m) out.push(m); } catch (e) {} };
  while (out.length < limit) {
    const { value, done } = await rd.read(); if (done) { take(buf); break; }
    buf += value; let i;
    while (out.length < limit && (i = buf.indexOf('\n')) >= 0) { take(buf.slice(0, i)); buf = buf.slice(i + 1); }
    if (onProgress) onProgress(out.length);
  }
  try { await rd.cancel(); } catch (e) {}
  return out;
}
function randomMap(rng) {             // 没有数据时用：随机山（约 22%）、中立城市（40–50 兵）、两个王城相距足够远且连通
  for (let tries = 0; tries < 500; tries++) {
    const w = 17 + ((rng() * 7) | 0), h = 17 + ((rng() * 7) | 0), n = w * h, mnt = new Uint8Array(n), cm = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (rng() < 0.22) mnt[i] = 1;
    const rc = (i) => [(i / w) | 0, i % w], free = () => { for (let k = 0; k < 2000; k++) { const i = (rng() * n) | 0; if (!mnt[i] && !cm[i]) return i; } return -1; };
    const g0 = free(); if (g0 < 0) continue; let g1 = -1;
    for (let k = 0; k < 400 && g1 < 0; k++) { const c = free(); if (c < 0) break; const [r0, c0] = rc(g0), [r1, c1] = rc(c); if (Math.abs(r0 - r1) + Math.abs(c0 - c1) >= Math.max(14, (w + h) * 0.55)) g1 = c; }
    if (g1 < 0) continue;
    for (const g of [g0, g1]) { const [r, c] = rc(g); for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { const rr = r + dr, cc = c + dc; if (rr >= 0 && rr < h && cc >= 0 && cc < w) mnt[rr * w + cc] = 0; } }
    const cities = [], arm = [], nc = Math.round(n / 45);
    for (let k = 0; k < nc; k++) { const c = free(); if (c < 0 || c === g0 || c === g1) continue; const [r, cc] = rc(c), [r0, c0] = rc(g0), [r1, c1] = rc(g1); if (Math.abs(r - r0) + Math.abs(cc - c0) < 3 || Math.abs(r - r1) + Math.abs(cc - c1) < 3) continue; cm[c] = 1; cities.push(c); arm.push(40 + ((rng() * 11) | 0)); }
    const seen = new Uint8Array(n), q = [g0]; seen[g0] = 1;
    for (let qi = 0; qi < q.length; qi++) { const [r, c] = rc(q[qi]); for (const [dr, dc] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) { const rr = r + dr, cc = c + dc; if (rr < 0 || rr >= h || cc < 0 || cc >= w) continue; const j = rr * w + cc; if (!seen[j] && !mnt[j]) { seen[j] = 1; q.push(j); } } }
    if (!seen[g1]) continue;
    const mts = []; for (let i = 0; i < n; i++) if (mnt[i]) mts.push(i);
    return { id: 'random', w, h, generals: [g0, g1], mountains: Int16Array.from(mts), cities: Int16Array.from(cities), cityArmies: Int32Array.from(arm), label: '随机地图 ' + w + '×' + h };
  }
  throw Error('随机地图生成失败');
}
async function loadMaps() {
  const src = $('mapSrc').value; $('mapFileLbl').style.display = src === 'file' ? '' : 'none';
  if (src === 'random') { V.maps = []; $('mapInfo').innerHTML = '每局随机生成一张地图（17–23 格见方，约 22% 是山）。'; refresh(); return; }
  if (src === 'file') { $('mapInfo').textContent = V.maps.length && V.mapsFrom === 'file' ? $('mapInfo').textContent : '选一个对局数据文件（.jsonl 或 .jsonl.gz，训练页用的那种）。'; refresh(); return; }
  $('mapInfo').textContent = '正在读训练页缓存的对局数据…';
  try {
    const d = await idbGet('data');
    if (!d || !d.buf) { V.maps = []; $('mapInfo').innerHTML = '<span class="warn">这个浏览器里没有训练页缓存的数据。</span>可以选一个数据文件，或者用随机地图。'; refresh(); return; }
    const t0 = performance.now(); V.maps = await parseMaps(new Blob([d.buf]), 3000); V.mapsFrom = 'cache';
    $('mapInfo').innerHTML = '<span class="ok">从训练页缓存读到 ' + V.maps.length + ' 张真实地图</span>（' + esc(d.name || '') + '，用时 ' + ((performance.now() - t0) / 1000).toFixed(1) + ' 秒）。每局随机挑一张。';
  } catch (e) { V.maps = []; $('mapInfo').innerHTML = '<span class="bad">读缓存失败：' + esc(e.message || e) + '</span>'; }
  refresh();
}
async function onMapFile(ev) {
  const f = ev.target.files[0]; if (!f) return; ev.target.value = '';
  $('mapInfo').textContent = '正在读 ' + f.name + '…';
  try { const t0 = performance.now(); V.maps = await parseMaps(f, 3000, (n) => { $('mapInfo').textContent = '正在读 ' + f.name + '… ' + n + ' 张'; }); V.mapsFrom = 'file';
    $('mapInfo').innerHTML = V.maps.length ? '<span class="ok">读到 ' + V.maps.length + ' 张真实地图</span>（' + esc(f.name) + '，用时 ' + ((performance.now() - t0) / 1000).toFixed(1) + ' 秒）。' : '<span class="bad">文件里没找到 1v1 对局</span>';
  } catch (e) { V.maps = []; $('mapInfo').innerHTML = '<span class="bad">读文件失败：' + esc(e.message || e) + '</span>'; }
  refresh();
}

// ---------- 模型 ----------
async function onModelFile(k, ev) {
  const f = ev.target.files[0]; if (!f) return; ev.target.value = '';
  const info = $(k ? 'infoB' : 'infoA'); info.textContent = '载入中…';
  try {
    if (!V.dev) throw Error('这个浏览器没有 WebGPU，跑不了模型');
    const pw = GD.parseWeights(await f.text());
    const eng = await GEngine.Engine.create(V.dev, pw.cfg, 32); eng.setWeights(pw.weights);      // 导出的文件里价值头已经按原设置乘好，用引擎默认设置即可
    if (V.models[k]) V.models[k].eng.destroy();
    const step = pw.meta && pw.meta.step, rl = pw.meta && pw.meta.rl;
    const short = pw.cfg.name + (step != null ? ' · 第 ' + step + ' 步' : '') + (rl ? ' · 自我对弈 ' + rl.round + ' 轮' : '');
    V.models[k] = { eng, cfg: pw.cfg, short, file: f.name };
    info.innerHTML = '<span class="ok">' + esc(short) + '</span>（' + esc(f.name) + '，' + eng.n + ' 参数）';
    log('载入模型 ' + (k ? 'B' : 'A') + '：' + short);
  } catch (e) { info.innerHTML = '<span class="bad">载入失败：' + esc(e.message || e) + '</span>'; log('✖ 载入模型失败：' + (e.message || e)); }
  refresh();
}

// ---------- 下一局（边算边播）----------
function sideCfg(p, temp) {
  const v = $('side' + p).value;
  if (v === 'R') return { kind: 'random', label: '随机走法' };
  if (v === 'BOT') return { kind: 'bot', bot: GBOT.create(), label: '规则 bot' };
  const k = v === 'B' ? 1 : 0, m = V.models[k]; if (!m) return null;
  return { kind: 'model', model: m, temp, label: '模型 ' + v + ' · ' + m.short };
}
function snapshot(g, prev) {
  const n = g.n, owner = Int8Array.from(g.owner), army = Int32Array.from(g.army);
  const cityMask = prev && prev.nCities === g.cities.length ? prev.cityMask : Uint8Array.from(g.cityMask);
  let a0 = 0, a1 = 0, l0 = 0, l1 = 0; for (let i = 0; i < n; i++) { const o = owner[i]; if (o === 0) { a0 += army[i]; l0++; } else if (o === 1) { a1 += army[i]; l1++; } }
  return { owner, army, cityMask, nCities: g.cities.length, gens: g.generals.slice(0, 2), turn: g.turn, st: [a0, a1, l0, l1] };
}
const ZERO = new Float32Array(P * P * 8);
async function runGame(base, sameMap) {
  const temp = Math.max(0, parseFloat($('temp').value)), maxTick = Math.max(50, Math.min(5000, parseInt($('maxTick').value) || 1000));
  const sides = [sideCfg(0, isFinite(temp) ? temp : 0.5), sideCfg(1, isFinite(temp) ? temp : 0.5)];
  if (!sides[0] || !sides[1]) { log('选了模型 B 但还没导入'); return; }
  const gen = ++V.gen, g = new GIO.Game(base), mem = [GIO.newMem(g.n), GIO.newMem(g.n)], hist = [GIO.newHist(), GIO.newHist()], rng = GEngine.mulberry32((Date.now() & 0x7fffffff) ^ 0x5bd1e995);
  const game = { base, W: g.W, H: g.H, mount: g.mount, frames: [snapshot(g, null)], moves: [null], vals: [], sides, done: false, winner: -1, reason: '', maxTick, mapLabel: base.label || '' };
  V.game = game; V.pos = 0; V.drawnFi = -1; V.dirty = true; V.blob = null; $('btnShare').style.display = 'none'; $('dl').style.display = 'none';
  $('gameInfo').textContent = (sameMap ? '同一张地图再来一局：' : '新的一局：') + game.mapLabel + '｜红方 ' + sides[0].label + ' vs 蓝方 ' + sides[1].label + (sides.some(s => s.kind === 'model') ? '｜温度 ' + temp : '');
  log('开局：' + game.mapLabel + '，红方 ' + sides[0].label + '，蓝方 ' + sides[1].label);
  setPlaying(true); refresh();
  const batches = new Map(), t0 = performance.now(), bst = sides.map(s => s.kind === 'bot' ? s.bot.newState() : null);
  try {
    for (let t = 0; t < maxTick && !g.over(); t++) {
      if (gen !== V.gen) return;          // 已经开了新的一局
      GIO.updateMemF(g, 0, mem[0]); GIO.updateMemF(g, 1, mem[1]);       // 旧模型只用其中的山/城记忆，和训练时一样
      const a = [-1, -1], val = [NaN, NaN], hh = GD.bucketOf(g.H), ww = GD.bucketOf(g.W), hw = hh * ww, groups = new Map();
      for (let p = 0; p < 2; p++) { const s = sides[p]; if (s.kind === 'model') { if (!groups.has(s.model)) groups.set(s.model, []); groups.get(s.model).push(p); } }
      for (const [m, ps] of groups) {
        const feat = !!m.cfg.feat, NC = feat ? GIO.NCF : GIO.NC; let b = batches.get(m); if (!b) { b = GD.newBatch(m.eng.Bcap, NC); batches.set(m, b); }
        b.x.fill(0, 0, ps.length * hw * NC); b.sm.fill(0, 0, ps.length * SMW);
        ps.forEach((p, k) => { const xs = b.x.subarray(k * hw * NC, (k + 1) * hw * NC); const sc = feat ? GIO.buildObsF(g, p, mem[p], hist, xs, true, ww) : GIO.buildObs(g, p, mem[p], xs, true, ww);
          b.smf[k * SMW + 3] = g.H * g.W; GIO.valueScalars(g, p, sc, b.smf, k * SMW + SCB); });
        b.B = ps.length; b.hh = hh; b.ww = ww;
        const out = await m.eng.predict(b);
        if (gen !== V.gen) return;
        ps.forEach((p, k) => { a[p] = GD.pickMove(g, p, mem[p], out.logits, k, hh, ww, rng, sides[p].temp); val[p] = out.v[k]; });
      }
      for (let p = 0; p < 2; p++) if (sides[p].kind === 'random') a[p] = GD.pickMove(g, p, mem[p], ZERO, 0, hh, ww, rng, 1);
        else if (sides[p].kind === 'bot') a[p] = sides[p].bot.act(bst[p], g, p, mem[p], rng);
      const mv = a.map(x => { if (x < 0) return null; const d = GIO.decodeAction(g.W, x); return [d.s, d.e]; });
      game.vals.push(val);                  // vals[t] = 双方模型对 frames[t] 这个局面的估计
      GIO.playTick(g, a, hist);
      game.frames.push(snapshot(g, game.frames[game.frames.length - 1])); game.moves.push(mv);
      if (!groups.size) await yieldNow();   // 没有模型（bot / 随机）时没有 GPU 等待，主动让一下
    }
  } catch (e) { log('✖ 对局出错：' + (e.message || e)); console.error(e); }
  if (gen !== V.gen) return;
  const last = game.frames[game.frames.length - 1];
  if (g.over()) { game.winner = g.deaths.indexOf(0) >= 0 ? 1 : 0; game.reason = COL.pName[game.winner] + '吃掉了对方王城（第 ' + Math.floor(g.turn / 2) + ' 回合）'; }
  else { game.winner = -1; game.reason = '到最长 tick 还没分出胜负（兵力 ' + last.st[0] + ' : ' + last.st[1] + '）'; }
  game.done = true; V.dirty = true;
  log('对局结束：' + game.reason + '，共 ' + (game.frames.length - 1) + ' tick，计算用时 ' + ((performance.now() - t0) / 1000).toFixed(1) + ' 秒');
  refresh();
}
function onNew(sameMap) {
  let base;
  if (sameMap && V.game) base = V.game.base;
  else if ($('mapSrc').value !== 'random' && V.maps.length) { V.mapIdx = (Math.random() * V.maps.length) | 0; base = V.maps[V.mapIdx]; }
  else base = randomMap(GEngine.mulberry32((Date.now() & 0x7fffffff) ^ 0x2545f491));
  runGame(base, sameMap);
}

// ---------- 批量对战（不画画面，只统计胜负）----------
function playerFor(p) {
  const v = $('side' + p).value;
  if (v === 'R') return { obj: GBOT.random(), label: '随机走法' };
  if (v === 'BOT') return { obj: GBOT.create(), label: '规则 bot' };
  const m = V.models[v === 'B' ? 1 : 0]; return m ? { obj: m.eng, label: '模型 ' + v + ' · ' + m.short } : null;
}
async function onPK() {
  if (V.pk || V.exporting) return;
  const A = playerFor(0), B = playerFor(1); if (!A || !B) { log('选了模型 B 但还没导入'); return; }
  const n = Math.max(2, Math.min(400, parseInt($('pkN').value) || 16)), temp = Math.max(0, parseFloat($('temp').value) || 0), maxTick = Math.max(50, Math.min(5000, parseInt($('maxTick').value) || 1000));
  const same = $('side0').value === $('side1').value && !/^(R|BOT)$/.test($('side0').value);
  const maps = $('mapSrc').value !== 'random' && V.maps.length ? V.maps : Array.from({ length: n }, (_, i) => randomMap(GEngine.mulberry32(9173 + i * 7919 + (Date.now() & 0xffff))));
  V.pk = { stop: false }; refresh(); const t0 = performance.now(); let lastUi = 0;
  $('pkOut').textContent = '批量对战中…';
  try {
    const r = await GD.playGames(A.obj, same ? A.obj : B.obj, maps, n, { temp, maxTick, seed: (Date.now() & 0x7fffffff) | 1, stop: () => V.pk.stop,
      onProgress: async (t) => { const now = performance.now(); if (now - lastUi > 300) { lastUi = now; $('pkOut').textContent = '批量对战中：第 ' + t + ' tick（共 ' + n + ' 局一起下，已用 ' + ((now - t0) / 1000).toFixed(0) + ' 秒）'; await yieldNow(); } } });
    const dec = r.winA + r.loseA, msg = (V.pk.stop ? '（已停止，未下完的算超时）' : '') + 'A「' + A.label + '」vs B「' + B.label + '」，' + r.n + ' 局：A 胜 ' + r.winA + ' / B 胜 ' + r.loseA + ' / 超时 A 领先 ' + r.timeoutAhead + '、B 领先 ' + r.timeoutBehind +
      (dec ? '｜A 胜率 ' + Math.round(100 * r.winA / dec) + '%（只算分出胜负的）' : '') + '｜平均 ' + r.ticks + ' tick，用时 ' + ((performance.now() - t0) / 1000).toFixed(0) + ' 秒（温度 ' + temp + '）';
    $('pkOut').textContent = msg; log('批量对战：' + msg);
  } catch (e) { $('pkOut').innerHTML = '<span class="bad">批量对战出错：' + esc(e.message || e) + '</span>'; log('✖ 批量对战出错：' + (e.message || e)); console.error(e); }
  V.pk = null; refresh();
}

// ---------- 画面 ----------
const SPR = new Map();
function sprites(cs) {
  let s = SPR.get(cs); if (s) return s;
  const mk = (fn) => { const c = document.createElement('canvas'); c.width = c.height = Math.max(1, cs); fn(c.getContext('2d'), cs); return c; };
  const poly = (g, z, pts) => { g.beginPath(); pts.forEach(([x, y], i) => i ? g.lineTo(x * z, y * z) : g.moveTo(x * z, y * z)); g.closePath(); };
  s = {
    mount: mk((g, z) => { g.fillStyle = 'rgba(55,60,70,.55)'; poly(g, z, [[.1, .84], [.4, .22], [.56, .5], [.67, .36], [.9, .84]]); g.fill(); g.fillStyle = 'rgba(255,255,255,.6)'; poly(g, z, [[.33, .36], [.4, .22], [.47, .36], [.4, .32]]); g.fill(); }),
    city: mk((g, z) => { g.fillStyle = 'rgba(255,255,255,.26)'; g.fillRect(.16 * z, .4 * z, .68 * z, .46 * z); for (const x of [.16, .43, .7]) g.fillRect(x * z, .24 * z, .14 * z, .18 * z); }),
    crown: mk((g, z) => { g.fillStyle = 'rgba(255,226,130,.42)'; poly(g, z, [[.1, .84], [.1, .3], [.32, .52], [.5, .16], [.68, .52], [.9, .3], [.9, .84]]); g.fill(); g.strokeStyle = 'rgba(255,236,170,.9)'; g.lineWidth = Math.max(1, z * .05); g.strokeRect(z * .04, z * .04, z * .92, z * .92); }),
    obst: mk((g, z) => { g.fillStyle = 'rgba(170,176,188,.5)'; poly(g, z, [[.14, .8], [.42, .3], [.58, .56], [.68, .44], [.86, .8]]); g.fill(); })
  };
  SPR.set(cs, s); if (SPR.size > 6) SPR.delete(SPR.keys().next().value); return s;
}
function layoutFor(CW, CH, W, H) {
  const m = Math.round(CH * 0.035), pw = Math.round(CW * 0.3), bw = CW - pw - 3 * m, bh = CH - 2 * m;
  const cs = Math.max(3, Math.floor(Math.min(bw / W, bh / H))), ox = m + Math.floor((bw - cs * W) / 2), oy = m + Math.floor((bh - cs * H) / 2);
  return { CW, CH, m, cs, ox, oy, px: CW - pw - m, pw, W, H };
}
const VIS = new Uint8Array(P * P);
function drawBoard(ctx, game, fi, L, opt) {
  const fr = game.frames[fi], W = game.W, H = game.H, n = W * H, cs = L.cs, sp = sprites(cs), own = fr.owner, arm = fr.army, city = fr.cityMask, mount = game.mount;
  const fog = opt.view === 0 || opt.view === 1; if (fog) GIO.computeVis({ W, H, n, owner: own }, opt.view, VIS);
  ctx.fillStyle = COL.gap; ctx.fillRect(L.ox - 2, L.oy - 2, cs * W + 3, cs * H + 3);
  const gap = Math.max(1, Math.round(cs * 0.05)), inner = cs - gap, nums = [];
  for (let i = 0; i < n; i++) {
    const r = (i / W) | 0, c = i - r * W, x = L.ox + c * cs, y = L.oy + r * cs, o = own[i]; let fill, icon = null, num = false;
    if (fog && !VIS[i]) { if (mount[i] || city[i]) { fill = COL.fogObst; icon = sp.obst; } else fill = COL.fog; }
    else if (mount[i]) { fill = COL.mount; icon = sp.mount; }
    else if (o >= 0) { fill = COL.p[o]; num = true; if (i === fr.gens[o]) icon = sp.crown; else if (city[i]) icon = sp.city; }
    else if (city[i]) { fill = COL.city; icon = sp.city; num = true; }
    else { fill = COL.empty; num = arm[i] > 0; }
    ctx.fillStyle = fill; ctx.fillRect(x, y, inner, inner);
    if (icon) ctx.drawImage(icon, x, y, inner, inner);
    if (num && arm[i] > 0) nums.push(i);
  }
  if (cs >= 9) {
    const sizes = [Math.round(cs * 0.4), Math.round(cs * 0.31), Math.round(cs * 0.24)];
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round'; ctx.lineWidth = Math.max(1.5, cs * 0.08); ctx.strokeStyle = 'rgba(0,0,0,.5)'; ctx.fillStyle = '#fff';
    for (let k = 0; k < 3; k++) {
      ctx.font = '700 ' + sizes[k] + 'px ' + FONT;
      for (const i of nums) { const a = arm[i], want = a < 1000 ? 0 : a < 10000 ? 1 : 2; if (want !== k) continue;
        const r = (i / W) | 0, cx = L.ox + (i - r * W) * cs + inner / 2, cy = L.oy + r * cs + inner / 2 + cs * 0.02, t = a >= 100000 ? Math.round(a / 1000) + 'k' : String(a);
        if (cs >= 16) ctx.strokeText(t, cx, cy); ctx.fillText(t, cx, cy); }
    }
  }
  if (opt.arrows && game.moves[fi]) {
    game.moves[fi].forEach((mv, p) => { if (!mv || (fog && p !== opt.view)) return; arrow(ctx, L, W, mv[0], mv[1], COL.p[p], inner); });
  }
  if (opt.end && game.done) {
    const t = game.winner >= 0 ? COL.pName[game.winner] + '胜' : '平局（超时）', bh = Math.max(cs * 2.2, L.CH * 0.09), y = L.oy + (cs * H - bh) / 2;
    ctx.fillStyle = 'rgba(10,12,18,.72)'; ctx.fillRect(L.ox, y, cs * W, bh);
    ctx.fillStyle = game.winner >= 0 ? COL.p[game.winner] : COL.ink; ctx.font = '800 ' + Math.round(bh * 0.55) + 'px ' + FONT; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(t, L.ox + cs * W / 2, y + bh / 2);
  }
}
function arrow(ctx, L, W, s, e, color, inner) {      // 走子：在两格交界处画一个指向目标格的三角（白边），不压住格子中间的数字
  const cs = L.cs, cx = (k) => L.ox + (k % W) * cs + inner / 2, cy = (k) => L.oy + ((k / W) | 0) * cs + inner / 2;
  const x1 = cx(s), y1 = cy(s), x2 = cx(e), y2 = cy(e), len = Math.hypot(x2 - x1, y2 - y1) || 1, ux = (x2 - x1) / len, uy = (y2 - y1) / len;
  const mx = (x1 + x2) / 2, my = (y1 + y2) / 2, tip = 0.2 * cs, back = 0.14 * cs, hw = 0.2 * cs;
  ctx.beginPath(); ctx.moveTo(mx + ux * tip, my + uy * tip); ctx.lineTo(mx - ux * back - uy * hw, my - uy * back + ux * hw); ctx.lineTo(mx - ux * back + uy * hw, my - uy * back - ux * hw); ctx.closePath();
  ctx.lineJoin = 'round'; ctx.lineWidth = Math.max(2, cs * 0.07); ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.stroke(); ctx.fillStyle = color; ctx.fill();
}
function fitText(ctx, s, w) { if (ctx.measureText(s).width <= w) return s; while (s.length > 1 && ctx.measureText(s + '…').width > w) s = s.slice(0, -1); return s + '…'; }
function rrect(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
function drawPanel(ctx, game, fi, L, opt) {
  const fr = game.frames[fi], u = L.CH / 100, pad = 3 * u, X = L.px + pad, IW = L.pw - 2 * pad, last = game.frames.length - 1;
  ctx.fillStyle = COL.panel; rrect(ctx, L.px, L.m, L.pw, L.CH - 2 * L.m, 2 * u); ctx.fill();
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; let y = L.m + pad;
  ctx.fillStyle = COL.ink; ctx.font = '700 ' + (3.3 * u) + 'px ' + FONT; y += 3.3 * u; ctx.fillText(fitText(ctx, 'generals.io · AI 对局', IW), X, y);
  ctx.fillStyle = COL.mut; ctx.font = '500 ' + (2.1 * u) + 'px ' + FONT; y += 3.6 * u; ctx.fillText(fitText(ctx, game.mapLabel, IW), X, y);
  ctx.fillStyle = COL.ink; ctx.font = '800 ' + (7 * u) + 'px ' + FONT; y += 9 * u; ctx.fillText('回合 ' + Math.floor(fr.turn / 2), X, y);
  y += 2.2 * u; const tot = game.done ? last : Math.max(last, game.maxTick); ctx.fillStyle = 'rgba(255,255,255,.1)'; rrect(ctx, X, y, IW, 0.9 * u, 0.45 * u); ctx.fill();
  ctx.fillStyle = COL.mut; rrect(ctx, X, y, Math.max(0.9 * u, IW * fi / Math.max(1, tot)), 0.9 * u, 0.45 * u); ctx.fill(); y += 3.5 * u;
  const v = game.vals[Math.min(fi, game.vals.length - 1)] || [NaN, NaN];
  for (let p = 0; p < 2; p++) {
    y += 3 * u; ctx.fillStyle = COL.p[p]; rrect(ctx, X, y - 2.4 * u, 2.6 * u, 2.6 * u, 0.6 * u); ctx.fill();
    ctx.fillStyle = COL.ink; ctx.font = '700 ' + (2.6 * u) + 'px ' + FONT; ctx.fillText(fitText(ctx, COL.pName[p] + ' · ' + game.sides[p].label, IW - 3.6 * u), X + 3.6 * u, y);
    y += 3.6 * u; ctx.font = '600 ' + (2.4 * u) + 'px ' + FONT; ctx.fillStyle = COL.ink; ctx.fillText('兵力 ' + fr.st[p] + '　地盘 ' + fr.st[2 + p], X, y);
    if (game.sides[p].kind === 'model' && isFinite(v[p])) {
      const pr = (1 + v[p]) / 2; y += 3.2 * u; ctx.fillStyle = COL.mut; ctx.font = '500 ' + (1.9 * u) + 'px ' + FONT; ctx.fillText('AI 自评胜率 ' + Math.round(pr * 100) + '%', X, y);
      y += 1.2 * u; ctx.fillStyle = 'rgba(255,255,255,.1)'; rrect(ctx, X, y, IW, 0.9 * u, 0.45 * u); ctx.fill(); ctx.fillStyle = COL.p[p]; rrect(ctx, X, y, Math.max(0.9 * u, IW * pr), 0.9 * u, 0.45 * u); ctx.fill(); y += 0.9 * u;
    }
    y += 2.6 * u;
  }
  const s0 = fr.st[0], s1 = fr.st[1], fr0 = s0 + s1 > 0 ? s0 / (s0 + s1) : 0.5;
  y += 2 * u; ctx.fillStyle = COL.mut; ctx.font = '500 ' + (1.9 * u) + 'px ' + FONT; ctx.fillText('兵力占比', X, y); y += 1.2 * u;
  ctx.fillStyle = COL.p[1]; rrect(ctx, X, y, IW, 1.4 * u, 0.7 * u); ctx.fill(); ctx.fillStyle = COL.p[0]; rrect(ctx, X, y, Math.max(1.4 * u, IW * fr0), 1.4 * u, 0.7 * u); ctx.fill(); y += 1.4 * u;
  if (opt.end && game.done) {
    y += 5.5 * u; ctx.fillStyle = game.winner >= 0 ? COL.p[game.winner] : COL.ink; ctx.font = '800 ' + (4 * u) + 'px ' + FONT; ctx.fillText(game.winner >= 0 ? COL.pName[game.winner] + '胜' : '平局', X, y);
    y += 3.2 * u; ctx.fillStyle = COL.mut; ctx.font = '500 ' + (1.9 * u) + 'px ' + FONT; ctx.fillText(fitText(ctx, game.reason, IW), X, y);
  }
  ctx.fillStyle = COL.mut; ctx.font = '500 ' + (1.9 * u) + 'px ' + FONT; ctx.fillText(fitText(ctx, '×' + fmtSpeed(opt.speed) + ' · tick ' + fi + ' / ' + last + (game.done ? '' : '（计算中）'), IW), X, L.CH - L.m - pad);
}
const fmtSpeed = (s) => (Math.round(s * 100) / 100).toString();
function drawFrame(ctx, game, fi, CW, CH, opt) {
  ctx.fillStyle = COL.bg; ctx.fillRect(0, 0, CW, CH);
  if (!game) { ctx.fillStyle = COL.mut; ctx.font = '600 ' + Math.round(CH * 0.035) + 'px ' + FONT; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('导入模型，然后点“换一张地图开一局”', CW / 2, CH / 2); return; }
  const L = layoutFor(CW, CH, game.W, game.H); drawBoard(ctx, game, fi, L, opt); drawPanel(ctx, game, fi, L, opt);
}
const viewOpt = (fi, game, speed) => ({ view: V.view === 'all' ? -1 : +V.view, arrows: V.arrows, end: !!game && game.done && fi === game.frames.length - 1, speed });

// ---------- 播放 ----------
const cv = $('cv'), ctx2 = cv.getContext('2d', { alpha: false });
function resize() { const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.max(320, Math.round(cv.clientWidth * dpr)); if (cv.width !== w) { cv.width = w; cv.height = Math.round(w * 9 / 16); V.dirty = true; } }
function setPlaying(on) { V.playing = on; $('btnPlay').textContent = on ? '⏸ 暂停' : '▶ 播放'; }
let lastTs = 0;
function frameLoop(ts) {
  requestAnimationFrame(frameLoop);
  const dt = lastTs ? Math.min(0.1, (ts - lastTs) / 1000) : 0; lastTs = ts;
  if (V.exporting) return;             // 导出时屏幕不画，把力气留给编码
  const g = V.game;
  if (!g) { if (V.dirty) { drawFrame(ctx2, null, 0, cv.width, cv.height, {}); V.dirty = false; } return; }
  const last = g.frames.length - 1;
  if (V.playing && !V.seeking) { V.pos += dt * 2 * V.speed; if (V.pos >= last) { V.pos = last; if (g.done) setPlaying(false); } }
  const fi = Math.max(0, Math.min(last, Math.floor(V.pos)));
  if (fi !== V.drawnFi || V.dirty || last !== V.drawnLast) {
    drawFrame(ctx2, g, fi, cv.width, cv.height, viewOpt(fi, g, V.speed)); V.drawnFi = fi; V.dirty = false;
    if (last !== V.drawnLast) { $('seek').max = last; V.drawnLast = last; }
    if (!V.seeking) $('seek').value = fi;
    $('posInfo').textContent = '回合 ' + Math.floor(g.frames[fi].turn / 2) + ' · tick ' + fi + ' / ' + last + (g.done ? '' : '（计算中…）');
    if (!g.done || fi === last) updateExportInfo();
  }
}
function setSpeed(s) {
  s = Math.max(0.1, Math.min(256, +s || 4)); V.speed = s; $('speed').value = fmtSpeed(s); V.dirty = true;
  for (const b of $('speeds').children) b.classList.toggle('on', +b.dataset.s === s); updateExportInfo();
}
function step(d) { const g = V.game; if (!g) return; setPlaying(false); V.pos = Math.max(0, Math.min(g.frames.length - 1, Math.floor(V.pos) + d)); V.dirty = true; }

// ---------- 导出 MP4 ----------
// 极简 MP4 封装：一条 H.264 视频轨，moov 放在前面（手机/相册能直接播），全部样本在一个 chunk 里。有 B 帧时写 ctts + 编辑列表
function u32(v) { return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]; }
function u16(v) { return [(v >>> 8) & 255, v & 255]; }
const str4 = (s) => [s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3)];
function box(type, ...parts) {
  const arrs = parts.map(p => p instanceof Uint8Array ? p : Uint8Array.from(p)); let len = 8; for (const a of arrs) len += a.length;
  const out = new Uint8Array(len); out.set(u32(len), 0); out.set(str4(type), 4); let o = 8; for (const a of arrs) { out.set(a, o); o += a.length; } return out;
}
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
    if (this.bytes + 8 > 0xffffffff) throw Error('视频超过 4 GB，请降低画质或提高倍率');
    return new Blob([ftyp, moov, new Uint8Array([...u32(this.bytes + 8), ...str4('mdat')]), ...this.samples], { type: 'video/mp4' });
  }
}
const PRESETS = ['3840x2160@60', '2560x1440@60', '1920x1080@60', '1920x1080@30'];
const BITRATE = { 3840: 14e6, 2560: 9e6, 1920: 7e6 };
async function pickEncoder(w, h, fps) {
  const codecs = ['avc1.640034', 'avc1.640033', 'avc1.640032', 'avc1.64002a', 'avc1.4d0034', 'avc1.4d0033', 'avc1.4d002a', 'avc1.42e034', 'avc1.42e02a', 'avc1.42e01f'];
  const br = (BITRATE[w] || 7e6) * (fps >= 50 ? 1 : 0.7);
  for (const hw of ['prefer-hardware', 'no-preference']) for (const codec of codecs) {
    const cfg = { codec, width: w, height: h, bitrate: Math.round(br), framerate: fps, bitrateMode: 'variable', avc: { format: 'avc' }, hardwareAcceleration: hw };
    try { const s = await VideoEncoder.isConfigSupported(cfg); if (s && s.supported) return s.config || cfg; } catch (e) {}
  }
  return null;
}
function exportPlan() {
  const g = V.game; if (!g) return null;
  const [res, fpsS] = $('res').value.split('@'), [w, h] = res.split('x').map(Number), fps = +fpsS, last = g.frames.length - 1;
  const start = $('range').value === 'from' ? Math.min(last, Math.floor(V.pos)) : 0, tps = 2 * V.speed, hold = 2, dur = (last - start) / tps + hold;
  return { w, h, fps, start, last, tps, dur, nFrames: Math.max(1, Math.ceil(dur * fps)) };
}
function updateExportInfo() {
  if (V.exporting) return; const p = exportPlan();
  $('expInfo').textContent = !p ? '先开一局。' : !V.game.done ? '这局还在算，算完就能导出。' :
    '按 ×' + fmtSpeed(V.speed) + ' 出片：视频约 ' + Math.round(p.dur) + ' 秒（' + p.nFrames + ' 帧，' + p.w + '×' + p.h + ' ' + p.fps + ' 帧，结尾停 2 秒）。倍率越高视频越短、导出越快。';
}
async function onExport() {
  const g = V.game; if (!g || !g.done || V.exporting) return;
  let p = exportPlan(); setPlaying(false); V.exporting = true; V.cancelExport = false; refresh();
  $('btnShare').style.display = 'none'; $('dl').style.display = 'none'; $('expBar').value = 0;
  const t0 = performance.now();
  try {
    if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') { await exportRealtime(g, p); return; }
    let config = await pickEncoder(p.w, p.h, p.fps);
    for (let k = PRESETS.indexOf($('res').value) + 1; !config && k < PRESETS.length; k++) {
      log('这台设备不支持 ' + p.w + '×' + p.h + ' ' + p.fps + ' 帧的 H.264 编码，改用 ' + PRESETS[k]); $('res').value = PRESETS[k]; p = exportPlan(); config = await pickEncoder(p.w, p.h, p.fps);
    }
    if (!config) { log('没有可用的 H.264 硬件编码，改用实时录制'); await exportRealtime(g, p); return; }
    const c = document.createElement('canvas'); c.width = p.w; c.height = p.h; const ctx = c.getContext('2d', { alpha: false });
    const mux = new Mp4Writer(p.w, p.h, p.fps); let encErr = null;
    const enc = new VideoEncoder({ output: (chunk, meta) => { try { mux.add(chunk, meta); } catch (e) { encErr = e; } }, error: (e) => { encErr = e; } });
    enc.configure(config);
    log('开始导出：' + p.w + '×' + p.h + ' ' + p.fps + ' 帧，' + config.codec + '，×' + fmtSpeed(V.speed) + '，共 ' + p.nFrames + ' 帧');
    let lastFi = -1, lastVF = null; const usPer = 1e6 / p.fps, gop = p.fps * 2;
    for (let f = 0; f < p.nFrames; f++) {
      if (V.cancelExport || encErr) break;
      const fi = Math.min(p.last, p.start + Math.floor(f / p.fps * p.tps)), ts = Math.round(f * usPer), du = Math.round((f + 1) * usPer) - ts, key = f % gop === 0;
      if (fi !== lastFi || !lastVF) {
        drawFrame(ctx, g, fi, p.w, p.h, viewOpt(fi, g, V.speed)); if (lastVF) lastVF.close();
        lastVF = new VideoFrame(c, { timestamp: ts, duration: du }); lastFi = fi; enc.encode(lastVF, { keyFrame: key });
      } else {                            // 局面没变：复用上一帧的画面（不再画、不再拷贝），只换时间戳
        let vf; try { vf = new VideoFrame(lastVF, { timestamp: ts, duration: du }); } catch (e) { vf = new VideoFrame(c, { timestamp: ts, duration: du }); }
        enc.encode(vf, { keyFrame: key }); vf.close();
      }
      while (enc.encodeQueueSize > 6 && !encErr && !V.cancelExport) await sleep(1);
      if (f % 15 === 0) { $('expBar').value = f / p.nFrames; $('expInfo').textContent = '导出中：' + f + ' / ' + p.nFrames + ' 帧（' + Math.round(100 * f / p.nFrames) + '%），已用 ' + ((performance.now() - t0) / 1000).toFixed(0) + ' 秒'; await yieldNow(); }
    }
    if (lastVF) lastVF.close();
    if (V.cancelExport) { try { enc.close(); } catch (e) {} log('已取消导出'); $('expInfo').textContent = '已取消。'; return; }
    if (!encErr) await enc.flush();
    try { enc.close(); } catch (e) {}
    if (encErr) throw encErr;
    const blob = mux.finish(); finishExport(blob, 'mp4', p, t0);
  } catch (e) { log('✖ 导出失败：' + (e.message || e)); $('expInfo').innerHTML = '<span class="bad">导出失败：' + esc(e.message || e) + '</span>'; console.error(e); }
  finally { V.exporting = false; V.dirty = true; refresh(); }
}
async function exportRealtime(g, p) {     // 后备：没有 WebCodecs 时，用 MediaRecorder 实时录（视频多长就要录多久）
  if (typeof MediaRecorder === 'undefined') throw Error('这个浏览器既没有 WebCodecs 也没有 MediaRecorder，没法导出视频');
  const mime = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t));
  if (!mime) throw Error('没有可用的视频格式');
  const c = document.createElement('canvas'); c.width = p.w; c.height = p.h; const ctx = c.getContext('2d', { alpha: false });
  drawFrame(ctx, g, p.start, p.w, p.h, viewOpt(p.start, g, V.speed));
  const stream = c.captureStream(p.fps), rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: BITRATE[p.w] || 7e6 }), parts = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) parts.push(e.data); };
  const stopped = new Promise(r => { rec.onstop = r; }); rec.start(1000);
  log('实时录制：' + p.w + '×' + p.h + '，' + mime + '，约 ' + Math.round(p.dur) + ' 秒');
  const t0 = performance.now(); let lastFi = -1;
  while (!V.cancelExport) {
    const t = (performance.now() - t0) / 1000; if (t > p.dur) break;
    const fi = Math.min(p.last, p.start + Math.floor(t * p.tps)); if (fi !== lastFi) { drawFrame(ctx, g, fi, p.w, p.h, viewOpt(fi, g, V.speed)); lastFi = fi; }
    $('expBar').value = t / p.dur; $('expInfo').textContent = '实时录制中：' + Math.round(t) + ' / ' + Math.round(p.dur) + ' 秒';
    await sleep(1000 / p.fps / 2);
  }
  rec.stop(); await stopped; stream.getTracks().forEach(t => t.stop());
  if (V.cancelExport) { log('已取消录制'); return; }
  finishExport(new Blob(parts, { type: mime.split(';')[0] }), mime.indexOf('mp4') >= 0 ? 'mp4' : 'webm', p, t0);
}
function finishExport(blob, ext, p, t0) {
  const g = V.game, nm = (s) => String(s).replace(/[^\w一-龥.-]+/g, '_');
  const name = 'gio-' + nm(g.sides[0].kind === 'model' ? g.sides[0].model.cfg.name : 'random') + '-vs-' + nm(g.sides[1].kind === 'model' ? g.sides[1].model.cfg.name : 'random') + '-x' + fmtSpeed(V.speed) + '-' + p.h + 'p' + p.fps + '.' + ext;
  V.blob = blob; V.blobName = name; $('expBar').value = 1;
  const a = $('dl'); if (a.href) URL.revokeObjectURL(a.href); a.href = URL.createObjectURL(blob); a.download = name; a.textContent = '下载 ' + ext.toUpperCase() + '（' + (blob.size / 1048576).toFixed(1) + ' MB）'; a.style.display = '';
  const file = new File([blob], name, { type: blob.type });
  $('btnShare').style.display = navigator.canShare && navigator.canShare({ files: [file] }) ? '' : 'none';
  const msg = '导出完成：' + name + '，' + (blob.size / 1048576).toFixed(1) + ' MB，用时 ' + ((performance.now() - t0) / 1000).toFixed(0) + ' 秒';
  $('expInfo').textContent = msg + '。点“存到相册 / 分享”可以存进照片。'; log(msg);
}
async function onShare() {
  if (!V.blob) return;
  try { await navigator.share({ files: [new File([V.blob], V.blobName, { type: V.blob.type })], title: V.blobName }); }
  catch (e) { if (e && e.name !== 'AbortError') log('分享没有完成：' + (e.message || e)); }
}

// ---------- 界面 ----------
function refresh() {
  const g = V.game, busy = V.exporting || !!V.pk, noModel = (v) => v === 'R' || v === 'BOT', canPlay = V.models[0] || V.models[1] || (noModel($('side0').value) && noModel($('side1').value));
  const haveMaps = $('mapSrc').value === 'random' || V.maps.length > 0;
  $('btnNew').disabled = busy || !canPlay || !haveMaps; $('btnSame').disabled = busy || !canPlay || !g;
  for (const id of ['btnPlay', 'btnBack', 'btnFwd', 'seek']) $(id).disabled = busy || !g;
  $('btnExport').disabled = busy || !g || !g.done; $('btnCancel').disabled = !V.exporting; $('btnPK').disabled = busy || !canPlay || !haveMaps; $('btnPKStop').disabled = !V.pk;
  for (const id of ['fileA', 'fileB', 'mapSrc', 'mapFile', 'side0', 'side1', 'temp', 'maxTick', 'res', 'range', 'view', 'arrows', 'speed', 'pkN']) $(id).disabled = busy;
  updateExportInfo();
}
async function main() {
  for (const s of SPEEDS) { const b = document.createElement('button'); b.textContent = '×' + s; b.dataset.s = s; b.onclick = () => setSpeed(s); $('speeds').appendChild(b); }
  setSpeed(4);
  $('fileA').addEventListener('change', (e) => onModelFile(0, e)); $('fileB').addEventListener('change', (e) => onModelFile(1, e));
  $('mapSrc').addEventListener('change', loadMaps); $('mapFile').addEventListener('change', onMapFile);
  $('side0').addEventListener('change', refresh); $('side1').addEventListener('change', refresh);
  $('btnNew').onclick = () => onNew(false); $('btnSame').onclick = () => onNew(true);
  $('btnPlay').onclick = () => { const g = V.game; if (!g) return; if (!V.playing && g.done && Math.floor(V.pos) >= g.frames.length - 1) V.pos = 0; setPlaying(!V.playing); };
  $('btnBack').onclick = () => step(-1); $('btnFwd').onclick = () => step(1);
  const seek = $('seek');
  seek.addEventListener('input', () => { V.seeking = true; V.pos = +seek.value; V.dirty = true; });
  seek.addEventListener('change', () => { V.pos = +seek.value; V.seeking = false; V.dirty = true; });
  seek.addEventListener('pointerup', () => { V.seeking = false; });
  $('speed').addEventListener('change', () => setSpeed($('speed').value));
  $('view').addEventListener('change', () => { V.view = $('view').value; V.dirty = true; });
  $('arrows').addEventListener('change', () => { V.arrows = $('arrows').checked; V.dirty = true; });
  $('res').addEventListener('change', updateExportInfo); $('range').addEventListener('change', updateExportInfo);
  $('btnPK').onclick = onPK; $('btnPKStop').onclick = () => { if (V.pk) V.pk.stop = true; };
  $('btnExport').onclick = onExport; $('btnCancel').onclick = () => { V.cancelExport = true; }; $('btnShare').onclick = onShare;
  document.addEventListener('keydown', (e) => {
    if (e.target && /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) && e.target.type !== 'range') return;
    if (e.code === 'Space') { e.preventDefault(); $('btnPlay').click(); } else if (e.code === 'ArrowLeft') { e.preventDefault(); step(-1); } else if (e.code === 'ArrowRight') { e.preventDefault(); step(1); }
  });
  new ResizeObserver(resize).observe(cv); resize(); requestAnimationFrame(frameLoop);
  try { const r = await GEngine.createDevice(); V.dev = r.device; $('backend').textContent = 'WebGPU ✓'; r.device.lost && r.device.lost.then(i => { log('⚠ GPU 设备丢失：' + (i && i.message || '') + '，请刷新页面'); }); }
  catch (e) { $('backend').textContent = '没有 WebGPU'; log('这个浏览器没有 WebGPU：只能看“随机走法”对局。' + (e.message || e)); }
  log('视频导出：' + (typeof VideoEncoder !== 'undefined' ? 'WebCodecs 硬件编码（比实时快）' : typeof MediaRecorder !== 'undefined' ? '只能实时录制（这个浏览器没有 WebCodecs）' : '不支持'));
  await loadMaps(); refresh();
}
main().catch(e => { log('✖ 启动失败：' + (e.message || e)); console.error(e); });
})();
