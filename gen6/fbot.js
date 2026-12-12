/* fbot.js — gbot.js 的快速版：打法一模一样（同样的种子下出一模一样的每一步，见 README 的核对），只是算得快
 * 快在哪：
 *   - 邻居表预先算好（每种地图尺寸一张），不再每步临时算行列
 *   - 每 tick 先把“看得见 / 记得的”信息铺成几张数组，后面全是数组查表，不再调用一堆小函数
 *   - 从王城出发的距离图、从进攻目标出发的距离图：只在城市的归属（自己眼里的）变了、或目标换了时才重算，平时直接复用
 *   - 找顺路城市的搜索只搜到“几步内的城市值得打”那么远就停
 * 接口和 gbot.js 一样：FBOT.create(genome) → { newState, act } */
(function (root) {
'use strict';
const GIO = root.GIO || require('./sim.js');
const GENE = root.GENE || require('./gbot.js');
const { P, NT, EMPTY } = GIO;

const ADJ = new Map();   // W*64+H → Int16Array(n*4)，越界 = -1；方向顺序和 gbot.js 一样：上 下 左 右
function adj(W, H) {
  const key = W * 64 + H; let a = ADJ.get(key); if (a) return a;
  const n = W * H; a = new Int16Array(n * 4);
  for (let i = 0; i < n; i++) { const r = (i / W) | 0, c = i - r * W;
    a[4 * i] = r > 0 ? i - W : -1; a[4 * i + 1] = r < H - 1 ? i + W : -1; a[4 * i + 2] = c > 0 ? i - 1 : -1; a[4 * i + 3] = c < W - 1 ? i + 1 : -1; }
  ADJ.set(key, a); return a;
}
const encD = (W, s, d, half) => { const r = (s / W) | 0, c = s - r * W; return (r * P + c) * 8 + d * 2 + (half ? 1 : 0); };

function create(genome) {
  const o = GENE.fill(genome);
  const idleG = o.idleOrder[0] === 'gather';
  // 工作数组
  const vis0 = new Uint8Array(NT), mine = new Uint8Array(NT), en = new Uint8Array(NT), ea = new Int32Array(NT);
  const blk = new Uint8Array(NT), ck = new Uint8Array(NT), pm = new Uint8Array(NT), nf = new Uint8Array(NT);
  const dA = new Int16Array(NT), dB = new Int16Array(NT), dC = new Int16Array(NT), dT = new Int16Array(NT), q = new Int16Array(NT), srcs = new Int16Array(NT);
  let nb = null;
  let seenGame = null;
  let viewOwner = -1, viewTurn = -2, viewState = null;
  let big = -1;
  const expandDist = new Int16Array(NT);
  let expandGame = null, expandKey = -1, expandFree = -1, expandOwner = -1;
  const gatherDist = new Int16Array(NT);
  let gatherGame = null, gatherKey = -1, gatherRoot = -1, gatherOwner = -1;
  // 通用 BFS：pass 是 0/1 数组，maxD > 0 时只搜到这么远
  function bfs(n, src, ns, pass, dist, maxD) {
    dist.fill(-1, 0, n); let h = 0, t = 0;
    for (let k = 0; k < ns; k++) { const s = src[k]; if (s >= 0 && dist[s] < 0) { dist[s] = 0; q[t++] = s; } }
    while (h < t) {
      const u = q[h++], du = dist[u] + 1; if (maxD > 0 && du > maxD) continue;
      const b = 4 * u;
      for (let d = 0; d < 4; d++) { const v = nb[b + d]; if (v >= 0 && dist[v] < 0 && pass[v]) { dist[v] = du; q[t++] = v; } }
    }
  }
  const one = new Int16Array(1);
  function bfs1(n, s, pass, dist, maxD) { one[0] = s; bfs(n, one, 1, pass, dist, maxD); }
  return {
    isBot: true, genome: o,
    newState() { return { phase: 'open', phaseAt: 0, root: -1, target: -1, tKind: '', cityT: -1, lastStack: -1, prevStack: -1, osc: 0, bad: null, aKey: -1, tKey: -1, tTgt: -2 }; },
    act(st, g, p, mem, rng) {
      const W = g.W, n = g.n, own = g.owner, arm = g.army, T = g.turn, op = 1 - p, mount = g.mount, obst = g.obst, cm = g.cityMask;
      nb = adj(W, g.H);
      const vis = mem.vis || (GIO.computeVis(g, p, vis0), vis0);   // 对局循环已经算好视野就直接用
      const myGen = g.generals[p]; if (myGen < 0) return -1;
      const meo = mem.eOwn, mea = mem.eArmy, mmo = mem.mount, mci = mem.city;
      // ---- 每 tick 铺一遍：自己的格、眼里的敌方格/兵、障碍、已知城市 ----
      const view = mem.view;
      const incremental = view && seenGame === g && viewOwner === p && viewState === st && viewTurn + 1 === T && view.turn === T;
      const cells = incremental ? view.changed : null;
      const limit = incremental ? view.count : n;
      const recheckBig = !incremental || big < 0 || view.mark[big] === view.epoch;
      if (recheckBig) big = -1;
      for (let j = 0; j < limit; j++) {
        const i = cells ? cells[j] : j;
        const k = vis[i], oi = own[i], m = oi === p ? 1 : 0; mine[i] = m;
        if (k) { en[i] = oi === op ? 1 : 0; ea[i] = arm[i]; } else { en[i] = meo[i]; ea[i] = mea[i]; }
        const isM = mount[i] === 1 && (k === 1 || mmo[i] === 1), fo = k === 0 && obst[i] === 1 && mmo[i] === 0 && mci[i] === 0;
        blk[i] = isM || fo ? 1 : 0;
        ck[i] = (k === 1 || mci[i] === 1) && cm[i] === 1 ? 1 : 0;
        nf[i] = oi === EMPTY && !obst[i] && arm[i] === 0 ? 1 : 0;
        if (m && (big < 0 || arm[i] > arm[big] || (arm[i] === arm[big] && i < big))) big = i;
      }
      if (incremental && recheckBig) {
        const owned = view.owned;
        for (let j = 0; j < view.ownedCount; j++) {
          const i = owned[j];
          if (big < 0 || arm[i] > arm[big] || (arm[i] === arm[big] && i < big)) big = i;
        }
      }
      seenGame = g; viewOwner = p; viewTurn = T; viewState = st;
      if (view && !view.enemyCount && st.phase === 'open' && T < o.openWait) return -1;
      // 城市的归属（自己眼里的）指纹：决定两张距离图要不要重算
      let hA = 0, hT = 0; const cities = g.cities;
      for (let k = 0; k < cities.length; k++) { const c = cities[k]; if (c < 0 || c >= n) continue;
        const bA = !blk[c] && !(ck[c] && !mine[c] && !en[c]) ? 1 : 0, bT = !blk[c] && !(ck[c] && !mine[c]) ? 1 : 0;
        hA = (Math.imul(hA, 31) + c * 2 + bA) | 0; hT = (Math.imul(hT, 31) + c * 2 + bT) | 0; }
      let eGen = -1; if (g.generals[op] >= 0 && vis[g.generals[op]]) eGen = g.generals[op]; else if (mem.eGen >= 0) eGen = mem.eGen;
      if (eGen >= 0 && vis[eGen] && own[eGen] !== op) eGen = -1;
      const keepHome = o.keepHome;
      const usable = (s) => s === myGen ? arm[s] - keepHome : arm[s];
      // ---- 1. 能吃对方王城就吃 ----
      if (eGen >= 0 && vis[eGen]) {
        let pick = -1, pd = -1;
        for (let d = 0; d < 4; d++) { const s = nb[4 * eGen + d]; if (s >= 0 && mine[s] && arm[s] - 1 > arm[eGen] && (pick < 0 || arm[s] > arm[pick])) { pick = s; } }
        if (pick >= 0) { for (let d = 0; d < 4; d++) if (nb[4 * pick + d] === eGen) pd = d; return encD(W, pick, pd, false); }
      }
      // ---- 2. 守家：从王城出发的距离图（城市归属没变就复用）----
      if (st.aKey !== hA || st.aN !== n) {
        for (let i = 0; i < n; i++) pm[i] = !blk[i] && !(ck[i] && !mine[i] && !en[i]) ? 1 : 0;
        bfs1(n, myGen, pm, st.dA || (st.dA = new Int16Array(NT)), 0); st.aKey = hA; st.aN = n;
      }
      const DA = st.dA;
      let threat = 0, threatCell = -1;
      if (o.defendOn) {
        const count = view ? view.enemyCount : n;
        for (let j = 0; j < count; j++) {
          const i = view ? view.enemyCells[j] : j, d = DA[i];
          if ((!view && (!vis[i] || own[i] !== op)) || d < 0 || d > o.defendRange || arm[i] <= 1) continue;
          const t = arm[i] - d;
          if (t > threat || (t === threat && i < threatCell)) { threat = t; threatCell = i; }
        }
        if (threatCell >= 0) {
          if (DA[threatCell] === 1 && arm[myGen] - 1 > arm[threatCell]) { for (let d = 0; d < 4; d++) if (nb[4 * myGen + d] === threatCell) return encD(W, myGen, d, false); }
          if (threat >= arm[myGen] - o.defendMargin) {
            if (o.interceptOn) {
              for (let i = 0; i < n; i++) pm[i] = mine[i] || i === threatCell || (!blk[i] && !(ck[i] && !mine[i] && !en[i]) && own[i] === EMPTY && arm[i] === 0) ? 1 : 0;
              bfs1(n, threatCell, pm, dC, 0);
              let s0 = -1, sb = -Infinity;
              for (let s = 0; s < n; s++) if (mine[s] && s !== myGen && dC[s] > 0 && arm[s] >= Math.max(o.interceptMin, 2) && arm[s] - dC[s] > arm[threatCell]) { const sc = arm[s] - dC[s] * 2; if (sc > sb) { sb = sc; s0 = s; } }
              if (s0 >= 0) { const d = stepDown(s0, dC, 1); if (d >= 0) return encD(W, s0, d, false); }
            }
            st.phase = 'defend'; st.phaseAt = T; st.root = myGen;
          }
        } else if (st.phase === 'defend' && T - st.phaseAt > o.defendHold) { st.phase = 'gather'; st.phaseAt = T; }
      }
      // 从 s 往 dist 下降的方向走一步；kind：1 偏向自己的格，2 偏向兵多，3 进攻（自己的格 +2，敌方兵多扣分）
      function stepDown(s, dist, kind) {
        let best = -1, bp = -Infinity; const ds = dist[s] - 1;
        for (let d = 0; d < 4; d++) { const v = nb[4 * s + d]; if (v < 0 || dist[v] < 0 || dist[v] !== ds) continue;
          const pv = kind === 1 ? mine[v] : kind === 2 ? arm[v] : (mine[v] ? 2 : 0) + (en[v] ? -ea[v] * 0.01 : 0);
          if (pv > bp) { bp = pv; best = d; } }
        return best;
      }
      // ---- 扩张一步 ----
      const cityIE = o.cityInExpand, eAW = o.expArmyW, eFW = o.expFreeW, eDW = o.expDistW;
      function expandMove(minArmy) {
        let bs = -1, bd = -1, score = -Infinity; const mA = Math.max(2, minArmy);
        const owned = view && view.owned, count = owned ? view.ownedCount : n;
        for (let j = 0; j < count; j++) { const s = owned ? owned[j] : j; if (!mine[s]) continue; const us = s === myGen ? arm[s] - keepHome : arm[s]; if (us < mA) continue;
          for (let d = 0; d < 4; d++) { const v = nb[4 * s + d]; if (v < 0) continue;
            if (cityIE && own[v] === EMPTY && cm[v] && vis[v]) { if (us - 1 > arm[v] + o.cityMargin) { const sc = 100 + arm[s]; if (sc > score) { score = sc; bs = s; bd = d; } } continue; }
            if (!nf[v]) continue;
            let free = 0; const b = 4 * v; for (let e = 0; e < 4; e++) { const w = nb[b + e]; if (w >= 0 && nf[w]) free++; }
            const sc = us * eAW + free * eFW + (DA[v] >= 0 ? DA[v] * eDW : 0) + rng() * 0.05; if (sc > score) { score = sc; bs = s; bd = d; } }
        }
        if (bs >= 0) return encD(W, bs, bd, false);
        if (!view || expandGame !== g || expandOwner !== p || expandKey !== view.ownVersion || expandFree !== view.freeVersion) {
          let ns = 0;
          for (let i = 0; i < n; i++) {
            if (nf[i]) srcs[ns++] = i;
            pm[i] = mine[i] || nf[i] ? 1 : 0;
          }
          bfs(n, srcs, ns, pm, expandDist, 0);
          if (view) {
            expandGame = g; expandOwner = p; expandKey = view.ownVersion; expandFree = view.freeVersion;
          }
        }
        let s0 = -1;
        for (let s = 0; s < n; s++) if (mine[s] && usable(s) >= 2 && expandDist[s] > 0 && (s0 < 0 || arm[s] > arm[s0])) s0 = s;
        if (s0 < 0) return -1;
        const d = stepDown(s0, expandDist, 1);
        return d >= 0 ? encD(W, s0, d, false) : -1;
      }
      function gatherMove(rootCell) {
        if (!view || gatherGame !== g || gatherOwner !== p || gatherKey !== view.ownVersion || gatherRoot !== rootCell) {
          bfs1(n, rootCell, mine, gatherDist, 0);
          if (view) {
            gatherGame = g; gatherOwner = p; gatherKey = view.ownVersion; gatherRoot = rootCell;
          }
        }
        let bs = -1, score = -Infinity; const gw = o.gatherDistW;
        for (let s = 0; s < n; s++) if (mine[s] && s !== rootCell && usable(s) >= 2 && gatherDist[s] > 0) { const sc = (arm[s] - 1) + gatherDist[s] * gw; if (sc > score) { score = sc; bs = s; } }
        if (bs < 0) return -1;
        const d = stepDown(bs, gatherDist, 2);
        return d >= 0 ? encD(W, bs, d, false) : -1;
      }
      function idle(rootCell) { let a = idleG ? gatherMove(rootCell) : expandMove(2); if (a >= 0) return a; a = idleG ? expandMove(2) : gatherMove(rootCell); return a >= 0 ? a : -1; }
      function attackMove(stack, target) {
        // 从目标出发的距离图（目标没换、城市归属没变就复用）
        if (st.tTgt !== target || st.tKey !== hT || st.tN !== n) {
          for (let i = 0; i < n; i++) pm[i] = !blk[i] && !(ck[i] && !mine[i]) ? 1 : 0;
          bfs1(n, target, pm, dT, 0); st.tTgt = target; st.tKey = hT; st.tN = n;
        }
        let dist = dT;
        if (dT[stack] < 0) {
          const as = arm[stack];
          for (let i = 0; i < n; i++) pm[i] = (!blk[i] && !(ck[i] && !mine[i])) || (ck[i] && vis[i] && !mine[i] && arm[i] + 2 < as) ? 1 : 0;
          pm[stack] = 1;
          bfs1(n, target, pm, dB, 0); if (dB[stack] < 0) return -1; dist = dB;
        }
        const d = stepDown(stack, dist, 3); if (d < 0) return -1;
        const half = (stack === myGen && threatCell >= 0 && o.halfAtHome) || (stack === myGen && keepHome > 0 && arm[stack] - keepHome < arm[stack] / 2);
        return encD(W, stack, d, half);
      }
      // ---- 3. 阶段 ----
      if (st.phase === 'open') { if (T < o.openWait) return -1; st.phase = 'expand'; st.phaseAt = T; }
      if (st.phase === 'expand') {
        if (T >= o.expandUntil) { st.phase = 'gather'; st.phaseAt = T; st.root = big >= 0 ? big : myGen; }
        else { const a = expandMove(2); if (a >= 0) return a; return gatherMove(myGen); }
      }
      if (st.phase === 'defend') { const a = gatherMove(myGen); if (a >= 0) return a; }
      if (o.cycleOn && st.phase === 'gather' && threatCell < 0 && (T % o.cycleEvery) < o.cycleLen) { const a = expandMove(2); if (a >= 0) return a; }
      if (!st.bad || st.bad.length < n) st.bad = new Int32Array(n);
      const bad = st.bad;
      let target = -1, targetArmy = 0;
      if (eGen >= 0 && bad[eGen] <= T) { target = eGen; targetArmy = vis[eGen] ? arm[eGen] : Math.max(mea[eGen], 10 + (T >> 2)); }
      else {
        const t0 = st.target;
        const keep = t0 >= 0 && bad[t0] <= T && !mine[t0] && (st.tKind === 'enemy' ? en[t0] === 1 : !vis[t0]);
        if (keep) target = t0;
        else {
          let bestE = -1;
          if (o.chaseBig) { for (let i = 0; i < n; i++) if (en[i] && bad[i] <= T && (bestE < 0 || ea[i] > ea[bestE])) bestE = i; }
          else { for (let i = 0; i < n; i++) if (en[i] && bad[i] <= T && DA[i] >= 0 && (bestE < 0 || DA[i] > DA[bestE])) bestE = i; }
          if (bestE >= 0) { target = bestE; st.tKind = 'enemy'; }
          else { let far = -1; for (let i = 0; i < n; i++) if (DA[i] > 0 && !vis[i] && !obst[i] && bad[i] <= T && (far < 0 || DA[i] > DA[far])) far = i; target = far; st.tKind = 'explore'; }
          st.target = target;
        }
        targetArmy = target >= 0 && st.tKind === 'enemy' ? ea[target] : 0;
      }
      const ban = (t, dur) => { if (t >= 0) bad[t] = T + dur; if (t === st.cityT) st.cityT = -1; if (t === st.target) st.target = -1; };
      if (st.phase === 'gather') {
        const rootCell = st.root >= 0 && own[st.root] === p ? st.root : myGen;
        const need = Math.max(o.attackMin, targetArmy + o.attackPlus);
        const ready = arm[rootCell] >= need || (T - st.phaseAt >= o.gatherTicks && arm[rootCell] >= o.attackMin);
        if (!ready) return idle(rootCell);
        st.phase = 'attack'; st.phaseAt = T; st.lastStack = rootCell;
      }
      if (st.phase === 'attack') {
        let stack = st.lastStack >= 0 && own[st.lastStack] === p && usable(st.lastStack) > 1 ? st.lastStack : big;
        if (stack < 0 || usable(stack) <= 2) { st.phase = 'gather'; st.phaseAt = T; st.root = myGen; const a = gatherMove(myGen); return a >= 0 ? a : expandMove(2); }
        let tgt = target;
        if (st.cityT >= 0 && !(bad[st.cityT] <= T && vis[st.cityT] && own[st.cityT] === EMPTY && arm[stack] > arm[st.cityT] + 1)) st.cityT = -1;
        if (st.cityT < 0 && threatCell < 0 && o.cityRange > 0) {
          let cBest = -1, candidateCount = 0;
          const as = arm[stack], row = (stack / W) | 0, col = stack - row * W;
          for (let k = 0; k < cities.length; k++) {
            const i = cities[k];
            if (!vis[i] || !ck[i] || own[i] !== EMPTY || bad[i] > T) continue;
            const r = (i / W) | 0;
            const lowerBound = Math.abs(r - row) + Math.abs(i - r * W - col);
            if (lowerBound <= o.cityRange && as - lowerBound > arm[i] + o.cityMargin) srcs[candidateCount++] = i;
          }
          if (candidateCount) {
            for (let i = 0; i < n; i++) pm[i] = !blk[i] && (!ck[i] || own[i] === EMPTY || mine[i]) ? 1 : 0;
            bfs1(n, stack, pm, dB, o.cityRange);
            for (let k = 0; k < candidateCount; k++) {
              const i = srcs[k], d = dB[i];
              if (d > 0 && d <= o.cityRange && as - d > arm[i] + o.cityMargin &&
                  (cBest < 0 || d < dB[cBest] || (d === dB[cBest] && i < cBest))) cBest = i;
            }
          }
          st.cityT = cBest;
        }
        if (st.cityT >= 0) tgt = st.cityT;
        if (tgt < 0) { st.phase = 'gather'; st.phaseAt = T; st.root = myGen; return expandMove(2); }
        const a = attackMove(stack, tgt);
        if (a >= 0) {
          const t2 = (a / 8) | 0, dir = (a & 7) >> 1, e = (((t2 / P) | 0) + GIO.DR[dir]) * W + (t2 % P) + GIO.DC[dir];
          if (e === st.prevStack) { if (++st.osc >= 3) { ban(tgt, 120); st.osc = 0; } } else st.osc = 0;
          st.prevStack = stack; st.lastStack = e; return a;
        }
        ban(tgt, 60); st.phase = 'gather'; st.phaseAt = T; st.root = myGen; return expandMove(2);
      }
      return expandMove(2);
    }
  };
}

const FBOT = { create };
if (typeof module !== 'undefined' && module.exports) module.exports = FBOT; else root.FBOT = FBOT;
})(typeof self !== 'undefined' ? self : this);
