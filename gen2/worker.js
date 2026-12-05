/* worker.js — gen2 后台线程：读数据（解压/解析/过滤）、模仿学习出批、验证集、自我对弈与评估对局、PPO 出批。
 * 主线程只管 GPU 和界面。和主线程的约定见 train.js 里的 W.call / onNeed。 */
'use strict';
const V = new URLSearchParams(self.location.search).get('v') || '0';
importScripts('sim.js?v=' + V, 'obs.js?v=' + V, 'bot.js?v=' + V, 'nn.js?v=' + V);
const { Game, prepare, transformRec } = self.GIO;
const { S, N, NC, MW, Agent, setBit, getBit, encodeMove, stepTick, homeDanger, potential } = self.GOBS;
const SIW = 8, mulberry32 = self.GE.mulberry32;

let TRAIN = [], VAL = [], STATS = null, rng = mulberry32((Math.random() * 2 ** 31) | 0);
const post = (m, tr) => self.postMessage(m, tr || []);
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
const lastTick = (R) => R.nmoves ? R.mv[(R.nmoves - 1) * 5 + 4] : 0;

// ---------- 读数据 ----------
async function* lineIter(stream) {
  const rd = stream.pipeThrough(new TextDecoderStream()).getReader(); let buf = '';
  for (;;) { const { value, done } = await rd.read(); if (done) break; buf += value; let k; while ((k = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, k); buf = buf.slice(k + 1); if (l.trim()) yield l; } }
  if (buf.trim()) yield buf;
}
async function openSource(src) {
  if (src.url) { const r = await fetch(src.url); if (!r.ok) throw Error('读不到 ' + src.url + '（' + r.status + '）'); const gz = /\.gz(\?|$)/.test(src.url); return gz ? r.body.pipeThrough(new DecompressionStream('gzip')) : r.body; }
  const head = new Uint8Array(await src.file.slice(0, 2).arrayBuffer()), gz = head[0] === 0x1f && head[1] === 0x8b;
  return gz ? src.file.stream().pipeThrough(new DecompressionStream('gzip')) : src.file.stream();
}
// 过滤：1v1、分出胜负、地图 ≤ 24、双方都至少在 80% 的回合里走过子（1 回合 = 2 tick）
function keep(rec) {
  if (!rec || !rec.moves || !rec.moves.length || !rec.generals || rec.generals.length !== 2) return false;
  if (rec.width > S || rec.height > S || (rec.winner_index !== 0 && rec.winner_index !== 1)) return false;
  let T = 0; for (const m of rec.moves) if (m[4] > T) T = m[4];
  const turns = Math.floor(T / 2) + 1, seen = [new Set(), new Set()];
  for (const m of rec.moves) if (m[0] === 0 || m[0] === 1) seen[m[0]].add(m[4] >> 1);
  return seen[0].size >= 0.8 * turns && seen[1].size >= 0.8 * turns;
}
async function load(sources) {
  const ids = new Set(), all = []; let read = 0; const per = [];
  for (const src of sources) {
    let n = 0, k = 0;
    for await (const line of lineIter(await openSource(src))) {
      read++; if (read % 2000 === 0) post({ type: 'progress', text: '读数据：已读 ' + read + ' 局' });
      let rec; try { rec = JSON.parse(line); } catch (e) { continue; }
      if (!rec.id || ids.has(rec.id)) continue; n++;
      if (!keep(rec)) continue; ids.add(rec.id); all.push(prepare(rec)); k++;
    }
    per.push({ name: src.name || src.url, read: n, kept: k });
  }
  TRAIN = []; VAL = [];
  for (const R of all) (hashStr(R.id) % 1000 < 20 ? VAL : TRAIN).push(R);
  let ep = 0; for (const R of TRAIN) ep += 2 * Math.max(0, lastTick(R) - 15);
  STATS = { read, kept: all.length, train: TRAIN.length, val: VAL.length, epochSamples: ep, per };
  bc = null; return STATS;
}

