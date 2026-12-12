/* sbot4.js — gen4 v4.1.0 的 bot，原样保留（gen5 用它当对照组和对手）。
 * 保留链式集结、王城推断和原版算账守家。新的可进化开关加入短程进攻
 * 前瞻、迷雾主力位置推断、城市回本评估和按先后手计算回援时限。
 * 接口：SBOT.create(genome) → { newState, act }。 */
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
  let treeGame = null, treePlayer = -1, treeOwner = -1;
  let treeRoot = -1, treeT = -1, treeLen = 0;
  function tree(g, p, root, arm, T, view) {
    const sameRoot = treeGame === g && treePlayer === p && treeRoot === root;
    if (sameRoot && treeT === T) return;
    if (!sameRoot || !view || treeOwner !== view.ownVersion) {
      treeLen = bfs1(g.n, root, mine, dG, 0);
      for (let k = 0; k < treeLen; k++) ord[k] = q[k];
    }
    treeGame = g; treePlayer = p; treeRoot = root; treeT = T;
    treeOwner = view ? view.ownVersion : -1;
    pv[root] = 0; par[root] = -1;
    for (let k = 1; k < treeLen; k++) { const s = ord[k], ds = dG[s] - 1; let bp = -1, best = -1;
      for (let d = 0; d < 4; d++) { const v = nb[4 * s + d]; if (v >= 0 && dG[v] === ds && arm[v] > bp) { bp = arm[v]; best = v; } }
      par[s] = best; pv[s] = (arm[s] > 1 ? arm[s] - 1 : 0) + (best >= 0 ? pv[best] : 0); }
  }
  const inferDist = new Int16Array(NT), inferCells = new Int16Array(NT);
  let inferRevision = 0, lastInferRevision = -1, inferSources = 0;
  let inferHome = null, inferHomeKey = 0, inferCellCount = 0;

  const searchPath = new Int16Array(5);
  const beliefCells = new Int16Array(4);
  const beliefProbability = new Float64Array(4);
  let beliefCount = 0, hiddenArmy = 0;

  // Track a visible mobile stack. When it vanishes, rank adjacent fog cells
  // using fresh captures and its last heading. Probabilities decay into fog.
  function updateBelief(st, g, vis, enemyGeneral) {
    const T = g.turn;
    let observed = -1, observedArmy = o.beliefMin - 1, fresh = -1;
    for (let i = 0; i < g.n; i++) {
      if (!vis[i]) continue;
      if (!en[i] || i === enemyGeneral) { st.enemySeen[i] = 0; continue; }
      if (ea[i] > observedArmy) { observed = i; observedArmy = ea[i]; }
      if (!st.enemySeen[i] && st.contact >= 0) {
        for (let d = 0; d < 4; d++) if (nb[4 * st.contact + d] === i) fresh = i;
      }
      st.enemySeen[i] = 1;
    }
    // Favor an adjacent newly acquired tile over an unrelated garrison.
    if (fresh >= 0 && ea[fresh] >= Math.max(o.beliefMin, st.contactArmy - 4) && ea[fresh] >= observedArmy * 0.75) {
      observed = fresh; observedArmy = ea[fresh];
    }
    if (observed >= 0 && (st.contact < 0 || observed === st.contact ||
        observedArmy >= st.contactArmy - 4 || T - st.contactTurn > o.beliefTicks)) {
      if (observed !== st.contact) {
        st.heading = -1;
        if (st.contact >= 0) for (let d = 0; d < 4; d++) if (nb[4 * st.contact + d] === observed) st.heading = d;
      }
      st.contact = observed; st.contactArmy = observedArmy; st.contactTurn = T;
    }
    beliefCount = 0;
    const age = T - st.contactTurn;
    if (st.contact < 0 || age < 1 || age > o.beliefTicks) return;
    // An observed depletion or lost sight can explain disappearance.
    if (vis[st.contact] && (!en[st.contact] || ea[st.contact] > Math.max(3, st.contactArmy * 0.5))) return;
    let total = 0;
    for (let d = 0; d < 4; d++) {
      let v = nb[4 * st.contact + d];
      if (v < 0 || vis[v] || blk[v]) continue;
      for (let step = 1; step < age; step++) {
        const next = nb[4 * v + d];
        if (next < 0 || vis[next] || blk[next]) break;
        v = next;
      }
      const likelihood = (d === st.heading ? 2 : 1) * (en[v] ? 1.2 : 1);
      beliefCells[beliefCount] = v;
      beliefProbability[beliefCount++] = likelihood;
      total += likelihood;
    }
    if (!beliefCount) return;
    const confidence = 0.8 ** age;
    hiddenArmy = Math.max(0, st.contactArmy - age);
    for (let k = 0; k < beliefCount; k++) beliefProbability[k] *= confidence / total;
  }

  function fogRisk(cell) {
    let result = 0;
    for (let k = 0; k < beliefCount; k++) if (beliefCells[k] === cell) result += beliefProbability[k];
    return result * hiddenArmy * o.beliefWeight;
  }

  function fogThreat(cell) {
    if (!beliefCount) return 0;
    let risk = fogRisk(cell);
    for (let d = 0; d < 4; d++) {
      const next = nb[4 * cell + d];
      if (next >= 0) risk += fogRisk(next);
    }
    return risk;
  }

  // Short single-stack search. The distance field prunes paths with excessive
  // detours, and exact visible combat rules prune losing attacks.
  function tacticalStep(g, vis, stack, target, dist, fallback, firstArmy) {
    const from = dist[stack];
    let nearby = false;
    for (let d = 0; d < 4 && !nearby; d++) {
      const v = nb[4 * stack + d];
      if (v < 0 || blk[v]) continue;
      if ((en[v] && (vis[v] || ea[v] > 1)) || fogThreat(v) > 0) nearby = true;
      for (let k = 0; k < 4 && !nearby; k++) {
        const u = nb[4 * v + k];
        if (u >= 0 && en[u] && vis[u] && ea[u] > 2) nearby = true;
      }
    }
    if (!nearby) return fallback;
    const next = nb[4 * stack + fallback];
    const directArmy = firstArmy - 1 + (mine[next] ? g.army[next] : vis[next] ? -g.army[next] : 0);
    let directRisk = fogThreat(next);
    for (let k = 0; k < 4; k++) {
      const u = nb[4 * next + k];
      if (u >= 0 && en[u] && vis[u]) directRisk = Math.max(directRisk, ea[u] - 1);
    }
    if (directArmy > 0 && directRisk + 1 < directArmy) return fallback;
    searchPath[0] = stack;
    const risk = o.tacticalRisk;
    let best = -Infinity, chosen = -1;
    visit(stack, firstArmy, 0, 0, -1);
    return chosen;

    function visit(cell, soldiers, depth, exposure, first) {
      for (let d = 0; d < 4; d++) {
        const v = nb[4 * cell + d], step = depth + 1;
        if (v < 0 || blk[v] || dist[v] < 0 || dist[v] + step > from + o.tacticalDetour) continue;
        if (ck[v] && !mine[v] && v !== target && !vis[v]) continue;
        let repeated = false;
        for (let k = 0; k <= depth; k++) if (searchPath[k] === v) { repeated = true; break; }
        if (repeated) continue;
        const garrison = vis[v] ? g.army[v] : en[v] ? Math.min(3, ea[v]) : 0;
        const left = soldiers - 1 + (mine[v] ? garrison : -garrison);
        if (left < 1) continue;
        let counter = fogThreat(v);
        for (let k = 0; k < 4; k++) {
          const u = nb[4 * v + k];
          if (u >= 0 && u !== cell && en[u] && vis[u]) counter = Math.max(counter, ea[u] - 1);
        }
        const danger = Math.max(exposure, Math.max(0, counter - left + 1));
        const lead = first < 0 ? d : first;
        const progress = from - dist[v];
        const value = 3.25 * progress + 0.22 * Math.min(left - firstArmy, 12)
          - risk * danger - 0.45 * step + (v === target ? 3 : 0)
          + (lead === fallback ? 0.05 : 0);
        if (value > best) { best = value; chosen = lead; }
        if (v !== target && step < o.tacticalDepth && left > 1 &&
            (danger < soldiers || depth === 0)) {
          searchPath[step] = v;
          visit(v, left, step, danger, lead);
        }
      }
    }
  }

  function cityValue(distance, defendingArmy, turn, city) {
    // One soldier every two ticks. Transit and the opportunity cost of
    // diverting the stack count toward the wait for net income.
    const adjacentRisk = fogThreat(city);
    const payback = distance + 2 * (defendingArmy + distance * o.cityPace + adjacentRisk);
    return payback <= Math.min(o.cityPayback, 600 - turn) ? payback : Infinity;
  }

  return {
    isBot: true, genome: o,
    newState() { return { phase: 'open', phaseAt: 0, root: -1, target: -1, tKind: '', tAt: 0, cityT: -1, lastStack: -1, prevStack: -1, osc: 0, bad: null, aKey: -1, tKey: -1, tTgt: -2, chain: -1, chainRoot: -1, seen: null, enemySeen: null, contact: -1, contactArmy: 0, contactTurn: -1, heading: -1 }; },
    act(st, g, p, mem, rng) {
      const W = g.W, n = g.n, own = g.owner, arm = g.army, T = g.turn, op = 1 - p, mount = g.mount, obst = g.obst, cm = g.cityMask;
      nb = adj(W, g.H);
      const vis = mem.vis || (GIO.computeVis(g, p, vis0), vis0);   // 对局循环已经算好视野就直接用
      const myGen = g.generals[p]; if (myGen < 0) return -1;
      const meo = mem.eOwn, mea = mem.eArmy, mmo = mem.mount, mci = mem.city;
      // ---- 每 tick 铺一遍：自己的格、眼里的敌方格/兵、障碍、已知城市 ----
      if (!st.seen || st.seen.length !== n) st.seen = new Uint8Array(n);
      const seen = st.seen;
      const view = mem.view;
      const incremental = view && seenGame === g && viewOwner === p && viewState === st && viewTurn + 1 === T && view.turn === T;
      const cells = incremental ? view.changed : null;
      const limit = incremental ? view.count : n;
      const recheckBig = !incremental || big < 0 || view.mark[big] === view.epoch;
      if (recheckBig) big = -1;
      for (let j = 0; j < limit; j++) {
        const i = cells ? cells[j] : j;
        const k = vis[i], oi = own[i], m = oi === p ? 1 : 0; mine[i] = m; if (k) seen[i] = 1;
        const enemy = k ? (oi === op ? 1 : 0) : meo[i];
        ea[i] = k ? arm[i] : mea[i];
        const isM = mount[i] === 1 && (k === 1 || mmo[i] === 1), fo = k === 0 && obst[i] === 1 && mmo[i] === 0 && mci[i] === 0;
        const blocked = isM || fo ? 1 : 0;
        if (en[i] !== enemy || blk[i] !== blocked) inferRevision++;
        en[i] = enemy; blk[i] = blocked;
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
      if (!incremental) {
        lastInferRevision = -1;
        inferHome = null;
      }
      seenGame = g; viewOwner = p; viewTurn = T; viewState = st;
      if (view && !view.enemyCount && st.phase === 'open' && T < o.openWait && !(o.smartDefend && o.memThreat) && !o.beliefOn) return -1;
      // 城市的归属（自己眼里的）指纹：决定两张距离图要不要重算
      let hA = 0, hT = 0; const cities = g.cities;
      for (let k = 0; k < cities.length; k++) { const c = cities[k]; if (c < 0 || c >= n) continue;
        const bA = !blk[c] && !(ck[c] && !mine[c] && !en[c]) ? 1 : 0, bT = !blk[c] && !(ck[c] && !mine[c]) ? 1 : 0;
        hA = (Math.imul(hA, 31) + c * 2 + bA) | 0; hT = (Math.imul(hT, 31) + c * 2 + bT) | 0; }
      let eGen = -1; if (g.generals[op] >= 0 && vis[g.generals[op]]) eGen = g.generals[op]; else if (mem.eGen >= 0) eGen = mem.eGen;
      if (eGen >= 0 && vis[eGen] && own[eGen] !== op) eGen = -1;
      beliefCount = 0;
      if (o.beliefOn) {
        if (!st.enemySeen) st.enemySeen = new Uint8Array(n);
        updateBelief(st, g, vis, eGen);
      }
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
      if (o.smartDefend && o.timedDefend && (!view || view.enemyCount)) {
        let urgency = 0, arrival = 0;
        const count = view ? view.enemyCount : n;
        for (let j = 0; j < count; j++) {
          const i = view ? view.enemyCells[j] : j, d = DA[i];
          if (d < 1 || d > o.defendRange + 2 || (!view && (!vis[i] || !en[i])) || i === eGen || arm[i] <= 2) continue;
          const needed = arm[i] - d + o.defBuffer - (arm[myGen] + ((d - 1) >> 1));
          const rate = needed / d;
          if (rate > urgency || (rate === urgency && i < threatCell)) {
            urgency = rate; arrival = d; threatCell = i; threat = needed;
          }
        }
        if (threatCell >= 0) {
          const enemy = threatCell;
          // The side moving first alternates each tick. Consider a same-tick
          // reinforcement only if our move will actually be applied first.
          const deadline = arrival - 1 + (((T + arrival - 1) & 1) === p ? 1 : 0);
          if (arrival === 1 && (T & 1) === p && arm[myGen] - 1 > arm[enemy]) {
            for (let d = 0; d < 4; d++) if (nb[4 * myGen + d] === enemy) return encD(W, myGen, d, false);
          }
          if (deadline > 0) {
            tree(g, p, myGen, arm, T, view);
            let reply = -1, best = -Infinity, wait = false;
            for (let k = 1; k < treeLen; k++) {
              const c = ord[k], d = dG[c];
              if (d > deadline || arm[c] < 2 || pv[c] < threat) continue;
              if (d + o.defSlack < deadline) wait = true;
              const value = pv[c] - d * 2 + (c === st.chain && st.chainRoot === myGen ? 1 : 0);
              if (value > best) { reply = c; best = value; }
            }
            if (reply >= 0 && !wait) {
              const next = par[reply];
              st.chain = next === myGen ? -1 : next; st.chainRoot = myGen;
              for (let d = 0; d < 4; d++) if (nb[4 * reply + d] === next) return encD(W, reply, d, false);
            }
            // Too little effective reinforcement: keep the counterattack
            // available instead of repeatedly resetting the defend phase.
          }
        }
      }
      if (o.smartDefend && !o.timedDefend && (!view || view.enemyCount || o.memThreat)) {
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
          tree(g, p, myGen, arm, T, view);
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
        if (o.chainGather) {
          tree(g, p, rootCell, arm, T, view);
          let c = st.chainRoot === rootCell && st.chain >= 0 && mine[st.chain] && arm[st.chain] > 1 && dG[st.chain] > 0 ? st.chain : -1;
          if (c < 0) { let sb = 0; const lam = o.gatherLam;
            for (let k = 1; k < treeLen; k++) { const s = ord[k]; if (arm[s] < 2 || (s === myGen && arm[s] - keepHome < 2)) continue; const sc = pv[s] - lam * dG[s]; if (sc > sb) { sb = sc; c = s; } } }
          if (c < 0) return -1;
          const nx = par[c]; if (nx < 0) return -1; st.chain = nx === rootCell ? -1 : nx; st.chainRoot = rootCell;
          for (let k = 0; k < 4; k++) if (nb[4 * c + k] === nx) return encD(W, c, k, c === myGen && keepHome > 0 && arm[c] - keepHome < arm[c] / 2);
          return -1;
        }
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
        const first = stepDown(stack, dist, 3);
        if (first < 0) return -1;
        const half = (stack === myGen && threatCell >= 0 && o.halfAtHome) || (stack === myGen && keepHome > 0 && arm[stack] - keepHome < arm[stack] / 2);
        const soldiers = half ? (arm[stack] >> 1) + 1 : arm[stack];
        let d = first;
        if (o.tacticalOn) d = tacticalStep(g, vis, stack, target, dist, first, soldiers);
        else if (o.beliefOn && fogThreat(nb[4 * stack + first]) > soldiers * 0.25) {
          let risk = fogThreat(nb[4 * stack + first]);
          for (let k = 0; k < 4; k++) {
            const v = nb[4 * stack + k];
            if (v < 0 || blk[v] || dist[v] !== dist[stack] - 1 || (vis[v] && !mine[v] && arm[v] >= soldiers - 1)) continue;
            const candidateRisk = fogThreat(v);
            if (candidateRisk < risk) { risk = candidateRisk; d = k; }
          }
        }
        return d < 0 ? -1 : encD(W, stack, d, half);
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
        if (inferHome !== DA || inferHomeKey !== hA) {
          inferHome = DA; inferHomeKey = hA; inferCellCount = 0;
          const gr = (myGen / W) | 0, gc = myGen - gr * W;
          for (let i = 0; i < n; i++) {
            if (seen[i] || obst[i] || DA[i] <= 0) continue;
            const r = (i / W) | 0, c = i - r * W;
            if (Math.abs(r - gr) + Math.abs(c - gc) >= o.minGenDist) inferCells[inferCellCount++] = i;
          }
        }
        if (lastInferRevision !== inferRevision) {
          let ns = 0;
          for (let i = 0; i < n; i++) if (en[i]) srcs[ns++] = i;
          if (ns) {
            for (let i = 0; i < n; i++) pm[i] = blk[i] ? 0 : 1;
            bfs(n, srcs, ns, pm, inferDist, 0);
          }
          inferSources = ns;
          lastInferRevision = inferRevision;
        }
        const ew = o.inferEW, mw = o.inferMW;
        let best = -1, bs = -Infinity;
        for (let k = 0; k < inferCellCount; k++) {
          const i = inferCells[k];
          if (seen[i] || bad[i] > T) continue;
          const d = inferDist[i];
          const sc = (inferSources ? (d >= 0 ? -ew * d : -ew * 60) : 0) + mw * DA[i];
          if (sc > bs) { bs = sc; best = i; }
        }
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
          let cBest = -1, candidateCount = 0, bestValue = Infinity;
          const as = arm[stack], row = (stack / W) | 0, col = stack - row * W;
          for (let k = 0; k < cities.length; k++) {
            const i = cities[k];
            if (!vis[i] || !ck[i] || own[i] !== EMPTY || bad[i] > T) continue;
            const r = (i / W) | 0;
            const lowerBound = Math.abs(r - row) + Math.abs(i - r * W - col);
            if (lowerBound <= o.cityRange && as - lowerBound > arm[i] + o.cityMargin &&
                (!o.cityROI || Number.isFinite(cityValue(lowerBound, arm[i], T, i)))) srcs[candidateCount++] = i;
          }
          if (candidateCount) {
            for (let i = 0; i < n; i++) pm[i] = !blk[i] && (!ck[i] || own[i] === EMPTY || mine[i]) ? 1 : 0;
            bfs1(n, stack, pm, dB, o.cityRange);
            for (let k = 0; k < candidateCount; k++) {
              const i = srcs[k], d = dB[i];
              if (d <= 0 || d > o.cityRange || as - d <= arm[i] + o.cityMargin) continue;
              const value = o.cityROI ? cityValue(d, arm[i], T, i) : d;
              if (value < bestValue || (cBest >= 0 && value === bestValue && i < cBest)) {
                cBest = i; bestValue = value;
              }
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

const SBOT4 = { create };
if (typeof module !== 'undefined' && module.exports) module.exports = SBOT4; else root.SBOT4 = SBOT4;
})(typeof self !== 'undefined' ? self : this);
