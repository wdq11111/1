/* oldbot.js — 原来的规则 bot（从 gen2/bot.js 原样复制，只用来当“第 1 代”参照和对手）
 * 只用自己能看到的信息：当前视野（己方格及其 8 邻格）、记忆（见过的山/城、最后一次看到的敌方格子和兵力、见过的敌方王城）、
 * 以及迷雾里“障碍”的位置（generals.io 本来就把迷雾里的山和城显示成障碍）。不看对方的兵力、不看迷雾里的真实局面。
 * 接口：const bot = GBOT.create(opts); const st = bot.newState(); bot.act(st, g, p, mem, rng) → 动作编号（26×26 编号，和模型一样）或 -1
 * 调用前要先对 mem 做 GIO.updateMemF（对局循环里本来每个 tick 都会做）。 */
(function (root) {
'use strict';
const GIO = root.GIO || require('./sim.js');
const { P, NT } = GIO, DR = [-1, 1, 0, 0], DC = [0, 0, -1, 1];
const enc = (W, s, d, half) => { const r = (s / W) | 0, c = s - r * W; return (r * P + c) * 8 + d * 2 + (half ? 1 : 0); };

const DEFAULTS = {
  name: '规则 bot',
  openWait: 22,        // 开局先攒兵到第几个 tick 再出门（王城每 2 tick +1）
  expandUntil: 50,     // 这之前只管扩张（抢地）；自我对局调参得出（见 README）
  gatherTicks: 22,     // 每轮集结最多多少 tick
  attackMin: 24,       // 主力至少多少兵才出击；自我对局调参得出（12→24 明显更强，再大反而变差）
  cityRange: 6,        // 主力附近多少步内的中立城市值得打
  cityMargin: 4,       // 打城市要比城市兵力多出多少
  defendRange: 4,      // 敌方部队离我王城多少步以内算威胁
};

function create(opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const vis = new Uint8Array(NT), dA = new Int16Array(NT), dB = new Int16Array(NT), q = new Int16Array(NT);
  function bfs(g, srcs, pass, dist) {          // 无权 BFS；pass(i) 决定能不能走进格子 i
    const W = g.W, H = g.H; dist.fill(-1, 0, g.n); let h = 0, t = 0;
    for (const s of srcs) if (s >= 0 && dist[s] < 0) { dist[s] = 0; q[t++] = s; }
    while (h < t) {
      const u = q[h++], r = (u / W) | 0, c = u - r * W;
      for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue;
        const v = rr * W + cc; if (dist[v] < 0 && pass(v)) { dist[v] = dist[u] + 1; q[t++] = v; } }
    }
  }
  // 从 s 往 dist 下降的方向走一步（dist 是从目标出发的 BFS）；prefer(v) 越大越优先
  function stepDown(g, s, dist, prefer) {
    const W = g.W, H = g.H, r = (s / W) | 0, c = s - r * W; let best = -1, bd = -1, bp = -Infinity;
    for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue;
      const v = rr * W + cc; if (dist[v] < 0 || dist[v] !== dist[s] - 1) continue; const pv = prefer ? prefer(v) : 0; if (pv > bp) { bp = pv; best = d; bd = v; } }
    return best < 0 ? null : { d: best, v: bd };
  }
  return {
    isBot: true, name: o.name, opts: o,
    newState() { return { phase: 'open', phaseAt: 0, root: -1, target: -1, tKind: '', cityT: -1, lastStack: -1, prevStack: -1, osc: 0, bad: null }; },
    act(st, g, p, mem, rng) {
      const W = g.W, H = g.H, n = g.n, own = g.owner, arm = g.army, T = g.turn, op = 1 - p;
      GIO.computeVis(g, p, vis);
      const myGen = g.generals[p]; if (myGen < 0) return -1;
      // ---- 看得见/记得的信息 ----
      const isMine = (i) => own[i] === p;
      const known = (i) => vis[i] === 1;
      const enemyAt = (i) => known(i) ? own[i] === op : mem.eOwn[i] === 1;
      const enemyArmy = (i) => known(i) ? arm[i] : mem.eArmy[i];
      const isMount = (i) => g.mount[i] === 1 && (known(i) || mem.mount[i] === 1);      // 看见过的山
      const fogObst = (i) => !known(i) && g.obst[i] === 1 && !mem.mount[i] && !mem.city[i];   // 迷雾里的障碍（山或城，分不清，当成走不通）
      const isCityKnown = (i) => (known(i) || mem.city[i]) && g.cityMask[i];
      let eGen = -1; if (g.generals[op] >= 0 && known(g.generals[op])) eGen = g.generals[op]; else if (mem.eGen >= 0) eGen = mem.eGen;
      if (eGen >= 0 && known(eGen) && own[eGen] !== op) eGen = -1;      // 已经不是对方的了
      let myArmyTot = 0, myLand = 0, big = -1;
      for (let i = 0; i < n; i++) if (own[i] === p) { myArmyTot += arm[i]; myLand++; if (big < 0 || arm[i] > arm[big]) big = i; }
      const best = { a: -1, why: '' };
      const neigh = (s, f) => { const r = (s / W) | 0, c = s - r * W; for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr >= 0 && rr < H && cc >= 0 && cc < W) f(rr * W + cc, d); } };
      // ---- 1. 能吃对方王城就吃 ----
      if (eGen >= 0 && known(eGen)) {
        let pick = -1; neigh(eGen, (s) => { if (isMine(s) && arm[s] - 1 > arm[eGen] && (pick < 0 || arm[s] > arm[pick])) pick = s; });
        if (pick >= 0) { const r = (pick / W) | 0, c = pick - r * W, er = (eGen / W) | 0, ec = eGen - er * W; const d = er < r ? 0 : er > r ? 1 : ec < c ? 2 : 3; return enc(W, pick, d, false); }
      }
      // ---- 2. 防守：看得见的敌方部队靠近我王城 ----
      const passAll = (v) => !isMount(v) && !fogObst(v) && !(isCityKnown(v) && !isMine(v) && !enemyAt(v));
      bfs(g, [myGen], passAll, dA);
      let threat = 0, threatCell = -1;
      for (let i = 0; i < n; i++) if (known(i) && own[i] === op && dA[i] >= 0 && dA[i] <= o.defendRange && arm[i] > 1) { const t = arm[i] - dA[i]; if (t > threat) { threat = t; threatCell = i; } }
      if (threatCell >= 0) {
        if (dA[threatCell] === 1 && arm[myGen] - 1 > arm[threatCell]) { let dd = -1; neigh(myGen, (v, d) => { if (v === threatCell) dd = d; }); if (dd >= 0) return enc(W, myGen, dd, false); }
        if (threat >= arm[myGen] - 2) { st.phase = 'defend'; st.phaseAt = T; st.root = myGen; }
      } else if (st.phase === 'defend' && T - st.phaseAt > 6) { st.phase = 'gather'; st.phaseAt = T; }
      // ---- 工具：扩张一步（抢中立空地）----
      const neutralFree = (v) => own[v] === GIO.EMPTY && !g.obst[v] && arm[v] === 0;
      const expandMove = (minArmy) => {
        // 先找能直接吃下相邻中立空地的格子：兵多的优先，目标格周围空地多、离家远的优先
        let bs = -1, bd = -1, score = -Infinity;
        for (let s = 0; s < n; s++) if (own[s] === p && arm[s] >= Math.max(2, minArmy)) {
          neigh(s, (v, d) => { if (!neutralFree(v)) return; let free = 0; neigh(v, (w) => { if (neutralFree(w)) free++; });
            const sc = arm[s] * 1.0 + free * 0.6 + (dA[v] >= 0 ? dA[v] * 0.15 : 0) + rng() * 0.05; if (sc > score) { score = sc; bs = s; bd = d; } });
        }
        if (bs >= 0) return enc(W, bs, bd, false);
        // 没有相邻空地：最大的一堆往最近的空地走
        const srcs = []; for (let i = 0; i < n; i++) if (neutralFree(i)) srcs.push(i);
        if (!srcs.length) return -1;
        bfs(g, srcs, (v) => isMine(v) || neutralFree(v), dB);
        let s0 = -1; for (let s = 0; s < n; s++) if (own[s] === p && arm[s] >= 2 && dB[s] > 0 && (s0 < 0 || arm[s] > arm[s0])) s0 = s;
        if (s0 < 0) return -1; const stp = stepDown(g, s0, dB, (v) => (isMine(v) ? 1 : 0)); return stp ? enc(W, s0, stp.d, false) : -1;
      };
      // ---- 工具：往 root 集结一步（只走自己的地）----
      const gatherMove = (rootCell) => {
        bfs(g, [rootCell], isMine, dB);
        let bs = -1, score = -Infinity;
        for (let s = 0; s < n; s++) if (own[s] === p && s !== rootCell && arm[s] >= 2 && dB[s] > 0) { const sc = (arm[s] - 1) + dB[s] * 0.35; if (sc > score) { score = sc; bs = s; } }
        if (bs < 0) return -1; const stp = stepDown(g, bs, dB, (v) => arm[v]); return stp ? enc(W, bs, stp.d, false) : -1;
      };
      // ---- 工具：主力朝目标走一步 ----
      const attackMove = (stack, target, allowCity) => {
        const pass = (v) => v === target || v === stack || (!isMount(v) && !fogObst(v) && !(isCityKnown(v) && !isMine(v) && !(allowCity && v === target)));
        bfs(g, [target], pass, dB);
        if (dB[stack] < 0) {          // 只有穿过城市才过得去：打得下的城市（看得见、兵比主力少一截）也算能走
          const pass2 = (v) => pass(v) || (isCityKnown(v) && known(v) && !isMine(v) && arm[v] + 2 < arm[stack]);
          bfs(g, [target], pass2, dB); if (dB[stack] < 0) return -1;
        }
        const stp = stepDown(g, stack, dB, (v) => (isMine(v) ? 2 : 0) + (enemyAt(v) ? -enemyArmy(v) * 0.01 : 0)); if (!stp) return -1;
        const half = stack === myGen && threatCell >= 0;
        return enc(W, stack, stp.d, half);
      };
      // ---- 3. 阶段 ----
      if (st.phase === 'open') {
        if (T < o.openWait) return -1;
        st.phase = 'expand'; st.phaseAt = T;
      }
      if (st.phase === 'expand') {
        if (T >= o.expandUntil) { st.phase = 'gather'; st.phaseAt = T; st.root = big >= 0 ? big : myGen; }
        else { const a = expandMove(2); if (a >= 0) return a; const gm = gatherMove(myGen); return gm; }
      }
      if (st.phase === 'defend') { const a = gatherMove(myGen); if (a >= 0) return a; }
      // 选目标（定下来就一直打，直到打下来、看清了或者走不通，免得每步换目标来回走）：
      // 知道王城就打王城；否则打看得见/记得的敌方地盘（兵最多的那格附近通常就是王城）；再否则往没去过的远处探
      if (!st.bad || st.bad.length < n) st.bad = new Int32Array(n);
      const okT = (i) => i >= 0 && st.bad[i] <= T;
      let target = -1, targetArmy = 0;
      if (eGen >= 0 && okT(eGen)) { target = eGen; targetArmy = known(eGen) ? arm[eGen] : Math.max(mem.eArmy[eGen], 10 + (T >> 2)); }
      else {
        const keep = okT(st.target) && !isMine(st.target) && (st.tKind === 'enemy' ? enemyAt(st.target) : !known(st.target));
        if (keep) target = st.target;
        else {
          let bestE = -1; for (let i = 0; i < n; i++) if (enemyAt(i) && okT(i) && (bestE < 0 || enemyArmy(i) > enemyArmy(bestE))) bestE = i;
          if (bestE >= 0) { target = bestE; st.tKind = 'enemy'; }
          else { let far = -1; for (let i = 0; i < n; i++) if (dA[i] > 0 && !known(i) && !g.obst[i] && okT(i) && (far < 0 || dA[i] > dA[far])) far = i; target = far; st.tKind = 'explore'; }
          st.target = target;
        }
        targetArmy = target >= 0 && st.tKind === 'enemy' ? enemyArmy(target) : 0;
      }
      const ban = (t, dur) => { if (t >= 0) st.bad[t] = T + dur; if (t === st.cityT) st.cityT = -1; if (t === st.target) st.target = -1; };
      if (st.phase === 'gather') {
        const rootCell = st.root >= 0 && own[st.root] === p ? st.root : myGen;
        const need = Math.max(o.attackMin, targetArmy + 4);
        const ready = arm[rootCell] >= need || (T - st.phaseAt >= o.gatherTicks && arm[rootCell] >= o.attackMin);
        if (!ready) { const a = gatherMove(rootCell); if (a >= 0) return a; const e = expandMove(2); if (e >= 0) return e; return -1; }
        st.phase = 'attack'; st.phaseAt = T; st.lastStack = rootCell;
      }
      if (st.phase === 'attack') {
        let stack = st.lastStack >= 0 && own[st.lastStack] === p && arm[st.lastStack] > 1 ? st.lastStack : big;
        if (stack < 0 || arm[stack] <= 2) { st.phase = 'gather'; st.phaseAt = T; st.root = myGen; const a = gatherMove(myGen); return a >= 0 ? a : expandMove(2); }
        // 顺路的中立城市：够近、打得下、没有威胁时先拿下（城市每 2 tick +1 兵）。选定了就打到底
        let tgt = target, allowCity = false;
        if (st.cityT >= 0 && !(okT(st.cityT) && known(st.cityT) && own[st.cityT] === GIO.EMPTY && arm[stack] > arm[st.cityT] + 1)) st.cityT = -1;
        if (st.cityT < 0 && threatCell < 0 && o.cityRange > 0) {
          bfs(g, [stack], (v) => !isMount(v) && !fogObst(v) && (!isCityKnown(v) || own[v] === GIO.EMPTY || isMine(v)), dB);
          let cBest = -1; for (let i = 0; i < n; i++) if (isCityKnown(i) && own[i] === GIO.EMPTY && known(i) && okT(i) && dB[i] > 0 && dB[i] <= o.cityRange && arm[stack] - dB[i] > arm[i] + o.cityMargin && (cBest < 0 || dB[i] < dB[cBest])) cBest = i;
          st.cityT = cBest;
        }
        if (st.cityT >= 0) { tgt = st.cityT; allowCity = true; }
        if (tgt < 0) { st.phase = 'gather'; st.phaseAt = T; st.root = myGen; return expandMove(2); }
        const a = attackMove(stack, tgt, allowCity || tgt === eGen);
        if (a >= 0) {
          const dd = GIO.decodeAction(W, a);
          if (dd.e === st.prevStack) { if (++st.osc >= 3) { ban(tgt, 120); st.osc = 0; } } else st.osc = 0;      // 来回走 → 这个目标先放一放
          st.prevStack = stack; st.lastStack = dd.e; return a;
        }
        ban(tgt, 60); st.phase = 'gather'; st.phaseAt = T; st.root = myGen; return expandMove(2);
      }
      return expandMove(2);
    }
  };
}
// 随机合法走法（对局测试里的“随机走法”同款：不往已知的山上走）
function random() {
  const vis = new Uint8Array(NT), L = new Int32Array(NT * 8);
  return { isBot: true, name: '随机走法', newState() { return {}; },
    act(st, g, p, mem, rng) { const W = g.W, H = g.H; GIO.computeVis(g, p, vis); let n = 0;
      for (let s = 0; s < g.n; s++) if (g.owner[s] === p && g.army[s] > 1) { const r = (s / W) | 0, c = s - r * W;
        for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue; const j = rr * W + cc; if (g.mount[j] && (vis[j] || mem.mount[j])) continue; L[n++] = enc(W, s, d, false); L[n++] = enc(W, s, d, true); } }
      return n ? L[(rng() * n) | 0] : -1; } };
}
const GBOT = { create, random, DEFAULTS };
if (typeof module !== 'undefined' && module.exports) module.exports = GBOT; else root.GBOT = GBOT;
})(typeof self !== 'undefined' ? self : this);