// ---------- 模仿学习采样 ----------
function newBatch(B) { return { B: 0, cap: B, x: new Float32Array(B * N * NC), mk: new Uint32Array(B * MW), si: new Float32Array(B * SIW) }; }
class Sampler {
  constructor(recs, o) { this.recs = recs; this.aug = !!o.aug; this.rng = mulberry32(o.seed == null ? (Math.random() * 2 ** 31) | 0 : o.seed); this.slots = []; this.ri = 0; this.seq = !!o.seq;
    for (let i = 0; i < o.pool; i++) { const s = {}; this.fill(s); if (o.offset) { const k = Math.floor(this.rng() * s.T); for (let j = 0; j < k && !s.done; j++) this.adv(s, null); if (s.done) this.fill(s); } this.slots.push(s); } }
  fill(s) {
    const R0 = this.seq ? this.recs[this.ri++ % this.recs.length] : this.recs[Math.floor(this.rng() * this.recs.length)];
    const R = this.aug ? transformRec(R0, Math.floor(this.rng() * 8)) : R0;
    s.R = R; s.g = new Game(R); s.ag = [new Agent(s.g, 0), new Agent(s.g, 1)]; s.mi = 0; s.ai = 0; s.T = Math.max(1, lastTick(R)); s.done = false;
  }
  adv(s, bt) {        // 推进一个 tick；bt 不为空时把双方这一步写成样本
    const g = s.g, R = s.R, mv = R.mv, t = g.turn;
    s.ag[0].update(g); s.ag[1].update(g);
    const k0 = s.mi; while (s.mi < R.nmoves && mv[s.mi * 5 + 4] <= t) s.mi++;
    if (bt) {
      const mine = [-1, -1];
      for (let k = k0; k < s.mi; k++) { const p = mv[5 * k]; if (p > 1 || mine[p] >= 0) continue; const src = mv[5 * k + 1]; if (g.owner[src] === p && g.army[src] > 1) mine[p] = k; }
      for (let p = 0; p < 2 && bt.B < bt.cap; p++) {
        const b = bt.B, ag = s.ag[p], [cnt, mov] = ag.mask(g, bt.mk, b * MW); if (!mov) { bt.mk.fill(0, b * MW, (b + 1) * MW); continue; }
        let a, w; const win = p === R.winner;
        if (mine[p] >= 0) { const k = mine[p]; a = encodeMove(g.W, mv[5 * k + 1], mv[5 * k + 2], mv[5 * k + 3]); w = win ? 1 : 0.5; }
        else { const gp = g.generals[p]; a = gp >= 0 ? ag.cell(gp) * 9 + 8 : -1; w = (win ? 1 : 0.5) * 0.3; }
        if (a < 0 || !getBit(bt.mk, b * MW, a)) { bt.mk.fill(0, b * MW, (b + 1) * MW); continue; }
        ag.write(g, bt.x, b * N * NC);
        const o = b * SIW; bt.si[o] = a; bt.si[o + 1] = w; bt.si[o + 2] = 0; bt.si[o + 3] = (win ? 1 : -1) * Math.min(1, t / s.T); bt.B++;
      }
    }
    for (let k = k0; k < s.mi; k++) { const p = mv[5 * k]; if (g.move(p, mv[5 * k + 1], mv[5 * k + 2], mv[5 * k + 3]) && p < 2) { s.ag[p].lastSrc = mv[5 * k + 1]; s.ag[p].lastDst = mv[5 * k + 2]; } }
    while (s.ai < R.afks.length && R.afks[s.ai][1] <= t) { g.afk(R.afks[s.ai][0]); s.ai++; }
    g.tick();
    if (g.alive <= 1 || g.turn > s.T + 1) s.done = true;
  }
  batch(B) {
    const bt = newBatch(B); let guard = 0;
    while (bt.B < B && guard++ < B * 400) { const s = this.slots[Math.floor(this.rng() * this.slots.length)]; this.adv(s, bt); if (s.done) this.fill(s); }
    return bt;
  }
}
let bc = null, val = null;

