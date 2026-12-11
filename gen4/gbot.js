/* gbot.js — 会进化的规则 bot（gen3 骨架；gen4 在基因表末尾加了新基因，见 sbot.js）
 * 骨架来自原来的规则 bot（gen3/oldbot.js），但每个数字、开关和顺序都写进“基因”，由擂台去变异和挑选。
 * 默认基因 = 原来的规则 bot 的打法（第 1 代）。新增的基因默认关着或取原值，所以第 1 代和原 bot 打法一致。
 * 只用自己能看到的信息（视野 + 记忆 + 迷雾里的障碍位置），不看迷雾里的真实局面。
 * 接口：const b = GENE.create(genome); const st = b.newState(); b.act(st, g, p, mem, rng) → 动作编号（26×26 编号）或 -1 */
(function (root) {
'use strict';
const GIO = root.GIO || require('./sim.js');
const { P, NT } = GIO, DR = [-1, 1, 0, 0], DC = [0, 0, -1, 1];
const enc = (W, s, d, half) => { const r = (s / W) | 0, c = s - r * W; return (r * P + c) * 8 + d * 2 + (half ? 1 : 0); };

// 基因表：名字、默认值、范围、是否整数、中文说明。kind: num 数字 / bool 开关 / perm 顺序
const GENES = [
  { k: 'openWait',    v: 22,   lo: 0,   hi: 40,  int: 1, name: '开局攒兵到第几 tick' },
  { k: 'expandUntil', v: 50,   lo: 10,  hi: 200, int: 1, name: '只扩张到第几 tick' },
  { k: 'gatherTicks', v: 22,   lo: 4,   hi: 60,  int: 1, name: '每轮集结最多几 tick' },
  { k: 'attackMin',   v: 24,   lo: 6,   hi: 120, int: 1, name: '主力至少几兵才出击' },
  { k: 'attackPlus',  v: 4,    lo: 0,   hi: 30,  int: 1, name: '比目标多几兵才出击' },
  { k: 'cityRange',   v: 6,    lo: 0,   hi: 15,  int: 1, name: '几步内的城市值得打' },
  { k: 'cityMargin',  v: 4,    lo: 0,   hi: 20,  int: 1, name: '打城市要多出几兵' },
  { k: 'defendRange', v: 4,    lo: 1,   hi: 12,  int: 1, name: '敌人离家几步算威胁' },
  { k: 'defendMargin',v: 2,    lo: -10, hi: 20,  int: 1, name: '威胁多大就回家守' },
  { k: 'defendHold',  v: 6,    lo: 1,   hi: 40,  int: 1, name: '威胁消失后再守几 tick' },
  { k: 'keepHome',    v: 0,    lo: 0,   hi: 60,  int: 1, name: '王城至少留几兵不调走' },
  { k: 'expArmyW',    v: 1.0,  lo: 0,   hi: 3,   int: 0, name: '扩张：偏向兵多的格子' },
  { k: 'expFreeW',    v: 0.6,  lo: 0,   hi: 3,   int: 0, name: '扩张：偏向空地多的方向' },
  { k: 'expDistW',    v: 0.15, lo: -1,  hi: 1,   int: 0, name: '扩张：偏向离家远' },
  { k: 'gatherDistW', v: 0.35, lo: 0,   hi: 2,   int: 0, name: '集结：偏向远处的兵' },
  { k: 'cycleEvery',  v: 50,   lo: 10,  hi: 150, int: 1, name: '周期扩张：每几 tick 一次' },
  { k: 'cycleLen',    v: 8,    lo: 1,   hi: 40,  int: 1, name: '周期扩张：每次几 tick' },
  { k: 'interceptMin',v: 0,    lo: 0,   hi: 40,  int: 1, name: '拦截：至少几兵的部队去拦' },
  { kind: 'bool', k: 'defendOn',     v: true,  name: '守家' },
  { kind: 'bool', k: 'interceptOn',  v: false, name: '派兵拦截来犯部队' },
  { kind: 'bool', k: 'cycleOn',      v: false, name: '中后期周期性扩张' },
  { kind: 'bool', k: 'cityInExpand', v: false, name: '扩张期顺手打城' },
  { kind: 'bool', k: 'halfAtHome',   v: true,  name: '有威胁时王城只出一半兵' },
  { kind: 'bool', k: 'chaseBig',     v: true,  name: '没找到王城就追敌方最大的兵' },
  { kind: 'perm', k: 'idleOrder',    v: ['gather', 'expand'], name: '集结没好时先做什么' },
  // ---- gen4 新增（只有 sbot.js 用，gbot/fbot 忽略）----
  { kind: 'bool', k: 'chainGather',  v: true,  name: '链式集结（一路合兵到底）' },
  { k: 'gatherLam',   v: 0.5,  lo: 0,   hi: 4,   int: 0, name: '链式集结：每多走一步扣几分' },
  { kind: 'bool', k: 'smartDefend',  v: true,  name: '算账守家（算对方几步到、我能凑多少兵）' },
  { k: 'defBuffer',   v: 2,    lo: -10, hi: 20,  int: 1, name: '算账守家：多留几兵余量' },
  { kind: 'bool', k: 'memThreat',    v: false, name: '算账守家也算记忆里的敌兵' },
  { kind: 'bool', k: 'inferGen',     v: true,  name: '推测对方王城位置' },
  { k: 'inferEW',     v: 2.0,  lo: 0,   hi: 5,   int: 0, name: '推测王城：靠近敌方地盘的权重' },
  { k: 'inferMW',     v: 0.5,  lo: 0,   hi: 3,   int: 0, name: '推测王城：离我远的权重' },
  { k: 'minGenDist',  v: 15,   lo: 8,   hi: 20,  int: 1, name: '推测王城：至少离我几格（直线）' },
  // Missing switches in an existing genome keep its original policy.
  { kind: 'bool', k: 'tacticalOn', v: false, name: '进攻：有限前瞻与绕开主力' },
  { k: 'tacticalDepth', v: 3, lo: 2, hi: 4, int: 1, name: '进攻：前瞻步数' },
  { k: 'tacticalRisk', v: 0.85, lo: 0.25, hi: 2, int: 0, name: '进攻：敌军反击权重' },
  { k: 'tacticalDetour', v: 1, lo: 0, hi: 3, int: 1, name: '进攻：允许绕路几格' },
  { kind: 'bool', k: 'beliefOn', v: false, name: '迷雾：推断消失的敌军' },
  { k: 'beliefTicks', v: 3, lo: 1, hi: 5, int: 1, name: '迷雾：保留推断几 tick' },
  { k: 'beliefMin', v: 9, lo: 4, hi: 30, int: 1, name: '迷雾：跟踪主力的最低兵力' },
  { k: 'beliefWeight', v: 0.8, lo: 0.2, hi: 1.5, int: 0, name: '迷雾：推断的风险权重' },
  { kind: 'bool', k: 'cityROI', v: false, name: '城市：按回本速度选择' },
  { k: 'cityPayback', v: 125, lo: 35, hi: 260, int: 1, name: '城市：最多几 tick 回本' },
  { k: 'cityPace', v: 2, lo: 0, hi: 8, int: 0, name: '城市：绕路每步折算多少兵' },
  { kind: 'bool', k: 'timedDefend', v: false, name: '算账守家：按行动顺序与到达时间回援' },
  { k: 'defSlack', v: 1, lo: 0, hi: 4, int: 1, name: '算账守家：提前几 tick 出发' },
  // ---- gen5 新增（默认关；seed5 打开）----
  { kind: 'bool', k: 'guardOn', v: false, name: '远距离守家（更早发现来犯主力）' },
  { k: 'guardRange', v: 16, lo: 6, hi: 40, int: 1, name: '远距离守家：看多远的敌军' },
  { kind: 'bool', k: 'guardNoWait', v: false, name: '远距离守家：不拖到最后一刻' },
  { kind: 'bool', k: 'guardPartial', v: false, name: '远距离守家：兵不够也先往回调' },
  { kind: 'bool', k: 'leashOn', v: false, name: '拴绳：对方主力逼近时主力不远走' },
  { k: 'leashRange', v: 18, lo: 4, hi: 40, int: 1, name: '拴绳：看多远的敌军' },
  { k: 'leashMin', v: 8, lo: 3, hi: 40, int: 1, name: '拴绳：至少几兵算主力' },
  { k: 'leashSlack', v: 1, lo: -3, hi: 8, int: 1, name: '拴绳：回家留几 tick 余量' },
  { k: 'leashRace', v: 1, lo: 0, hi: 6, int: 1, name: '拴绳：抢攻王城要早到几 tick' },
  { k: 'leashEdge', v: 2, lo: -5, hi: 20, int: 1, name: '拴绳：迎击要多出几兵' },
  { kind: 'bool', k: 'inferPrior', v: false, name: '推测王城：用真实地图的距离分布' },
  { k: 'inferPW', v: 3, lo: 0, hi: 10, int: 0, name: '推测王城：距离分布的权重' },
  { kind: 'bool', k: 'inferModel', v: false, name: '推测王城：概率模型 + 按路程挑' },
  { k: 'inferNear', v: 0.16, lo: -1, hi: 1, int: 0, name: '推测王城：附近敌方格的权重' },
  { k: 'inferSpread', v: 0.26, lo: -1, hi: 1, int: 0, name: '推测王城：离最远敌方格的权重' },
  { kind: 'bool', k: 'inferSweep', v: true, name: '推测王城：按一路能看到多少挑' },
  { k: 'inferTravel', v: 0.5, lo: 0, hi: 3, int: 0, name: '推测王城：路程的折扣' },
  { k: 'inferKeep', v: 8, lo: 1, hi: 30, int: 1, name: '推测王城：几 tick 重新推测' },
  { kind: 'bool', k: 'probeOn', v: false, name: '探路：集结时用小股兵往推测王城方向伸' },
  { k: 'probeEvery', v: 3, lo: 1, hi: 10, int: 1, name: '探路：每几 tick 伸一格' },
  { k: 'probeMin', v: 2, lo: 2, hi: 10, int: 1, name: '探路：小股兵至少几兵' },
  { k: 'probeMax', v: 12, lo: 3, hi: 40, int: 1, name: '探路：小股兵最多几兵' },
  { kind: 'bool', k: 'fwdRoot', v: false, name: '前线集结：知道王城后在离它最近处合兵' },
  { k: 'fwdMin', v: 4, lo: 0, hi: 15, int: 1, name: '前线集结：至少比王城近几步' },
  { kind: 'bool', k: 'leashMem', v: false, name: '拴绳：跟踪钻进迷雾的敌军' },
  { k: 'ghostTTL', v: 12, lo: 2, hi: 40, int: 1, name: '拴绳：迷雾里的敌军记几 tick' },
  { k: 'ghostDecay', v: 0.5, lo: 0, hi: 2, int: 0, name: '拴绳：迷雾里的敌军每 tick 折几兵' },
  { k: 'leashAttr', v: 1, lo: 0, hi: 2, int: 0, name: '拴绳：来犯部队每走一步折几兵' },
  { kind: 'bool', k: 'leashLaunch', v: false, name: '拴绳：王城挡不住时主力不出门' },
  // ---- 战术线程新增（默认关；seed6 打开）----
  { k: 'mergeW', v: 0, lo: 0, hi: 0.5, int: 0, name: '进攻：路上偏向兵多的己方格（顺路合兵）' },
  { k: 'expDirW', v: 0, lo: 0, hi: 3, int: 0, name: '扩张：偏向对方王城可能所在的方向' },

];
const LABEL = { gather: '集结', expand: '扩张' };
function defaults() { const g = {}; for (const d of GENES) g[d.k] = Array.isArray(d.v) ? d.v.slice() : d.v; return g; }
function fill(genome) { const g = defaults(); if (genome) for (const d of GENES) if (genome[d.k] !== undefined) g[d.k] = Array.isArray(genome[d.k]) ? genome[d.k].slice() : genome[d.k]; return g; }
function show(d, v) { if (d.kind === 'bool') return v ? '开' : '关'; if (d.kind === 'perm') return v.map(x => LABEL[x] || x).join('→'); return d.int ? String(v) : (+v).toFixed(2); }
// 两个基因组差在哪：[{name, from, to}]
function diff(a, b) { const A = fill(a), B = fill(b), out = [];
  for (const d of GENES) { const x = A[d.k], y = B[d.k]; if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ name: d.name, from: show(d, x), to: show(d, y) }); }
  return out; }

