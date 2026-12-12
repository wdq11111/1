/* sim.js — generals.io 1v1 规则核心（gen2）
 * Game / attack / tick / afk 原样来自旧版 gentrain/sim.js（已用 1.8 万局公开回放核对过胜负）。
 * 旧版的 19/42/52 通道特征全部删掉；新的输入编码在 obs.js。
 * 保留 P = 26 的旧动作编号、newMem / updateMemF / computeVis，只给 bot.js 用。 */
(function (root) {
'use strict';
const P = 26, NT = P * P;
const EMPTY = -1, MOUNTAIN = -2;
const DR = [-1, 1, 0, 0], DC = [0, 0, -1, 1];

// JSONL 一行 → 紧凑结构（moves 每步 5 个数：玩家, 起点, 终点, 是否半兵, tick）
function prepare(rec) {
  const m = rec.moves, mv = new Int16Array(m.length * 5);
  for (let i = 0; i < m.length; i++) { const a = m[i]; mv[5*i] = a[0]; mv[5*i+1] = a[1]; mv[5*i+2] = a[2]; mv[5*i+3] = a[3]; mv[5*i+4] = a[4]; }
  return { id: rec.id, w: rec.width, h: rec.height, stars: rec.stars, winner: rec.winner_index,
           generals: rec.generals.slice(), mountains: Int16Array.from(rec.mountains), cities: Int16Array.from(rec.cities),
           cityArmies: Int32Array.from(rec.city_armies), mv, nmoves: m.length, afks: rec.afks || [] };
}

class Game {
  constructor(R, journal = null) {
    this.journal = journal;
    const W = this.W = R.w, H = this.H = R.h, n = this.n = W * H;
    this.owner = new Int8Array(n).fill(EMPTY); this.army = new Int32Array(n);
    this.mount = new Uint8Array(n); this.cityMask = new Uint8Array(n); this.obst = new Uint8Array(n);
    for (let i = 0; i < R.mountains.length; i++) { const m = R.mountains[i]; this.owner[m] = MOUNTAIN; this.mount[m] = 1; this.obst[m] = 1; }
    this.cities = [];
    for (let i = 0; i < R.cities.length; i++) { const c = R.cities[i]; this.cities.push(c); this.army[c] = R.cityArmies[i]; this.cityMask[c] = 1; this.obst[c] = 1; }
    this.generals = R.generals.slice();
    for (let i = 0; i < this.generals.length; i++) { this.owner[this.generals[i]] = i; this.army[this.generals[i]] = 1; }
    this.deaths = []; this.alive = this.generals.length; this.turn = 0;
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
    const journal = this.journal;
    if (journal) { journal.touch(s); journal.touch(e); }
    if (own[e] !== old && old >= 0) {
      const gi = this.generals.indexOf(e);
      if (gi >= 0) {
        for (let i = 0; i < n; i++) if (own[i] === old) { arm[i] = Math.floor(arm[i] * 0.5 + 0.5); own[i] = p; if (journal) journal.touch(i); }
        if (this.deaths.indexOf(old) < 0) { this.deaths.push(old); this.alive--; }
        this.cities.push(e); this.cityMask[e] = 1; this.generals[gi] = -1;
      }
    }
    return true;
  }
  move(p, s, e, f) { return this.attack(p, s, e, f); }
  afk(p) {
    if (this.deaths.indexOf(p) >= 0) {
      const g = this.generals[p]; this.generals[p] = -1;
      if (g >= 0 && this.owner[g] === p) { for (let i = 0; i < this.n; i++) if (this.owner[i] === p) { this.owner[i] = EMPTY; if (this.journal) this.journal.touch(i); } this.cities.push(g); this.cityMask[g] = 1; }
    } else { this.deaths.push(p); this.alive--; }
  }
  tick() {
    this.turn++;
    const journal = this.journal;
    if (this.turn % 2 === 0) {
      for (const g of this.generals) if (g >= 0) {
        this.army[g]++;
        if (journal) journal.touch(g);
      }
      for (const c of this.cities) if (this.owner[c] >= 0) {
        this.army[c]++;
        if (journal) journal.touch(c);
      }
    }
    if (this.turn % 50 === 0) for (let i = 0; i < this.n; i++) if (this.owner[i] >= 0) {
      this.army[i]++;
      if (journal) journal.touch(i);
    }
  }
  over() { return this.alive <= 1; }
  winner() { if (this.alive > 1) return -1; for (let p = 0; p < 2; p++) if (this.deaths.indexOf(p) < 0) return p; return -1; }
}

function computeVis(g, p, vis) {      // 己方格及其 8 邻格可见
  const W = g.W, H = g.H; vis.fill(0, 0, g.n);
  for (let i = 0; i < g.n; i++) if (g.owner[i] === p) {
    const r = (i / W) | 0, c = i - r * W;
    for (let dr = -1; dr <= 1; dr++) { const rr = r + dr; if (rr < 0 || rr >= H) continue;
      for (let dc = -1; dc <= 1; dc++) { const cc = c + dc; if (cc >= 0 && cc < W) vis[rr * W + cc] = 1; } }
  }
}

// bot.js 用的记忆（和旧版一致）
const _vis = new Uint8Array(NT);
function newMem(n) { return { mount: new Uint8Array(n), city: new Uint8Array(n), eOwn: new Uint8Array(n), eArmy: new Int32Array(n), eGen: -1 }; }
function updateMemF(g, p, mem) {
  computeVis(g, p, _vis);
  const own = g.owner, arm = g.army;
  for (let i = 0; i < g.n; i++) if (_vis[i]) {
    if (g.mount[i]) mem.mount[i] = 1; if (g.cityMask[i]) mem.city[i] = 1;
    const o = own[i]; if (o >= 0 && o !== p) { mem.eOwn[i] = 1; mem.eArmy[i] = arm[i]; } else { mem.eOwn[i] = 0; mem.eArmy[i] = 0; }
  }
  for (let k = 0; k < g.generals.length; k++) if (k !== p) { const gi = g.generals[k]; if (gi >= 0 && _vis[gi]) mem.eGen = gi; }
}
// 旧动作编号（26×26，bot.js 的输出）
function decodeAction(W, idx) { const t = (idx / 8) | 0, k = idx - t * 8, r = (t / P) | 0, c = t - r * P, dir = k >> 1;
  return { s: r * W + c, e: (r + DR[dir]) * W + (c + DC[dir]), f: k & 1 }; }

// 8 种对称（翻转/旋转）。k&4 = 转置（宽高对调）。规则对方向没有偏好，变换后整局回放仍然合法
function transformRec(R, k) {
  if (!k) return R;
  const W = R.w, H = R.h, tr = k & 4, W2 = tr ? H : W, H2 = tr ? W : H;
  const map = (i) => { let r = (i / W) | 0, c = i - r * W; if (k & 1) c = W - 1 - c; if (k & 2) r = H - 1 - r; return tr ? c * W2 + r : r * W2 + c; };
  const mv = new Int16Array(R.mv.length); for (let i = 0; i < R.mv.length; i += 5) { mv[i] = R.mv[i]; mv[i + 1] = map(R.mv[i + 1]); mv[i + 2] = map(R.mv[i + 2]); mv[i + 3] = R.mv[i + 3]; mv[i + 4] = R.mv[i + 4]; }
  return Object.assign({}, R, { w: W2, h: H2, generals: R.generals.map(map), mountains: R.mountains.map(map), cities: R.cities.map(map), mv, sym: k });
}

const GIO = { P, NT, EMPTY, MOUNTAIN, DR, DC, prepare, Game, computeVis, newMem, updateMemF, decodeAction, transformRec };
if (typeof module !== 'undefined' && module.exports) module.exports = GIO; else root.GIO = GIO;
})(typeof self !== 'undefined' ? self : this);