// ---------- 对局（自我对弈 / 评估） ----------
const MAXT = 1000, RL_MAXT = 800;     // 自我对弈 400 回合、评估 500 回合还没分出胜负就算平（人类对局 90% 在 290 回合内结束）
let pending = null, nid = 0;
function askActs(L, O) { return new Promise((res) => { pending = res; const tr = []; for (const b of [L, O]) if (b) tr.push(b.x.buffer, b.mk.buffer, b.si.buffer); post({ type: 'need', nid: ++nid, L, O }, tr); }); }
function mapBase(recs, r) { const R0 = recs[Math.floor(r() * recs.length)]; return transformRec(R0, Math.floor(r() * 8)); }
function newLive(base, lside, oppKind, r, maxT) {
  const g = new Game(base), q = 1 - lside, L = { base, g, ls: lside, opp: oppKind, ag: [null, null], T: 0, maxT: maxT || MAXT,
    acts: new Int16Array(MAXT * 2).fill(-1), lp: new Float32Array(MAXT), v: new Float32Array(MAXT), phi: new Float32Array(MAXT), triv: new Uint8Array(MAXT) };
  L.ag[lside] = new Agent(g, lside);
  if (oppKind === 'bot') { L.bot = self.GBOT.create(); L.bst = L.bot.newState(); L.bmem = self.GIO.newMem(g.n); L.brng = mulberry32((r() * 2 ** 31) | 0); }
  else L.ag[q] = new Agent(g, q);
  return L;
}
// 让一组对局一起走一个 tick。learnerW：'rl'（当前权重、按温度 1 采样）或 'eval'（平均权重、取最大）
async function tickAll(lives, mode) {
  const nL = lives.length, BL = newBatch(nL), netOpp = lives.filter(L => L.opp === 'net'), BO = netOpp.length ? newBatch(netOpp.length) : null, rr = Math.random;
  for (const L of lives) {
    const g = L.g, p = L.ls, ag = L.ag[p], b = BL.B++; ag.update(g); ag.mask(g, BL.mk, b * MW); ag.write(g, BL.x, b * N * NC); BL.si[b * SIW + 4] = rr();
    if (mode === 'rl') { L.phi[g.turn] = potential(g, p) - 0.5 * homeDanger(g, p); }
    if (L.opp === 'net') { const q = 1 - p, ao = L.ag[q], bo = BO.B++; ao.update(g); ao.mask(g, BO.mk, bo * MW); ao.write(g, BO.x, bo * N * NC); BO.si[bo * SIW + 4] = rr(); }
  }
  const res = await askActs(BL, BO);
  let io = 0;
  for (let i = 0; i < nL; i++) {
    const L = lives[i], g = L.g, p = L.ls, q = 1 - p, t = g.turn, a = res.aL[i * 4] | 0;
    let ao = -1;
    if (L.opp === 'net') ao = res.aO[(io++) * 4] | 0;
    else { self.GIO.updateMemF(g, q, L.bmem); const a26 = L.bot.act(L.bst, g, q, L.bmem, L.brng); if (a26 >= 0) { const d = self.GIO.decodeAction(g.W, a26); ao = encodeMove(g.W, d.s, d.e, d.f); } }
    L.acts[2 * t + p] = a; L.acts[2 * t + q] = ao; L.lp[t] = res.aL[i * 4 + 1]; L.v[t] = res.aL[i * 4 + 2]; L.triv[t] = res.aL[i * 4 + 1] === 0 ? 1 : 0;
    const acts = [-1, -1]; acts[p] = a; acts[q] = ao; stepTick(g, acts, L.ag);
    L.T = g.turn;
  }
}
function finished(L) { return L.g.alive <= 1 || L.g.turn >= L.maxT; }
function resultOf(L) { const w = L.g.winner(); return w < 0 ? 0 : w === L.ls ? 1 : -1; }

