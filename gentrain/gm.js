/* gm.js — 模型 / 流式采样 / 训练步 / 评估 / 对局 / 权重导出 (依赖全局 tf 与 GIO) */
(function (root) {
'use strict';
const tf = root.tf || require('@tensorflow/tfjs');
const GIO = root.GIO || require('./sim.js');
const cpuConv = root.gioCPUConv || (typeof require === 'function' && require('./cpu-conv.js'));
const tiledFilter = root.gioFilterGradient || (typeof require === 'function' && require('./webgpu-gradient.js'));
const gpuSpeed = root.GIOWebGPUSpeed || (typeof require === 'function' && require('./webgpu-speed.js'));
const { P, NT, NC, NA } = GIO;
const PRESETS = { tiny: { C: 24, N: 2 }, small: { C: 48, N: 4 }, medium: { C: 64, N: 6 }, large: { C: 96, N: 8 } };

function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function splitByGame(recs, valFrac) { const tr = [], va = []; for (const r of recs) (hashStr(r.id) % 1000 < valFrac * 1000 ? va : tr).push(r); return { train: tr, val: va }; }

// ---------------- 模型 ----------------
function buildModel(cfg, seed) {
  const C = cfg.C, N = cfg.N, Ls = {};
  const seeded = seed != null;
  const init = (s) => tf.initializers.varianceScaling({ scale: s, mode: 'fanIn', distribution: 'truncatedNormal', seed: seeded ? ++seed : undefined });
  const dense = (units, activation) => tf.layers.dense({ units, activation, kernelInitializer: seeded ? tf.initializers.glorotNormal({ seed: ++seed }) : undefined });
  const mk = (f, k, act, s) => tf.layers.conv2d({ filters: f, kernelSize: k, padding: 'same', activation: act || 'linear', kernelInitializer: init(s || 2) });
  const inp = tf.input({ shape: [P, P, NC] });
  Ls.stem = mk(C, 3, 'relu'); let x = Ls.stem.apply(inp); Ls.blocks = [];
  for (let b = 0; b < N; b++) {
    const c1 = mk(C, 3, 'relu'), c2 = mk(C, 3, 'linear', 0.2); Ls.blocks.push([c1, c2]);
    const y = c2.apply(c1.apply(x));
    x = tf.layers.activation({ activation: 'relu' }).apply(tf.layers.add().apply([x, y]));
  }
  Ls.ph = mk(C, 3, 'relu'); Ls.pol = mk(8, 1, 'linear', 0.5);
  const logits = tf.layers.flatten().apply(Ls.pol.apply(Ls.ph.apply(x)));  // [26*26*8]，顺序与动作编码一致
  const gap = tf.layers.globalAveragePooling2d({ dataFormat: 'channelsLast' }).apply(x), gmp = tf.layers.globalMaxPooling2d({ dataFormat: 'channelsLast' }).apply(x);
  Ls.d1 = dense(64, 'relu'); Ls.d2 = dense(1, 'tanh');
  const v = Ls.d2.apply(Ls.d1.apply(tf.layers.concatenate().apply([gap, gmp])));
  const model = tf.model({ inputs: inp, outputs: [logits, v] }); model.gio = Ls; return model;
}
function paramCount(model) { return model.getWeights().reduce((s, w) => s + w.size, 0); }

// ---------------- 流式采样 ----------------
// 地图按 (高, 宽) 分桶（20/23/26），同一批只出同一桶的局面，前向时只算这块区域。
// 模型在每层卷积后把地图外清零，所以裁剪与否结果完全相同，只是省掉无用计算（平均约 1.5 倍）。
const BUCKETS = [20, 23, 26];
function bucketOf(v) { for (const b of BUCKETS) if (v <= b) return b; return P; }
class Sampler {
  constructor(recs, o) { o = o || {}; this.recs = recs; this.p = o.pSample == null ? 0.3 : o.pSample; this.poolSize = o.poolSize || 64;
    this.imitateAll = !!o.imitateAll; this.rng = mulberry32(o.seed == null ? 1 : o.seed); this.maskTmp = new Uint8Array(NA); this.epochGames = 0;
    const crop = o.crop !== false, G = {};
    for (const R of recs) { const hb = crop ? bucketOf(R.h) : P, wb = crop ? bucketOf(R.w) : P, k = hb + 'x' + wb; (G[k] = G[k] || { crop: [hb, wb], recs: [], pool: [] }).recs.push(R); }
    this.groups = Object.values(G); this.cum = []; let c = 0; for (const g of this.groups) { c += g.recs.length; this.cum.push(c); } }
  _pickGroup() { const u = this.rng() * this.cum[this.cum.length - 1]; for (let i = 0; i < this.cum.length; i++) if (u < this.cum[i]) return this.groups[i]; return this.groups[this.groups.length - 1]; }
  _newCursor(grp) {
    const R = grp.recs[(this.rng() * grp.recs.length) | 0], rp = new GIO.Replay(R); this.epochGames++;
    const skip = (this.rng() * (R.nmoves / 2.5)) | 0; for (let i = 0; i < skip && rp.step(null); i++) {}    // 随机起点，打散阶段
    return rp;
  }
  nextBatch(B) {
    const grp = this._pickGroup(), pool = grp.pool, ps = Math.min(this.poolSize, Math.max(4, grp.recs.length));
    const x = new Float32Array(B * NT * NC), maskAdd = new Float32Array(B * NA), labels = new Int32Array(B), wPol = new Float32Array(B), vT = new Float32Array(B);
    let k = 0; const self = this;
    while (k < B) {
      const ci = (this.rng() * ps) | 0; if (!pool[ci] || pool[ci].done) pool[ci] = this._newCursor(grp);
      const rp = pool[ci]; let got = false, guard = 0;
      while (!got && !rp.done && guard++ < 400) {
        rp.step((p, s, e, f, t, mem) => {
          if (k >= B || self.rng() >= self.p) return; const g = rp.g, lab = GIO.encodeAction(g.W, s, e, f); if (lab < 0) return;
          GIO.buildMask(g, p, mem, self.maskTmp, false); if (!self.maskTmp[lab]) return;
          GIO.buildObs(g, p, mem, x.subarray(k * NT * NC, (k + 1) * NT * NC));
          const mo = k * NA; for (let j = 0; j < NA; j++) maskAdd[mo + j] = self.maskTmp[j] ? 0 : -1e9;
          const win = (p === rp.R.winner); labels[k] = lab; wPol[k] = (win || self.imitateAll) ? 1 : 0; vT[k] = win ? 1 : -1; k++; got = true;
        });
      }
    }
    return { x, maskAdd, labels, wPol, vT, B, crop: grp.crop };
  }
}
function toTensors(b) { const t = { x: tf.tensor4d(b.x, [b.B, P, P, NC]), m: tf.tensor2d(b.maskAdd, [b.B, NA]), y: tf.tensor1d(b.labels, 'int32'), w: tf.tensor1d(b.wPol), v: tf.tensor1d(b.vT) };
  Object.defineProperty(t, 'crop', { value: b.crop || [P, P], enumerable: false }); return t; }

// ---------------- 训练 / 评估 ----------------
function lossFrom(out, t) {
  const logits = out[0], v = out[1];
  const masked = tf.add(logits, t.m), lp = tf.logSoftmax(masked), nll = tf.neg(tf.sum(tf.mul(tf.oneHot(t.y, NA), lp), 1));
  const pol = tf.div(tf.sum(tf.mul(nll, t.w)), tf.maximum(tf.sum(t.w), 1)), val = tf.mean(tf.square(tf.sub(tf.squeeze(v, [1]), t.v)));
  return { pol, val, total: tf.add(pol, tf.mul(0.5, val)), logits: masked, v };
}
function lossParts(model, t, training) { return lossFrom(model.apply(t.x, { training: !!training }), t); }
// 一步训练。返回 {pol,val,gnorm} 的张量（调用方 await data 后 dispose）
function trainStep(model, opt, t, lr, clip) {
  return tf.tidy(() => {
    const vars = model.trainableWeights.map(w => w.val); let parts;
    const r = tf.variableGrads(() => { parts = lossParts(model, t, true); tf.keep(parts.pol); tf.keep(parts.val); return parts.total; }, vars);
    let sq = tf.scalar(0); for (const n in r.grads) sq = tf.add(sq, tf.sum(tf.square(r.grads[n])));
    const gnorm = tf.sqrt(sq), scale = tf.minimum(1, tf.div(clip, tf.add(gnorm, 1e-6))), g2 = {};
    for (const n in r.grads) g2[n] = tf.mul(r.grads[n], scale);
    opt.learningRate = lr; opt.applyGradients(g2);
    return { pol: parts.pol, val: parts.val, gnorm };
  });
}
// ---------------- 训练核（v2）----------------
// 1) 模型：每层卷积后乘“在地图内”掩码，地图外恒为 0；价值头的平均池化只除以地图内格数。
//    这样按地图尺寸裁剪输入是精确的（不改变任何输出），见 Sampler 的分桶。
// 2) 卷积梯度：TF.js WebGPU 后端算权重梯度用朴素循环（每线程串行累加 B*H*W 次），是原来最慢的部分。
//    这里自定义：dx 用 conv2dTranspose（矩阵乘法），dW 用 im2col + 按批切分的批量矩阵乘法（split-K）。
// 3) 优化器：所有参数拼成一条向量做 Adam，GPU 派发次数从 ~400 降到 ~80。
const ARCH = 'v2-mask';
let IM2COL_MAX = 32 * 1024 * 1024;           // 每块 im2col 最多多少个 float（128MB），超出按批切块
function setIm2colMax(n) { IM2COL_MAX = n; }
function filterGrad3(x, dy) {
  const [B, H, W, Ci] = x.shape, Co = dy.shape[3], per = H * W * 9 * Ci, chunk = Math.max(1, Math.min(B, Math.floor(IM2COL_MAX / per)));
  let acc = null;
  for (let b0 = 0; b0 < B; b0 += chunk) {
    const prev = acc;
    acc = tf.tidy(() => {
      const nb = Math.min(chunk, B - b0), xs = nb === B ? x : tf.slice(x, [b0, 0, 0, 0], [nb, H, W, Ci]), ds = nb === B ? dy : tf.slice(dy, [b0, 0, 0, 0], [nb, H, W, Co]);
    const xp = tf.pad(xs, [[0, 0], [1, 1], [1, 1], [0, 0]]), taps = [];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) taps.push(tf.slice(xp, [0, i, j, 0], [nb, H, W, Ci]));
    let S = 1; for (let s = Math.min(32, nb); s > 1; s--) if (nb % s === 0 && (nb / s) * H * W >= 2048) { S = s; break; }   // 把长度 nb*H*W 的求和切成 S 段并行
    const K = (nb / S) * H * W, cols = tf.reshape(tf.concat(taps, 3), [S, K, 9 * Ci]), d = tf.reshape(ds, [S, K, Co]);
    let g = tf.matMul(cols, d, true, false); g = S > 1 ? tf.sum(g, 0) : tf.reshape(g, [9 * Ci, Co]);
      return acc ? tf.add(acc, g) : g;
    });
    if (prev) prev.dispose();
  }
  const result = tf.reshape(acc, [3, 3, Ci, Co]); acc.dispose(); return result;
}
const convOps = {};
function convOp(relu, needDx, grad) {        // 3x3 same 卷积 + 偏置 (+relu) 再乘掩码，自定义梯度
  const key = (relu ? 1 : 0) + (needDx ? 2 : 0) + ':' + grad; if (convOps[key]) return convOps[key];
  if (grad === 'cpu') return convOps[key] = cpuConv(tf, relu, needDx);
  return convOps[key] = tf.customGrad((x, w, b, m, save) => {
    const y = tf.mul(tf.fused.conv2d({ x, filter: w, strides: 1, pad: 'same', bias: b, activation: relu ? 'relu' : 'linear' }), m);
    save([x, w, y, m]);
    return { value: y, gradFunc: (dy, saved) => tf.tidy(() => {
      const [x, w, y, m] = saved;
      if (grad === 'splitk') {
        const g = relu ? gpuSpeed.reluGradient(tf, dy, y) : tf.mul(dy, m);
        const dw = gpuSpeed.filterGradient(tf, x, g);
        const dx = needDx ? gpuSpeed.inputGradient(tf, g, w, x.shape) : tf.zerosLike(x);
        return [dx, dw, tf.sum(g, [0, 1, 2]), tf.zerosLike(m)];
      }
      const g = tf.mul(dy, relu ? tf.sign(y) : m);    // relu 输出 ≥0，sign(y) 就是 relu 的导数（地图外 y=0 → 0）
      // For stride-one SAME, dX is an ordinary convolution with a flipped,
      // channel-transposed filter. This uses the packed forward kernel on WebGPU.
      let dx;
      if (!needDx) dx = tf.zerosLike(x);
      else if (grad === 'tiled' || grad === 'packed') {
        dx = tf.conv2d(g, tf.transpose(tf.reverse(w, [0, 1]), [0, 1, 3, 2]), 1, 'same');
      } else dx = tf.conv2dTranspose(g, w, x.shape, 1, 'same');
      return [dx, (grad === 'tiled' ? tiledFilter(tf, x, g) : filterGrad3(x, g)), tf.sum(g, [0, 1, 2]), tf.zerosLike(m)];
    }) };
  });
}
// 前向。x: [B,26,26,NC]；crop: [h,w]（只算左上角这块，地图都在左上角）；grad: 'custom' | 'builtin'
function forward(model, x, crop, grad) {
  const L = model.gio, K = l => l.kernel.val, Bi = l => l.bias.val, B = x.shape[0], hh = crop ? crop[0] : P, ww = crop ? crop[1] : P;
  const xc = (hh === P && ww === P) ? x : tf.slice(x, [0, 0, 0, 0], [B, hh, ww, NC]), m = tf.slice(xc, [0, 0, 0, 0], [B, hh, ww, 1]);   // 通道 0 = 在地图内
  const cv = grad !== 'builtin' ? (h, l, relu, dx) => convOp(relu, dx, grad || 'custom')(h, K(l), Bi(l), m)
    : (h, l, relu) => tf.mul(tf.fused.conv2d({ x: h, filter: K(l), strides: 1, pad: 'same', bias: Bi(l), activation: relu ? 'relu' : 'linear' }), m);
  let h = cv(xc, L.stem, true, false);
  for (const [c1, c2] of L.blocks) h = tf.relu(tf.add(h, cv(cv(h, c1, true, true), c2, false, true)));
  const ph = cv(h, L.ph, true, true), C = ph.shape[3];
  let lg = tf.reshape(tf.fused.matMul({ a: tf.reshape(ph, [B * hh * ww, C]), b: tf.reshape(K(L.pol), [C, 8]), bias: Bi(L.pol) }), [B, hh, ww, 8]);
  if (hh !== P || ww !== P) lg = tf.pad(lg, [[0, 0], [0, P - hh], [0, P - ww], [0, 0]]);       // 地图外的动作本来就被合法掩码挡掉
  const pooled = tf.concat([tf.div(tf.sum(h, [1, 2]), tf.maximum(tf.sum(m, [1, 2]), 1)), tf.max(h, [1, 2])], 1);
  const v = tf.tanh(tf.fused.matMul({ a: tf.fused.matMul({ a: pooled, b: K(L.d1), bias: Bi(L.d1), activation: 'relu' }), b: K(L.d2), bias: Bi(L.d2) }));
  return [tf.reshape(lg, [B, NA]), v];
}
// 推理用：自动按这批地图的最大尺寸裁剪
function predictLogits(model, x, hw) { const crop = hw ? [bucketOf(hw[0]), bucketOf(hw[1])] : null; return forward(model, x, crop, 'builtin'); }
// 扁平 Adam：公式与 tf.train.adam 相同（含偏差校正），梯度裁剪方式与原版相同
class FlatAdam {
  constructor(vars, o) { o = o || {}; this.vars = vars; this.sizes = vars.map(v => v.size); this.n = this.sizes.reduce((a, b) => a + b, 0);
    this.b1 = o.beta1 || 0.9; this.b2 = o.beta2 || 0.999; this.eps = o.epsilon || 1e-7; this.t = 0;
    [this.m, this.v] = tf.tidy(() => [tf.variable(tf.zeros([this.n]), false), tf.variable(tf.zeros([this.n]), false)]); }
  apply(grads, lr, clip) {     // 在调用方的 tidy 里执行；返回梯度范数张量
    const flat = tf.concat(grads.map(g => tf.reshape(g, [-1])), 0), gnorm = tf.sqrt(tf.sum(tf.square(flat)));
    const g = tf.mul(flat, tf.minimum(1, tf.div(clip, tf.add(gnorm, 1e-6)))); this.t++;
    this.m.assign(tf.add(tf.mul(this.m, this.b1), tf.mul(g, 1 - this.b1)));
    this.v.assign(tf.add(tf.mul(this.v, this.b2), tf.mul(tf.square(g), 1 - this.b2)));
    const c1 = 1 / (1 - Math.pow(this.b1, this.t)), c2 = 1 / (1 - Math.pow(this.b2, this.t));
    const upd = tf.div(tf.mul(this.m, -lr * c1), tf.add(tf.sqrt(tf.mul(this.v, c2)), this.eps)), parts = tf.split(upd, this.sizes);
    this.vars.forEach((v, i) => v.assign(tf.add(v, tf.reshape(parts[i], v.shape))));
    return gnorm;
  }
  async exportState() { const m = await this.m.data(), v = await this.v.data(); return { m: new Float32Array(m), v: new Float32Array(v), t: this.t }; }
  importState(s) {
    if (!s || !s.m || s.m.length !== this.n || s.v.length !== this.n) throw new Error('Adam 状态大小不匹配');
    tf.tidy(() => { this.m.assign(tf.tensor(s.m, [this.n])); this.v.assign(tf.tensor(s.v, [this.n])); }); this.t = s.t | 0;
  }
  dispose() { this.m.dispose(); this.v.dispose(); }
}
// 训练器。o.grad: 'custom'（快速卷积梯度，默认）| 'builtin'（TF.js 自带梯度，同一个模型，留作后备）；o.legacy: 旧版实现（只用来对照测速）
function makeTrainer(model, o) {
  o = o || {}; const vars = model.trainableWeights.map(w => w.val);
  if (o.legacy) { const opt = tf.train.adam(1e-3); return { name: 'legacy', step: (t, lr, clip) => trainStep(model, opt, t, lr, clip), dispose: () => opt.dispose() }; }
  const grad = o.grad || 'custom', micro = o.micro || 0;
  if (grad === 'splitk' && !gpuSpeed.available(tf)) throw Error('WebGPU FP32 分块反传不可用');
  const opt = new FlatAdam(vars);
  // 分小批：把一批拆成几份分别算梯度再相加（没有 BatchNorm，所以和整批一次算在数学上等价），显存峰值按份数降低
  const stepMicro = (t, lr, clip) => {
    const B = t.x.shape[0], n = Math.ceil(B / micro), denom = tf.tidy(() => tf.maximum(tf.sum(t.w), 1)); let acc = null, pol = null, val = null;
    for (let k = 0; k < n; k++) {
      const b0 = k * micro, bn = Math.min(micro, B - b0);
      const r = tf.tidy(() => {
        const tk = { x: tf.slice(t.x, [b0, 0, 0, 0], [bn, -1, -1, -1]), m: tf.slice(t.m, [b0, 0], [bn, -1]), y: tf.slice(t.y, [b0], [bn]), w: tf.slice(t.w, [b0], [bn]), v: tf.slice(t.v, [b0], [bn]) };
        let pk, vk; const g = tf.variableGrads(() => {
          const out = forward(model, tk.x, t.crop, grad), masked = tf.add(out[0], tk.m), lp = tf.logSoftmax(masked), nll = tf.neg(tf.sum(tf.mul(tf.oneHot(tk.y, NA), lp), 1));
          pk = tf.keep(tf.div(tf.sum(tf.mul(nll, tk.w)), denom)); vk = tf.keep(tf.div(tf.sum(tf.square(tf.sub(tf.squeeze(out[1], [1]), tk.v))), B));
          return tf.add(pk, tf.mul(0.5, vk)); }, vars).grads;
        const gs = vars.map(v => g[v.name]); if (!pol) return { gs, pol: pk, val: vk };
        const o2 = { gs: gs.map((x, i) => tf.add(x, acc[i])), pol: tf.add(pol, pk), val: tf.add(val, vk) }; pk.dispose(); vk.dispose(); return o2;
      });
      if (acc) acc.forEach(x => x.dispose()); if (pol) { pol.dispose(); val.dispose(); } acc = r.gs; pol = r.pol; val = r.val;
    }
    denom.dispose();
    const gnorm = tf.tidy(() => opt.apply(acc, lr, clip)); acc.forEach(x => x.dispose()); return { pol, val, gnorm };
  };
  async function stepBounded(raw, lr, clip, hooks) {
    hooks = hooks || {};
    const barrier = hooks.barrier || (async () => {});
    const B = raw.B, chunk = Math.min(B, micro || B);
    let denom = 0; for (const w of raw.wPol) denom += w; denom = Math.max(1, denom);
    let acc = null, pol = null, val = null, result = null;
    try {
      for (let start = 0; start < B; start += chunk) {
        const end = Math.min(B, start + chunk), bn = end - start;
        if (hooks.before) hooks.before(start, end, B);
        const r = tf.tidy(() => {
          const tk = toTensors({ B: bn, crop: raw.crop,
            x: raw.x.subarray(start * NT * NC, end * NT * NC),
            maskAdd: raw.maskAdd.subarray(start * NA, end * NA),
            labels: raw.labels.subarray(start, end), wPol: raw.wPol.subarray(start, end), vT: raw.vT.subarray(start, end) });
          let pk, vk;
          const g = tf.variableGrads(() => {
            const out = forward(model, tk.x, tk.crop, grad);
            const lp = tf.logSoftmax(tf.add(out[0], tk.m));
            const nll = tf.neg(tf.sum(tf.mul(tf.oneHot(tk.y, NA), lp), 1));
            pk = tf.keep(tf.div(tf.sum(tf.mul(nll, tk.w)), denom));
            vk = tf.keep(tf.div(tf.sum(tf.square(tf.sub(tf.squeeze(out[1], [1]), tk.v))), B));
            return tf.add(pk, tf.mul(0.5, vk));
          }, vars).grads;
          const gs = vars.map(v => g[v.name]);
          if (!acc) return { gs, pol: pk, val: vk };
          const merged = { gs: gs.map((x, i) => tf.add(x, acc[i])), pol: tf.add(pol, pk), val: tf.add(val, vk) };
          pk.dispose(); vk.dispose(); return merged;
        });
        if (acc) tf.dispose(acc); if (pol) { pol.dispose(); val.dispose(); }
        acc = r.gs; pol = r.pol; val = r.val;
        // No overlapping GPU work between microbatches. The host fence also
        // samples peak memory and may evict only completed, free buffers.
        await barrier('micro', end, B);
      }
      if (hooks.before) hooks.before(B, B, B);
      const gnorm = tf.tidy(() => opt.apply(acc, lr, clip));
      result = { pol, val, gnorm }; pol = val = null;
      tf.dispose(acc); acc = null;
      await barrier('update', B, B);
      const done = result; result = null; return done;
    } finally {
      if (acc) tf.dispose(acc); if (pol) pol.dispose(); if (val) val.dispose(); if (result) tf.dispose(result);
    }
  }
  return { name: grad, opt, micro, stepBounded, dispose: () => opt.dispose(), step: (t, lr, clip) => (micro && t.x.shape[0] > micro) ? stepMicro(t, lr, clip) : tf.tidy(() => {
    let parts; const r = tf.variableGrads(() => { parts = lossFrom(forward(model, t.x, t.crop, grad), t); tf.keep(parts.pol); tf.keep(parts.val); return parts.total; }, vars);
    const gnorm = opt.apply(vars.map(v => r.grads[v.name]), lr, clip);
    return { pol: parts.pol, val: parts.val, gnorm };
  }) };
}
// One WebGPU staging buffer/mapAsync for all training metrics.
async function readStep(r, packed) {
  if (!packed) return [(await r.pol.data())[0], (await r.val.data())[0], (await r.gnorm.data())[0]];
  const merged = tf.tidy(() => tf.stack([r.pol, r.val, r.gnorm]));
  try { return await merged.data(); } finally { merged.dispose(); }
}
async function evaluate(model, valBatches, barrier, cancel) {
  let n = 0, nPol = 0, top1 = 0, top5 = 0, pol = 0, vAcc = 0, vMse = 0;
  for (const t of valBatches) {
    if (cancel && cancel()) return null;
    const ts = t.tensors || toTensors(t.raw); let r;
    try {
      r = tf.tidy(() => { const L = lossFrom(forward(model, ts.x, ts.crop, 'builtin'), ts); return { pol: L.pol, val: L.val, top: tf.topk(L.logits, 5).indices, v: tf.squeeze(L.v, [1]) }; });
      const top = await r.top.data(), v = await r.v.data(), pl = (await r.pol.data())[0], vm = (await r.val.data())[0];
      const B = t.raw.B; let np = 0;
      for (let i = 0; i < B; i++) {
        if (t.raw.wPol[i] > 0) { np++; const lab = t.raw.labels[i]; if (top[i * 5] === lab) top1++; for (let j = 0; j < 5; j++) if (top[i * 5 + j] === lab) { top5++; break; } }
        if ((v[i] > 0) === (t.raw.vT[i] > 0)) vAcc++;
      }
      nPol += np; n += B; pol += pl * np; vMse += vm * B;
    } finally { if (r) tf.dispose(r); if (!t.tensors) tf.dispose(ts); }
    if (barrier) await barrier('validation', n, null);
  }
  return { top1: top1 / Math.max(1, nPol), top5: top5 / Math.max(1, nPol), pol: pol / Math.max(1, nPol), vAcc: vAcc / n, vMse: vMse / n, n };
}
function makeValSet(valRecs, nBatches, bs, seed, lazy) {
  function* generate() {
    const sampler = new Sampler(valRecs, { pSample: 0.15, seed: seed || 777, poolSize: 32, crop: !lazy });
    for (let i = 0; i < nBatches; i++) { const raw = sampler.nextBatch(bs); yield lazy ? { raw } : { raw, tensors: toTensors(raw) }; }
  }
  return lazy ? { length: nBatches, [Symbol.iterator]: generate } : Array.from(generate());
}

// ---------------- 对局（模型 vs 随机 / 模型 vs 模型 的基础）----------------
function chooseFromLogits(row, rng, temp) {      // row: 已加掩码的 logits (Float32Array 视图)
  if (temp <= 0) { let b = 0; for (let j = 1; j < NA; j++) if (row[j] > row[b]) b = j; return row[b] < -1e8 ? -1 : b; }
  let mx = -Infinity; for (let j = 0; j < NA; j++) if (row[j] > mx) mx = row[j]; if (mx < -1e8) return -1;
  let sum = 0; const pr = new Float32Array(NA); for (let j = 0; j < NA; j++) { if (row[j] < -1e8) continue; const e = Math.exp((row[j] - mx) / temp); pr[j] = e; sum += e; }
  let u = rng() * sum; for (let j = 0; j < NA; j++) { u -= pr[j]; if (u <= 0 && pr[j] > 0) return j; } return -1;
}
// recs: 用来取地图的对局；model 轮流坐 0/1 号位；对手为随机合法走法
async function playVsRandom(model, recs, nGames, o) {
  o = o || {}; const rng = mulberry32(o.seed || 5), maxTick = o.maxTick || 1000, temp = o.temp == null ? 1 : o.temp, games = [];
  for (let i = 0; i < nGames; i++) { const R = recs[(rng() * recs.length) | 0]; const g = new GIO.Game(R);
    games.push({ g, mem: [GIO.newMem(g.n), GIO.newMem(g.n)], side: i % 2, done: false }); }
  const maskU8 = new Uint8Array(NA), res = { win: 0, lose: 0, timeoutAhead: 0, timeoutBehind: 0, ticks: 0, n: nGames };
  for (let tick = 0; tick < maxTick; tick++) {
    const act = games.filter(s => !s.done && !s.g.over()); if (!act.length) break;
    const B = act.length, x = new Float32Array(B * NT * NC), mAdd = new Float32Array(B * NA);
    act.forEach((s, k) => { GIO.updateMem(s.g, 0, s.mem[0]); GIO.updateMem(s.g, 1, s.mem[1]);
      GIO.buildObs(s.g, s.side, s.mem[s.side], x.subarray(k * NT * NC, (k + 1) * NT * NC));
      GIO.buildMask(s.g, s.side, s.mem[s.side], maskU8, true); for (let j = 0; j < NA; j++) mAdd[k * NA + j] = maskU8[j] ? 0 : -1e9; });
    let mh = 0, mw = 0; for (const s of act) { mh = Math.max(mh, s.g.H); mw = Math.max(mw, s.g.W); }
    const L = new Float32Array(B * NA), limit = Math.max(1, o.batchSize || B);
    for (let start = 0; start < B; start += limit) {
      const end = Math.min(B, start + limit), bn = end - start;
      const lg = tf.tidy(() => { const out = predictLogits(model, tf.tensor4d(x.subarray(start * NT * NC, end * NT * NC), [bn, P, P, NC]), [mh, mw]); return tf.add(out[0], tf.tensor2d(mAdd.subarray(start * NA, end * NA), [bn, NA])); });
      try { L.set(await lg.data(), start * NA); } finally { lg.dispose(); }
      if (o.barrier) await o.barrier('play', end, B);
    }
    act.forEach((s, k) => {
      const a = [-1, -1], me = s.side, ot = 1 - me; a[me] = chooseFromLogits(L.subarray(k * NA, (k + 1) * NA), rng, temp);
      const cnt = GIO.buildMask(s.g, ot, s.mem[ot], maskU8, true);
      if (cnt > 0) { let r = (rng() * cnt) | 0; for (let j = 0; j < NA; j++) if (maskU8[j] && r-- === 0) { a[ot] = j; break; } }
      GIO.playTick(s.g, a); res.ticks++;
    });
  }
  for (const s of games) { const g = s.g, me = s.side;
    if (g.over()) { (g.deaths.indexOf(me) < 0) ? res.win++ : res.lose++; }
    else { let my = 0, op = 0; for (let i = 0; i < g.n; i++) { if (g.owner[i] === me) my += g.army[i]; else if (g.owner[i] >= 0) op += g.army[i]; } (my > op) ? res.timeoutAhead++ : res.timeoutBehind++; } }
  res.ticks = Math.round(res.ticks / nGames); return res;
}

// ---------------- 权重导出 / 导入（单个 JSON 文件）----------------
function f32ToB64(f) { const u8 = new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
  if (typeof Buffer !== 'undefined') return Buffer.from(u8).toString('base64');
  let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
function b64ToF32(b) { let u8; if (typeof Buffer !== 'undefined') u8 = new Uint8Array(Buffer.from(b, 'base64')); else { const s = atob(b); u8 = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i); }
  return new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength / 4); }
