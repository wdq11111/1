/* sbot.js — gen4 的 bot：在 fbot.js（gen3 快速版）的基础上加了三样更聪明的东西，都写成基因，进化可以开关和调：
 *   1. 链式集结：先算出“从哪一格出发、一路合兵到目标，能带回最多兵”，然后一口气走到底（以前每步重新挑一格，兵经常走散）
 *   2. 算账守家：对每支看得见的敌军，算它几步到我王城、到了还剩多少兵，再算我在这几步内最多能凑多少兵；
 *      快来不及时才开始回防（不早不晚），回防也用链式集结，只挑来得及赶回来的那条链
 *   3. 推测对方王城：没看到王城时，在“从没看见过、离我直线至少 15 格（数据里双方王城最近就是 15 格）”的格子里，
 *      挑离已知敌方地盘最近、离我最远的那格去打，不再只追看得见的敌兵
 * 下面是 fbot.js 原来的说明：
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
  // 通用 BFS：pass 是 0/1 数组，maxD > 0 时只搜到这么远
  function bfs(n, src, ns, pass, dist, maxD) {   // 返回搜到的格数，q[0..返回值) 是按距离从近到远的顺序
    dist.fill(-1, 0, n); let h = 0, t = 0;
    for (let k = 0; k < ns; k++) { const s = src[k]; if (s >= 0 && dist[s] < 0) { dist[s] = 0; q[t++] = s; } }
    while (h < t) {
      const u = q[h++], du = dist[u] + 1; if (maxD > 0 && du > maxD) continue;
      const b = 4 * u;
      for (let d = 0; d < 4; d++) { const v = nb[b + d]; if (v >= 0 && dist[v] < 0 && pass[v]) { dist[v] = du; q[t++] = v; } }
    }
    return t;
  }
  const one = new Int16Array(1);
  function bfs1(n, s, pass, dist, maxD) { one[0] = s; return bfs(n, one, 1, pass, dist, maxD); }
  // 集结树：从 root 出发只走自己的格，dG = 到 root 的步数；pv[s] = 从 s 一路合兵到 root（不含 root）能带过去的兵
  const dG = new Int16Array(NT), pv = new Int32Array(NT), ord = new Int16Array(NT), par = new Int16Array(NT);
  let treeRoot = -1, treeT = -1, treeLen = 0;
  function tree(n, root, mine, arm, T) {
    if (treeRoot === root && treeT === T) return;
    const t = bfs1(n, root, mine, dG, 0); for (let k = 0; k < t; k++) ord[k] = q[k]; treeLen = t; treeRoot = root; treeT = T;
    pv[root] = 0; par[root] = -1;
    for (let k = 1; k < t; k++) { const s = ord[k], ds = dG[s] - 1; let bp = -1, best = -1;
      for (let d = 0; d < 4; d++) { const v = nb[4 * s + d]; if (v >= 0 && dG[v] === ds && arm[v] > bp) { bp = arm[v]; best = v; } }
      par[s] = best; pv[s] = (arm[s] > 1 ? arm[s] - 1 : 0) + (best >= 0 ? pv[best] : 0); }
  }
  return {
    isBot: true, genome: o,
    newState() { return { phase: 'open', phaseAt: 0, root: -1, target: -1, tKind: '', tAt: 0, cityT: -1, lastStack: -1, prevStack: -1, osc: 0, bad: null, aKey: -1, tKey: -1, tTgt: -2, chain: -1, chainRoot: -1, seen: null }; },
    act(st, g, p, mem, rng) {
      const W = g.W, n = g.n, own = g.owner, arm = g.army, T = g.turn, op = 1 - p, mount = g.mount, obst = g.obst, cm = g.cityMask;
      nb = adj(W, g.H);
      const vis = mem.vis || (GIO.computeVis(g, p, vis0), vis0);   // 对局循环已经算好视野就直接用
      const myGen = g.generals[p]; if (myGen < 0) return -1;
      const meo = mem.eOwn, mea = mem.eArmy, mmo = mem.mount, mci = mem.city;
      // ---- 每 tick 铺一遍：自己的格、眼里的敌方格/兵、障碍、已知城市 ----
      let big = -1;
      if (!st.seen || st.seen.length !== n) st.seen = new Uint8Array(n);
      const seen = st.seen;
      for (let i = 0; i < n; i++) {
        const k = vis[i], oi = own[i], m = oi === p ? 1 : 0; mine[i] = m; if (k) seen[i] = 1;
        if (k) { en[i] = oi === op ? 1 : 0; ea[i] = arm[i]; } else { en[i] = meo[i]; ea[i] = mea[i]; }
        const isM = mount[i] === 1 && (k === 1 || mmo[i] === 1), fo = k === 0 && obst[i] === 1 && mmo[i] === 0 && mci[i] === 0;
        blk[i] = isM || fo ? 1 : 0;
        ck[i] = (k === 1 || mci[i] === 1) && cm[i] === 1 ? 1 : 0;
        if (m && (big < 0 || arm[i] > arm[big])) big = i;
      }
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
      // ---- 2a. 算账守家 ----
      if (o.smartDefend) {
        let worst = -1, wNeed = 0, wD = 0;
        for (let i = 0; i < n; i++) {
          let a; if (vis[i]) { if (own[i] !== op) continue; a = arm[i]; } else if (o.memThreat && meo[i]) a = mea[i]; else continue;
          if (a <= 2 || i === g.generals[op] || i === mem.eGen) continue; const d = DA[i]; if (d <= 0 || d > 2 * o.defendRange + 4) continue;   // 对方王城本身不算（通常不动）
          const need = (a - d) + o.defBuffer - (arm[myGen] + (d >> 1));
          if (need > 0 && (worst < 0 || need / d > wNeed / wD)) { worst = i; wNeed = need; wD = d; }
        }
        if (worst >= 0) {
          const d = wD;
          if (d === 1 && vis[worst] && arm[myGen] - 1 > arm[worst]) { for (let k = 0; k < 4; k++) if (nb[4 * myGen + k] === worst) return encD(W, myGen, k, false); }
          tree(n, myGen, mine, arm, T);
          // 再等一步还来得及吗？来不及（或已经很近）就现在开始回防
          let best = -1, bv = 0, bestLate = 0;
          for (let k = 1; k < treeLen; k++) { const c = ord[k]; if (dG[c] <= d - 1 && arm[c] > 1) { if (pv[c] > bv) { bv = pv[c]; best = c; } if (dG[c] <= d - 3 && pv[c] > bestLate) bestLate = pv[c]; } }
          if (d <= 3 || bestLate < wNeed) {
            threatCell = worst; threat = wNeed;
            if (o.interceptOn && vis[worst]) {
              for (let i = 0; i < n; i++) pm[i] = mine[i] || i === worst || (!blk[i] && !(ck[i] && !mine[i] && !en[i]) && own[i] === EMPTY && arm[i] === 0) ? 1 : 0;
              bfs1(n, worst, pm, dC, 0);
              let s0 = -1, sb = -Infinity;
              for (let s = 0; s < n; s++) if (mine[s] && s !== myGen && dC[s] > 0 && dC[s] < d && arm[s] >= Math.max(o.interceptMin, 2) && arm[s] - dC[s] > arm[worst]) { const sc = arm[s] - dC[s] * 2; if (sc > sb) { sb = sc; s0 = s; } }
              if (s0 >= 0) { const k = stepDown(s0, dC, 1); if (k >= 0) return encD(W, s0, k, false); }
            }
            st.phase = 'defend'; st.phaseAt = T; st.root = myGen;
            // 继续上一条回防链，否则挑来得及的最好那条
            let c = st.chainRoot === myGen && st.chain >= 0 && mine[st.chain] && arm[st.chain] > 1 && dG[st.chain] > 0 && dG[st.chain] <= d - 1 ? st.chain : best;
            if (c >= 0 && par[c] >= 0) { const nx = par[c]; st.chain = nx === myGen ? -1 : nx; st.chainRoot = myGen;
              for (let k = 0; k < 4; k++) if (nb[4 * c + k] === nx) return encD(W, c, k, false); }
          }
        }
      }
      if (o.defendOn && threatCell < 0) {
        for (let i = 0; i < n; i++) if (vis[i] && own[i] === op && DA[i] >= 0 && DA[i] <= o.defendRange && arm[i] > 1) { const t = arm[i] - DA[i]; if (t > threat) { threat = t; threatCell = i; } }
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
        }
      }
      if (threatCell < 0 && st.phase === 'defend' && T - st.phaseAt > o.defendHold) { st.phase = 'gather'; st.phaseAt = T; }
      // 从 s 往 dist 下降的方向走一步；kind：1 偏向自己的格，2 偏向兵多，3 进攻（自己的格 +2，敌方兵多扣分）
      function stepDown(s, dist, kind) {
        let best = -1, bp = -Infinity; const ds = dist[s] - 1;
        for (let d = 0; d < 4; d++) { const v = nb[4 * s + d]; if (v < 0 || dist[v] < 0 || dist[v] !== ds) continue;
          const pv = kind === 1 ? mine[v] : kind === 2 ? arm[v] : (mine[v] ? 2 : 0) + (en[v] ? -ea[v] * 0.01 : 0);
          if (pv > bp) { bp = pv; best = d; } }
        return best;
      }
      // ---- 扩张一步 ----
      for (let i = 0; i < n; i++) nf[i] = own[i] === EMPTY && !obst[i] && arm[i] === 0 ? 1 : 0;
      const cityIE = o.cityInExpand, eAW = o.expArmyW, eFW = o.expFreeW, eDW = o.expDistW;
      function expandMove(minArmy) {
        let bs = -1, bd = -1, score = -Infinity; const mA = Math.max(2, minArmy);
        for (let s = 0; s < n; s++) { if (!mine[s]) continue; const us = s === myGen ? arm[s] - keepHome : arm[s]; if (us < mA) continue;
          for (let d = 0; d < 4; d++) { const v = nb[4 * s + d]; if (v < 0) continue;
            if (cityIE && own[v] === EMPTY && cm[v] && vis[v]) { if (us - 1 > arm[v] + o.cityMargin) { const sc = 100 + arm[s]; if (sc > score) { score = sc; bs = s; bd = d; } } continue; }
            if (!nf[v]) continue;
            let free = 0; const b = 4 * v; for (let e = 0; e < 4; e++) { const w = nb[b + e]; if (w >= 0 && nf[w]) free++; }
            const sc = us * eAW + free * eFW + (DA[v] >= 0 ? DA[v] * eDW : 0) + rng() * 0.05; if (sc > score) { score = sc; bs = s; bd = d; } }
        }
        if (bs >= 0) return encD(W, bs, bd, false);
        let ns = 0; for (let i = 0; i < n; i++) if (nf[i]) srcs[ns++] = i;
        if (!ns) return -1;
        for (let i = 0; i < n; i++) pm[i] = mine[i] || nf[i] ? 1 : 0;
        bfs(n, srcs, ns, pm, dB, 0);
        let s0 = -1; for (let s = 0; s < n; s++) if (mine[s] && usable(s) >= 2 && dB[s] > 0 && (s0 < 0 || arm[s] > arm[s0])) s0 = s;
        if (s0 < 0) return -1; const d = stepDown(s0, dB, 1); return d >= 0 ? encD(W, s0, d, false) : -1;
      }
      function gatherMove(rootCell) {
        if (o.chainGather) {
          tree(n, rootCell, mine, arm, T);
          let c = st.chainRoot === rootCell && st.chain >= 0 && mine[st.chain] && arm[st.chain] > 1 && dG[st.chain] > 0 ? st.chain : -1;
          if (c < 0) { let sb = 0; const lam = o.gatherLam;
            for (let k = 1; k < treeLen; k++) { const s = ord[k]; if (arm[s] < 2 || (s === myGen && arm[s] - keepHome < 2)) continue; const sc = pv[s] - lam * dG[s]; if (sc > sb) { sb = sc; c = s; } } }
          if (c < 0) return -1;
          const nx = par[c]; if (nx < 0) return -1; st.chain = nx === rootCell ? -1 : nx; st.chainRoot = rootCell;
          for (let k = 0; k < 4; k++) if (nb[4 * c + k] === nx) return encD(W, c, k, c === myGen && keepHome > 0 && arm[c] - keepHome < arm[c] / 2);
          return -1;
        }
        bfs1(n, rootCell, mine, dB, 0);
        let bs = -1, score = -Infinity; const gw = o.gatherDistW;
        for (let s = 0; s < n; s++) if (mine[s] && s !== rootCell && usable(s) >= 2 && dB[s] > 0) { const sc = (arm[s] - 1) + dB[s] * gw; if (sc > score) { score = sc; bs = s; } }
        if (bs < 0) return -1; const d = stepDown(bs, dB, 2); return d >= 0 ? encD(W, bs, d, false) : -1;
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
        const keep = t0 >= 0 && bad[t0] <= T && !mine[t0] && (st.tKind === 'enemy' ? en[t0] === 1 : st.tKind === 'infer' ? !seen[t0] : !vis[t0]);
        if (keep && !(st.tKind === 'infer' && T - st.tAt > 20)) target = t0;
        else if (o.inferGen && inferTarget() >= 0) { target = st.target; }
        else {
          let bestE = -1;
          if (o.chaseBig) { for (let i = 0; i < n; i++) if (en[i] && bad[i] <= T && (bestE < 0 || ea[i] > ea[bestE])) bestE = i; }
          else { for (let i = 0; i < n; i++) if (en[i] && bad[i] <= T && DA[i] >= 0 && (bestE < 0 || DA[i] > DA[bestE])) bestE = i; }
          if (bestE >= 0) { target = bestE; st.tKind = 'enemy'; }
          else { let far = -1; for (let i = 0; i < n; i++) if (DA[i] > 0 && !vis[i] && !obst[i] && bad[i] <= T && (far < 0 || DA[i] > DA[far])) far = i; target = far; st.tKind = 'explore'; }
          st.target = target;
        }
        targetArmy = target >= 0 && st.tKind === 'enemy' ? ea[target] : 0;
        if (st.tKind === 'infer') targetArmy = 0;
      }
      function inferTarget() {
        let ns = 0; for (let i = 0; i < n; i++) if (en[i]) srcs[ns++] = i;
        if (ns) { for (let i = 0; i < n; i++) pm[i] = blk[i] ? 0 : 1; bfs(n, srcs, ns, pm, dC, 0); }
        const gr = (myGen / W) | 0, gc = myGen - gr * W, md = o.minGenDist, ew = o.inferEW, mw = o.inferMW;
        let best = -1, bs = -Infinity;
        for (let i = 0; i < n; i++) { if (seen[i] || obst[i] || DA[i] <= 0 || bad[i] > T) continue;
          const r = (i / W) | 0, c = i - r * W; if (Math.abs(r - gr) + Math.abs(c - gc) < md) continue;
          const sc = (ns ? (dC[i] >= 0 ? -ew * dC[i] : -ew * 60) : 0) + mw * DA[i]; if (sc > bs) { bs = sc; best = i; } }
        if (best >= 0) { st.target = best; st.tKind = 'infer'; st.tAt = T; }
        return best;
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
          for (let i = 0; i < n; i++) pm[i] = !blk[i] && (!ck[i] || own[i] === EMPTY || mine[i]) ? 1 : 0;
          bfs1(n, stack, pm, dB, o.cityRange);
          let cBest = -1; const as = arm[stack];
          for (let k = 0; k < cities.length; k++) { const i = cities[k]; if (i < 0 || i >= n) continue;
            if (ck[i] && own[i] === EMPTY && vis[i] && bad[i] <= T && dB[i] > 0 && dB[i] <= o.cityRange && as - dB[i] > arm[i] + o.cityMargin && (cBest < 0 || dB[i] < dB[cBest] || (dB[i] === dB[cBest] && i < cBest))) cBest = i; }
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

const SBOT = { create };
if (typeof module !== 'undefined' && module.exports) module.exports = SBOT; else root.SBOT = SBOT;
})(typeof self !== 'undefined' ? self : this);
