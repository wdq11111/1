/* obs.js — gen2 输入编码（记忆平面）+ 动作编号 + 合法动作掩码。Worker 和主线程共用。
 * 棋盘统一补到 24×24（S），超过 24 的地图不用。输出 NHWC：out[(格 * NC) + 通道]。
 * 动作：a = 格 * 9 + k；k 0–3 全部兵往 上/下/左/右，4–7 一半兵，8 = 不动（只在自己王城那一格开放）。
 *
 * 44 个通道：
 *  当前视野  0 我方兵力  1 敌方兵力(可见)  2 中立兵力(可见)  3 我方格  4 敌方格(可见)  5 中立空地(可见)
 *            6 迷雾  7 迷雾里的障碍  8 已知的山  9 已知的城  10 我方王城  11 在地图内
 *  记忆      12 敌方王城(最后出现)  13 敌方格最后看到的兵力  14 距那次看到多久  15 我探索过的格
 *            16 对手现在看得到的格  17 对手曾经看到过的格
 *  历史      18–24 我方每格兵力变化(最近 7 tick)  25–31 敌方(可见)每格兵力变化  32/33 我上一步的起点/终点
 *  全局      34 tick  35 一轮内位置(%50)  36 这个 tick 我先走  37 兵力对数比  38 地盘对数比
 *            39 我方总兵  40 敌方总兵  41 敌方兵力 10 tick 变化  42 敌方地盘 10 tick 变化  43 我方城数
 * 兵力都用 √兵/10（比线性好比较“打不打得下”），兵力变化用 sign·√|Δ|/5。 */