function create(genome) {
  const o = fill(genome);
  const vis = new Uint8Array(NT), dA = new Int16Array(NT), dB = new Int16Array(NT), dC = new Int16Array(NT), q = new Int16Array(NT);
  function bfs(g, srcs, pass, dist) {
    const W = g.W, H = g.H; dist.fill(-1, 0, g.n); let h = 0, t = 0;
    for (const s of srcs) if (s >= 0 && dist[s] < 0) { dist[s] = 0; q[t++] = s; }
    while (h < t) {
      const u = q[h++], r = (u / W) | 0, c = u - r * W;
      for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue;
        const v = rr * W + cc; if (dist[v] < 0 && pass(v)) { dist[v] = dist[u] + 1; q[t++] = v; } }
    }
  }
  function stepDown(g, s, dist, prefer) {
    const W = g.W, H = g.H, r = (s / W) | 0, c = s - r * W; let best = -1, bd = -1, bp = -Infinity;
    for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue;
      const v = rr * W + cc; if (dist[v] < 0 || dist[v] !== dist[s] - 1) continue; const pv = prefer ? prefer(v) : 0; if (pv > bp) { bp = pv; best = d; bd = v; } }
    return best < 0 ? null : { d: best, v: bd };
  }
  return {
    isBot: true, genome: o,
    newState() { return { phase: 'open', phaseAt: 0, root: -1, target: -1, tKind: '', cityT: -1, lastStack: -1, prevStack: -1, osc: 0, bad: null }; },
    act(st, g, p, mem, rng) {
      const W = g.W, H = g.H, n = g.n, own = g.owner, arm = g.army, T = g.turn, op = 1 - p;
      GIO.computeVis(g, p, vis);
      const myGen = g.generals[p]; if (myGen < 0) return -1;
      const isMine = (i) => own[i] === p;
      const known = (i) => vis[i] === 1;
      const enemyAt = (i) => known(i) ? own[i] === op : mem.eOwn[i] === 1;
      const enemyArmy = (i) => known(i) ? arm[i] : mem.eArmy[i];
      const isMount = (i) => g.mount[i] === 1 && (known(i) || mem.mount[i] === 1);
      const fogObst = (i) => !known(i) && g.obst[i] === 1 && !mem.mount[i] && !mem.city[i];
      const isCityKnown = (i) => (known(i) || mem.city[i]) && g.cityMask[i];
      let eGen = -1; if (g.generals[op] >= 0 && known(g.generals[op])) eGen = g.generals[op]; else if (mem.eGen >= 0) eGen = mem.eGen;
      if (eGen >= 0 && known(eGen) && own[eGen] !== op) eGen = -1;
      let big = -1;
      for (let i = 0; i < n; i++) if (own[i] === p && (big < 0 || arm[i] > arm[big])) big = i;
      const neigh = (s, f) => { const r = (s / W) | 0, c = s - r * W; for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr >= 0 && rr < H && cc >= 0 && cc < W) f(rr * W + cc, d); } };
      const dirTo = (s, e) => { let dd = -1; neigh(s, (v, d) => { if (v === e) dd = d; }); return dd; };
      // 能拿走王城兵吗（keepHome：王城至少留这么多）
      const usable = (s) => s === myGen ? arm[s] - o.keepHome : arm[s];
      // ---- 1. 能吃对方王城就吃 ----
      if (eGen >= 0 && known(eGen)) {
        let pick = -1; neigh(eGen, (s) => { if (isMine(s) && arm[s] - 1 > arm[eGen] && (pick < 0 || arm[s] > arm[pick])) pick = s; });
        if (pick >= 0) return enc(W, pick, dirTo(pick, eGen), false);
      }
      // ---- 2. 守家 ----
      const passAll = (v) => !isMount(v) && !fogObst(v) && !(isCityKnown(v) && !isMine(v) && !enemyAt(v));
      bfs(g, [myGen], passAll, dA);
      let threat = 0, threatCell = -1;
      if (o.defendOn) {
        for (let i = 0; i < n; i++) if (known(i) && own[i] === op && dA[i] >= 0 && dA[i] <= o.defendRange && arm[i] > 1) { const t = arm[i] - dA[i]; if (t > threat) { threat = t; threatCell = i; } }
        if (threatCell >= 0) {
          if (dA[threatCell] === 1 && arm[myGen] - 1 > arm[threatCell]) { const dd = dirTo(myGen, threatCell); if (dd >= 0) return enc(W, myGen, dd, false); }
          if (threat >= arm[myGen] - o.defendMargin) {
            // 拦截：附近有比来犯部队大的己方部队，就直接迎上去打
            if (o.interceptOn) {
              bfs(g, [threatCell], (v) => isMine(v) || v === threatCell || (passAll(v) && own[v] === GIO.EMPTY && arm[v] === 0), dC);
              let s0 = -1, sb = -Infinity;
              for (let s = 0; s < n; s++) if (own[s] === p && s !== myGen && dC[s] > 0 && arm[s] >= Math.max(o.interceptMin, 2) && arm[s] - dC[s] > arm[threatCell]) { const sc = arm[s] - dC[s] * 2; if (sc > sb) { sb = sc; s0 = s; } }
              if (s0 >= 0) { const stp = stepDown(g, s0, dC, (v) => (isMine(v) ? 1 : 0)); if (stp) return enc(W, s0, stp.d, false); }
            }
            st.phase = 'defend'; st.phaseAt = T; st.root = myGen;
          }
        } else if (st.phase === 'defend' && T - st.phaseAt > o.defendHold) { st.phase = 'gather'; st.phaseAt = T; }
      }
      // ---- 工具：扩张一步 ----
      const neutralFree = (v) => own[v] === GIO.EMPTY && !g.obst[v] && arm[v] === 0;
      const cheapCity = (v) => o.cityInExpand && own[v] === GIO.EMPTY && g.cityMask[v] && known(v);
      const expandMove = (minArmy) => {
        let bs = -1, bd = -1, score = -Infinity;
        for (let s = 0; s < n; s++) if (own[s] === p && usable(s) >= Math.max(2, minArmy)) {
          neigh(s, (v, d) => {
            if (cheapCity(v) && usable(s) - 1 > arm[v] + o.cityMargin) { const sc = 100 + arm[s]; if (sc > score) { score = sc; bs = s; bd = d; } return; }
            if (!neutralFree(v)) return; let free = 0; neigh(v, (w) => { if (neutralFree(w)) free++; });
            const sc = usable(s) * o.expArmyW + free * o.expFreeW + (dA[v] >= 0 ? dA[v] * o.expDistW : 0) + rng() * 0.05; if (sc > score) { score = sc; bs = s; bd = d; } });
        }
        if (bs >= 0) return enc(W, bs, bd, false);
        const srcs = []; for (let i = 0; i < n; i++) if (neutralFree(i)) srcs.push(i);
        if (!srcs.length) return -1;
        bfs(g, srcs, (v) => isMine(v) || neutralFree(v), dB);
        let s0 = -1; for (let s = 0; s < n; s++) if (own[s] === p && usable(s) >= 2 && dB[s] > 0 && (s0 < 0 || arm[s] > arm[s0])) s0 = s;
        if (s0 < 0) return -1; const stp = stepDown(g, s0, dB, (v) => (isMine(v) ? 1 : 0)); return stp ? enc(W, s0, stp.d, false) : -1;
      };
      const gatherMove = (rootCell) => {
        bfs(g, [rootCell], isMine, dB);
        let bs = -1, score = -Infinity;
        for (let s = 0; s < n; s++) if (own[s] === p && s !== rootCell && usable(s) >= 2 && dB[s] > 0) { const sc = (arm[s] - 1) + dB[s] * o.gatherDistW; if (sc > score) { score = sc; bs = s; } }
        if (bs < 0) return -1; const stp = stepDown(g, bs, dB, (v) => arm[v]); return stp ? enc(W, bs, stp.d, false) : -1;
      };
      const idle = (rootCell) => { for (const k of o.idleOrder) { const a = k === 'gather' ? gatherMove(rootCell) : expandMove(2); if (a >= 0) return a; } return -1; };
      const attackMove = (stack, target, allowCity) => {
        const pass = (v) => v === target || v === stack || (!isMount(v) && !fogObst(v) && !(isCityKnown(v) && !isMine(v) && !(allowCity && v === target)));
        bfs(g, [target], pass, dB);
        if (dB[stack] < 0) {
          const pass2 = (v) => pass(v) || (isCityKnown(v) && known(v) && !isMine(v) && arm[v] + 2 < arm[stack]);
          bfs(g, [target], pass2, dB); if (dB[stack] < 0) return -1;
        }
        const stp = stepDown(g, stack, dB, (v) => (isMine(v) ? 2 : 0) + (enemyAt(v) ? -enemyArmy(v) * 0.01 : 0)); if (!stp) return -1;
        const half = (stack === myGen && threatCell >= 0 && o.halfAtHome) || (stack === myGen && o.keepHome > 0 && arm[stack] - o.keepHome < arm[stack] / 2);
        return enc(W, stack, stp.d, half);
      };
      // ---- 3. 阶段 ----
      if (st.phase === 'open') { if (T < o.openWait) return -1; st.phase = 'expand'; st.phaseAt = T; }
      if (st.phase === 'expand') {
        if (T >= o.expandUntil) { st.phase = 'gather'; st.phaseAt = T; st.root = big >= 0 ? big : myGen; }
        else { const a = expandMove(2); if (a >= 0) return a; return gatherMove(myGen); }
      }
      if (st.phase === 'defend') { const a = gatherMove(myGen); if (a >= 0) return a; }
      // 中后期周期性扩张（地盘每 50 tick 全体 +1）
      if (o.cycleOn && st.phase === 'gather' && threatCell < 0 && (T % o.cycleEvery) < o.cycleLen) { const a = expandMove(2); if (a >= 0) return a; }
      if (!st.bad || st.bad.length < n) st.bad = new Int32Array(n);
      const okT = (i) => i >= 0 && st.bad[i] <= T;
      let target = -1, targetArmy = 0;
      if (eGen >= 0 && okT(eGen)) { target = eGen; targetArmy = known(eGen) ? arm[eGen] : Math.max(mem.eArmy[eGen], 10 + (T >> 2)); }
      else {
        const keep = okT(st.target) && !isMine(st.target) && (st.tKind === 'enemy' ? enemyAt(st.target) : !known(st.target));
        if (keep) target = st.target;
        else {
          let bestE = -1;
          if (o.chaseBig) { for (let i = 0; i < n; i++) if (enemyAt(i) && okT(i) && (bestE < 0 || enemyArmy(i) > enemyArmy(bestE))) bestE = i; }
          else { for (let i = 0; i < n; i++) if (enemyAt(i) && okT(i) && dA[i] >= 0 && (bestE < 0 || dA[i] > dA[bestE])) bestE = i; }   // 追最远的敌方格（通常更靠近对方王城）
          if (bestE >= 0) { target = bestE; st.tKind = 'enemy'; }
          else { let far = -1; for (let i = 0; i < n; i++) if (dA[i] > 0 && !known(i) && !g.obst[i] && okT(i) && (far < 0 || dA[i] > dA[far])) far = i; target = far; st.tKind = 'explore'; }
          st.target = target;
        }
        targetArmy = target >= 0 && st.tKind === 'enemy' ? enemyArmy(target) : 0;
      }
      const ban = (t, dur) => { if (t >= 0) st.bad[t] = T + dur; if (t === st.cityT) st.cityT = -1; if (t === st.target) st.target = -1; };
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
          if (dd.e === st.prevStack) { if (++st.osc >= 3) { ban(tgt, 120); st.osc = 0; } } else st.osc = 0;
          st.prevStack = stack; st.lastStack = dd.e; return a;
        }
        ban(tgt, 60); st.phase = 'gather'; st.phaseAt = T; st.root = myGen; return expandMove(2);
      }
      return expandMove(2);
    }
  };
}

