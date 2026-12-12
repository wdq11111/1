/* mcts.js — gen6：不用神经网络的搜索 bot。
 * v6.1.0：上一个方向可以“接着走”（少来回换主意）；1/4 的推演假设对手正冲我王城；局面评估加城市和王城危险度；猜王城时更偏向离我远的格。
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
const MBOT = root.MBOT || require('./mbot.js');
const MATCH_J = () => root.MATCH || require('./match.js');
const { P, EMPTY, MOUNTAIN, DR, DC } = GIO;

const LABEL = { auto: '照常（gen5 打法）', expand: '扩张', gather: '回家集兵', defend: '回防',
  gen: '进攻对方王城', genG: '进攻猜测的王城', big: '打敌方大兵团', edge: '清理边境敌兵', city: '打中立城市', ecity: '抢对方城市' };

function rng32(s) { return () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

function create(opts) {
  opts = opts || {};
  const budget = Math.max(4, opts.budget | 0 || 100);
  const HORIZON = opts.horizon || 40, BIAS = opts.bias !== undefined ? opts.bias : 0.02, CITYW = opts.cityW !== undefined ? opts.cityW : 10, OPPATK = opts.oppAtk !== undefined ? opts.oppAtk : 0.25, EVERY = opts.every || 10, START = opts.start || 24;
  const myG = opts.genome || GENE.seed5(), opG = opts.oppGenome || GENE.seed5();
  const minGen = GENE.fill(myG).minGenDist, expandUntil = GENE.fill(opG).expandUntil;
  const real = MBOT.create(myG), simMe = MBOT.create(myG), simOp = MBOT.create(opG);
  let qa = null, da = null;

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
    let knownLand = 0, knownArmy = 0, visArmy = 0;
    for (let i = 0; i < n; i++) {
      if (vis[i]) { if (own[i] === op) { eOwn[i] = 1; eArm[i] = arm[i]; visArmy += arm[i]; } }
      else if (mem.eOwn[i]) { eOwn[i] = 1; eArm[i] = Math.max(1, mem.eArmy[i]); }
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
      for (let md = minGen; md >= 0 && !(cand && cand.length); md -= 3) {
        cand = []; wts = [];
        for (let i = 0; i < n; i++) {
          if (g.obst[i] || vis[i] || (seen && seen[i] && !eOwn[i])) continue;
          const r = (i / W) | 0, c = i - r * W; if (Math.abs(r - gr) + Math.abs(c - gc) < md) continue;
          const d = dE ? dE[i] : 0, far = Math.abs(r - gr) + Math.abs(c - gc); const w = (dE ? (d < 0 ? 0.002 : Math.exp(-0.35 * d)) : 1) * Math.exp(0.04 * far);
          cand.push(i); wts.push(w);
        }
      }
    }
    let gBest = -1; if (cand) { let bw = -1; for (let k = 0; k < cand.length; k++) if (wts[k] > bw) { bw = wts[k]; gBest = cand[k]; } }
    return { eOwn, eArm, knownLand, knownArmy, visArmy, eLand, eArmy, eGen, cand, wts, gBest, myGen };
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
    let land = K.knownLand, armyNow = K.knownArmy;
    if (gen >= 0 && owner[gen] !== op) { owner[gen] = op; army[gen] = 1; land++; armyNow++; }
    // 迷雾里还差的地盘：从猜的王城往外长
    const hidden = [];
    if (gen >= 0) {
      if (!da || da.length < n) da = new Int16Array(n);
      const pass = new Uint8Array(n); for (let i = 0; i < n; i++) pass[i] = !vis[i] && owner[i] !== MOUNTAIN && !(g.obst[i] && owner[i] !== op) ? 1 : 0;
      pass[gen] = 1; bfsFrom(W, H, [gen], pass, da);
      const order = []; for (let i = 0; i < n; i++) if (da[i] > 0) order.push(i);
      order.sort((a, b) => da[a] - da[b] + (rnd() - 0.5) * 1.5);
      for (const i of order) { if (land >= K.eLand) break; if (owner[i] !== EMPTY || army[i] !== 0) continue; owner[i] = op; army[i] = 1; land++; armyNow++; hidden.push(i); }
    }
    // 迷雾里还差的兵：一半放王城，其余堆成一两个兵团
    let rest = K.eArmy - armyNow;
    if (rest > 0 && gen >= 0) {
      const g0 = Math.round(rest * (0.35 + 0.3 * rnd())); army[gen] += g0; rest -= g0;
      const pool = hidden.length ? hidden : [gen];
      while (rest > 0) { const c = pool[(rnd() * pool.length) | 0], add = Math.max(1, Math.ceil(rest * (0.4 + 0.6 * rnd()))); army[c] += add; rest -= add; }
    } else if (rest < 0) {   // 记忆里的兵比实际多（旧记忆）：把迷雾里记得的兵按比例压下去
      let fogArmy = 0; for (let i = 0; i < n; i++) if (!vis[i] && owner[i] === op) fogArmy += army[i] - 1;
      if (fogArmy > 0) { const f = Math.max(0, 1 + rest / fogArmy); for (let i = 0; i < n; i++) if (!vis[i] && owner[i] === op) army[i] = 1 + Math.floor((army[i] - 1) * f); }
    }
    const gens = [0, 0]; gens[p] = g.generals[p]; gens[op] = gen;
    return { w: W, h: H, generals: gens, mountains, cities, cityArmies, owner, army };
  }

  // ---- 一次推演：返回 0..1（我方视角）----
  function rollout(S, g, p, mem, world, force, seed, j) {
    const MATCH = MATCH_J(), op = 1 - p, n = g.n, W = g.W;
    if (world.generals[op] < 0) return 0.5;
    const R = { w: world.w, h: world.h, generals: world.generals.slice(), mountains: world.mountains, cities: world.cities, cityArmies: world.cityArmies };
    const journal = new MATCH.MatchJournal(n);
    const g2 = new GIO.Game(R, journal);
    g2.owner.set(world.owner); g2.army.set(world.army); g2.turn = g.turn;
    for (let i = 0; i < n; i++) if (g2.owner[i] !== EMPTY || g2.army[i] !== 0) journal.touch(i);
    const vm = journal.views[p].mem;
    vm.mount.set(mem.mount); vm.city.set(mem.city); vm.eOwn.set(mem.eOwn); vm.eArmy.set(mem.eArmy); vm.eGen = mem.eGen;
    journal.sync(g2);
    const stMe = structuredClone(S.b); stMe.tKey = -1; stMe.tTgt = -2; stMe.force = force ? Object.assign({}, force) : null;
    const stOp = simOp.newState(); if (g.turn >= expandUntil) { stOp.phase = 'gather'; stOp.phaseAt = g.turn; }
    // 一部分推演里假设对手正在冲我的王城（看清最坏情况）
    if (OPPATK && ((j * 0.618034) % 1) < OPPATK) stOp.force = { k: 'attack', t: g.generals[p], s: -1, until: g.turn + 30 };
    const mOp = journal.views[op].mem, rnd = rng32(seed);
    const bots = [null, null], sts = [null, null], mems = [null, null];
    bots[p] = simMe; sts[p] = stMe; mems[p] = vm; bots[op] = simOp; sts[op] = stOp; mems[op] = mOp;
    const move = (q, action) => { if (action < 0) return; const tile = action >> 3, k = action & 7, row = (tile / P) | 0;
      const s = row * W + tile - row * P, dir = k >> 1; g2.move(q, s, s + DR[dir] * W + DC[dir], k & 1); };
    const end = Math.min(g.turn + HORIZON, MATCH.MAXT);
    while (!g2.over() && g2.turn < end) {
      const a0 = bots[0].act(sts[0], g2, 0, mems[0], rnd), a1 = bots[1].act(sts[1], g2, 1, mems[1], rnd);
      if (g2.turn & 1) { move(1, a1); move(0, a0); } else { move(0, a0); move(1, a1); }
      g2.tick(); journal.sync(g2);
    }
    if (g2.over()) return g2.winner() === p ? 1 : 0;
    const sc = journal.score; let me = sc[p] + 1, you = sc[op] + 1;
    if (CITYW) for (const c of g2.cities) { const o = g2.owner[c]; if (o === p) me += CITYW; else if (o === op) you += CITYW; }
    const v = 0.5 + 0.5 * Math.tanh(1.5 * Math.log(me / you));
    return Math.min(1, Math.max(0, v - 0.2 * danger(g2, p) + 0.1 * danger(g2, op)));
  }

  // 王城危险度 0..1：5 格以内有对方兵团，兵力比王城多（扣掉走过来的路程）
  function danger(g2, q) {
    const gen = g2.generals[q]; if (gen < 0) return 1;
    const W = g2.W, gr = (gen / W) | 0, gc = gen - gr * W, own = g2.owner, arm = g2.army, def = arm[gen];
    let worst = 0;
    for (let r = Math.max(0, gr - 5); r <= Math.min(g2.H - 1, gr + 5); r++) for (let c = Math.max(0, gc - 5); c <= Math.min(W - 1, gc + 5); c++) {
      const i = r * W + c, o = own[i]; if (o < 0 || o === q) continue;
      const d = Math.abs(r - gr) + Math.abs(c - gc); if (d > 5) continue;
      const x = (arm[i] - d - def) / (def + 5); if (x > worst) worst = x;
    }
    return Math.min(1, worst);
  }

  // ---- 候选方向（在真实局面里定好目标）----
  function candidates(S, g, p, mem, K) {
    const T = g.turn, n = g.n, W = g.W, vis = mem.vis, own = g.owner, arm = g.army;
    const C = [{ k: 'auto', force: null }];
    // 上一个方向还没走完：把“接着走”也当一个候选，避免来回换主意
    const F = S.b.force;
    if (F && S.last && S.last.k !== 'auto' && T < F.until + 5 && !(F.t >= 0 && own[F.t] === p))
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
      const r = (c / W) | 0, d = Math.abs(r - gr) + Math.abs(c - r * W - gc);
      if (own[c] === EMPTY && arm[c] < myBig - 2) cs.push({ c, d, e: false });
      else if (own[c] === 1 - p) cs.push({ c, d, e: true }); }
    for (let i = 0; i < n; i++) if (!vis[i] && mem.city[i] && K.eOwn[i] && i !== gt) cs.push({ c: i, d: 99, e: true });
    cs.sort((a, b) => a.d - b.d);
    for (const x of cs.slice(0, 2)) C.push({ k: x.e ? 'ecity' : 'city', t: x.c, force: { k: 'attack', t: x.c, s: -1, until: T + 15 } });
    return C;
  }

  function decide(S, g, p, mem, rnd) {
    const K = knowledge(S, g, p, mem), C = candidates(S, g, p, mem, K);
    const worlds = [], seeds = [];
    const world = (j) => { while (worlds.length <= j) { worlds.push(determinize(S, g, p, mem, K, rnd)); seeds.push((rnd() * 2 ** 31) | 0); } return worlds[j]; };
    const sum = new Float64Array(C.length), cnt = new Int32Array(C.length);
    let rem = C.map((_, i) => i);
    const rounds = Math.max(1, Math.ceil(Math.log2(C.length)));
    let used = 0;
    for (let r = 0; r < rounds && rem.length > 1; r++) {
      const left = budget - used, per = Math.max(1, Math.floor(left / ((rounds - r) * rem.length)));
      for (const c of rem) for (let k = 0; k < per; k++) { const j = cnt[c]; sum[c] += rollout(S, g, p, mem, world(j), C[c].force, seeds[j], j); cnt[c]++; used++; }
      const mean = (c) => sum[c] / Math.max(1, cnt[c]) + (C[c].k === 'auto' ? BIAS : 0);
      rem.sort((a, b) => mean(b) - mean(a));
      rem = rem.slice(0, Math.ceil(rem.length / 2));
    }
    const best = rem[0], ch = C[best];
    const lab = (c) => c.k === 'cont' ? '继续：' + LABEL[c.base] : LABEL[c.k];
    S.last = { T: g.turn, k: ch.k === 'cont' ? ch.base : ch.k, label: lab(ch), score: sum[best] / Math.max(1, cnt[best]), n: used,
      all: C.map((c, i) => ({ k: c.k, label: lab(c), v: cnt[i] ? sum[i] / cnt[i] : null, n: cnt[i] })) };
    return ch.force ? Object.assign({}, ch.force) : null;
  }

  return {
    isBot: true, isMcts: true, budget,
    newState() { return { b: real.newState(), cityA: null, next: START, last: null, rs: 0 }; },
    act(S, g, p, mem, rng) {
      const n = g.n, vis = mem.vis;
      if (!S.cityA || S.cityA.length !== n) { S.cityA = new Int32Array(n).fill(-1); S.rs = (rng() * 2 ** 31) | 0; }
      for (const c of g.cities) if (c >= 0 && vis && vis[c] && g.owner[c] === EMPTY) S.cityA[c] = g.army[c];
      if (vis && g.turn >= S.next && g.generals[p] >= 0) {
        S.next = g.turn + EVERY;
        // 搜索时 bot 的内部缓存会被推演用的另一个实例改不到；真实执行者的缓存不受影响
        S.b.force = decide(S, g, p, mem, rng32(S.rs + g.turn * 7919));
      }
      return real.act(S.b, g, p, mem, rng);
    },
    info(S) { return S.last ? S.last.label : null; }
  };
}

const MCTS = { create, LABEL };
if (typeof module !== 'undefined' && module.exports) module.exports = MCTS; else root.MCTS = MCTS;
})(typeof self !== 'undefined' ? self : this);
