/* match.js — 下一局：两个 bot 在同一张地图上对打（浏览器和 node 通用）
 * 地图来自 maps.json（Hugging Face strakammm/generals_io_replays 里真实 1v1 对局的地图，Apache-2.0），再做 8 种对称变换。
 * bot 规格：'old' = 原来的规则 bot；否则是基因组对象。
 * 下棋用 fbot.js（快速版）。默认基因的 fbot 和原来的规则 bot（gen3/oldbot.js）逐步核对过：100 局每一步都一样，所以 'old' 直接用它。
 * 500 回合上限改成 300 回合：到点还没分胜负，就比“兵力 + 地盘”，领先 20% 以上算赢，否则算平。
 * gen4：第 150 tick 以后一方领先 4 倍就提前判胜；视野每 tick 只算一次。 */
(function (root) {
'use strict';
const GIO = root.GIO || require('./sim.js');
const GENE = root.GENE || require('./gbot.js');
const FBOT = root.FBOT || require('./fbot.js');
const SBOT4 = root.SBOT4 || require('./sbot4.js');
const PBOT = root.PBOT || require('./pbot.js');
const MCTSJ = () => root.MCTS || require('./mcts.js');   // gen6：搜索 bot（mcts.js 反过来也要用 match.js，所以延迟取）
const MAXT = 600;    // 300 回合

function mapRec(m, sym) {
  const R = { w: m[0], h: m[1], generals: m[2].slice(), mountains: m[3], cities: m[4], cityArmies: m[5], mv: new Int16Array(0) };
  return GIO.transformRec(R, sym & 7);
}
function rng32(s) { return () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
// 'old' = 原来的规则 bot；{ gen3: 基因 } = gen3 的 bot（比如你的第 59 代冠军）；其他基因组 = gen4 的 bot
// Each snapshot is taken after both moves and growth. Fleeting visibility during
// the alternating moves does not populate either player's memory.
class MatchView {
  constructor(n) {
    this.mem = GIO.newMem(n);
    this.vis = this.mem.vis = new Uint8Array(n);
    this.mem.view = this;
    this.coverage = new Uint8Array(n);
    this.changed = new Uint16Array(n);
    this.mark = new Int32Array(n);
    this.owned = new Uint16Array(n);
    this.ownedCount = this.count = this.ownVersion = this.epoch = this.freeVersion = 0;
    this.enemyCells = new Uint16Array(n);
    this.enemyIndex = new Uint16Array(n);
    this.enemyCount = 0;
    this.turn = -1;
  }
  touch(i) {
    if (this.mark[i] === this.epoch) return;
    this.mark[i] = this.epoch;
    this.changed[this.count++] = i;
  }
  transfer(g, cell, delta) {
    const owned = this.owned;
    const len = this.ownedCount;
    let k = len;
    if (len && owned[len - 1] >= cell) {
      let lo = 0, hi = len;
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (owned[mid] < cell) lo = mid + 1; else hi = mid; }
      k = lo;
    }
    if (delta === 1) {
      if (k < len) owned.copyWithin(k + 1, k, len);
      owned[k] = cell;
      this.ownedCount++;
    } else {
      owned.copyWithin(k, k + 1, this.ownedCount);
      this.ownedCount--;
    }
    this.ownVersion++;
    const w = g.W, row = (cell / w) | 0, col = cell - row * w;
    const top = Math.max(0, row - 1), bottom = Math.min(g.H - 1, row + 1);
    const left = Math.max(0, col - 1), right = Math.min(w - 1, col + 1);
    for (let r = top; r <= bottom; r++) for (let c = left; c <= right; c++) {
      const i = r * w + c;
      const wasVisible = this.coverage[i] > 0;
      this.coverage[i] += delta;
      if (wasVisible !== (this.coverage[i] > 0)) this.touch(i);
    }
  }
  update(g, p) {
    const { changed, count, vis, coverage, mem, enemyCells, enemyIndex } = this;
    const { owner, army, mount, cityMask } = g;
    for (let j = 0; j < count; j++) {
      const i = changed[j];
      const wasEnemy = vis[i] === 1 && mem.eOwn[i] === 1;
      vis[i] = coverage[i] > 0 ? 1 : 0;
      const enemy = vis[i] === 1 && owner[i] >= 0 && owner[i] !== p;
      if (wasEnemy !== enemy) {
        if (enemy) {
          enemyIndex[i] = this.enemyCount;
          enemyCells[this.enemyCount++] = i;
        } else {
          const index = enemyIndex[i], last = enemyCells[--this.enemyCount];
          enemyCells[index] = last;
          enemyIndex[last] = index;
        }
      }
      if (!vis[i]) continue;
      if (mount[i]) mem.mount[i] = 1;
      if (cityMask[i]) mem.city[i] = 1;
      mem.eOwn[i] = enemy ? 1 : 0;
      mem.eArmy[i] = enemy ? army[i] : 0;
    }
    const enemyGen = g.generals[1 - p];
    if (enemyGen >= 0 && vis[enemyGen]) mem.eGen = enemyGen;
    this.turn = g.turn;
  }
}

class MatchJournal {
  constructor(n) {
    this.owner = new Int8Array(n).fill(GIO.EMPTY);
    this.army = new Int32Array(n);
    this.dirty = new Uint16Array(n);
    this.mark = new Uint8Array(n);
    this.count = 0;
    this.score = new Float64Array(2);
    this.land = new Int32Array(2);      // 排行榜：每人多少格（游戏里本来就公开）
    this.views = [new MatchView(n), new MatchView(n)];
    // 排行榜（兵力 = score − land，地盘 = land）两边都能看到
    for (const v of this.views) v.mem.lb = { score: this.score, land: this.land };
  }
  touch(i) {
    if (this.mark[i]) return;
    this.mark[i] = 1;
    this.dirty[this.count++] = i;
  }
  sync(g) {
    const [a, b] = this.views;
    a.count = b.count = 0;
    a.epoch++; b.epoch++;
    const { owner, army, dirty, score, mark, views } = this;
    const own = g.owner, arm = g.army, obst = g.obst;
    for (let j = 0; j < this.count; j++) {
      const i = dirty[j], from = owner[i], to = own[i];
      mark[i] = 0;
      if (from === to && army[i] === arm[i]) continue;
      a.touch(i); b.touch(i);
      if (from >= 0) score[from] -= army[i] + 1;
      if (to >= 0) score[to] += arm[i] + 1;
      if (from !== to) {
        if (from >= 0) this.land[from]--;
        if (to >= 0) this.land[to]++;
        if (from >= 0) views[from].transfer(g, i, -1);
        if (to >= 0) views[to].transfer(g, i, 1);
      }
      if (!obst[i] && (from === GIO.EMPTY && army[i] === 0) !== (to === GIO.EMPTY && arm[i] === 0)) {
        a.freeVersion++; b.freeVersion++;
      }
      owner[i] = to;
      army[i] = arm[i];
    }
    this.count = 0;
    a.update(g, 0); b.update(g, 1);
  }
}
// 'old' = 原规则 bot；{ gen3: 基因 } = gen3 bot；{ gen4: 基因 } = gen4 v4.1.0 bot；其他 = gen5 bot
function makeBot(spec) { if (spec && spec.mcts) return MCTSJ().create(spec.mcts); if (spec === 'old') return FBOT.create(GENE.defaults()); if (spec && spec.gen3) return FBOT.create(spec.gen3); if (spec && spec.gen4) return SBOT4.create(spec.gen4); return PBOT.create(spec); }

// 下一局。返回 { r: 甲方得分 1/0.5/0, t: tick 数 }；rec 为 true 时还返回每 tick 的走法，用来回放
function play(specA, specB, m, sym, seed, rec, onTick) {
  let early = -1;
  const R = mapRec(m, sym);
  const journal = new MatchJournal(R.w * R.h);
  const g = new GIO.Game(R, journal);
  const a = makeBot(specA), b = makeBot(specB), sa = a.newState(), sb = b.newState();
  const ma = journal.views[0].mem, mb = journal.views[1].mem;
  const rnd = rng32(seed), log = rec ? [] : null, info = rec ? [] : null;
  const sc = journal.score, W = g.W;
  for (let i = 0; i < g.n; i++) if (g.owner[i] !== GIO.EMPTY || g.army[i] !== 0) journal.touch(i);
  journal.sync(g);

  function move(p, action) {
    if (action < 0) return;
    const tile = action >> 3, k = action & 7, row = (tile / GIO.P) | 0;
    const s = row * W + tile - row * GIO.P, dir = k >> 1;
    g.move(p, s, s + GIO.DR[dir] * W + GIO.DC[dir], k & 1);
  }

  while (!g.over() && g.turn < MAXT) {
    const aa = a.act(sa, g, 0, ma, rnd), ab = b.act(sb, g, 1, mb, rnd);
    if (log) { log.push(aa, ab); if (info) info.push(a.info ? a.info(sa) : null); }
    if (g.turn & 1) { move(1, ab); move(0, aa); }
    else { move(0, aa); move(1, ab); }
    g.tick();
    journal.sync(g);
    if (onTick) onTick(g, aa, ab, sc, ma, mb);
    if (!rec && g.turn >= 150 && g.turn % 10 === 0) {
      if (sc[0] > 4 * sc[1]) { early = 1; break; }
      if (sc[1] > 4 * sc[0]) { early = 0; break; }
    }
  }
  const w = early >= 0 ? -2 : g.winner();
  let r = early >= 0 ? early : w < 0 ? 0.5 : w === 0 ? 1 : 0;
  if (w === -1) {
    if (sc[0] > 1.2 * sc[1]) r = 1;
    else if (sc[1] > 1.2 * sc[0]) r = 0;
  }
  return { r, t: g.turn, log, R, info };
}
// 一个任务 = 甲打乙，在 map 上两边各坐一次。返回甲的总分（0..2）
function job(j, maps) { const m = maps[j.map % maps.length]; let s = 0, t = 0;
  const a = play(j.a, j.b, m, j.sym, j.seed); s += a.r; t += a.t;
  const b = play(j.b, j.a, m, j.sym, j.seed + 1); s += 1 - b.r; t += b.t;
  return { s, t }; }

const MATCH = { MAXT, mapRec, play, job, makeBot, MatchJournal, rng32 };
if (typeof module !== 'undefined' && module.exports) module.exports = MATCH; else root.MATCH = MATCH;
})(typeof self !== 'undefined' ? self : this);