(function (root) {
'use strict';
const S = 24, N = S * S, NC = 44, NK = 9, NA = N * NK, MW = Math.ceil(NA / 32), HK = 7, TK = 11;
const DR = [-1, 1, 0, 0], DC = [0, 0, -1, 1];
const sq = (a) => Math.min(Math.sqrt(a) * 0.1, 6);
const sd = (d) => d === 0 ? 0 : (d > 0 ? 1 : -1) * Math.min(Math.sqrt(Math.abs(d)) * 0.2, 4);
const clip = (x, c) => x < -c ? -c : x > c ? c : x;

class Agent {
  constructor(g, p) {
    const n = g.n; this.p = p; this.W = g.W; this.H = g.H; this.n = n;
    this.vis = new Uint8Array(n); this.explored = new Uint8Array(n); this.mount = new Uint8Array(n); this.city = new Uint8Array(n);
    this.eArmy = new Int32Array(n); this.eTime = new Int32Array(n).fill(-1); this.eGen = -1;
    this.oppNow = new Uint8Array(n); this.oppEver = new Uint8Array(n);
    this.lastOwn = new Int32Array(n); this.lastEn = new Int32Array(n);
    this.hOwn = new Float32Array(HK * n); this.hEn = new Float32Array(HK * n); this.hk = 0;
    this.tA = new Float64Array(TK); this.tL = new Float64Array(TK); this.tn = 0;
    this.lastSrc = -1; this.lastDst = -1;
    this.st = [0, 0, 0, 0, 0];      // 我兵 我地 敌兵 敌地 我城
  }
  // 每个 tick 在双方出手之前调用一次
  update(g) {
    const p = this.p, n = this.n, W = this.W, H = this.H, own = g.owner, arm = g.army, vis = this.vis;
    vis.fill(0);
    let myA = 0, myT = 0, opA = 0, opT = 0, myC = 0;
    for (let i = 0; i < n; i++) {
      const o = own[i];
      if (o === p) { myA += arm[i]; myT++; const r = (i / W) | 0, c = i - r * W;
        for (let dr = -1; dr <= 1; dr++) { const rr = r + dr; if (rr < 0 || rr >= H) continue;
          for (let dc = -1; dc <= 1; dc++) { const cc = c + dc; if (cc >= 0 && cc < W) vis[rr * W + cc] = 1; } } }
      else if (o >= 0) { opA += arm[i]; opT++; }
    }
    for (const c of g.cities) if (own[c] === p) myC++;
    const k = this.hk % HK, ho = k * n; this.hk++;
    this.oppNow.fill(0);
    for (let i = 0; i < n; i++) {
      const o = own[i], v = vis[i];
      const curOwn = o === p ? arm[i] : 0, curEn = (v && o >= 0 && o !== p) ? arm[i] : 0;
      this.hOwn[ho + i] = curOwn - this.lastOwn[i]; this.lastOwn[i] = curOwn;
      this.hEn[ho + i] = curEn - this.lastEn[i]; this.lastEn[i] = curEn;
      if (!v) continue;
      this.explored[i] = 1;
      if (g.mount[i]) this.mount[i] = 1; if (g.cityMask[i]) this.city[i] = 1;
      if (o >= 0 && o !== p) {
        this.eArmy[i] = arm[i]; this.eTime[i] = g.turn;
        const r = (i / W) | 0, c = i - r * W;       // 敌方格及其 8 邻格对手看得到
        for (let dr = -1; dr <= 1; dr++) { const rr = r + dr; if (rr < 0 || rr >= H) continue;
          for (let dc = -1; dc <= 1; dc++) { const cc = c + dc; if (cc >= 0 && cc < W) this.oppNow[rr * W + cc] = 1; } }
      } else this.eTime[i] = -1;
    }
    for (let i = 0; i < n; i++) if (this.oppNow[i]) this.oppEver[i] = 1;
    for (let q = 0; q < g.generals.length; q++) if (q !== p) { const gi = g.generals[q]; if (gi >= 0 && vis[gi]) this.eGen = gi; }
    if (this.eGen >= 0 && vis[this.eGen] && own[this.eGen] === p) this.eGen = -1;
    const t = this.tn % TK; this.tA[t] = opA; this.tL[t] = opT; this.tn++;
    const s = this.st; s[0] = myA; s[1] = myT; s[2] = opA; s[3] = opT; s[4] = myC;
  }
  // 写出 [24,24,44]（out 从 off 开始，调用前这段要先清零）
  write(g, out, off) {
    const p = this.p, n = this.n, W = this.W, own = g.owner, arm = g.army, vis = this.vis, T = g.turn;
    for (let i = 0; i < n; i++) {
      const r = (i / W) | 0, c = i - r * W, b = off + (r * S + c) * NC, o = own[i], v = vis[i];
      out[b + 11] = 1;
      if (v) {
        if (o === p) { out[b] = sq(arm[i]); out[b + 3] = 1; }
        else if (o >= 0) { out[b + 1] = sq(arm[i]); out[b + 4] = 1; }
        else if (!g.mount[i]) { if (g.cityMask[i]) out[b + 2] = sq(arm[i]); else { out[b + 5] = 1; if (arm[i] > 0) out[b + 2] = sq(arm[i]); } }
      } else {
        out[b + 6] = 1; if (g.obst[i]) out[b + 7] = 1;
        if (this.eTime[i] >= 0) { out[b + 13] = sq(this.eArmy[i]); out[b + 14] = Math.min(T - this.eTime[i], 100) / 100; }
      }
      if (this.mount[i]) out[b + 8] = 1; if (this.city[i]) out[b + 9] = 1;
      if (this.explored[i]) out[b + 15] = 1; if (this.oppNow[i]) out[b + 16] = 1; if (this.oppEver[i]) out[b + 17] = 1;
      for (let j = 0; j < HK; j++) {
        const kk = ((this.hk - 1 - j) % HK + HK) % HK, h1 = this.hOwn[kk * n + i], h2 = this.hEn[kk * n + i];
        if (j < this.hk) { if (h1) out[b + 18 + j] = sd(h1); if (h2) out[b + 25 + j] = sd(h2); }
      }
    }
    const gp = g.generals[p]; if (gp >= 0) out[off + this.cell(gp) * NC + 10] = 1;
    if (this.eGen >= 0) out[off + this.cell(this.eGen) * NC + 12] = 1;
    if (this.lastSrc >= 0) out[off + this.cell(this.lastSrc) * NC + 32] = 1;
    if (this.lastDst >= 0) out[off + this.cell(this.lastDst) * NC + 33] = 1;
    const s = this.st, cur = (this.tn - 1) % TK, old = this.tn > 10 ? (this.tn - 11) % TK : 0;
    const gv = [Math.min(T / 500, 4), (T % 50) / 50, ((T % 2 === 0) === (p === 0)) ? 1 : 0,
      clip(Math.log((s[0] + 1) / (s[2] + 1)), 4) / 2, clip(Math.log((s[1] + 1) / (s[3] + 1)), 4) / 2,
      Math.log1p(s[0]) / 8, Math.log1p(s[2]) / 8,
      this.tn > 0 ? clip(this.tA[cur] - this.tA[old], 100) / 50 : 0, this.tn > 0 ? clip(this.tL[cur] - this.tL[old], 20) / 10 : 0, s[4] / 8];
    for (let r = 0; r < this.H; r++) for (let c = 0; c < W; c++) { const b = off + (r * S + c) * NC + 34; for (let j = 0; j < 10; j++) out[b + j] = gv[j]; }
  }
  cell(i) { const r = (i / this.W) | 0; return r * S + (i - r * this.W); }
  // 合法动作掩码（位图，MW 个 u32，off 处开始，调用前要清零）。返回 [合法动作数, 是否有能出兵的格]
  mask(g, m, off) {
    const p = this.p, W = this.W, H = this.H, own = g.owner, arm = g.army; let cnt = 0, mov = 0;
    for (let i = 0; i < this.n; i++) if (own[i] === p && arm[i] > 1) {
      const r = (i / W) | 0, c = i - r * W, base = (r * S + c) * NK; mov = 1;
      for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue;
        const j = rr * W + cc; if (g.mount[j] && (this.vis[j] || this.mount[j])) continue;
        setBit(m, off, base + d); setBit(m, off, base + d + 4); cnt += 2; }
    }
    const gp = g.generals[p]; if (gp >= 0) { setBit(m, off, this.cell(gp) * NK + 8); cnt++; }
    return [cnt, mov];
  }
}
function setBit(m, off, a) { m[off + (a >> 5)] |= 1 << (a & 31); }
function getBit(m, off, a) { return (m[off + (a >> 5)] >>> (a & 31)) & 1; }
// 动作编号 ↔ 走子
function encodeMove(W, s, e, half) {
  const r = (s / W) | 0, c = s - r * W, d = e - s;
  const dir = d === -W ? 0 : d === W ? 1 : d === -1 ? 2 : d === 1 ? 3 : -1;
  return dir < 0 ? -1 : (r * S + c) * NK + dir + (half ? 4 : 0);
}
function decodeMove(W, a) {      // 返回 null = 不动
  const cell = (a / NK) | 0, k = a - cell * NK; if (k === 8) return null;
  const r = (cell / S) | 0, c = cell - r * S, d = k & 3;
  return { s: r * W + c, e: (r + DR[d]) * W + (c + DC[d]), half: k >= 4 ? 1 : 0 };
}

// 一个 tick：双方动作（编号或 -1）按 tick 奇偶轮流先手，和旧版 playTick 一样
function stepTick(g, acts, agents) {
  const order = (g.turn % 2 === 0) ? [0, 1] : [1, 0];
  for (const p of order) { const a = acts[p]; if (a == null || a < 0) continue; const mv = decodeMove(g.W, a); if (!mv) continue;
    if (g.move(p, mv.s, mv.e, mv.half) && agents && agents[p]) { agents[p].lastSrc = mv.s; agents[p].lastDst = mv.e; } }
  g.tick();
}

// 王城危险度（真实局面，只给训练奖励用）：王城 6 步内敌方格 (兵 − 2×距离 − 王城兵) 的最大值 / 20，封顶 1
function homeDanger(g, p) {
  const gp = g.generals[p]; if (gp < 0) return 1;
  const W = g.W, r0 = (gp / W) | 0, c0 = gp - r0 * W, ga = g.army[gp]; let d = 0;
  for (let r = Math.max(0, r0 - 6); r <= Math.min(g.H - 1, r0 + 6); r++) for (let c = Math.max(0, c0 - 6); c <= Math.min(W - 1, c0 + 6); c++) {
    const dist = Math.abs(r - r0) + Math.abs(c - c0); if (dist > 6) continue; const i = r * W + c, o = g.owner[i];
    if (o >= 0 && o !== p) { const t = g.army[i] - 2 * dist - ga; if (t > d) d = t; }
  }
  return Math.min(1, d / 20);
}
// 势函数：0.3 地盘 + 0.3 兵力 + 0.4 城数的对数比（各自除以 log(上限比)，夹到 ±1）
function potential(g, p) {
  let a = [0, 0], t = [0, 0], c = [0, 0];
  for (let i = 0; i < g.n; i++) { const o = g.owner[i]; if (o >= 0) { a[o] += g.army[i]; t[o]++; } }
  for (const ci of g.cities) { const o = g.owner[ci]; if (o >= 0) c[o]++; }
  const q = 1 - p, f = (x, y, mr) => clip(Math.log((x + 1) / (y + 1)) / Math.log(mr), 1);
  return 0.3 * f(t[p], t[q], 1.3) + 0.3 * f(a[p], a[q], 1.6) + 0.4 * f(c[p], c[q], 2);
}

const GOBS = { S, N, NC, NK, NA, MW, Agent, setBit, getBit, encodeMove, decodeMove, stepTick, homeDanger, potential };
if (typeof module !== 'undefined' && module.exports) module.exports = GOBS; else root.GOBS = GOBS;
})(typeof self !== 'undefined' ? self : this);
