/* gm.js — 模型 / 流式采样 / 训练步 / 评估 / 对局 / 权重导出 (依赖全局 tf 与 GIO) */
(function (root) {
'use strict';
const tf = root.tf || require('@tensorflow/tfjs');
const GIO = root.GIO || require('./sim.js');
const { P, NT, NC, NA } = GIO;
const PRESETS = { tiny: { C: 24, N: 2 }, small: { C: 48, N: 4 }, medium: { C: 64, N: 6 }, large: { C: 96, N: 8 } };

function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function splitByGame(recs, valFrac) { const tr = [], va = []; for (const r of recs) (hashStr(r.id) % 1000 < valFrac * 1000 ? va : tr).push(r); return { train: tr, val: va }; }

// ---------------- 模型 ----------------
function buildModel(cfg) {
  const C = cfg.C, N = cfg.N;
  const init = (s) => tf.initializers.varianceScaling({ scale: s, mode: 'fanIn', distribution: 'truncatedNormal' });
  const conv = (x, f, k, act, s) => tf.layers.conv2d({ filters: f, kernelSize: k, padding: 'same', activation: act || 'linear', kernelInitializer: init(s || 2) }).apply(x);
  const inp = tf.input({ shape: [P, P, NC] });
  let x = conv(inp, C, 3, 'relu');
  for (let b = 0; b < N; b++) {
    let y = conv(x, C, 3, 'relu'); y = conv(y, C, 3, 'linear', 0.2);
    x = tf.layers.activation({ activation: 'relu' }).apply(tf.layers.add().apply([x, y]));
  }
  const ph = conv(x, C, 3, 'relu'), logits = tf.layers.flatten().apply(conv(ph, 8, 1, 'linear', 0.5));  // [26*26*8]，顺序与动作编码一致
  const gap = tf.layers.globalAveragePooling2d({ dataFormat: 'channelsLast' }).apply(x), gmp = tf.layers.globalMaxPooling2d({ dataFormat: 'channelsLast' }).apply(x);
  let v = tf.layers.dense({ units: 64, activation: 'relu' }).apply(tf.layers.concatenate().apply([gap, gmp]));
  v = tf.layers.dense({ units: 1, activation: 'tanh' }).apply(v);
  return tf.model({ inputs: inp, outputs: [logits, v] });
}
function paramCount(model) { return model.getWeights().reduce((s, w) => s + w.size, 0); }

// ---------------- 流式采样 ----------------
class Sampler {
  constructor(recs, o) { o = o || {}; this.recs = recs; this.p = o.pSample == null ? 0.3 : o.pSample; this.poolSize = o.poolSize || 64;
    this.imitateAll = !!o.imitateAll; this.rng = mulberry32(o.seed == null ? 1 : o.seed); this.pool = []; this.maskTmp = new Uint8Array(NA); this.epochGames = 0; }
  _newCursor() {
    const R = this.recs[(this.rng() * this.recs.length) | 0], rp = new GIO.Replay(R); this.epochGames++;
    const skip = (this.rng() * (R.nmoves / 2.5)) | 0; for (let i = 0; i < skip && rp.step(null); i++) {}    // 随机起点，打散阶段
    return rp;
  }
  nextBatch(B) {
    const x = new Float32Array(B * NT * NC), maskAdd = new Float32Array(B * NA), labels = new Int32Array(B), wPol = new Float32Array(B), vT = new Float32Array(B);
    let k = 0; const self = this;
    while (k < B) {
      const ci = (this.rng() * this.poolSize) | 0; if (!this.pool[ci] || this.pool[ci].done) this.pool[ci] = this._newCursor();
      const rp = this.pool[ci]; let got = false, guard = 0;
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
    return { x, maskAdd, labels, wPol, vT, B };
  }
}
function toTensors(b) { return { x: tf.tensor4d(b.x, [b.B, P, P, NC]), m: tf.tensor2d(b.maskAdd, [b.B, NA]), y: tf.tensor1d(b.labels, 'int32'), w: tf.tensor1d(b.wPol), v: tf.tensor1d(b.vT) }; }

// ---------------- 训练 / 评估 ----------------
function lossParts(model, t, training) {
  const out = model.apply(t.x, { training: !!training }), logits = out[0], v = out[1];
  const lp = tf.logSoftmax(tf.add(logits, t.m)), nll = tf.neg(tf.sum(tf.mul(tf.oneHot(t.y, NA), lp), 1));
  const pol = tf.div(tf.sum(tf.mul(nll, t.w)), tf.maximum(tf.sum(t.w), 1)), val = tf.mean(tf.square(tf.sub(tf.squeeze(v, [1]), t.v)));
  return { pol, val, total: tf.add(pol, tf.mul(0.5, val)), logits: tf.add(logits, t.m), v };
}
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
async function evaluate(model, valBatches) {
  let n = 0, nPol = 0, top1 = 0, top5 = 0, pol = 0, vAcc = 0, vMse = 0;
  for (const t of valBatches) {
    const r = tf.tidy(() => { const L = lossParts(model, t.tensors, false); return { pol: L.pol, val: L.val, top: tf.topk(L.logits, 5).indices, v: tf.squeeze(L.v, [1]) }; });
    const top = await r.top.data(), v = await r.v.data(), pl = (await r.pol.data())[0], vm = (await r.val.data())[0]; r.top.dispose(); r.v.dispose(); r.pol.dispose(); r.val.dispose();
    const B = t.raw.B; let np = 0;
    for (let i = 0; i < B; i++) {
      if (t.raw.wPol[i] > 0) { np++; const lab = t.raw.labels[i]; if (top[i * 5] === lab) top1++; for (let j = 0; j < 5; j++) if (top[i * 5 + j] === lab) { top5++; break; } }
      if ((v[i] > 0) === (t.raw.vT[i] > 0)) vAcc++; }
    nPol += np; n += B; pol += pl * np; vMse += vm * B;
  }
  return { top1: top1 / Math.max(1, nPol), top5: top5 / Math.max(1, nPol), pol: pol / Math.max(1, nPol), vAcc: vAcc / n, vMse: vMse / n, n };
}
function makeValSet(valRecs, nBatches, bs, seed) {
  const s = new Sampler(valRecs, { pSample: 0.15, seed: seed || 777, poolSize: 32 }), out = [];
  for (let i = 0; i < nBatches; i++) { const raw = s.nextBatch(bs); out.push({ raw, tensors: toTensors(raw) }); } return out;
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
    const lg = tf.tidy(() => { const out = model.predict(tf.tensor4d(x, [B, P, P, NC])); return tf.add(out[0], tf.tensor2d(mAdd, [B, NA])); });
    const L = await lg.data(); lg.dispose();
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
async function exportWeights(model, cfg, meta) {
  const ws = model.getWeights(), arr = [];
  for (const w of ws) arr.push({ shape: w.shape, data: f32ToB64(await w.data()) });
  return JSON.stringify({ format: 'gio-imitation-v1', cfg, meta: meta || {}, input: { P, NC }, weights: arr });
}
function importWeights(model, json) {
  const o = typeof json === 'string' ? JSON.parse(json) : json, ws = model.getWeights();
  if (o.weights.length !== ws.length) throw new Error('权重个数不匹配：文件 ' + o.weights.length + ' vs 模型 ' + ws.length);
  const ts = o.weights.map((w, i) => { if (JSON.stringify(w.shape) !== JSON.stringify(ws[i].shape)) throw new Error('第 ' + i + ' 个权重形状不匹配'); return tf.tensor(b64ToF32(w.data), w.shape); });
  model.setWeights(ts); ts.forEach(t => t.dispose()); return o;
}

const GM = { PRESETS, mulberry32, hashStr, splitByGame, buildModel, paramCount, Sampler, toTensors, trainStep, evaluate, makeValSet, playVsRandom, exportWeights, importWeights };
if (typeof module !== 'undefined' && module.exports) module.exports = GM; else root.GM = GM;
})(typeof self !== 'undefined' ? self : this);
