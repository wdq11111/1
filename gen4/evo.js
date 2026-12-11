/* evo.js — 进化擂台（只管“下哪些局、怎么判”，真正下棋交给 runJobs，浏览器里是多个 Worker）
 * 每一代：
 *   1. 从当前冠军变出 16 个挑战者（2 个先和名人堂里随机一位交叉再变异）
 *   2. 海选：每个挑战者 vs 冠军 12 局、vs 名人堂 12 局（大家用同一批地图，公平）
 *   2b. 海选前 4 名再各打冠军 40 局（复赛），挑出最好的
 *   3. 复赛第一名打确认赛：vs 冠军 160 局、vs 名人堂 48 局
 *      对冠军胜率的 90% 下界 > 50%，且对名人堂胜率 ≥ 50%，才成为新冠军、进名人堂
 *      差一点（对冠军 > 52% 但还不够确定）就加赛 240 局，按 400 局一起再判
 *   4. 新冠军再和原来的规则 bot、gen3 第 59 代各打 100 局，记两条胜率
 * gen4：第 1 代 = gen3 第 59 代 + 新本事；名人堂之外，原 bot 和第 59 代也在对手池里
 * 递归：名人堂越来越强，后来者的门槛自己往上抬；变异步长和“一次改几个基因”也写在基因里，跟着冠军一起被挑选；
 *       连续失败时步子变小，成功时步子变大（全局 scale）。 */
