/* sim.js — generals.io 1v1 模拟器 / 观测 / 动作掩码（浏览器与 node 通用）
 * 规则移植自官方 generals.io-replay-utils；与 gio_sim.py 在样本级对照过。 */
(function (root) {
'use strict';
const P = 26, NT = P * P, NC = 19, NA = NT * 8;   // 地图补到 26x26；19 个输入通道；动作 = 格子*8 + 方向*2 + 是否半兵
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
function newMem(n) { return { mount: new Uint8Array(n), city: new Uint8Array(n) }; }
function updateMem(g, p, mem) {
  computeVis(g, p, _vis);
  for (let i = 0; i < g.n; i++) if (_vis[i]) { if (g.mount[i]) mem.mount[i] = 1; if (g.cityMask[i]) mem.city[i] = 1; }
}

const L6 = 1 / 6;
// 构造玩家 p 视角的输入 [26,26,19]（NHWC，写入 out，out 需长度 NT*NC）。返回 [我方总兵, 我方地块, 敌方总兵, 敌方地块, tick]
const _sc = [0, 0, 0, 0, 0];
function buildObs(g, p, mem, out, alreadyZero = false, stride = P) {   // stride：输出每行的格数（紧凑裁剪布局时 = 裁剪宽度）
  const W = g.W, n = g.n; if (!alreadyZero) out.fill(0);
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
  constructor(R) { this.R = R; this.g = new Game(R); this.mi = 0; this.ai = 0;
    // Memory is monotonic. Only newly occupied cells reveal new neighbours.
    this.rebuildMemory = true; this.changedOwners = [];
    this.last = R.nmoves ? R.mv[(R.nmoves - 1) * 5 + 4] : 0; this.mem = [newMem(this.g.n), newMem(this.g.n)]; this.done = false; }
  step(onMove) {
    const g = this.g, R = this.R, mv = R.mv;
    if (g.alive <= 1 || g.turn > this.last + 1) { this.done = true; return false; }
    if (this.rebuildMemory) {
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
      if (g.owner[s] !== p || g.army[s] <= 1) continue; onMove(p, s, mv[5*k+2], mv[5*k+3], mv[5*k+4], this.mem[p]); }
    for (let k = b0; k < b1; k++) {
      const dest = mv[5*k+2], old = g.owner[dest], alive = g.alive;
      g.move(mv[5*k], mv[5*k+1], dest, mv[5*k+3]);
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
function playTick(g, acts) {
  const order = (g.turn % 2 === 0) ? [0, 1] : [1, 0];
  for (const p of order) { const a = acts[p]; if (a >= 0) { const d = decodeAction(g.W, a); g.move(p, d.s, d.e, d.f); } }
  g.tick();
}

const GIO = { P, NT, NC, NA, EMPTY, MOUNTAIN, prepare, Game, Replay, newMem, updateMem, buildObs, buildMask, encodeAction, decodeAction, finalState, playTick, computeVis };
if (typeof module !== 'undefined' && module.exports) module.exports = GIO; else root.GIO = GIO;
})(typeof self !== 'undefined' ? self : this);
