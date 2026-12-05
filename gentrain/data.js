/* data.js — 采样（回放 → 训练批）、验证集、对局测试、权重文件（依赖 GIO 和 GEngine） */
(function (root) {
'use strict';
const GIO = root.GIO || require('./sim.js');
const GE = root.GEngine || require('./engine.js');
const { P, NT, NC, NCF, NA } = GIO, SMW = GE.SMW, SCB = GE.SCB, SPO = GE.SPO, mulberry32 = GE.mulberry32;
if (GE.NCF !== NCF || GE.NCF2 !== GIO.NCF2) throw Error('sim.js 和 engine.js 的规则特征通道数不一致（请强制刷新页面）');
if (GE.NSV !== GIO.NSV) throw Error('sim.js 和 engine.js 的价值头标量个数不一致');
const DR = [-1, 1, 0, 0], DC = [0, 0, -1, 1];
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function splitByGame(recs, valFrac) { const tr = [], va = []; for (const r of recs) (hashStr(r.id) % 1000 < valFrac * 1000 ? va : tr).push(r); return { train: tr, val: va }; }
const BUCKETS = [20, 23, 26];
function bucketOf(v) { for (const b of BUCKETS) if (v <= b) return b; return P; }

// 一批数据：x 是紧凑的 [B, hh, ww, nc]（旧模型 nc = 19，规则特征模型 42）；sm 每个样本 SMW 个 u32：[标签, w, vT, 地图格数, 可走格位图×22, 价值头全局标量×NSV（f32，见 sim.js valueScalars）]
function newBatch(cap, nc) { nc = nc || NC; const buf = new ArrayBuffer(cap * SMW * 4); return { cap, nc, B: 0, hh: P, ww: P, denom: 1, x: new Float32Array(cap * NT * nc), sm: new Uint32Array(buf), smf: new Float32Array(buf) }; }
function writeMovable(g, p, sm, base, ww) {        // 己方且兵力 > 1 的格子（= 能出兵的格子）
  const W = g.W, own = g.owner, arm = g.army;
  for (let i = 0; i < g.n; i++) if (own[i] === p && arm[i] > 1) { const r = (i / W) | 0, idx = r * ww + (i - r * W); sm[base + (idx >> 5)] |= 1 << (idx & 31); }
}

// 流式采样：地图按 (高, 宽) 分到 20/23/26 三档，同一批只出同一档，GPU 只算这块区域（裁剪与否结果完全相同）。
// 采样顺序与 v10–v14 完全一样（同样的随机数用法），所以固定种子的验证集和以前是同一套题。
class Sampler {
  constructor(recs, o) { o = o || {}; this.recs = recs; this.p = o.pSample == null ? 0.3 : o.pSample; this.poolSize = o.poolSize || 64;
    // loserW：输家走法的策略权重（0 = 只学赢家，验证集固定为 0；1 = 输赢一样）。价值头总是用两边的局面
    this.loserW = o.loserW != null ? Math.max(0, Math.min(1, +o.loserW || 0)) : (o.imitateAll ? 1 : 0);
    this.rng = mulberry32(o.seed == null ? 1 : o.seed); this.epochGames = 0;
    // maxTake：每局最多取这么多个样本就换一局（随机起点）。这样任何时刻池子里各对局所处的阶段分布都一样，
    // 不会出现“一批对局同时开局 → 损失骤降又慢慢回升”的来回摆动（刷新续跑后也一样）。0 = 不限（验证集用，保持同一套题）
    this.maxTake = o.maxTake | 0;
    this.feat = o.feat === 2 ? 2 : o.feat ? 1 : 0; this.nc = GIO.ncOf(this.feat);      // feat：0 旧 19 通道 / 1 规则特征 42 / 2 规则特征 + 判断 52
    // v26 数据增强与清洗（只给训练用的人类数据，验证集不开）：
    // aug：每换一局随机做一种对称变换（4 种翻转/旋转；正方形裁剪档再加 4 种转置，共 8 种），同一局棋变成不同的局面
    // clean：输家最后 60 tick 的走法不学（快输时多是乱走/送死），自己王城有危险的局面（高手怎么回防）权重 ×3
    this.aug = !!o.aug; this.tailCut = o.clean ? 60 : 0; this.defW = o.clean ? 3 : 1;
    // ppo：自我对弈记录（带 lp/adv）→ 只取有优势值的走法，w = 优势（可正可负），SM 里存旧策略 NLL；denom = 样本数。learnBotWin：bot 赢的走法当普通模仿也学
    this.ppo = !!o.ppo; this.learnBotWin = !!o.learnBotWin;
    const crop = o.crop !== false, G = {};
    for (const R of recs) { const hb = crop ? bucketOf(R.h) : P, wb = crop ? bucketOf(R.w) : P, k = hb + 'x' + wb; (G[k] = G[k] || { crop: [hb, wb], recs: [], pool: [] }).recs.push(R); }
    this.groups = Object.values(G); this.cum = []; let c = 0; for (const g of this.groups) { c += g.recs.length; this.cum.push(c); } }
  _pickGroup() { const u = this.rng() * this.cum[this.cum.length - 1]; for (let i = 0; i < this.cum.length; i++) if (u < this.cum[i]) return this.groups[i]; return this.groups[this.groups.length - 1]; }
  // first：池子刚建（训练开始或刷新续跑后）时的第一批游标。若设了 maxTake，就让它们像“已经取过一部分样本”一样
  // 随机多走一段，这样从第一批起各对局所处阶段的分布就和稳定状态一样，不会一续跑就偏开局（损失骤降）
  _newCursor(grp, first) {
    let R = grp.recs[(this.rng() * grp.recs.length) | 0];
    if (this.aug) R = GIO.transformRec(R, (this.rng() * (grp.crop[0] === grp.crop[1] ? 8 : 4)) | 0);     // 宽高裁剪档不同时不转置（转置后宽高对调，放不进这一档）
    const rp = new GIO.Replay(R, this.feat); this.epochGames++;
    let skip = (this.rng() * (R.nmoves / 2.5)) | 0; rp.taken = 0;     // 随机起点，打散阶段
    if (first && this.maxTake) {
      const perTick = Math.max(0.05, this.p * R.nmoves / Math.max(1, rp.last)), age = this.rng() * this.maxTake;
      skip += Math.round(age / perTick); rp.taken = Math.floor(age);
    }
    for (let i = 0; i < skip && rp.step(null); i++) {}
    return rp;
  }
  // out：复用的批缓冲（默认每个采样器一个；writeBuffer 会立即拷贝，所以可以马上复用）
  nextBatch(B, out) {
    const NC = this.nc, feat = this.feat;
    if (!out) { if (!this._out || this._out.cap < B) this._out = newBatch(B, NC); out = this._out; }
    if (out.nc !== NC) throw Error('批缓冲通道数不对');
    const grp = this._pickGroup(), pool = grp.pool, ps = Math.min(this.poolSize, Math.max(4, grp.recs.length));
    const hh = grp.crop[0], ww = grp.crop[1], hw = hh * ww, x = out.x, sm = out.sm, smf = out.smf;
    x.fill(0, 0, B * hw * NC); sm.fill(0, 0, B * SMW);
    let k = 0, wsum = 0; const self = this;
    while (k < B) {
      const ci = (this.rng() * ps) | 0;
      if (!pool[ci] || pool[ci].done || (this.maxTake && pool[ci].taken >= this.maxTake)) pool[ci] = this._newCursor(grp, !pool[ci]);
      const rp = pool[ci]; let got = false, guard = 0;
      while (!got && !rp.done && guard++ < 400) {
        rp.step((p, s, e, f, t, mem, hist, mk) => {
          if (k >= B || self.rng() >= self.p) return; const g = rp.g, W = g.W, lab = GIO.encodeAction(W, s, e, f); if (lab < 0) return;
          let adv = NaN; if (self.ppo) { const R = rp.R; adv = R.adv ? R.adv[mk] : NaN; if (!(adv === adv) && !(self.learnBotWin && p === R.winner)) return; }
          const r = (s / W) | 0, c = s - r * W, dir = (lab >> 1) & 3, rr = r + DR[dir], cc = c + DC[dir];
          if (rr < 0 || rr >= g.H || cc < 0 || cc >= W) return;           // 目标格出了地图（等价于旧版合法掩码检查）
          const xs = x.subarray(k * hw * NC, (k + 1) * hw * NC);
          const sc = GIO.buildObsAny(feat, g, p, mem, hist, xs, true, ww);
          const o = k * SMW; writeMovable(g, p, sm, o + 4, ww); GIO.valueScalars(g, p, sc, smf, o + SCB);
          const win = (p === rp.R.winner); let w = (rp.R.onlyP != null && p !== rp.R.onlyP) ? 0 : win ? 1 : self.loserW;     // onlyP：只学这一方的走法（自我对弈里对 bot 的局，默认不学 bot 的）
          if (self.tailCut && !win && t > rp.last - self.tailCut) w = 0;          // 输家快输前那一段不学
          if (self.defW > 1 && w > 0 && homeDanger(g, p) > 0) w *= self.defW;    // 家门口有敌军压境：加重学怎么回防
          if (self.ppo) { if (adv === adv) { w = adv; smf[o + SPO] = 1 - rp.R.lp[mk]; } else w = 1; }        // PPO 样本：存 nllOld + 1（lp 是旧策略的 log 概率）
          sm[o] = (r * ww + c) * 8 + (lab & 7); smf[o + 1] = w; smf[o + 2] = win ? 1 : -1; smf[o + 3] = g.H * W;
          wsum += w; k++; got = true; rp.taken++;
        });
      }
    }
    out.B = B; out.hh = hh; out.ww = ww; out.denom = this.ppo ? B : Math.max(1, wsum); return out;
  }
}
// 固定验证集：2048 个样本、固定种子，每次按需重新生成（不占内存）。参数和 v10–v14 一样。
// feat：规则特征模型用同一套局面（随机数用法不变），只是输入多了通道，所以 top-1 可以和旧模型直接比
function makeValSet(valRecs, nBatches, bs, seed, feat) {
  return { length: nBatches, *[Symbol.iterator]() {
    const s = new Sampler(valRecs, { pSample: 0.15, seed: seed || 777, poolSize: 32, crop: false, feat }), out = newBatch(bs, s.nc);
    for (let i = 0; i < nBatches; i++) yield s.nextBatch(bs, out);
  } };
}

// ---------------- 对局：模型 vs 随机合法走法 ----------------
function chooseFromLogits(row, rng, temp) {      // row: 已加掩码的 logits（5408 维，按 26×26 编号）
  if (temp <= 0) { let b = 0; for (let j = 1; j < NA; j++) if (row[j] > row[b]) b = j; return row[b] < -1e8 ? -1 : b; }
  let mx = -Infinity; for (let j = 0; j < NA; j++) if (row[j] > mx) mx = row[j]; if (mx < -1e8) return -1;
  let sum = 0; const pr = new Float32Array(NA); for (let j = 0; j < NA; j++) { if (row[j] < -1e8) continue; const e = Math.exp((row[j] - mx) / temp); pr[j] = e; sum += e; }
  let u = rng() * sum; for (let j = 0; j < NA; j++) { u -= pr[j]; if (u <= 0 && pr[j] > 0) return j; } return -1;
}
async function playVsRandom(eng, recs, nGames, o) {
  o = o || {}; const rng = mulberry32(o.seed || 5), maxTick = o.maxTick || 1000, temp = o.temp == null ? 1 : o.temp, games = [];
  const feat = GIO.featOf(eng.cfg), NC = GIO.ncOf(feat), upd = feat ? GIO.updateMemF : GIO.updateMem;
  for (let i = 0; i < nGames; i++) { const R = recs[(rng() * recs.length) | 0]; const g = new GIO.Game(R); games.push({ g, mem: [GIO.newMem(g.n), GIO.newMem(g.n)], hist: [GIO.newHist(), GIO.newHist()], side: i % 2 }); }
  const maskU8 = new Uint8Array(NA), res = { win: 0, lose: 0, timeoutAhead: 0, timeoutBehind: 0, ticks: 0, n: nGames }, cap = eng.Bcap, batch = newBatch(cap, NC), row = new Float32Array(NA);
  for (let tick = 0; tick < maxTick; tick++) {
    const act = games.filter(s => !s.g.over()); if (!act.length) break;
    let mh = 0, mw = 0; for (const s of act) { mh = Math.max(mh, s.g.H); mw = Math.max(mw, s.g.W); }
    const hh = bucketOf(mh), ww = bucketOf(mw), hw = hh * ww, moves = new Int32Array(act.length);
    for (let s0 = 0; s0 < act.length; s0 += cap) {
      const part = act.slice(s0, s0 + cap), B = part.length;
      batch.x.fill(0, 0, B * hw * NC); batch.sm.fill(0, 0, B * SMW);
      part.forEach((s, k) => { upd(s.g, 0, s.mem[0]); upd(s.g, 1, s.mem[1]); const xs = batch.x.subarray(k * hw * NC, (k + 1) * hw * NC);
        const sc = GIO.buildObsAny(feat, s.g, s.side, s.mem[s.side], s.hist, xs, true, ww);
        batch.smf[k * SMW + 3] = s.g.H * s.g.W; GIO.valueScalars(s.g, s.side, sc, batch.smf, k * SMW + SCB); });
      batch.B = B; batch.hh = hh; batch.ww = ww;
      const out = await eng.predict(batch);
      part.forEach((s, k) => {
        GIO.buildMask(s.g, s.side, s.mem[s.side], maskU8, true); row.fill(-1e9);
        for (let r = 0; r < hh; r++) for (let c = 0; c < ww; c++) for (let a = 0; a < 8; a++) { const j = (r * P + c) * 8 + a; if (maskU8[j]) row[j] = out.logits[((k * hh + r) * ww + c) * 8 + a]; }
        moves[s0 + k] = chooseFromLogits(row, rng, temp);
      });
      if (o.onProgress) await o.onProgress();
    }
    act.forEach((s, k) => {
      const a = [-1, -1], me = s.side, ot = 1 - me; a[me] = moves[k];
      const cnt = GIO.buildMask(s.g, ot, s.mem[ot], maskU8, true);
      if (cnt > 0) { let r = (rng() * cnt) | 0; for (let j = 0; j < NA; j++) if (maskU8[j] && r-- === 0) { a[ot] = j; break; } }
      GIO.playTick(s.g, a, s.hist); res.ticks++;
    });
  }
  for (const s of games) { const g = s.g, me = s.side;
    if (g.over()) { (g.deaths.indexOf(me) < 0) ? res.win++ : res.lose++; }
    else { let my = 0, op = 0; for (let i = 0; i < g.n; i++) { if (g.owner[i] === me) my += g.army[i]; else if (g.owner[i] >= 0) op += g.army[i]; } (my > op) ? res.timeoutAhead++ : res.timeoutBehind++; } }
  res.ticks = Math.round(res.ticks / nGames); return res;
}

// ---------------- 批量对局（自我对弈 / 两个模型互打）----------------
// 在合法动作里按 logits 采样（和对局测试一样的“严格”掩码：不往已知的山上走）。只遍历合法动作，不扫 5408 维
const _pvis = new Uint8Array(NT), _pl = new Int32Array(NT * 8), _pz = new Float64Array(NT * 8);
function pickMove(g, p, mem, logits, k, hh, ww, rng, temp) {
  const W = g.W, H = g.H, own = g.owner, arm = g.army; GIO.computeVis(g, p, _pvis); let n = 0;
  for (let i = 0; i < g.n; i++) if (own[i] === p && arm[i] > 1) {
    const r = (i / W) | 0, c = i - r * W, lb = ((k * hh + r) * ww + c) * 8;
    for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue;
      const j = rr * W + cc; if (g.mount[j] && (_pvis[j] || mem.mount[j])) continue;
      const a = (r * P + c) * 8 + d * 2; _pl[n] = a; _pz[n] = logits[lb + d * 2]; n++; _pl[n] = a + 1; _pz[n] = logits[lb + d * 2 + 1]; n++; }
  }
  if (!n) return -1;
  let b = 0; for (let i = 1; i < n; i++) if (_pz[i] > _pz[b]) b = i;
  if (!(temp > 0)) return _pl[b];
  const mx = _pz[b]; let sum = 0; for (let i = 0; i < n; i++) { _pz[i] = Math.exp((_pz[i] - mx) / temp); sum += _pz[i]; }
  let u = rng() * sum; for (let i = 0; i < n; i++) { u -= _pz[i]; if (u <= 0) return _pl[i]; } return _pl[n - 1];
}
// 训练时的合法动作（能出兵的格子 × 4 个方向 × 半兵与否，目标在地图内；不排除山），温度 1 下动作 a 的 log 概率：和 engine 损失核的算法完全一样
function trainLogp(g, p, logits, k, hh, ww, a) {
  const W = g.W, H = g.H, own = g.owner, arm = g.army; let mx = -Infinity;
  for (let pass = 0, sum = 0; pass < 2; pass++) {
    for (let i = 0; i < g.n; i++) if (own[i] === p && arm[i] > 1) {
      const r = (i / W) | 0, c = i - r * W, lb = ((k * hh + r) * ww + c) * 8;
      for (let d = 0; d < 4; d++) { const rr = r + DR[d], cc = c + DC[d]; if (rr < 0 || rr >= H || cc < 0 || cc >= W) continue;
        for (let f = 0; f < 2; f++) { const z = logits[lb + d * 2 + f]; if (pass === 0) { if (z > mx) mx = z; } else sum += Math.exp(z - mx); } }
    }
    if (pass === 1) { const t = (a / 8) | 0, r = (t / P) | 0, c = t - r * P; return logits[((k * hh + r) * ww + c) * 8 + (a & 7)] - (mx + Math.log(sum)); }
  }
}
// 王城危险度（0 = 安全，1 = 很危险）：王城 6 步（曼哈顿）以内的敌方格子里，(兵力 − 2×距离 − 王城兵力) 的最大值 / 20。
// 只用来算训练奖励（守家奖励），不是模型的输入，所以可以用真实局面
function homeDanger(g, p) {
  const gp = g.generals[p]; if (gp < 0) return 1;
  const W = g.W, gr = (gp / W) | 0, gc = gp - gr * W, ga = g.army[gp]; let worst = 0;
  for (let i = 0; i < g.n; i++) { const o = g.owner[i]; if (o < 0 || o === p) continue; const r = (i / W) | 0, c = i - r * W, d = Math.abs(r - gr) + Math.abs(c - gc); if (d > 6) continue; const t = g.army[i] - 2 * d - ga; if (t > worst) worst = t; }
  return Math.min(1, worst / 20);
}
// GAE(λ)，γ = 1，只有终局奖励（赢 +1 输 −1）：δ_i = V_{i+1} − V_i，最后一步 δ = z − V。只算带 lp 的走法（模型下的），bot 的走法 adv = NaN。
// 算完把这一批所有优势标准化（均值 0、标准差 1）。返回 { n, mean, std }（标准化前）
// beta > 0：加“守家奖励”（势函数 Φ = −王城危险度）：每步多一项 beta·(Φ_下一步 − Φ_这一步)，让敌军在家门口越聚越多的走法吃亏、化解威胁的走法得分
function computeAdvantages(recs, lambda, beta) {
  const all = []; beta = beta || 0; let nDanger = 0;
  for (const R of recs) {
    if (!R.lp || R.winner < 0) continue; const N = R.nmoves; R.adv = new Float32Array(N).fill(NaN);
    for (let p = 0; p < 2; p++) {
      const idx = []; for (let k = 0; k < N; k++) if (R.mv[5 * k] === p && R.lp[k] === R.lp[k]) idx.push(k);
      if (!idx.length) continue; const z = p === R.winner ? 1 : -1; let A = 0;
      for (let j = idx.length - 1; j >= 0; j--) {
        const k = idx[j], last = j + 1 >= idx.length, vN = last ? z : R.val[idx[j + 1]], ph = R.phi ? R.phi[k] : 0, phN = last || !R.phi ? ph : R.phi[idx[j + 1]];
        if (ph < 0) nDanger++;
        const delta = vN - R.val[k] + beta * (phN - ph); A = delta + lambda * A; R.adv[k] = A; all.push(A);
      }
    }
  }
  let mean = 0, sd = 0; for (const a of all) mean += a; mean /= Math.max(1, all.length); for (const a of all) sd += (a - mean) ** 2; sd = Math.sqrt(sd / Math.max(1, all.length));
  for (const R of recs) if (R.adv) for (let k = 0; k < R.adv.length; k++) if (R.adv[k] === R.adv[k]) R.adv[k] = (R.adv[k] - mean) / (sd + 1e-6);
  return { n: all.length, mean, std: sd, danger: all.length ? nDanger / all.length : 0 };
}
// 对局记录 → 和人类回放一样的紧凑结构（GIO.prepare 的输出），可以直接喂给 Sampler 训练
function makeRecord(base, moves, winner, id, lps, vals, phis) {
  const mv = Int16Array.from(moves);
  const R = { id, w: base.w, h: base.h, stars: [0, 0], winner, usernames: ['self', 'self'], generals: base.generals.slice(), mountains: base.mountains, cities: base.cities,
    cityArmies: base.cityArmies, mv, nmoves: mv.length / 5, afks: [], selfPlay: 1 };
  if (lps) { R.lp = Float32Array.from(lps); R.val = Float32Array.from(vals); }
  if (phis) R.phi = Float32Array.from(phis);         // 每步：下这步时自己王城的 Φ = −危险度（守家奖励用）      // 每步：旧策略 log 概率（训练掩码、温度 1）和下这步时自己模型的价值估计；bot 的步是 NaN
  return R;
}
// 批量对局：engA 下每局的 aSide 那一方（第 i 局 aSide = i % 2，两边轮换），engB 下另一方。engA === engB 时是自我对弈（一次推理两边一起算）。
// engA / engB 也可以是规则 bot（bot.js：isBot、newState、act），bot 每局每方各有自己的状态。
// o：{ temp, tempB, maxTick, seed, record（记录分出胜负的对局）, recordAll（测试用：超时的也记录）, onProgress(tick), stop(), debugObs }
// 返回 { games: [{ winner, aSide, ticks, rec }], winA, loseA, timeoutAhead, timeoutBehind, n, ticks }（结果都从 A 的角度）
async function playGames(engA, engB, recs, nGames, o) {
  o = o || {}; const rng = mulberry32(o.seed || 7), maxTick = o.maxTick || 1000, tA = o.temp == null ? 1 : o.temp, tB = o.tempB == null ? tA : o.tempB, same = engA === engB;
  const upd = GIO.updateMemF;      // 整张更新记忆：规则特征模型和 bot 要用敌方记忆；旧模型只读其中的山/城，和训练时的结果一样
  const games = [];
  for (let i = 0; i < nGames; i++) { const base = recs[(rng() * recs.length) | 0], g = new GIO.Game(base);
    const aSide = i % 2, pl = (p) => (same || p === aSide ? engA : engB), bst = [0, 1].map(p => pl(p).isBot ? pl(p).newState() : null);
    const rec = o.record || o.recordAll;
    games.push({ i, base, g, mem: [GIO.newMem(g.n), GIO.newMem(g.n)], hist: [GIO.newHist(), GIO.newHist()], aSide, bst, a: [-1, -1], lp: [NaN, NaN], v: [NaN, NaN], moves: rec ? [] : null, lps: rec ? [] : null, vals: rec ? [] : null, phis: rec ? [] : null, ticks: 0 }); }
  const batches = new Map(), getBatch = (eng) => { let b = batches.get(eng); if (!b) { b = newBatch(eng.Bcap, GIO.ncOf(GIO.featOf(eng.cfg))); batches.set(eng, b); } return b; };     // 两个模型输入可以不一样（各用各的通道）
  async function run(eng, req, temp, hh, ww) {
    if (eng.isBot) { for (const [s, p] of req) { s.a[p] = eng.act(s.bst[p], s.g, p, s.mem[p], rng); s.lp[p] = NaN; s.v[p] = NaN; } return; }
    const cap = eng.Bcap, hw = hh * ww, batch = getBatch(eng), feat = GIO.featOf(eng.cfg), NCx = batch.nc;
    for (let s0 = 0; s0 < req.length; s0 += cap) {
      const part = req.slice(s0, s0 + cap), B = part.length;
      batch.x.fill(0, 0, B * hw * NCx); batch.sm.fill(0, 0, B * SMW);
      for (let k = 0; k < B; k++) { const s = part[k][0], p = part[k][1], xs = batch.x.subarray(k * hw * NCx, (k + 1) * hw * NCx);
        const sc = GIO.buildObsAny(feat, s.g, p, s.mem[p], s.hist, xs, true, ww);
        batch.smf[k * SMW + 3] = s.g.H * s.g.W; GIO.valueScalars(s.g, p, sc, batch.smf, k * SMW + SCB);
        if (o.debugObs) o.debugObs(s, p); }
      batch.B = B; batch.hh = hh; batch.ww = ww;
      const out = await eng.predict(batch);
      for (let k = 0; k < B; k++) { const s = part[k][0], p = part[k][1]; s.a[p] = pickMove(s.g, p, s.mem[p], out.logits, k, hh, ww, rng, temp);
        if (s.moves) { s.lp[p] = s.a[p] >= 0 ? trainLogp(s.g, p, out.logits, k, hh, ww, s.a[p]) : NaN; s.v[p] = out.v[k]; } }
    }
  }
  for (let tick = 0; tick < maxTick; tick++) {
    if (o.stop && o.stop()) break;
    const act = games.filter(s => !s.g.over()); if (!act.length) break;
    let mh = 0, mw = 0; for (const s of act) { mh = Math.max(mh, s.g.H); mw = Math.max(mw, s.g.W); }
    const hh = bucketOf(mh), ww = bucketOf(mw), rA = [], rB = [];
    for (const s of act) { upd(s.g, 0, s.mem[0]); upd(s.g, 1, s.mem[1]); s.a[0] = s.a[1] = -1;
      for (let p = 0; p < 2; p++) (same || p === s.aSide ? rA : rB).push([s, p]); }
    await run(engA, rA, tA, hh, ww); if (rB.length) await run(engB, rB, tB, hh, ww);
    for (const s of act) {
      const g = s.g;
      if (s.moves) { const first = g.turn % 2 === 0 ? 0 : 1;      // 和 playTick 同样的先后顺序记下来，回放时结果完全一样
        for (const p of [first, 1 - first]) if (s.a[p] >= 0) { const d = GIO.decodeAction(g.W, s.a[p]); s.moves.push(p, d.s, d.e, d.f, g.turn); s.lps.push(s.lp[p]); s.vals.push(s.v[p]); s.phis.push(-homeDanger(g, p)); } }
      GIO.playTick(g, s.a, s.hist); s.ticks++;
    }
    if (o.onProgress) await o.onProgress(tick);
  }
  const res = { games: [], winA: 0, loseA: 0, timeoutAhead: 0, timeoutBehind: 0, n: nGames, ticks: 0 };
  for (const s of games) {
    const g = s.g, me = s.aSide; let winner = -1;
    if (g.over()) { winner = g.deaths.indexOf(0) >= 0 ? 1 : 0; (winner === me) ? res.winA++ : res.loseA++; }
    else { let my = 0, op = 0; for (let i = 0; i < g.n; i++) { if (g.owner[i] === me) my += g.army[i]; else if (g.owner[i] >= 0) op += g.army[i]; } (my > op) ? res.timeoutAhead++ : res.timeoutBehind++; }
    const rec = s.moves && (winner >= 0 || o.recordAll) ? makeRecord(s.base, s.moves, winner, 'sp-' + (o.seed || 7) + '-' + s.i, s.lps, s.vals, s.phis) : null;
    res.games.push({ winner, aSide: me, ticks: s.ticks, rec, g: o.recordAll ? g : undefined }); res.ticks += s.ticks;
  }
  res.ticks = Math.round(res.ticks / Math.max(1, nGames)); return res;
}

// ---------------- 权重文件（和 v14 同一种格式：gio-imitation-v1；旧结构 arch v2-mask，规则特征模型 arch v3-feat、输入 42 通道）----------------
const ARCH = 'v2-mask', ARCH_F = 'v3-feat', ARCH_J = 'v4-judge';      // v4-judge：v26 判断特征模型（f48d 等），输入 52 通道
const archOf = (cfg) => { const f = GIO.featOf(cfg); return f === 2 ? ARCH_J : f ? ARCH_F : ARCH; };
function f32ToB64(f) { const u8 = new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
  if (typeof Buffer !== 'undefined') return Buffer.from(u8).toString('base64');
  let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
function b64ToF32(b) { let u8; if (typeof Buffer !== 'undefined') u8 = new Uint8Array(Buffer.from(b, 'base64')); else { const s = atob(b); u8 = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i); }
  return new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength / 4); }
