/* mcts.js — gen6：不用神经网络的搜索 bot。
 * v6.2.0：正常/冲家分开计分，限制单步推演预算；迷雾按公开总量重建。
 * 每 EVERY 个 tick 做一次决策：
 *   1. 列出几个“大方向”（照常 / 扩张 / 回家集兵 / 回防 / 打对方王城 / 打敌方大兵团 / 清边境 / 打城市）。
 *   2. 迷雾里看不见的东西先“猜”成一个完整局面（确定化）：对方王城在哪、迷雾里有多少敌方地盘和兵（用排行榜总数倒推）。
 *      只用自己看得见的、记得的和公开的信息（排行榜、障碍位置），不偷看。
 *   3. 每个方向在同一批猜出来的局面上往后推演 HORIZON 个 tick：自己按这个方向走（mbot.js 的指令钩子），
 *      之后双方都按 gen5 冠军的打法走；看结束时局面（赢输、兵力 + 地盘）。
 *   4. 推演次数用“逐轮减半”分配：每轮淘汰一半较差的方向，好方向多推几次。最后选平均分最高的。
 * 真正下棋的执行者就是 gen5 冠军（mbot.js），搜索只决定接下来往哪个方向使劲。 */
(function (root) {
'use strict';
const GIO = root.GIO || require('./sim.js');
const GENE = root.GENE || require('./gbot.js');
const PBOT = root.PBOT || require('./pbot.js');
const MBOT = root.MBOT || require('./mbot.js');
const MATCH_J = () => root.MATCH || require('./match.js');
const { P, EMPTY, MOUNTAIN, DR, DC } = GIO;

const LABEL = { auto: '照常（gen5 打法）', expand: '扩张', gather: '回家集兵', defend: '回防',
  gen: '进攻对方王城', genG: '进攻猜测的王城', big: '打敌方大兵团', edge: '清理边境敌兵', city: '打中立城市', ecity: '抢对方城市' };

function rng32(s) { return () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

// Keep stress evidence separate from its intentionally oversampled first pair.
function scenario(j, weight) {
  if (weight <= 0) return { stress: false, world: j };
  if (weight >= 1) return { stress: true, world: j };
  const prev = j === 0 ? 0 : j === 1 ? 0 : Math.max(1, Math.min(j - 1, Math.round(j * weight)));
  const next = j === 0 ? 0 : Math.max(1, Math.min(j, Math.round((j + 1) * weight)));
  return next > prev ? { stress: true, world: prev } : { stress: false, world: j - prev };
}
function blended(n, a, nn, na, w) {
  return nn && na ? (1 - w) * n / nn + w * a / na : nn ? n / nn : na ? a / na : 0.5;
}
function limitScore(score, p) {
  const a = score[p], b = score[1 - p];
  return 5 * a > 6 * b ? 1 : 5 * b > 6 * a ? 0 : 0.5;
}
function create(opts) {
  opts = opts || {};
  const budget = Math.max(4, opts.budget | 0 || 100);
  const HORIZON = opts.horizon || 40, BIAS = opts.bias !== undefined ? opts.bias : 0.02, CITYW = opts.cityW !== undefined ? opts.cityW : 10, OPPATK = opts.oppAtk !== undefined ? Math.max(0, Math.min(1, Number(opts.oppAtk) || 0)) : 0.25, EVERY = opts.every || 10, START = opts.start || 24;
  const myG = opts.genome || GENE.seed5(), opG = opts.oppGenome || GENE.seed5();
  const myOpts = GENE.fill(myG), minGen = myOpts.minGenDist, expandUntil = GENE.fill(opG).expandUntil;
  const real = MBOT.create(myG), simMe = MBOT.create(myG), simOp = PBOT.create(opG, true), stressOp = MBOT.create(opG);
  let qa = null, da = null, threatDist = null, threatNeed = null;

  function bfsFrom(W, H, srcs, pass, dist) {
    const n = W * H; dist.fill(-1, 0, n); if (!qa || qa.length < n) qa = new Int32Array(n);
    let h = 0, t = 0;
    for (const s of srcs) if (dist[s] < 0) { dist[s] = 0; qa[t++] = s; }
    while (h < t) { const u = qa[h++], r = (u / W) | 0, c = u - r * W;
      for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue;
        const v = rr * W + cc; if (dist[v] < 0 && pass[v]) { dist[v] = dist[u] + 1; qa[t++] = v; } } }
    return dist;
  }

  // ---- 真实局面里我知道的东西（每次决策算一次）----
  function knowledge(S, g, p, mem) {
    const n = g.n, W = g.W, H = g.H, vis = mem.vis, op = 1 - p, own = g.owner, arm = g.army;
    const eOwn = new Uint8Array(n), eArm = new Int32Array(n);
    let knownLand = 0, knownArmy = 0;
    for (let i = 0; i < n; i++) {
      if (vis[i]) { if (own[i] === op) { eOwn[i] = 1; eArm[i] = arm[i]; } }
      else if (mem.eOwn[i]) { eOwn[i] = 1; eArm[i] = Math.max(0, mem.eArmy[i]); }
      if (eOwn[i]) { knownLand++; knownArmy += eArm[i]; }
    }
    const lb = mem.lb, eLand = lb ? lb.land[op] : knownLand, eArmy = lb ? lb.score[op] - lb.land[op] : knownArmy;
    const myGen = g.generals[p];
    let eGen = -1;
    if (g.generals[op] >= 0 && vis[g.generals[op]]) eGen = g.generals[op];
    else if (mem.eGen >= 0 && !(vis[mem.eGen] && own[mem.eGen] !== op)) eGen = mem.eGen;
    // 猜王城的候选：从没见过、不是障碍、离我的王城够远；越靠近已知敌方地盘越可能
    let cand = null, wts = null;
    if (eGen < 0) {
      const pass = new Uint8Array(n); for (let i = 0; i < n; i++) pass[i] = g.obst[i] ? 0 : 1;
      const srcs = []; for (let i = 0; i < n; i++) if (eOwn[i]) srcs.push(i);
      const dE = srcs.length ? bfsFrom(W, H, srcs, pass, new Int16Array(n)) : null;
      const seen = S.b.seen, gr = (myGen / W) | 0, gc = myGen - gr * W;
      for (let md = minGen; ; md = Math.max(0, md - 3)) {
        cand = []; wts = [];
        for (let i = 0; i < n; i++) {
          if (g.obst[i] || vis[i] || (seen && seen[i])) continue;
          const r = (i / W) | 0, c = i - r * W; if (Math.abs(r - gr) + Math.abs(c - gc) < md) continue;
          const d = dE ? dE[i] : 0, far = Math.abs(r - gr) + Math.abs(c - gc); const w = (dE ? (d < 0 ? 0.002 : Math.exp(-0.35 * d)) : 1) * Math.exp(0.04 * far);
          cand.push(i); wts.push(w);
        }
        if (cand.length || md === 0) break;
      }
    }
    let gBest = -1; if (cand) { let bw = -1; for (let k = 0; k < cand.length; k++) if (wts[k] > bw) { bw = wts[k]; gBest = cand[k]; } }
    return { eOwn, eArm, eLand, eArmy, eGen, cand, wts, gBest, myGen };
  }

  // ---- 猜一个完整局面 ----
  function determinize(S, g, p, mem, K, rnd) {
    const n = g.n, W = g.W, H = g.H, vis = mem.vis, op = 1 - p;
    const owner = new Int8Array(n).fill(EMPTY), army = new Int32Array(n), mountains = [], cities = [], cityArmies = [];
    let gen = K.eGen;
    if (gen < 0 && K.cand && K.cand.length) {
      let tot = 0; for (const w of K.wts) tot += w; let x = rnd() * tot, k = 0;
      for (; k < K.cand.length - 1; k++) { x -= K.wts[k]; if (x <= 0) break; } gen = K.cand[k];
    }
    for (let i = 0; i < n; i++) {
      if (vis[i]) {
        owner[i] = g.owner[i]; army[i] = g.army[i];
        if (g.mount[i]) mountains.push(i); else if (g.cityMask[i] && g.generals.indexOf(i) < 0) { cities.push(i); cityArmies.push(g.army[i]); }
        continue;
      }
      if (g.obst[i]) {
        if (mem.city[i] && i !== gen) { cities.push(i); const ca = S.cityA[i] >= 0 ? S.cityA[i] : 45; cityArmies.push(ca);
          if (K.eOwn[i]) { owner[i] = op; army[i] = K.eArm[i]; } else { owner[i] = EMPTY; army[i] = ca; } }
        else if (i !== gen) { mountains.push(i); owner[i] = MOUNTAIN; }
        continue;
      }
      if (K.eOwn[i]) { owner[i] = op; army[i] = K.eArm[i]; }
    }
    // Visible cells are immutable. Reconcile stale memory only in fog.
    if (gen >= 0 && !vis[gen]) owner[gen] = op;
    if (!da || da.length < n) da = new Int16Array(n);
    const pass = new Uint8Array(n), sources = [];
    for (let i = 0; i < n; i++) {
      pass[i] = owner[i] !== p && owner[i] !== MOUNTAIN && (!g.obst[i] || owner[i] === op) ? 1 : 0;
      if ((vis[i] && owner[i] === op) || i === gen) sources.push(i);
    }
    bfsFrom(W, H, sources, pass, da);
    let visibleLand = 0, visibleArmy = 0;
    const remembered = [], free = [], pool = [];
    for (let i = 0; i < n; i++) {
      if (vis[i]) { if (owner[i] === op) { visibleLand++; visibleArmy += army[i]; } continue; }
      if (i === gen) { pool.push(i); continue; }
      const d = da[i] < 0 ? n : da[i];
      if (owner[i] === op) remembered.push({ i, d, tie: rnd() });
      else if (pass[i] && owner[i] === EMPTY && army[i] === 0) free.push({ i, d, tie: rnd() });
    }
    const order = (a, b) => a.d - b.d || a.tie - b.tie || a.i - b.i;
    const targetLand = Math.max(pool.length, K.eLand - visibleLand);
    remembered.sort(order); free.sort(order);
    for (const {i} of remembered) {
      if (pool.length < targetLand) pool.push(i);
      else { owner[i] = EMPTY; army[i] = g.obst[i] ? Math.max(0, S.cityA[i] >= 0 ? S.cityA[i] : 45) : 0; }
    }
    for (const {i} of free) { if (pool.length >= targetLand) break; owner[i] = op; pool.push(i); }
    // When ordinary cells are insufficient, public obstacles that aren't
    // known mountains can plausibly be hidden conquered cities.
    for (let i = 0; i < n && pool.length < targetLand; i++) {
      if (vis[i] || mem.mount[i] || !g.obst[i] || owner[i] === op) continue;
      const m = mountains.indexOf(i);
      if (m >= 0) { mountains.splice(m, 1); cities.push(i); cityArmies.push(0); }
      owner[i] = op; army[i] = 0; pool.push(i);
    }
    const targetArmy = Math.max(0, K.eArmy - visibleArmy);
    let current = 0; for (const i of pool) { if (!K.eOwn[i]) army[i] = 1; current += army[i]; }
    if (current > targetArmy) {
      // Cumulative proportional rounding keeps the exact public total.
      let prefix = 0, placed = 0;
      for (const i of pool) { prefix += army[i]; const upto = Math.floor(prefix * targetArmy / current); army[i] = upto - placed; placed = upto; }
    } else if (pool.length) {
      let rest = targetArmy - current;
      if (pool[0] === gen) { const a = Math.round(rest * (0.35 + 0.3 * rnd())); army[gen] += a; rest -= a; }
      while (rest > 0) {
        const c = pool[(rnd() * pool.length) | 0], add = Math.max(1, Math.ceil(rest * (0.4 + 0.6 * rnd())));
        army[c] += add; rest -= add;
      }
    }
    const gens = [0, 0]; gens[p] = g.generals[p]; gens[op] = gen;
    return { w: W, h: H, generals: gens, mountains, cities, cityArmies, owner, army };
  }

  // All candidates in a scenario use the same initial world, but never share
  // writable state. A fresh Game identity forces policy caches to reset.
  const cloneArrays = Object.create(null);
  const botArrayKeys = ['seen','enemySeen','dA','bad'];
  const viewArrays = ['vis','coverage','changed','mark','owned','enemyCells','enemyIndex'];
  const viewScalars = ['count','ownedCount','enemyCount','ownVersion','freeVersion','epoch','turn'];
  const memoryArrays = ['mount','city','eOwn','eArmy'];
  let templateWorld = null, template = null, scratchJournal = null, scratchOwner, scratchArmy, scratchCity;
  function cloneBot(source) {
    const dst = { ...source };
    for (const k of botArrayKeys) {
      const v = source[k]; if (!v) continue;
      const a = cloneArrays[k]?.length === v.length ? cloneArrays[k] : (cloneArrays[k] = new v.constructor(v.length));
      a.set(v); dst[k] = a;
    }
    return dst;
  }
  function openWorld(world, p, mem, turn) {
    const n = world.owner.length;
    if (templateWorld !== world) {
      templateWorld = world;
      const j = new (MATCH_J().MatchJournal)(n);
      template = new GIO.Game(world, j);
      template.owner.set(world.owner); template.army.set(world.army); template.turn = turn;
      for (let i = 0; i < n; i++) if (template.owner[i] !== EMPTY || template.army[i]) j.touch(i);
      const m = j.views[p].mem;
      for (const key of memoryArrays) m[key].set(mem[key]);
      m.eGen = mem.eGen;
      j.sync(template);
    }
    if (!scratchJournal || scratchOwner.length !== n) {
      scratchJournal = new (MATCH_J().MatchJournal)(n);
      scratchOwner = new Int8Array(n); scratchArmy = new Int32Array(n); scratchCity = new Uint8Array(n);
    }
    const src = template.journal, j = scratchJournal;
    j.owner.set(src.owner); j.army.set(src.army); j.score.set(src.score); j.land.set(src.land);
    j.mark.fill(0); j.count = 0;
    for (let q = 0; q < 2; q++) {
      const a = src.views[q], b = j.views[q];
      for (const key of viewArrays) b[key].set(a[key]);
      for (const key of viewScalars) b[key] = a[key];
      for (const key of memoryArrays) b.mem[key].set(a.mem[key]);
      b.mem.eGen = a.mem.eGen;
    }
    scratchOwner.set(template.owner); scratchArmy.set(template.army); scratchCity.set(template.cityMask);
    return Object.assign(Object.create(GIO.Game.prototype), { journal:j, W:template.W, H:template.H, n,
      owner:scratchOwner, army:scratchArmy, mount:template.mount, obst:template.obst, cityMask:scratchCity,
      cities:template.cities.slice(), generals:template.generals.slice(), deaths:[], alive:2, turn });
  }

  // ---- 一次推演：返回 0..1（我方视角）----
  function rollout(S, g, p, mem, world, force, seed, stress) {
    const MATCH = MATCH_J(), op = 1 - p, n = g.n, W = g.W;
    if (world.generals[op] < 0) return 0.5;
    const g2 = openWorld(world, p, mem, g.turn), journal = g2.journal, vm = journal.views[p].mem;
    const stMe = cloneBot(S.b); stMe.tKey = -1; stMe.tTgt = -2; stMe.force = force ? Object.assign({}, force, { until: Math.min(force.until, g.turn + EVERY) }) : null;
    const opponent = stress ? stressOp : simOp;
    const stOp = opponent.newState(); if (g.turn >= expandUntil) { stOp.phase = 'gather'; stOp.phaseAt = g.turn; }
    // 一部分推演里假设对手正在冲我的王城（看清最坏情况）
    if (stress) stOp.force = { k: 'attack', t: g.generals[p], s: -1, until: g.turn + 30 };
    const mOp = journal.views[op].mem;
    const bots = [null, null], sts = [null, null], mems = [null, null];
    bots[p] = simMe; sts[p] = stMe; mems[p] = vm; bots[op] = opponent; sts[op] = stOp; mems[op] = mOp;
    const move = (q, action) => { if (action < 0) return; const tile = action >> 3, k = action & 7, row = (tile / P) | 0;
      const s = row * W + tile - row * P, dir = k >> 1; g2.move(q, s, s + DR[dir] * W + DC[dir], k & 1); };
    const end = Math.min(g.turn + HORIZON, MATCH.MAXT);
    while (!g2.over() && g2.turn < end) {
      const tickSeed = seed ^ Math.imul(g2.turn + 1, 0x9e3779b1);
      const a0 = bots[0].act(sts[0], g2, 0, mems[0], rng32(tickSeed ^ (p === 0 ? 0x243f6a88 : 0x13198a2e)));
      const a1 = bots[1].act(sts[1], g2, 1, mems[1], rng32(tickSeed ^ (p === 1 ? 0x243f6a88 : 0x13198a2e)));
      if (g2.turn & 1) { move(1, a1); move(0, a0); } else { move(0, a0); move(1, a1); }
      g2.tick(); journal.sync(g2);
    }
    if (g2.over()) return g2.winner() === p ? 1 : 0;
    const sc = journal.score;
    if (g2.turn >= MATCH.MAXT) return limitScore(sc, p);
    let me = sc[p] + 1, you = sc[op] + 1;
    if (CITYW > 0) {
      const future = Math.min(MATCH.MAXT, g2.turn + 2 * CITYW);
      const growth = (future >> 1) - (g2.turn >> 1);
      const pulse = Math.floor(future / 50) - Math.floor(g2.turn / 50);
      me += growth + pulse * journal.land[p]; you += growth + pulse * journal.land[op];
      for (const c of g2.cities) { const o = g2.owner[c]; if (o === p) me += growth; else if (o === op) you += growth; }
    }
    const v = 0.5 + 0.5 * Math.tanh(1.5 * Math.log(me / you));
    return Math.min(1, Math.max(0, v - 0.2 * danger(g2, p) + 0.1 * danger(g2, op)));
  }

  // Five-step shortest-path bound with visible-in-world garrison attrition and hostile merges.
  function danger(g2, q) {
    const gen = g2.generals[q]; if (gen < 0) return 1;
    const W = g2.W, H = g2.H, own = g2.owner, arm = g2.army, def = arm[gen];
    const horizon = Math.min(5, MATCH_J().MAXT - g2.turn);
    if (!qa || qa.length < g2.n) qa = new Int32Array(g2.n);
    if (!threatDist || threatDist.length < g2.n) {
      threatDist = new Int8Array(g2.n); threatNeed = new Int32Array(g2.n);
    }
    const ds = threatDist, need = threatNeed, foe = 1 - q;
    ds.fill(-1, 0, g2.n); ds[gen] = 0; need[gen] = def + 1; qa[0] = gen;
    let worst = 0, hi = 1;
    for (let lo = 0; lo < hi; lo++) {
      const i = qa[lo], r = (i / W) | 0, c = i % W, d = ds[i];
      if (d && own[i] === foe && arm[i] > 1) {
        const end = g2.turn + d - 1;
        // Both moving army and capital receive global growth; only capital's
        // per-round growth is charged against the attacking margin here.
        const growth = (end >> 1) - (g2.turn >> 1);
        worst = Math.max(worst, (arm[i] - need[i] + 1 - growth) / (def + 5));
      }
      if (d >= horizon) continue;
      const required = i === gen ? need[i] + 1 : Math.max(2, need[i] + 1 + (own[i] === foe ? -arm[i] : arm[i]));
      for (let k = 0; k < 4; k++) {
        const rr = r + DR[k], cc = c + DC[k];
        if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue;
        const j = rr * W + cc;
        if (g2.mount[j]) continue;
        if (ds[j] < 0) { ds[j] = d + 1; need[j] = required; qa[hi++] = j; }
        else if (ds[j] === d + 1 && required < need[j]) need[j] = required;
      }
    }
    return Math.min(1, worst);
  }

  // ---- 候选方向（在真实局面里定好目标）----
  function candidates(S, g, p, mem, K) {
    const T = g.turn, n = g.n, W = g.W, vis = mem.vis, own = g.owner, arm = g.army;
    const C = [{ k: 'auto', force: null }];
    // 上一个方向还没走完：把“接着走”也当一个候选，避免来回换主意
    const F = S.b.force;
    if (F && S.last && S.last.k !== 'auto' && T < F.until + 5 && (F.k !== 'attack' || MBOT.validForce(F, g, p, mem, S.b.seen))
        && !(F.s >= 0 && (own[F.s] !== p || arm[F.s] <= 1)))
      C.push({ k: 'cont', base: S.last.k, force: Object.assign({}, F, { until: Math.max(F.until, T + 10) }) });
    C.push({ k: 'expand', force: { k: 'expand', until: T + 10 } });
    C.push({ k: 'gather', force: { k: 'gather', until: T + 16 } });
    let anyEnemy = false; for (let i = 0; i < n; i++) if (K.eOwn[i]) { anyEnemy = true; break; }
    if (anyEnemy) C.push({ k: 'defend', force: { k: 'defend', until: T + 10 } });
    const gt = K.eGen >= 0 ? K.eGen : K.gBest;
    if (gt >= 0) C.push({ k: K.eGen >= 0 ? 'gen' : 'genG', t: gt, force: { k: 'attack', t: gt, s: -1, until: T + 25 } });
    const myGen = K.myGen, gr = (myGen / W) | 0, gc = myGen - gr * W;
    let big = -1, edge = -1, ed = 1e9, myBig = 0;
    for (let i = 0; i < n; i++) {
      if (own[i] === p && arm[i] > myBig) myBig = arm[i];
      if (!K.eOwn[i]) continue;
      if (big < 0 || K.eArm[i] > K.eArm[big]) big = i;
      const r = (i / W) | 0, d = Math.abs(r - gr) + Math.abs(i - r * W - gc); if (d < ed) { ed = d; edge = i; }
    }
    if (big >= 0 && K.eArm[big] >= 3 && big !== gt) C.push({ k: 'big', t: big, force: { k: 'attack', t: big, s: -1, until: T + 15 } });
    if (edge >= 0 && edge !== big && edge !== gt) C.push({ k: 'edge', t: edge, force: { k: 'attack', t: edge, s: -1, until: T + 12 } });
    const cs = [];
    for (const c of g.cities) { if (c < 0 || !vis[c] || own[c] === p) continue;
      const r = (c / W) | 0, col = c % W, d = Math.abs(r - gr) + Math.abs(col - gc);
      let source = -1;
      for (let k = 0; k < 4; k++) {
        const rr = r + DR[k], cc = col + DC[k];
        if (rr < 0 || rr >= g.H || cc < 0 || cc >= W) continue;
        const i = rr * W + cc;
        if (i === myGen || own[i] !== p || arm[i] <= 2 || arm[i] - 1 <= arm[c]) continue;
        if (source < 0 || arm[i] > arm[source] || arm[i] === arm[source] && i < source) source = i;
      }
      if (own[c] === EMPTY && (source >= 0 || myBig - 1 > arm[c])) cs.push({ c, d, e:false, source });
      else if (own[c] === 1 - p) cs.push({ c, d, e:true, source }); }
    for (let i = 0; i < n; i++) if (!vis[i] && mem.city[i] && K.eOwn[i] && i !== gt) cs.push({ c: i, d: 99, e: true });
    cs.sort((a, b) => Number((b.source ?? -1) >= 0) - Number((a.source ?? -1) >= 0) || a.d - b.d || a.c - b.c);
    for (const x of cs.slice(0, 2)) C.push({ k: x.e ? 'ecity' : 'city', t: x.c, force: { k: 'attack', t: x.c, s: x.source ?? -1, until: T + 15 } });
    const unique = new Set();
    return C.filter(c => {
      if (!c.force) return true;
      if (c.k !== 'cont' && c.force.k === 'attack') c.force.intent = c.k;
      const f = c.force, mode = f.k === 'defend' && !myOpts.fortOn ? 'gather' : f.k;
      const key = [mode, f.t, f.s, f.prev, Math.min(f.until, T + EVERY), f.intent].join(':');
      if (unique.has(key)) return false;
      unique.add(key); return true;
    });
  }

  function decide(S, g, p, mem, rnd) {
    const K = knowledge(S, g, p, mem), all = candidates(S, g, p, mem, K);
    const maxCandidates = Math.max(1, Math.floor(budget / (OPPATK > 0 && OPPATK < 1 ? 2 : 1)));
    const C = all.slice(0, maxCandidates), worlds = [], seeds = [];
    const world = (j) => { while (worlds.length <= j) { worlds.push(determinize(S, g, p, mem, K, rnd)); seeds.push((rnd() * 2 ** 31) | 0); } return worlds[j]; };
    const normal = new Float64Array(C.length), attack = new Float64Array(C.length);
    const nc = new Int32Array(C.length), ac = new Int32Array(C.length);
    const value = c => blended(normal[c], attack[c], nc[c], ac[c], OPPATK);
    const score = c => { const v = value(c); return C[c].k === 'auto' ? v + BIAS * v * (1 - v) : v; };
    let rem = C.map((_, i) => i), used = 0, j = 0;
    const rounds = Math.max(1, Math.ceil(Math.log2(C.length)));
    for (let r = 0; r < rounds && rem.length > 1; r++) {
      const left = budget - used;
      const min = r === 0 && OPPATK > 0 && OPPATK < 1 ? 2 : 1;
      const per = Math.min(Math.floor(left / rem.length), Math.max(min, Math.floor(left / ((rounds - r) * rem.length))));
      for (let k = 0; k < per; k++, j++) {
        const x = scenario(j, OPPATK), w = world(x.world);
        for (const c of rem) {
          const v = rollout(S, g, p, mem, w, C[c].force, seeds[x.world], x.stress);
          if (x.stress) { attack[c] += v; ac[c]++; } else { normal[c] += v; nc[c]++; }
          used++;
        }
      }
      rem.sort((a, b) => score(b) - score(a) || a - b);
      rem = rem.slice(0, Math.ceil(rem.length / 2));
    }
    const best = rem[0], ch = C[best];
    const lab = (c) => c.k === 'cont' ? '继续：' + LABEL[c.base] : LABEL[c.k];
    S.last = { T: g.turn, k: ch.k === 'cont' ? ch.base : ch.k, label: lab(ch), score: value(best), n: used,
      all: C.map((c, i) => ({ k: c.k, label: lab(c), v: nc[i] + ac[i] ? value(i) : null, n: nc[i] + ac[i], normal: nc[i], stress: ac[i] })) };
    return ch.force ? Object.assign({}, ch.force) : null;
  }

  return {
    isBot: true, isMcts: true, budget,
    newState() { return { b: real.newState(), cityA: null, next: START, last: null, rs: 0 }; },
    act(S, g, p, mem, rng) {
      const n = g.n, vis = mem.vis;
      if (!S.cityA || S.cityA.length !== n) { S.cityA = new Int32Array(n).fill(-1); S.rs = (rng() * 2 ** 31) | 0; }
      for (const c of g.cities) if (c >= 0 && vis && vis[c] && g.owner[c] === EMPTY) S.cityA[c] = g.army[c];
      if (vis) {
        if (!S.b.seen || S.b.seen.length !== n) S.b.seen = new Uint8Array(n);
        const view = mem.view;
        if (view) { for (let j = 0; j < view.count; j++) { const i = view.changed[j]; if (vis[i]) S.b.seen[i] = 1; } }
        else { for (let i = 0; i < n; i++) if (vis[i]) S.b.seen[i] = 1; }
      }
      if (vis && g.turn >= S.next && g.generals[p] >= 0) {
        S.next = g.turn + EVERY;
        // If my move will resolve first and already wins strictly, MBOT
        // will play that move; there is nothing to search.
        const eg = g.generals[1 - p], W = g.W;
        let win = false;
        if ((g.turn & 1) === p && eg >= 0 && vis[eg]) {
          const r = (eg / W) | 0, c = eg % W;
          for (let k = 0; k < 4; k++) {
            const rr = r + DR[k], cc = c + DC[k];
            if (rr < 0 || rr >= g.H || cc < 0 || cc >= W) continue;
            const i = rr * W + cc;
            if (g.owner[i] === p && g.army[i] - 1 > g.army[eg]) { win = true; break; }
          }
        }
        if (win) {
          S.b.force = null;
          S.last = { T:g.turn, k:'gen', label:'直接拿下王城', score:1, n:0, all:[] };
        } else S.b.force = decide(S, g, p, mem, rng32(S.rs + g.turn * 7919));
      }
      return real.act(S.b, g, p, mem, rng);
    },
    info(S) { return S.last ? S.last.label : null; }
  };
}

const MCTS = { create, LABEL, scenario, blended, limitScore };
if (typeof module !== 'undefined' && module.exports) module.exports = MCTS; else root.MCTS = MCTS;
})(typeof self !== 'undefined' ? self : this);