(function (root) {
'use strict';
const GENE = root.GENE || require('./gbot.js');
const OPT = { early: 0.47, z: 1.645 };   // 确认赛前半场得分率低于 0.47 就淘汰；晋级要求 95% 单侧下界 > 50%
const KIDS = 16, SCR_CH = 6, SCR_HOF = 6, CF_CH = 80, CF_HOF = 24, ANCHOR = 50, HOF_MAX = 16, CF_MORE = 120, SEMI = 4, SEMI_N = 20;

function wilsonLow(p, n, z) { if (!n) return 0; const z2 = z * z, c = p + z2 / (2 * n), r = z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n)); return (c - r) / (1 + z2 / n); }
function eloOf(p) { p = Math.min(0.95, Math.max(0.05, p)); return 400 * Math.log10(p / (1 - p)); }
function rng32(s) { return () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

const G59 = { gen3: GENE.C59 };   // 对手：gen3 第 59 代（用 gen3 的快速 bot 原样下）
// 冠军 vs 原规则 bot、vs 第 59 代，各 ANCHOR 局
async function anchor(genome, mapPick, runJobs, label) {
  const js = []; for (let i = 0; i < ANCHOR; i++) js.push(Object.assign({ a: genome, b: 'old' }, mapPick()));
  for (let i = 0; i < ANCHOR; i++) js.push(Object.assign({ a: genome, b: G59 }, mapPick()));
  const r = await runJobs(js, label); let o = 0, c = 0; r.forEach((x, i) => { if (i < ANCHOR) o += x.s; else c += x.s; });
  return { vsOld: o / (2 * ANCHOR), vs59: c / (2 * ANCHOR), played: 2 * js.length };
}
function fresh(seed) {
  const champ = { id: 1, genome: GENE.seed6(), sigma: {}, rate: 1.5 };
  return { v: 1, seed: seed >>> 0, tries: 0, champ, hof: [{ id: 1, genome: champ.genome }], scale: 1, elo: 0, games: 0, secs: 0,
           hist: [{ id: 1, tries: 0, elo: 0, vsOld: null, vs59: null, cf: null, changes: [] }], log: [], fails: 0 };
}

// 一代。S 会被原地修改。runJobs(jobs, label) → Promise<[{s,t}]>（s = 甲两局总分 0..2）
async function step(S, nMaps, runJobs, onNote) {
  const rnd = rng32(S.seed + S.tries * 7919 + 17), t0 = Date.now();
  const note = onNote || (() => {});
  const mapPick = () => ({ map: (rnd() * nMaps) | 0, sym: (rnd() * 8) | 0, seed: (rnd() * 2 ** 31) | 0 });
  const others = () => { const pool = S.hof.filter(h => h.id !== S.champ.id).map(h => h.genome); pool.push('old', G59); return pool; };
  let played = 0;

  // 第 1 代还没测过对原 bot 的胜率：先测一次（应该接近 50%，用来核对第 1 代和原 bot 打法一致）
  if (S.hist[0].vsOld == null) {
    note('先测第 1 代', 0, 1);
    const a = await anchor(S.champ.genome, mapPick, runJobs, '先测第 1 代：对原 bot、对第 59 代');
    S.hist[0].vsOld = a.vsOld; S.hist[0].vs59 = a.vs59; played += a.played;
  }

  // 1. 挑战者
  const kids = [];
  for (let i = 0; i < KIDS; i++) {
    let base = S.champ;
    if (i < 2 && S.hof.length > 1) { const h = S.hof[(rnd() * S.hof.length) | 0]; base = GENE.cross(S.champ, { genome: h.genome }, rnd); }
    kids.push(GENE.mutate(base, rnd, S.scale, null));
  }
  // 2. 海选（所有挑战者用同一批地图和对手）
  const scrMaps = [], scrOpp = [], pool = others();
  for (let i = 0; i < SCR_CH + SCR_HOF; i++) scrMaps.push(mapPick());
  for (let i = 0; i < SCR_HOF; i++) scrOpp.push(pool[(rnd() * pool.length) | 0]);
  const js = [];
  kids.forEach((k, ki) => { for (let i = 0; i < SCR_CH + SCR_HOF; i++) js.push(Object.assign({ a: k.genome, b: i < SCR_CH ? S.champ.genome : scrOpp[i - SCR_CH], kid: ki }, scrMaps[i])); });
  const res = await runJobs(js, '海选 16 个挑战者'); played += 2 * js.length;
  const sc = new Float64Array(KIDS); js.forEach((j, i) => sc[j.kid] += res[i].s);
  // 2b. 复赛：海选前 4 名各再打冠军 40 局，按“对冠军”的总分挑出最好的（海选局数少，运气成分大）
  const top = [...Array(KIDS).keys()].sort((a, b) => sc[b] - sc[a]).slice(0, SEMI);
  const scCh = new Float64Array(KIDS); js.forEach((j, i) => { if (j.b === S.champ.genome) scCh[j.kid] += res[i].s; });
  const sj = []; for (const ki of top) for (let i = 0; i < SEMI_N; i++) sj.push(Object.assign({ a: kids[ki].genome, b: S.champ.genome, kid: ki }, mapPick()));
  const sr = await runJobs(sj, '复赛 4 强'); played += 2 * sj.length;
  sj.forEach((j, i) => scCh[j.kid] += sr[i].s);
  let bi = top[0]; for (const ki of top) if (scCh[ki] + 0.25 * sc[ki] > scCh[bi] + 0.25 * sc[bi]) bi = ki;
  const best = kids[bi];
  // 3. 确认赛
  const cj = []; const pool2 = others();
  for (let i = 0; i < CF_CH; i++) cj.push(Object.assign({ a: best.genome, b: S.champ.genome, ch: 1 }, mapPick()));
  for (let i = 0; i < CF_HOF; i++) cj.push(Object.assign({ a: best.genome, b: pool2[i % pool2.length], ch: 0 }, mapPick()));
  let cr, early = false;
  if (OPT.early) {
    // 先打一半；明显不行（对冠军得分率 < 0.47）就直接淘汰，省下局数去试更多挑战者
    const h = CF_CH / 2, first = cj.filter(j => j.ch).slice(0, h), rest = cj.filter(j => j.ch).slice(h), hofj = cj.filter(j => !j.ch);
    const r1 = await runJobs(first, '确认赛（前半）'); played += 2 * first.length;
    const p1 = r1.reduce((a, r) => a + r.s, 0) / (2 * first.length);
    if (p1 < OPT.early) { early = true; cr = r1; cj.length = 0; first.forEach(j => cj.push(j)); }
    else { const r2 = await runJobs(rest.concat(hofj), '确认赛（后半）'); played += 2 * (rest.length + hofj.length); cj.length = 0; first.concat(rest, hofj).forEach(j => cj.push(j)); cr = r1.concat(r2); }
  } else { cr = await runJobs(cj, '确认赛'); played += 2 * cj.length; }
  let sCh = 0, sH = 0, nCh = early ? CF_CH / 2 : CF_CH; cj.forEach((j, i) => { if (j.ch) sCh += cr[i].s; else sH += cr[i].s; });
  const pH = early ? 0.5 : sH / (2 * CF_HOF);
  const Z = OPT.z || 1.2816;
  let pCh = sCh / (2 * nCh), low = wilsonLow(pCh, 2 * nCh, Z);
  // 差一点：小幅进步要更多局才看得出来，加赛 240 局再按 400 局一起判
  if (!early && low <= 0.5 && pCh > 0.52 && pH >= 0.5) {
    const xj = []; for (let i = 0; i < CF_MORE; i++) xj.push(Object.assign({ a: best.genome, b: S.champ.genome }, mapPick()));
    const xr = await runJobs(xj, '加赛'); played += 2 * xj.length;
    sCh += xr.reduce((a, r) => a + r.s, 0); nCh += CF_MORE; pCh = sCh / (2 * nCh); low = wilsonLow(pCh, 2 * nCh, Z);
  }
  S.tries++;
  const changes = GENE.diff(S.champ.genome, best.genome);
  let promoted = false;
  if (low > 0.5 && pH >= 0.5) {
    promoted = true;
    const an = await anchor(best.genome, mapPick, runJobs, '新冠军 vs 原 bot、vs 第 59 代'); played += an.played;
    const vsOld = an.vsOld, vs59 = an.vs59;
    const id = S.champ.id + 1;
    S.elo += eloOf(pCh);
    S.champ = { id, genome: best.genome, sigma: best.sigma, rate: best.rate };
    S.hof.push({ id, genome: best.genome });
    if (S.hof.length > HOF_MAX) S.hof.splice(1, 1);          // 第 1 代永远留着
    S.hist.push({ id, tries: S.tries, elo: Math.round(S.elo), vsOld, vs59, cf: pCh, hofP: pH, changes });
    S.scale = Math.min(2, S.scale * 1.3); S.fails = 0;
  } else { S.scale = Math.max(0.3, S.scale * 0.92); S.fails++; }
  S.games += played; S.secs += (Date.now() - t0) / 1000;
  S.log.unshift({ tries: S.tries, promoted, id: S.champ.id, pCh, pH, changes, vsOld: promoted ? S.hist[S.hist.length - 1].vsOld : null, vs59: promoted ? S.hist[S.hist.length - 1].vs59 : null });
  if (S.log.length > 60) S.log.length = 60;
  return { promoted, pCh, pH, played };
}

const EVO = { fresh, step, wilsonLow, eloOf, KIDS };
if (typeof module !== 'undefined' && module.exports) module.exports = EVO; else root.EVO = EVO;
})(typeof self !== 'undefined' ? self : this);