// ---- 变异：自适应步长（每个数字基因自带步长 s，先变步长再变值），外加“一次改几个基因”的 rate 也会进化 ----
function mutate(parent, rnd, scale) {
  const g = fill(parent.genome), sig = Object.assign({}, parent.sigma || {});
  let rate = parent.rate || 1.5;
  const gauss = () => { let u = 0, v = 0; while (!u) u = rnd(); v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  rate = Math.min(5, Math.max(0.5, rate * Math.exp(0.3 * gauss())));
  let k = 1; { const L = Math.exp(-(rate - 1)); let pp = rnd(); while (pp > L && k < 8) { k++; pp *= rnd(); } }   // 1 + 泊松
  const idx = GENES.map((_, i) => i); for (let i = idx.length - 1; i > 0; i--) { const j = (rnd() * (i + 1)) | 0; [idx[i], idx[j]] = [idx[j], idx[i]]; }
  for (const i of idx.slice(0, k)) {
    const d = GENES[i];
    if (d.kind === 'bool') g[d.k] = !g[d.k];
    else if (d.kind === 'perm') { const a = g[d.k]; const x = (rnd() * a.length) | 0, y = (x + 1) % a.length; [a[x], a[y]] = [a[y], a[x]]; }
    else {
      let s = sig[d.k] || 0.15; s = Math.min(0.5, Math.max(0.02, s * Math.exp(0.3 * gauss()))); sig[d.k] = s;
      let v = g[d.k] + gauss() * s * (scale || 1) * (d.hi - d.lo);
      v = Math.min(d.hi, Math.max(d.lo, v)); if (d.int) v = Math.round(v); else v = Math.round(v * 100) / 100;
      if (v === g[d.k] && d.int) v = Math.min(d.hi, Math.max(d.lo, v + (rnd() < 0.5 ? -1 : 1)));
      g[d.k] = v;
    }
  }
  return { genome: g, sigma: sig, rate };
}
// 交叉：每个基因随机从两边挑
function cross(a, b, rnd) { const A = fill(a.genome), B = fill(b.genome), g = {}; for (const d of GENES) g[d.k] = (rnd() < 0.5 ? A : B)[d.k]; return { genome: g, sigma: Object.assign({}, a.sigma), rate: a.rate }; }

// 你在 iPad 上跑出来的 gen3 第 59 代冠军（1155 代，天梯 +2525，对原 bot 66.5%）：gen4 的对照组
const C59 = {"openWait": 26, "expandUntil": 49, "gatherTicks": 22, "attackMin": 24, "attackPlus": 21, "cityRange": 7, "cityMargin": 5, "defendRange": 5, "defendMargin": 2, "defendHold": 7, "keepHome": 2, "expArmyW": 0.61, "expFreeW": 0.51, "expDistW": 0.15, "gatherDistW": 0.07, "cycleEvery": 50, "cycleLen": 6, "interceptMin": 1, "defendOn": false, "interceptOn": true, "cycleOn": false, "cityInExpand": false, "halfAtHome": true, "chaseBig": false, "idleOrder": ["gather", "expand"]};
// Fresh saves use the tested preset. Old saves fill missing genes from the
// table above, keeping the original behavior until those switches evolve.
function seed4() {
  return Object.assign(fill(C59), {
    attackMin: 20, attackPlus: 8,
    smartDefend: true, timedDefend: true, defSlack: 0,
    cityROI: true,
  });
}
// gen5 新存档：在 seed4 上打开概率版王城推测（本地 800 局：对 seed4 53%，对第 59 代 65%）
function seed5() { return Object.assign(seed4(), { inferModel: true, inferSweep: false }); }
// gen6 新存档：离线 180 万局进化的冠军（留出 400 张地图换边 1200 局：对 seed5 66.4%）
const SEED6 = {"openWait": 22, "expandUntil": 50, "gatherTicks": 21, "attackMin": 30, "attackPlus": 6, "cityRange": 7, "cityMargin": 5, "defendRange": 5, "defendMargin": -1, "defendHold": 7, "keepHome": 1, "expArmyW": 0.5, "expFreeW": 0.51, "expDistW": 0.23, "gatherDistW": 0.2, "cycleEvery": 50, "cycleLen": 6, "interceptMin": 1, "defendOn": true, "interceptOn": true, "cycleOn": false, "cityInExpand": false, "halfAtHome": true, "chaseBig": false, "idleOrder": ["gather", "expand"], "chainGather": true, "gatherLam": 0.5, "smartDefend": true, "defBuffer": 2, "memThreat": true, "inferGen": true, "inferEW": 2.27, "inferMW": 0.54, "minGenDist": 14, "tacticalOn": false, "tacticalDepth": 3, "tacticalRisk": 0.77, "tacticalDetour": 1, "beliefOn": false, "beliefTicks": 3, "beliefMin": 9, "beliefWeight": 0.77, "cityROI": true, "cityPayback": 125, "cityPace": 2, "timedDefend": true, "defSlack": 1, "guardOn": true, "guardRange": 16, "guardNoWait": false, "guardPartial": true, "leashOn": false, "leashRange": 20, "leashMin": 8, "leashSlack": 2, "leashRace": 2, "leashEdge": 4, "inferPrior": false, "inferPW": 3.76, "inferModel": true, "inferNear": 0.16, "inferSpread": 0.21, "inferSweep": true, "inferTravel": 0.38, "inferKeep": 8, "probeOn": false, "probeEvery": 4, "probeMin": 2, "probeMax": 14, "fwdRoot": false, "fwdMin": 3, "leashMem": true, "ghostTTL": 12, "ghostDecay": 0.48, "leashAttr": 1, "leashLaunch": false};
function seed6() { return fill(SEED6); }
const GENE = { GENES, defaults, fill, diff, show, create, mutate, cross, C59, seed4, seed5, seed6 };
if (typeof module !== 'undefined' && module.exports) module.exports = GENE; else root.GENE = GENE;
})(typeof self !== 'undefined' ? self : this);