// 自我对弈：一直保持 G 局在下，凑够 target 局下完就交这一轮
let RL = { lives: [], done: [], rng: mulberry32((Math.random() * 2 ** 31) | 0), sel: null };
async function rlRound(o) {
  const r = RL.rng, G = o.G || 64; RL.done = [];
  const t0 = Date.now(); let ticks = 0;
  while (RL.done.length < o.target) {
    while (RL.lives.length < G) RL.lives.push(newLive(mapBase(TRAIN, r), r() < 0.5 ? 0 : 1, o.opp, r, RL_MAXT));
    await tickAll(RL.lives, 'rl'); ticks++;
    const still = [];
    for (const L of RL.lives) { if (finished(L)) RL.done.push(L); else still.push(L); }
    RL.lives = still;
    if (ticks % 50 === 0) post({ type: 'progress', text: '自我对弈：已下完 ' + RL.done.length + ' / ' + o.target + ' 局' });
  }
  // 优势：势函数差分奖励 + 终局胜负，γ = 1，GAE(λ)
  const lam = o.lambda == null ? 0.9 : o.lambda, all = [];
  let wins = 0, losses = 0, len = 0, danger = 0, nd = 0;
  for (const L of RL.done) {
    const T = L.T, R0 = resultOf(L); if (R0 > 0) wins++; else if (R0 < 0) losses++; len += T;
    const R = R0 !== 0 || L.g.alive <= 1 ? R0 : 0.5 * Math.max(-1, Math.min(1, potential(L.g, L.ls)));
    L.adv = new Float32Array(T); L.ret = new Float32Array(T); let A = 0;
    for (let t = T - 1; t >= 0; t--) {
      const rew = t === T - 1 ? R - L.phi[t] : L.phi[t + 1] - L.phi[t], vn = t === T - 1 ? 0 : L.v[t + 1], d = rew + vn - L.v[t];
      A = d + lam * A; L.adv[t] = A; L.ret[t] = A + L.v[t];
    }
    for (let t = 0; t < T; t++) if (!L.triv[t]) all.push(L.adv[t]);
  }
  let mu = 0, sd = 0; for (const a of all) mu += a; mu /= Math.max(1, all.length); for (const a of all) sd += (a - mu) ** 2; sd = Math.sqrt(sd / Math.max(1, all.length)) + 1e-8;
  const absn = all.map(a => Math.abs((a - mu) / sd)).sort((x, y) => y - x), thr = absn.length ? absn[Math.floor(absn.length * (o.topFrac || 0.25))] || 0 : 0;
  const sel = []; let nsel = 0;
  for (const L of RL.done) { const idx = []; for (let t = 0; t < L.T; t++) if (!L.triv[t]) { const an = (L.adv[t] - mu) / sd; if (Math.abs(an) >= thr) { idx.push(t); L.adv[t] = an; } } if (idx.length) { sel.push({ L, idx }); nsel += idx.length; } }
  RL.sel = sel;
  return { games: RL.done.length, wins, losses, draws: RL.done.length - wins - losses, avgLen: len / Math.max(1, RL.done.length), steps: all.length, selected: nsel, secs: (Date.now() - t0) / 1000 };
}
// PPO 出批：把选中的对局重放出来，在选中的 tick 上写样本（多局交错，减少相关）
let PP = null;
function ppoStart(epochs) {
  const list = []; for (let e = 0; e < epochs; e++) { const s = RL.sel.slice(); for (let i = s.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [s[i], s[j]] = [s[j], s[i]]; } list.push(...s); }
  PP = { list, li: 0, cur: [] };
}
function ppoCursor(item) { const L = item.L, g = new Game(L.base), ag = [null, null]; ag[L.ls] = new Agent(g, L.ls); return { item, g, ag, k: 0 }; }
function ppoBatch(B) {
  const bt = newBatch(B);
  while (bt.B < B) {
    while (PP.cur.length < 24 && PP.li < PP.list.length) PP.cur.push(ppoCursor(PP.list[PP.li++]));
    if (!PP.cur.length) break;
    const ci = Math.floor(Math.random() * PP.cur.length), c = PP.cur[ci], L = c.item.L, p = L.ls, target = c.item.idx[c.k];
    while (c.g.turn <= target) {
      const g = c.g, t = g.turn; c.ag[p].update(g);
      if (t === target) {
        const b = bt.B; c.ag[p].mask(g, bt.mk, b * MW); c.ag[p].write(g, bt.x, b * N * NC);
        const o = b * SIW; bt.si[o] = L.acts[2 * t + p]; bt.si[o + 1] = L.adv[t]; bt.si[o + 2] = L.lp[t]; bt.si[o + 3] = L.ret[t];
        if (L.acts[2 * t + p] >= 0 && getBit(bt.mk, b * MW, L.acts[2 * t + p])) bt.B++; else bt.mk.fill(0, b * MW, (b + 1) * MW);
      }
      stepTick(g, [L.acts[2 * t], L.acts[2 * t + 1]], c.ag);
    }
    c.k++; if (c.k >= c.item.idx.length) PP.cur.splice(ci, 1);
  }
  return bt;
}
// 评估：平均权重（取最大）对 对手（上一版或规则 bot），固定一批地图，先后手各一半
async function evalGames(o) {
  const r = mulberry32(777), n = o.n || 64, recs = VAL.length >= 16 ? VAL : TRAIN; let lives = [];
  for (let i = 0; i < n; i++) lives.push(newLive(mapBase(recs, r), i % 2, o.opp, r));
  const res = { wins: 0, losses: 0, draws: 0, n };
  while (lives.length) {
    await tickAll(lives, 'eval');
    const still = []; for (const L of lives) { if (finished(L)) { const R = resultOf(L); if (R > 0) res.wins++; else if (R < 0) res.losses++; else res.draws++; } else still.push(L); }
    lives = still;
  }
  return res;
}

