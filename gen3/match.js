/* match.js — 下一局：两个 bot 在同一张地图上对打（浏览器和 node 通用）
 * 地图来自 maps.json（Hugging Face strakammm/generals_io_replays 里真实 1v1 对局的地图，Apache-2.0），再做 8 种对称变换。
 * bot 规格：'old' = 原来的规则 bot；否则是基因组对象。
 * 下棋用 fbot.js（快速版）。默认基因的 fbot 和原来的规则 bot（oldbot.js）逐步核对过：100 局每一步都一样，所以 'old' 直接用它。
 * 500 回合上限改成 300 回合：到点还没分胜负，就比“兵力 + 地盘”，领先 20% 以上算赢，否则算平。 */
(function (root) {
'use strict';
const GIO = root.GIO || require('./sim.js');
const GENE = root.GENE || require('./gbot.js');
const FBOT = root.FBOT || require('./fbot.js');
const MAXT = 600;    // 300 回合

function mapRec(m, sym) {
  const R = { w: m[0], h: m[1], generals: m[2].slice(), mountains: m[3], cities: m[4], cityArmies: m[5], mv: new Int16Array(0) };
  return GIO.transformRec(R, sym & 7);
}
function rng32(s) { return () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function makeBot(spec) { return FBOT.create(spec === 'old' ? GENE.defaults() : spec); }

// 下一局。返回 { r: 甲方得分 1/0.5/0, t: tick 数 }；rec 为 true 时还返回每 tick 的走法，用来回放
function play(specA, specB, m, sym, seed, rec) {
  const R = mapRec(m, sym), g = new GIO.Game(R), bots = [makeBot(specA), makeBot(specB)];
  const st = bots.map(b => b.newState()), mem = [GIO.newMem(g.n), GIO.newMem(g.n)], rnd = rng32(seed), log = rec ? [] : null;
  while (!g.over() && g.turn < MAXT) {
    const acts = [-1, -1];
    for (let p = 0; p < 2; p++) { GIO.updateMemF(g, p, mem[p]); acts[p] = bots[p].act(st[p], g, p, mem[p], rnd); }
    if (log) log.push(acts[0], acts[1]);
    const order = (g.turn % 2 === 0) ? [0, 1] : [1, 0];
    for (const p of order) { const a = acts[p]; if (a < 0) continue; const t = (a / 8) | 0, k = a & 7, r = (t / GIO.P) | 0, c = t - r * GIO.P, dir = k >> 1;
      g.move(p, r * g.W + c, (r + GIO.DR[dir]) * g.W + c + GIO.DC[dir], k & 1); }
    g.tick();
  }
  const w = g.winner(); let r = w < 0 ? 0.5 : w === 0 ? 1 : 0;
  if (w < 0) {      // 到上限：比兵力 + 地盘
    const sc = [0, 0]; for (let i = 0; i < g.n; i++) { const o = g.owner[i]; if (o === 0 || o === 1) sc[o] += g.army[i] + 1; }
    if (sc[0] > 1.2 * sc[1]) r = 1; else if (sc[1] > 1.2 * sc[0]) r = 0;
  }
  return { r, t: g.turn, log, R };
}
// 一个任务 = 甲打乙，在 map 上两边各坐一次。返回甲的总分（0..2）
function job(j, maps) { const m = maps[j.map % maps.length]; let s = 0, t = 0;
  const a = play(j.a, j.b, m, j.sym, j.seed); s += a.r; t += a.t;
  const b = play(j.b, j.a, m, j.sym, j.seed + 1); s += 1 - b.r; t += b.t;
  return { s, t }; }

const MATCH = { MAXT, mapRec, play, job };
if (typeof module !== 'undefined' && module.exports) module.exports = MATCH; else root.MATCH = MATCH;
})(typeof self !== 'undefined' ? self : this);
