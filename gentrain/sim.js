/* sim.js — generals.io 1v1 模拟器 / 观测 / 动作掩码（浏览器与 node 通用）
 * 规则移植自官方 generals.io-replay-utils；与 gio_sim.py 在样本级对照过。 */
(function (root) {
'use strict';
const P = 26, NT = P * P, NC = 19, NCF = 42, NCF2 = 52, NA = NT * 8, NSV = 9;   // 地图补到 26x26；旧模型 19 个输入通道，规则特征模型 42 个；动作 = 格子*8 + 方向*2 + 是否半兵
const EMPTY = -1, MOUNTAIN = -2;
const DR = [-1, 1, 0, 0], DC = [0, 0, -1, 1];       // 方向 0上 1下 2左 3右

// 把 JSON 一行（gio_human_1v1.jsonl 的格式）变成紧凑结构
function prepare(rec) {
  const m = rec.moves, mv = new Int16Array(m.length * 5);
  for (let i = 0; i < m.length; i++) { const a = m[i]; mv[5*i] = a[0]; mv[5*i+1] = a[1]; mv[5*i+2] = a[2]; mv[5*i+3] = a[3]; mv[5*i+4] = a[4]; }
  return { id: rec.id, w: rec.width, h: rec.height, stars: rec.stars, winner: rec.winner_index, usernames: rec.usernames,
           generals: rec.generals.slice(), mountains: Int16Array.from(rec.mountains), cities: Int16Array.from(rec.cities),
           cityArmies: Int32Array.from(rec.city_armies), mv: mv, nmoves: m.length, afks: rec.afks };
}

class Game {
  constructor(R) {
    const W = this.W = R.w, H = this.H = R.h, n = this.n = W * H;
    this.owner = new Int8Array(n).fill(EMPTY); this.army = new Int32Array(n);
    this.mount = new Uint8Array(n); this.cityMask = new Uint8Array(n); this.obst = new Uint8Array(n);
    for (let i = 0; i < R.mountains.length; i++) { const m = R.mountains[i]; this.owner[m] = MOUNTAIN; this.mount[m] = 1; this.obst[m] = 1; }
    this.cities = [];
    for (let i = 0; i < R.cities.length; i++) { const c = R.cities[i]; this.cities.push(c); this.army[c] = R.cityArmies[i]; this.cityMask[c] = 1; this.obst[c] = 1; }
    this.generals = R.generals.slice();
    for (let i = 0; i < this.generals.length; i++) { this.owner[this.generals[i]] = i; this.army[this.generals[i]] = 1; }
    this.deaths = []; this.alive = this.generals.length; this.turn = 0; this.okMoves = 0; this.badMoves = 0;
  }
  attack(p, s, e, is50) {
    const W = this.W, n = this.n, own = this.owner, arm = this.army;
    if (s < 0 || s >= n || e < 0 || e >= n || own[s] !== p) return false;
    const rs = (s / W) | 0, re = (e / W) | 0;
    if (Math.abs(rs - re) + Math.abs(s - rs * W - (e - re * W)) !== 1) return false;
    if (own[e] === MOUNTAIN) return false;
    const a = arm[s]; if (a <= 1) return false;
    const reserve = is50 ? ((a + 1) >> 1) : 1, old = own[e], send = a - reserve;
    if (old === p) arm[e] += send;
    else if (arm[e] >= send) arm[e] -= send;
    else { arm[e] = send - arm[e]; own[e] = p; }
    arm[s] = reserve;
    if (own[e] !== old && old >= 0) {
      const gi = this.generals.indexOf(e);
      if (gi >= 0) {
        for (let i = 0; i < n; i++) if (own[i] === old) { arm[i] = Math.floor(arm[i] * 0.5 + 0.5); own[i] = p; }
        if (this.deaths.indexOf(old) < 0) { this.deaths.push(old); this.alive--; }
        this.cities.push(e); this.cityMask[e] = 1; this.generals[gi] = -1;
      }
    }
    return true;
  }
  move(p, s, e, f) { const ok = this.attack(p, s, e, f); if (ok) this.okMoves++; else this.badMoves++; return ok; }
  afk(p) {
    if (this.deaths.indexOf(p) >= 0) {
      const g = this.generals[p]; this.generals[p] = -1;
      if (g >= 0 && this.owner[g] === p) { for (let i = 0; i < this.n; i++) if (this.owner[i] === p) this.owner[i] = EMPTY; this.cities.push(g); this.cityMask[g] = 1; }
    } else { this.deaths.push(p); this.alive--; }
  }
  tick() {
    this.turn++;
    if (this.turn % 2 === 0) {
      for (const g of this.generals) if (g >= 0) this.army[g]++;
      for (const c of this.cities) if (this.owner[c] >= 0) this.army[c]++;
    }
    if (this.turn % 50 === 0) for (let i = 0; i < this.n; i++) if (this.owner[i] >= 0) this.army[i]++;
  }
  over() { return this.alive <= 1; }
}

const _vis = new Uint8Array(NT);
function computeVis(g, p, vis) {      // 己方格及其 8 邻格可见
  const W = g.W, H = g.H; vis.fill(0, 0, g.n);
  for (let i = 0; i < g.n; i++) if (g.owner[i] === p) {
    const r = (i / W) | 0, c = i - r * W;
    for (let dr = -1; dr <= 1; dr++) { const rr = r + dr; if (rr < 0 || rr >= H) continue;
      for (let dc = -1; dc <= 1; dc++) { const cc = c + dc; if (cc >= 0 && cc < W) vis[rr * W + cc] = 1; } }
  }
}
// 记忆：见过的山/城市（旧模型只用这两项）；规则特征模型另外记住敌方地块、兵力和敌方王城（最后一次看到时的样子）
function newMem(n) { return { mount: new Uint8Array(n), city: new Uint8Array(n), eOwn: new Uint8Array(n), eArmy: new Int32Array(n), eGen: -1 }; }
function updateMem(g, p, mem) {
  computeVis(g, p, _vis);
  for (let i = 0; i < g.n; i++) if (_vis[i]) { if (g.mount[i]) mem.mount[i] = 1; if (g.cityMask[i]) mem.city[i] = 1; }
}
// 规则特征模型每个 tick 都要整张更新：看得见的格子记下现在的主人和兵力
function updateMemF(g, p, mem) {
  computeVis(g, p, _vis);
  const own = g.owner, arm = g.army;
  for (let i = 0; i < g.n; i++) if (_vis[i]) {
    if (g.mount[i]) mem.mount[i] = 1; if (g.cityMask[i]) mem.city[i] = 1;
    const o = own[i]; if (o >= 0 && o !== p) { mem.eOwn[i] = 1; mem.eArmy[i] = arm[i]; } else { mem.eOwn[i] = 0; mem.eArmy[i] = 0; }
  }
  for (let k = 0; k < g.generals.length; k++) if (k !== p) { const gi = g.generals[k]; if (gi >= 0 && _vis[gi]) mem.eGen = gi; }
}
// 走子历史（每人最近 16 步成功的走子，环形）
const HN = 16;
function newHist() { return { s: new Int32Array(HN), e: new Int32Array(HN), t: new Int32Array(HN), n: 0 }; }
function pushHist(h, s, e, t) { const k = h.n % HN; h.s[k] = s; h.e[k] = e; h.t[k] = t; h.n++; }

const L6 = 1 / 6;
// 构造玩家 p 视角的输入 [26,26,19]（NHWC，写入 out，out 需长度 NT*NC）。返回 [我方总兵, 我方地块, 敌方总兵, 敌方地块, tick]
const _sc = [0, 0, 0, 0, 0];
function buildObs(g, p, mem, out, alreadyZero = false, stride = P, nc = NC) {   // stride：输出每行的格数（紧凑裁剪布局时 = 裁剪宽度）；nc：每格通道数
  const W = g.W, n = g.n, NC = nc; if (!alreadyZero) out.fill(0);
  computeVis(g, p, _vis);
  let myA = 0, myT = 0, opA = 0, opT = 0;
  for (let i = 0; i < n; i++) {
    const r = (i / W) | 0, c = i - r * W, b = (r * stride + c) * NC, o = g.owner[i], a = g.army[i], v = _vis[i];
    out[b] = 1;
    if (v) out[b + 1] = 1;
    if (o === p) { out[b + 2] = 1; out[b + 10] = Math.log1p(a) * L6; myA += a; myT++; }
    else if (o >= 0) { opA += a; opT++; if (v) { out[b + 3] = 1; out[b + 11] = Math.log1p(a) * L6; } }
    else if (v && o === EMPTY) out[b + 12] = Math.log1p(a) * L6;
    if (v && g.mount[i]) out[b + 4] = 1;
    if (v && g.cityMask[i]) out[b + 5] = 1;
    out[b + 7] = g.obst[i]; out[b + 8] = mem.mount[i]; out[b + 9] = mem.city[i];
  }
  for (let q = 0; q < g.generals.length; q++) { const gi = g.generals[q]; if (gi < 0) continue;
    const r = (gi / W) | 0, c = gi - r * W, b = (r * stride + c) * NC; if (_vis[gi]) out[b + 6] = 1; if (q === p) out[b + 13] = 1; }
  const s0 = Math.log1p(myA) / 10, s1 = Math.log1p(opA) / 10, s2 = myT / 200, s3 = opT / 200, s4 = Math.min(g.turn / 1000, 3);
  for (let r = 0; r < g.H; r++) for (let c = 0; c < W; c++) { const b = (r * stride + c) * NC; out[b+14] = s0; out[b+15] = s1; out[b+16] = s2; out[b+17] = s3; out[b+18] = s4; }
  _sc[0] = myA; _sc[1] = myT; _sc[2] = opA; _sc[3] = opT; _sc[4] = g.turn; return _sc;
}

// ---------- 价值头的全局标量（v21）----------
// 旧输入里的全局量（14–17 通道）是整图常数平面：log1p(兵)/10、地块/200。“谁兵多”只体现为两个 ~0.48 的数相差 ~1%
// （本机 300 局：兵差平面标准差 0.015，均值 0.48），网络几乎学不到，价值准确率只有 51–53%（只看谁兵多是 58%）。
// 这里直接给价值头 NSV 个量级约 1、以 0 为“势均力敌”的标量（由 engine.js 的价值头全连接层直接读，不经过卷积）：
//   0 ln((我兵+1)/(敌兵+1))[±3]  1 (我兵−敌兵)/(我兵+敌兵+1)  2 ln((我地+1)/(敌地+1))[±3]  3 (我地−敌地)/(我地+敌地+1)
//   4 tick/500（≤2）  5 [0]×min(tick/500,1)  6 [2]×min(tick/500,1)  7 己方城市数/8  8 ln(双方总兵+2)/8
// sc = buildObs / buildObsF 的返回值 [我方总兵, 我方地块, 敌方总兵, 敌方地块, tick]；写到 out[o .. o+NSV)
const _clip = (x, c) => x < -c ? -c : x > c ? c : x;
function valueScalars(g, p, sc, out, o) {
  const myA = sc[0], myT = sc[1], opA = sc[2], opT = sc[3], T = sc[4];
  const lnA = _clip(Math.log((myA + 1) / (opA + 1)), 3), lnT = _clip(Math.log((myT + 1) / (opT + 1)), 3), tau = Math.min(T, 1000) / 500, tau1 = Math.min(tau, 1);
  let myC = 0; for (const c of g.cities) if (g.owner[c] === p) myC++;
  out[o] = lnA; out[o + 1] = (myA - opA) / (myA + opA + 1); out[o + 2] = lnT; out[o + 3] = (myT - opT) / (myT + opT + 1);
  out[o + 4] = tau; out[o + 5] = lnA * tau1; out[o + 6] = lnT * tau1; out[o + 7] = myC / 8; out[o + 8] = Math.log(myA + opA + 2) / 8;
}

// ---------- 规则特征（v16）：在旧的 19 个通道后面再加 23 个 ----------
// 19 己方能出兵的格子（兵 > 1，规则：只能从兵多于 1 的格子出兵）
// 20/21/22 己方 / 可见敌方 / 可见中立 兵力 √兵/10（线性一点，方便比较“打不打得下”：兵要严格多于对方才能占领）
// 23 一轮内的位置 (tick % 50)/50（每 50 tick 全图 +1）  24 tick 奇偶（王城/城市每 2 tick +1）  25 开局进度 min(tick,100)/100
// 26/27 我上一步的起点/终点  28/29 我上上步的起点/终点  30 我最近 16 tick 走到过的格子（越近越亮）  31 距我上一步过了几 tick（标量）
// 32/33 对手最近一步（2 tick 内）看得见的起点/终点  34 对手最近 16 tick 走到过、现在看得见的格子
// 35 记住的敌方王城  36 记住的敌方地块（现在看不见的）  37 记住的敌方兵力 log1p/6
// 38 离我方王城的路程（近 = 1，按已知地形走，山和看不清的障碍不能过）  39 离敌方王城的路程（知道位置时）
// 40 己方城市数/8（标量）  41 是否知道敌方王城（标量）
const _dist = new Int16Array(NT), _dist2 = new Int16Array(NT), _q = new Int16Array(NT);
function bfs(g, mem, src, dist) {     // 已知地形上的步数距离；障碍 = 山或没确认是城市的障碍格
  const W = g.W, H = g.H, n = g.n, ob = g.obst, mc = mem.city; dist.fill(-1, 0, n); if (src < 0) return;
  let qh = 0, qt = 0; dist[src] = 0; _q[qt++] = src;
  while (qh < qt) {
    const i = _q[qh++], r = (i / W) | 0, c = i - r * W, d = dist[i] + 1;
    if (r > 0) { const j = i - W; if (dist[j] < 0 && !(ob[j] && !mc[j])) { dist[j] = d; _q[qt++] = j; } }
    if (r < H - 1) { const j = i + W; if (dist[j] < 0 && !(ob[j] && !mc[j])) { dist[j] = d; _q[qt++] = j; } }
    if (c > 0) { const j = i - 1; if (dist[j] < 0 && !(ob[j] && !mc[j])) { dist[j] = d; _q[qt++] = j; } }
    if (c < W - 1) { const j = i + 1; if (dist[j] < 0 && !(ob[j] && !mc[j])) { dist[j] = d; _q[qt++] = j; } }
  }
}
function buildObsF(g, p, mem, hists, out, alreadyZero = false, stride = P, nc = NCF) {     // nc：每格通道数（判断特征模型 = 52，前 42 个和这里一样）
  const sc = buildObs(g, p, mem, out, alreadyZero, stride, nc);     // 前 19 个通道和旧模型完全一样（也算好了视野 _vis）
  const W = g.W, H = g.H, own = g.owner, arm = g.army, T = g.turn, K = nc, eOwn = mem.eOwn, eArmy = mem.eArmy;
  const at = (i) => { const r = (i / W) | 0; return (r * stride + (i - r * W)) * K; };
  const hm = hists[p], cm = Math.min(hm.n, HN), he = hists[1 - p], ce = Math.min(he.n, HN), eg = mem.eGen;
  let myCities = 0; for (const c of g.cities) if (own[c] === p) myCities++;
  bfs(g, mem, g.generals[p], _dist); if (eg >= 0) bfs(g, mem, eg, _dist2);
  const ph = (T % 50) / 50, par = T & 1, opn = Math.min(T, 100) / 100;
  const s31 = cm > 0 ? Math.min(T - hm.t[(hm.n - 1) % HN], 32) / 32 : 1, s40 = myCities / 8, s41 = eg >= 0 ? 1 : 0;
  for (let r = 0, i = 0; r < H; r++) {
    for (let c = 0, b = r * stride * K; c < W; c++, i++, b += K) {
      const o = own[i], a = arm[i], v = _vis[i];
      if (o === p) { if (a > 1) out[b + 19] = 1; out[b + 20] = Math.min(Math.sqrt(a) * 0.1, 4); }
      else if (o >= 0) { if (v) out[b + 21] = Math.min(Math.sqrt(a) * 0.1, 4); }
      else if (v && o === EMPTY) out[b + 22] = Math.min(Math.sqrt(a) * 0.1, 4);
      out[b + 23] = ph; out[b + 24] = par; out[b + 25] = opn; out[b + 31] = s31; out[b + 40] = s40; out[b + 41] = s41;
      if (!v && eOwn[i]) { out[b + 36] = 1; out[b + 37] = Math.log1p(eArmy[i]) * L6; }
      const d = _dist[i]; if (d >= 0) out[b + 38] = Math.max(0, 1 - d / 64);
      if (eg >= 0) { const d2 = _dist2[i]; if (d2 >= 0) out[b + 39] = Math.max(0, 1 - d2 / 64); }
    }
  }
  // 我方走子历史
  if (cm > 0) { const k = (hm.n - 1) % HN; out[at(hm.s[k]) + 26] = 1; out[at(hm.e[k]) + 27] = 1; }
  if (cm > 1) { const k = (hm.n - 2) % HN; out[at(hm.s[k]) + 28] = 1; out[at(hm.e[k]) + 29] = 1; }
  for (let j = 0; j < cm; j++) { const k = (hm.n - 1 - j) % HN, a = T - hm.t[k]; if (a > 16) break; const b = at(hm.e[k]) + 30, v = (17 - a) / 16; if (v > out[b]) out[b] = v; }
  // 对手走子历史（只用现在看得见的格子）
  if (ce > 0) { const k = (he.n - 1) % HN; if (T - he.t[k] <= 2) { if (_vis[he.s[k]]) out[at(he.s[k]) + 32] = 1; if (_vis[he.e[k]]) out[at(he.e[k]) + 33] = 1; } }
  for (let j = 0; j < ce; j++) { const k = (he.n - 1 - j) % HN, a = T - he.t[k]; if (a > 16) break; const e = he.e[k]; if (!_vis[e]) continue; const b = at(e) + 34, v = (17 - a) / 16; if (v > out[b]) out[b] = v; }
  if (eg >= 0) out[at(eg) + 35] = 1;       // 记住的敌方王城
  return sc;
}

// ---------- 判断特征（v26，“守家版” f48d / f64d）：在 42 个通道后面再加 10 个“判断”，只用看得见的和记得的信息 ----------
// 42 家门口的敌军：离我方王城 12 步以内的敌兵（看得见的 + 记得的），√兵/10 × 越近越亮
// 43 回防路线：威胁最大的那团敌兵到我方王城的最短路上的格子
// 44 王城危险度（标量 0–1）：max(敌兵 − 2×路程 − 王城兵, 0)/20
// 45 现在就能吃下的格子：相邻己方格兵力 − 1 > 它的兵力（城市/王城 1，敌方地块 0.75，空地 0.5）
// 46 城值不值得打：已知的非己方城市，3 格内己方最大兵团打不打得下（兵/城兵，封顶 1）× 离家近
// 47 扩张前沿：和己方地块相邻的空地
// 48 薄弱边界：旁边敌兵 ≥ 自己的己方格子（越悬殊越亮）
// 49 进攻路线：知道敌方王城时，我方最大兵团到敌方王城的最短路
// 50 进攻准备度（标量）：(最大兵团 − 1) /（敌王城兵 + 路程/2 + 1）/ 2，封顶 1
// 51 兵力对比（标量）：ln((我兵+1)/(敌兵+1))/3（总兵力排行榜上本来就看得到）
const _dist3 = new Int16Array(NT), _dist4 = new Int16Array(NT);
function buildObsF2(g, p, mem, hists, out, alreadyZero = false, stride = P) {
  const K = NCF2, sc = buildObsF(g, p, mem, hists, out, alreadyZero, stride, K);     // 视野 _vis、离我方王城 _dist、离敌方王城 _dist2 都已算好
  const W = g.W, H = g.H, n = g.n, own = g.owner, arm = g.army, eOwn = mem.eOwn, eArmy = mem.eArmy, eg = mem.eGen, gp = g.generals[p];
  const at = (i) => { const r = (i / W) | 0; return (r * stride + (i - r * W)) * K; };
  const ga = gp >= 0 ? arm[gp] : 0;
  let thr = -1, thrS = 0, danger = 0, big = -1, bigA = 0;
  for (let i = 0; i < n; i++) {
    const o = own[i];
    if (o === p) { if (arm[i] > bigA) { bigA = arm[i]; big = i; } continue; }
    let ea = 0; if (_vis[i]) { if (o >= 0) ea = arm[i]; } else if (eOwn[i]) ea = eArmy[i];
    if (ea <= 0) continue;
    const d = _dist[i]; if (d < 0 || d > 12) continue;
    out[at(i) + 42] = Math.min(Math.sqrt(ea) * 0.1, 4) * (1 - d / 13);
    const s = ea - 1.5 * d; if (s > thrS) { thrS = s; thr = i; }
    const t = ea - 2 * d - ga; if (t > danger) danger = t;
  }
  if (thr >= 0 && gp >= 0) { bfs(g, mem, thr, _dist3); const D = _dist3[gp];
    if (D > 0) for (let i = 0; i < n; i++) { const a = _dist3[i], b = _dist[i]; if (a >= 0 && b >= 0 && a + b === D) out[at(i) + 43] = 1; } }
  for (let i = 0; i < n; i++) {
    if (own[i] !== p) continue;
    const a = arm[i], r = (i / W) | 0, c = i - r * W; let en = 0;
    for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue;
      const j = rr * W + cc, o = own[j]; if (o === p || g.mount[j]) continue;      // 己方格的邻格都看得见
      const ta = arm[j]; if (o >= 0 && ta > en) en = ta;
      if (a - 1 > ta) { const v = (g.cityMask[j] || g.generals.indexOf(j) >= 0) ? 1 : o >= 0 ? 0.75 : 0.5, b = at(j) + 45; if (v > out[b]) out[b] = v; }
      if (o === EMPTY && ta === 0 && !g.cityMask[j]) out[at(j) + 47] = 1;
    }
    if (en > 0 && en >= a) out[at(i) + 48] = Math.min(1, 0.3 + (en - a) / 30);
  }
  for (let k = 0; k < g.cities.length; k++) { const ci = g.cities[k]; if (own[ci] === p || !mem.city[ci]) continue;
    const cost = _vis[ci] ? arm[ci] : (eOwn[ci] ? eArmy[ci] : 40), r0 = (ci / W) | 0, c0 = ci - r0 * W; let near = 0;
    for (let r = Math.max(0, r0 - 3); r <= Math.min(H - 1, r0 + 3); r++) for (let c = Math.max(0, c0 - 3); c <= Math.min(W - 1, c0 + 3); c++) {
      if (Math.abs(r - r0) + Math.abs(c - c0) > 3) continue; const j = r * W + c; if (own[j] === p && arm[j] > near) near = arm[j]; }
    const d = _dist[ci], prox = d >= 0 ? Math.max(0.25, 1 - d / 40) : 0.25;
    out[at(ci) + 46] = Math.min(1, Math.max(0, near - 1) / (cost + 1)) * prox;
  }
  let ready = 0;
  if (eg >= 0 && big >= 0) { bfs(g, mem, big, _dist4); const D = _dist4[eg];
    if (D > 0) { for (let i = 0; i < n; i++) { const a = _dist4[i], b = _dist2[i]; if (a >= 0 && b >= 0 && a + b === D) out[at(i) + 49] = 1; }
      const est = _vis[eg] ? arm[eg] : Math.max(eArmy[eg], 1); ready = Math.min(1, (bigA - 1) / (est + D * 0.5 + 1) / 2); } }
  const lnA = _clip(Math.log((sc[0] + 1) / (sc[2] + 1)), 3) / 3, ds = Math.min(1, danger / 20);
  for (let r = 0; r < H; r++) for (let c = 0, b = r * stride * K; c < W; c++, b += K) { out[b + 44] = ds; out[b + 50] = ready; out[b + 51] = lnA; }
  return sc;
}
// feat：0 = 旧 19 通道，1 = 规则特征 42 通道，2 = 规则特征 + 判断 52 通道
const ncOf = (feat) => feat === 2 ? NCF2 : feat ? NCF : NC;
const featOf = (cfg) => !cfg || !cfg.feat ? 0 : cfg.feat === 2 ? 2 : 1;
function buildObsAny(feat, g, p, mem, hists, out, alreadyZero, stride) {
  return feat === 2 ? buildObsF2(g, p, mem, hists, out, alreadyZero, stride) : feat ? buildObsF(g, p, mem, hists, out, alreadyZero, stride) : buildObs(g, p, mem, out, alreadyZero, stride);
}
// 数据增强：8 种对称（翻转/旋转）。规则对方向没有偏好，所以变换后的整局回放仍然合法。k&4 = 转置（行列互换，宽高对调）
function transformRec(R, k) {
  if (!k) return R;
  const W = R.w, H = R.h, tr = k & 4, W2 = tr ? H : W, H2 = tr ? W : H;
  const map = (i) => { let r = (i / W) | 0, c = i - r * W; if (k & 1) c = W - 1 - c; if (k & 2) r = H - 1 - r; return tr ? c * W2 + r : r * W2 + c; };
  const mv = new Int16Array(R.mv.length); for (let i = 0; i < R.mv.length; i += 5) { mv[i] = R.mv[i]; mv[i + 1] = map(R.mv[i + 1]); mv[i + 2] = map(R.mv[i + 2]); mv[i + 3] = R.mv[i + 3]; mv[i + 4] = R.mv[i + 4]; }
  return Object.assign({}, R, { w: W2, h: H2, generals: R.generals.map(map), mountains: R.mountains.map(map), cities: R.cities.map(map), mv, sym: k });
}
// 动作编码 / 解码
function encodeAction(W, s, e, f) {
  const r = (s / W) | 0, c = s - r * W, d = e - s;
  const dir = d === -W ? 0 : d === W ? 1 : d === -1 ? 2 : d === 1 ? 3 : -1;
  return dir < 0 ? -1 : (r * P + c) * 8 + dir * 2 + (f ? 1 : 0);
}
function decodeAction(W, idx) { const t = (idx / 8) | 0, k = idx - t * 8, r = (t / P) | 0, c = t - r * P, dir = k >> 1;
  return { s: r * W + c, e: (r + DR[dir]) * W + (c + DC[dir]), f: k & 1, r, c, dir }; }
// 合法动作掩码 out[NA]=0/1。strict=true 时（对局用）排除已知的山；训练时不排除（人类示范里没有撞山的步）
function buildMask(g, p, mem, out, strict, additive = false) {
  const W = g.W, H = g.H, valid = additive ? 0 : 1;
  out.fill(additive ? -1e9 : 0); let cnt = 0;
  if (strict) computeVis(g, p, _vis);
  for (let i = 0; i < g.n; i++) if (g.owner[i] === p && g.army[i] > 1) {
    const r = (i / W) | 0, c = i - r * W;
    for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue;
      const j = rr * W + cc;
      if (strict && g.mount[j] && (_vis[j] || mem.mount[j])) continue;
      const b = (r * P + c) * 8 + d * 2; out[b] = valid; out[b + 1] = valid; cnt += 2; }
  }
  return cnt;
}