function cleanCfg(cfg) { const c = { name: cfg.name, C: cfg.C, N: cfg.N }; if (cfg.gp && cfg.gp.length) c.gp = cfg.gp.slice(); if (cfg.feat) c.feat = cfg.feat === 2 ? 2 : 1; return c; }
function snapToJson(snap, cfg, meta) {
  return JSON.stringify({ format: 'gio-imitation-v1', cfg: Object.assign(cleanCfg(cfg), { arch: archOf(cfg) }), meta: meta || {}, input: { P, NC: GE.inC(cfg) }, weights: snap.w.map(w => ({ shape: w.shape, data: f32ToB64(w.data) })) });
}
// 解析权重文件 → { cfg, meta, weights: [Float32Array...], legacy }，并检查形状。
// v21 之前的文件没有价值头末尾追加的两个张量（全局标量），legacy = true 时 weights 比模型少这两个，engine.setWeights 会补 0（行为和以前完全一样）
function parseWeights(json) {
  const o = typeof json === 'string' ? JSON.parse(json) : json;
  if (!o || o.format !== 'gio-imitation-v1') throw Error('不是本工具导出的权重文件');
  if (o.cfg && o.cfg.arch === ARCH_F) o.cfg.feat = 1;
  if (o.cfg && o.cfg.arch === ARCH_J) o.cfg.feat = 2;
  const cfg = cleanCfg(o.cfg), lay = GE.layout(cfg), nT = lay.tensors.length, legacy = o.weights.length === nT - lay.nNew;
  if (o.weights.length !== nT && !legacy) throw Error('权重个数不匹配：文件 ' + o.weights.length + ' vs 模型 ' + nT);
  const weights = o.weights.map((w, i) => { if (JSON.stringify(w.shape) !== JSON.stringify(lay.tensors[i].shape)) throw Error('第 ' + i + ' 个权重形状不匹配'); return b64ToF32(w.data); });
  return { cfg, meta: o.meta || {}, arch: o.cfg && o.cfg.arch, weights, legacy };
}

const GD = { BUCKETS, bucketOf, hashStr, splitByGame, newBatch, Sampler, makeValSet, playVsRandom, playGames, makeRecord, pickMove, trainLogp, computeAdvantages, homeDanger, chooseFromLogits, snapToJson, parseWeights, cleanCfg, f32ToB64, b64ToF32, ARCH, ARCH_F, ARCH_J, archOf };
if (typeof module !== 'undefined' && module.exports) module.exports = GD; else root.GD = GD;
})(typeof self !== 'undefined' ? self : this);