// 快照：把权重和 Adam 状态读到普通内存（Float32Array）。GPU 出问题后可以靠它在新设备上原样恢复。
async function snapshot(model, trainer, packed = false) {
  const ws = model.getWeights(), opt = trainer && trainer.opt;
  if (packed) {
    const ts = opt ? [...ws, opt.m, opt.v] : ws;
    const merged = tf.tidy(() => tf.concat(ts.map(t => tf.reshape(t, [-1])), 0));
    try {
      const data = await merged.data();
      let offset = 0;
      const take = (size) => { const values = data.slice(offset, offset + size); offset += size; return values; };
      const w = ws.map(t => ({ shape: t.shape.slice(), data: take(t.size) }));
      const adam = opt ? { m: take(opt.n), v: take(opt.n), t: opt.t } : null;
      return { w, adam };
    } finally { merged.dispose(); }
  }
  const datas = []; for (const w of ws) datas.push(await w.data());
  const snap = { w: ws.map((w, i) => ({ shape: w.shape.slice(), data: new Float32Array(datas[i]) })), adam: null };
  if (trainer && trainer.opt && trainer.opt.exportState) snap.adam = await trainer.opt.exportState();
  return snap;
}
function restoreSnapshot(model, trainer, snap) {
  const ws = model.getWeights(); if (snap.w.length !== ws.length) throw new Error('快照权重个数不匹配');
  const ts = snap.w.map((w, i) => { if (JSON.stringify(w.shape) !== JSON.stringify(ws[i].shape)) throw new Error('快照第 ' + i + ' 个权重形状不匹配'); return tf.tensor(w.data, w.shape); });
  model.setWeights(ts); ts.forEach(t => t.dispose());
  if (snap.adam && trainer && trainer.opt && trainer.opt.importState) trainer.opt.importState(snap.adam);
}
function snapToJson(snap, cfg, meta) {   // 和 exportWeights 同一种格式，但不碰 GPU
  return JSON.stringify({ format: 'gio-imitation-v1', cfg: Object.assign({}, cfg, { arch: ARCH }), meta: meta || {}, input: { P, NC }, weights: snap.w.map(w => ({ shape: w.shape, data: f32ToB64(w.data) })) });
}
async function exportWeights(model, cfg, meta) {
  const ws = model.getWeights(), arr = [];
  for (const w of ws) arr.push({ shape: w.shape, data: f32ToB64(await w.data()) });
  return JSON.stringify({ format: 'gio-imitation-v1', cfg: Object.assign({}, cfg, { arch: ARCH }), meta: meta || {}, input: { P, NC }, weights: arr });
}
function importWeights(model, json) {
  const o = typeof json === 'string' ? JSON.parse(json) : json, ws = model.getWeights();
  if (o.weights.length !== ws.length) throw new Error('权重个数不匹配：文件 ' + o.weights.length + ' vs 模型 ' + ws.length);
  const ts = o.weights.map((w, i) => { if (JSON.stringify(w.shape) !== JSON.stringify(ws[i].shape)) throw new Error('第 ' + i + ' 个权重形状不匹配'); return tf.tensor(b64ToF32(w.data), w.shape); });
  model.setWeights(ts); ts.forEach(t => t.dispose()); return o;
}

const GM = { PRESETS, ARCH, BUCKETS, bucketOf, forward, predictLogits, FlatAdam, makeTrainer, readStep, setIm2colMax, filterGrad3, lossFrom, lossParts, mulberry32, hashStr, splitByGame, buildModel, paramCount, Sampler, toTensors, trainStep, evaluate, makeValSet, playVsRandom, exportWeights, importWeights, snapshot, restoreSnapshot, snapToJson };
if (typeof module !== 'undefined' && module.exports) module.exports = GM; else root.GM = GM;
})(typeof self !== 'undefined' ? self : this);