// 回放游标：按 tick 推进，onMove 在该 tick 所有走子执行之前对每个“有效”走子回调
class Replay {
  constructor(R, feat) { this.R = R; this.g = new Game(R); this.mi = 0; this.ai = 0; this.feat = !!feat; this.hist = feat ? [newHist(), newHist()] : null;
    // Memory is monotonic. Only newly occupied cells reveal new neighbours.
    this.rebuildMemory = true; this.changedOwners = [];
    this.last = R.nmoves ? R.mv[(R.nmoves - 1) * 5 + 4] : 0; this.mem = [newMem(this.g.n), newMem(this.g.n)]; this.done = false; }
  step(onMove) {
    const g = this.g, R = this.R, mv = R.mv;
    if (g.alive <= 1 || g.turn > this.last + 1) { this.done = true; return false; }
    if (this.feat) {                      // 规则特征模型：每个 tick 整张更新记忆（含敌方地块/王城）
      updateMemF(g, 0, this.mem[0]); updateMemF(g, 1, this.mem[1]);
    } else if (this.rebuildMemory) {
      updateMem(g, 0, this.mem[0]); updateMem(g, 1, this.mem[1]);
      this.rebuildMemory = false;
    } else {
      for (const cell of this.changedOwners) {
        const player = g.owner[cell];
        if (player < 0) continue;
        const mem = this.mem[player], y = Math.floor(cell / g.W), x = cell % g.W;
        for (let r = Math.max(0, y - 1); r <= Math.min(g.H - 1, y + 1); r++) {
          for (let c = Math.max(0, x - 1); c <= Math.min(g.W - 1, x + 1); c++) {
            const tile = r * g.W + c;
            if (g.mount[tile]) mem.mount[tile] = 1;
            if (g.cityMask[tile]) mem.city[tile] = 1;
          }
        }
      }
    }
    this.changedOwners.length = 0;
    const b0 = this.mi; while (this.mi < R.nmoves && mv[this.mi * 5 + 4] <= g.turn) this.mi++;
    const b1 = this.mi;
    if (onMove) for (let k = b0; k < b1; k++) { const p = mv[5*k], s = mv[5*k+1];
      if (g.owner[s] !== p || g.army[s] <= 1) continue; onMove(p, s, mv[5*k+2], mv[5*k+3], mv[5*k+4], this.mem[p], this.hist, k); }     // k：这一步在记录里的序号（自我对弈记录按它查旧策略概率和优势）
    for (let k = b0; k < b1; k++) {
      const dest = mv[5*k+2], old = g.owner[dest], alive = g.alive;
      const ok = g.move(mv[5*k], mv[5*k+1], dest, mv[5*k+3]);
      if (ok && this.feat) pushHist(this.hist[mv[5*k]], mv[5*k+1], dest, g.turn);
      if (old !== g.owner[dest]) this.changedOwners.push(dest);
      if (alive !== g.alive) this.rebuildMemory = true;
    }
    while (this.ai < R.afks.length && R.afks[this.ai][1] <= g.turn) { g.afk(R.afks[this.ai][0]); this.rebuildMemory = true; this.ai++; }
    g.tick(); return true;
  }
}
// 重放到结束，返回 Game（用于校验）
function finalState(R) { const rp = new Replay(R); while (rp.step(null)); return rp.g; }

// 实时对局一个 tick：两个玩家的动作（action index 或 -1 表示不动）按 turn 奇偶轮换优先级
function playTick(g, acts, hists) {     // hists：可选，记录成功的走子（规则特征模型要用）
  const order = (g.turn % 2 === 0) ? [0, 1] : [1, 0];
  for (const p of order) { const a = acts[p]; if (a >= 0) { const d = decodeAction(g.W, a); if (g.move(p, d.s, d.e, d.f) && hists) pushHist(hists[p], d.s, d.e, g.turn); } }
  g.tick();
}

const GIO = { P, NT, NC, NCF, NCF2, ncOf, featOf, buildObsF2, buildObsAny, transformRec, NSV, NA, EMPTY, MOUNTAIN, prepare, Game, Replay, newMem, updateMem, updateMemF, newHist, pushHist, buildObs, buildObsF, valueScalars, buildMask, encodeAction, decodeAction, finalState, playTick, computeVis };
if (typeof module !== 'undefined' && module.exports) module.exports = GIO; else root.GIO = GIO;
})(typeof self !== 'undefined' ? self : this);