// ---------- 消息 ----------
self.onmessage = async (ev) => {
  const m = ev.data;
  if (m.cmd === 'acts') { const f = pending; pending = null; if (f) f(m); return; }
  const reply = (x, tr) => post(Object.assign({ rid: m.rid }, x), tr);
  try {
    if (m.cmd === 'load') reply({ stats: await load(m.sources) });
    else if (m.cmd === 'bc') {
      if (!bc) { post({ type: 'progress', text: '准备采样池…' }); bc = new Sampler(TRAIN, { pool: 256, aug: true, offset: true }); }
      const bt = bc.batch(m.B); reply({ batch: bt }, [bt.x.buffer, bt.mk.buffer, bt.si.buffer]);
    }
    else if (m.cmd === 'valReset') { val = new Sampler(VAL.length ? VAL : TRAIN.slice(0, 200), { pool: 64, seed: 4242, seq: true }); reply({}); }
    else if (m.cmd === 'valNext') { const bt = val.batch(m.B); reply({ batch: bt }, [bt.x.buffer, bt.mk.buffer, bt.si.buffer]); }
    else if (m.cmd === 'rlRound') reply({ stats: await rlRound(m) });
    else if (m.cmd === 'rlReset') { RL.lives = []; RL.done = []; RL.sel = null; reply({}); }
    else if (m.cmd === 'ppoStart') { ppoStart(m.epochs || 2); reply({ total: RL.sel.reduce((a, s) => a + s.idx.length, 0) * (m.epochs || 2) }); }
    else if (m.cmd === 'ppoNext') { const bt = ppoBatch(m.B); reply({ batch: bt }, [bt.x.buffer, bt.mk.buffer, bt.si.buffer]); }
    else if (m.cmd === 'eval') reply({ res: await evalGames(m) });
    else if (m.cmd === 'randMap') { const recs = TRAIN.length ? TRAIN : VAL; const R = mapBase(recs, Math.random); reply({ map: { w: R.w, h: R.h, generals: R.generals, mountains: Array.from(R.mountains), cities: Array.from(R.cities), cityArmies: Array.from(R.cityArmies), id: R.id } }); }
    else reply({ error: '未知命令 ' + m.cmd });
  } catch (e) { reply({ error: (e && e.message) || String(e), stack: e && e.stack }); }
};
