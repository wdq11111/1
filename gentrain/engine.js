/* engine.js — 手写 WebGPU 训练引擎（v15 起取代 TF.js）
 *
 * 旧结构模型和 v14 完全相同（权重文件 gio-imitation-v1 / arch v2-mask 通用），另加可选的全局池化（cfg.gp）。
 * v16 起 cfg.feat = 1 的模型输入 42 个通道（19 个旧通道 + 23 个规则特征，见 sim.js 的 buildObsF），其余结构不变。
 * 做法：所有缓冲在建模型时一次分配好，之后每一步只上传这一批数据、录一条命令（约 50 次派发）、提交。
 * 不再有 TF.js 的逐算子开销和按形状增长的缓冲池，所以也不需要显存护栏、测速选档、降档恢复。
 *
 * 数据布局：激活值一律是紧凑的 [B, hh, ww, C]（hh×ww 是这一批的裁剪尺寸，20/23/26 三档）。
 * 地图外的格子在每层卷积后乘“在地图内”掩码清零，所以裁剪和不裁剪数学上完全一样。
 * 每个样本的附加信息 SM（SMW = 36 个 u32；第 36 个是 PPO 的旧策略 NLL+1，0 = 普通模仿）：[标签(紧凑动作号), 策略权重 w, 价值目标 vT, 地图格数, 可走格位图 ×22, 价值头全局标量 ×9（f32，见 sim.js 的 valueScalars）]。
 * v21：价值头多了两个追加在参数末尾、初始化为 0 的张量（全局标量 → d1 预激活、→ 输出），旧存档载入后行为不变，能直接续训。
 */
(function (root) {
'use strict';
const P = 26, NC = 19, NCF = 42, NCF2 = 52, NSV = 9, SCB = 26, SPO = SCB + NSV, SMW = SPO + 1, INV = 0xffffffff, NCH = 64, PPO_EPS = 0.2;     // SPO：PPO 旧策略 NLL 的位置（存 nllOld+1，0 = 普通模仿）     // SCB：SM 里价值头标量的起点；NSV：标量个数（要和 sim.js 一致）
const PRESETS = {
  tiny: { C: 24, N: 2 }, mid: { C: 32, N: 3 }, small: { C: 48, N: 4 }, medium: { C: 64, N: 6 }, large: { C: 96, N: 8 },
  // 全局池化（KataGo 式）：在这些残差块后把全图均值+最大值经全连接加回每个格子，让每个格子都能看到整张地图
  midg: { C: 32, N: 3, gp: [1, 2] }, deep: { C: 32, N: 6, gp: [2, 5] }, deep48: { C: 48, N: 6, gp: [2, 5] },
  // v16：规则特征（上一步走子、涨兵节奏、记忆、路程等）+ 全局池化
  f32: { C: 32, N: 6, gp: [2, 5], feat: 1 }, f48: { C: 48, N: 8, gp: [3, 7], feat: 1 },
  f64: { C: 64, N: 8, gp: [3, 7], feat: 1 }, f96: { C: 96, N: 10, gp: [3, 6, 9], feat: 1 },
  // v26：再加 10 个“判断”输入（王城危险度、回防路线、能吃的格子、城值不值得打、扩张前沿、薄弱边界、进攻路线等，见 sim.js buildObsF2）
  f32d: { C: 32, N: 6, gp: [2, 5], feat: 2 }, f48d: { C: 48, N: 8, gp: [3, 7], feat: 2 }, f64d: { C: 64, N: 8, gp: [3, 7], feat: 2 }
};
const inC = (cfg) => !cfg || !cfg.feat ? NC : cfg.feat === 2 ? NCF2 : NCF;       // 输入通道数

// ---------- 参数布局（顺序与 v14 的 TF.js model.getWeights() 完全一致，旧存档可直接载入）----------
function layout(cfg) {
  const C = cfg.C, N = cfg.N, gp = cfg.gp || [], tensors = []; let off = 0;
  if (!(C > 0 && C % 4 === 0 && N >= 1)) throw Error('不支持的模型尺寸 C=' + C + ' N=' + N);
  const add = (shape) => { const size = shape.reduce((a, b) => a * b, 1), t = { shape, off, size }; tensors.push(t); off += size; return t; };
  const conv = (cin, cout, k, scale) => ({ cin, cout, k, scale, w: add([k, k, cin, cout]), b: add([cout]) });
  const dense = (i, o, init) => ({ i, o, init, w: add([i, o]), b: add([o]) });
  const net = { C, N, stem: conv(inC(cfg), C, 3, 2), blocks: [] };
  for (let b = 0; b < N; b++) {
    const blk = { c1: conv(C, C, 3, 2), c2: conv(C, C, 3, 0.2) };
    if (gp.indexOf(b) >= 0) blk.gp = dense(2 * C, C, 'zeros');
    net.blocks.push(blk);
  }
  net.ph = conv(C, C, 3, 2); net.pol = conv(C, 8, 1, 0.5); net.d1 = dense(2 * C, 64, 'glorot'); net.d2 = dense(64, 1, 'glorot');
  // v21：价值头直接读全局标量（追加在最后；旧文件/存档没有这两个张量，载入时补 0）。vs：标量 → d1 预激活；vo：标量 → 输出预激活（线性直连）
  const nBase = off, nOld = tensors.length; net.vs = add([NSV, 64]); net.vo = add([NSV, 1]);
  return { net, tensors, n: off, nBase, nNew: tensors.length - nOld };
}
function paramCount(cfg) { return layout(cfg).n; }
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
// 初始化和 v14 相同：卷积 = 方差缩放（TF.js 实际用均匀分布，界 √(3·s/fanIn)），全连接 = glorot 均匀，全局池化层 = 0，偏置 = 0
function initWeights(cfg, seed) {
  const { net, n } = layout(cfg), W = new Float32Array(n), rng = mulberry32(seed == null ? (Math.random() * 2 ** 31) | 0 : seed);
  const uni = (t, lim) => { for (let i = 0; i < t.size; i++) W[t.off + i] = (rng() * 2 - 1) * lim; };
  const convs = [net.stem, ...net.blocks.flatMap(b => [b.c1, b.c2]), net.ph, net.pol];
  for (const c of convs) uni(c.w, Math.sqrt(3 * c.scale / (c.k * c.k * c.cin)));
  for (const d of [net.d1, net.d2]) uni(d.w, Math.sqrt(6 / (d.i + d.o)));
  uni(net.vs, Math.sqrt(6 / (NSV + 64)));     // v23：新模型的 vs 随机初始化（全 0 时只读全局量的价值头，隐藏层预激活恒为 0，relu 全死、学不动）；旧存档载入时仍补 0
  return W;
}
// 每层显存（字节）粗估，用来在建模型前提示
function memEstimate(cfg, B) {
  const C = cfg.C, N = cfg.N, ng = (cfg.gp || []).length, M = B * P * P, n = paramCount(cfg);
  const acts = (2 + 2 * N + ng + 2) * M * C, k = 9 * C + 1;
  return 4 * (acts + M * (inC(cfg) + 1 + 9) + 2 * M * 8 + NCH * Math.max(k, 9 * inC(cfg) + 1) * C + 6 * n + B * (SMW + 8 * C + 200));
}

// ---------- WGSL ----------
const HDR = `struct Dims { B: u32, hh: u32, ww: u32, hw: u32, M: u32, nch: u32, mc: u32, eoff: u32, denom: f32, invB: f32, vw: f32, vb: f32 };
struct Lay { w: u32, b: u32, w2: u32, b2: u32, w3: u32, w4: u32, z0: u32, z1: u32 };
struct AU { lr: f32, c1: f32, c2: f32, clip: f32, b1: f32, b2: f32, eps: f32, n: u32, split: u32, z0: u32, z1: u32, z2: u32 };
struct EU { a: f32, n: u32, z0: u32, z1: u32 };
`;
function declare(decls) {
  return decls.map(([name, kind, type], i) => kind === 'u'
    ? `@group(0) @binding(${i}) var<uniform> ${name}: ${type};`
    : `@group(0) @binding(${i}) var<storage, ${kind === 'r' ? 'read' : 'read_write'}> ${name}: array<${type || 'f32'}>;`).join('\n') + '\n';
}
const DU = ['D', 'u', 'Dims'], LU = ['L', 'u', 'Lay'];
const tileN = (c) => c <= 64 ? c : (c % 48 === 0 ? 48 : 32);
const v4 = (arr, base) => `vec4<f32>(${arr}[${base}], ${arr}[${base} + 1u], ${arr}[${base} + 2u], ${arr}[${base} + 3u])`;

// 3×3 卷积（隐式 GEMM）：每个工作组算 64 个格子 × TN 个输出通道，每线程 4×4。
// mode 'f'：正向，带偏置/relu/掩码/残差；mode 'b'：对输入求导（翻转转置卷积核），带残差（原位）和 relu 门控。
function convKernel(mode, cin, cout, o) {
  const TN = tileN(cout), NTN = TN / 4, NT = 16 * NTN, fwd = mode === 'f';
  const decls = [DU, LU, ['X', 'r'], ['Wt', 'r'], ['NB', 'r', 'u32']];
  if (fwd) decls.push(['MK', 'r']);
  if (fwd && o.res) decls.push(['R', 'r', 'vec4<f32>']);
  if (!fwd && o.gate) decls.push(['GT', 'r', 'vec4<f32>']);
  decls.push(['Y', 'rw', 'vec4<f32>']);
  const widx = fwd ? `L.w + k * COUT + n0 + nq * 4u + JJ` : `L.w + ((8u - t) * COUT + n0 + nq * 4u + JJ) * CIN + (k - t * CIN)`;
  const wload = fwd ? `vec4<f32>(${[0, 1, 2, 3].map(j => `Wt[${widx.replace('JJ', j + 'u')}]`).join(', ')})`
    : `vec4<f32>(${[0, 1, 2, 3].map(j => `Wt[${widx.replace('JJ', j + 'u')}]`).join(', ')})`;
  let epi = '';
  for (let i = 0; i < 4; i++) {
    let body;
    if (fwd) {
      body = `var v = c${i} + bias;${o.relu ? ' v = max(v, vec4<f32>(0.0));' : ''} v = v * MK[p];${o.res ? ' v = max(R[q] + v, vec4<f32>(0.0));' : ''} Y[q] = v;`;
    } else {
      body = `var v = c${i};${o.res ? ' v = v + Y[q];' : ''}${o.gate ? ' v = select(vec4<f32>(0.0), v, GT[q] > vec4<f32>(0.0));' : ''} Y[q] = v;`;
    }
    epi += `  { let p = m0 + tm * 4u + ${i}u; if (p < D.M) { let q = (p * COUT + co) >> 2u; ${body} } }\n`;
  }
  const t = fwd ? '' : 'let t = k / CIN; ';
  return HDR + declare(decls) + `
const CIN = ${cin}u; const COUT = ${cout}u; const TN = ${TN}u; const NTN = ${NTN}u; const NT = ${NT}u;
const TM = 64u; const KC = 16u; const K = 9u * CIN; const AS = 65u;
var<workgroup> As: array<f32, ${16 * 65}>;
var<workgroup> Bs: array<vec4<f32>, ${16 * NTN}>;
@compute @workgroup_size(${NT})
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let m0 = wg.x * TM; let n0 = wg.y * TN; let tm = li / NTN; let tn = li % NTN;
  var c0 = vec4<f32>(0.0); var c1 = vec4<f32>(0.0); var c2 = vec4<f32>(0.0); var c3 = vec4<f32>(0.0);
  for (var k0 = 0u; k0 < K; k0 = k0 + KC) {
    for (var e = li; e < TM * KC; e = e + NT) {
      let m = e / KC; let kk = e % KC; let p = m0 + m; let k = k0 + kk;
      var v = 0.0;
      if (p < D.M && k < K) { let t = k / CIN; let q = NB[p * 9u + t]; if (q != ${INV}u) { v = X[q * CIN + (k - t * CIN)]; } }
      As[kk * AS + m] = v;
    }
    for (var e = li; e < KC * NTN; e = e + NT) {
      let kk = e / NTN; let nq = e % NTN; let k = k0 + kk;
      var w = vec4<f32>(0.0);
      if (k < K) { ${t}w = ${wload}; }
      Bs[e] = w;
    }
    workgroupBarrier();
    for (var kk = 0u; kk < KC; kk = kk + 1u) {
      let ab = kk * AS + tm * 4u; let b = Bs[kk * NTN + tn];
      c0 = c0 + As[ab] * b; c1 = c1 + As[ab + 1u] * b; c2 = c2 + As[ab + 2u] * b; c3 = c3 + As[ab + 3u] * b;
    }
    workgroupBarrier();
  }
  let co = n0 + tn * 4u;
  ${fwd ? `let bias = ${v4('Wt', 'L.b + co')};` : ''}
${epi}}`;
}

// 卷积核梯度（分段求和）：part[段][k][co] = Σ_段内格子 输入(邻格, k) × g[格子, co]；k == K 那一行是偏置（输入恒为 1）
function convWKernel(cin, cout, taps) {
  const TN = tileN(cout), NTN = TN / 4, NT = 16 * NTN, K = taps * cin;
  const decls = [DU, ['X', 'r'], ['GS', 'r'], ...(taps === 9 ? [['NB', 'r', 'u32']] : []), ['PT', 'rw']];
  const xload = taps === 9 ? `let t = k / CIN; let q = NB[p * 9u + t]; if (q != ${INV}u) { v = X[q * CIN + (k - t * CIN)]; }` : `v = X[p * CIN + k];`;
  let out = '';
  for (let i = 0; i < 4; i++) out += `  { let k = k0 + tk * 4u + ${i}u; if (k < KB) { let q = (wg.z * KB + k) * COUT + n0 + tn * 4u; PT[q] = c${i}.x; PT[q + 1u] = c${i}.y; PT[q + 2u] = c${i}.z; PT[q + 3u] = c${i}.w; } }\n`;
  return HDR + declare(decls) + `
const CIN = ${cin}u; const COUT = ${cout}u; const TN = ${TN}u; const NTN = ${NTN}u; const NT = ${NT}u;
const K = ${K}u; const KB = ${K + 1}u; const TK = 64u; const PK = 16u;
var<workgroup> As: array<f32, ${16 * 64}>;
var<workgroup> Gs: array<vec4<f32>, ${16 * NTN}>;
@compute @workgroup_size(${NT})
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let k0 = wg.x * TK; let n0 = wg.y * TN; let tk = li / NTN; let tn = li % NTN;
  let pS = wg.z * D.mc; let pE = min(D.M, pS + D.mc);
  var c0 = vec4<f32>(0.0); var c1 = vec4<f32>(0.0); var c2 = vec4<f32>(0.0); var c3 = vec4<f32>(0.0);
  for (var q0 = pS; q0 < pE; q0 = q0 + PK) {
    for (var e = li; e < PK * TK; e = e + NT) {
      let pp = e / TK; let kk = e % TK; let p = q0 + pp; let k = k0 + kk;
      var v = 0.0;
      if (p < pE && k < KB) { if (k == K) { v = 1.0; } else { ${xload} } }
      As[e] = v;
    }
    for (var e = li; e < PK * NTN; e = e + NT) {
      let pp = e / NTN; let nq = e % NTN; let p = q0 + pp;
      var g = vec4<f32>(0.0);
      if (p < pE) { g = ${v4('GS', 'p * COUT + n0 + nq * 4u')}; }
      Gs[e] = g;
    }
    workgroupBarrier();
    for (var pp = 0u; pp < PK; pp = pp + 1u) {
      let ab = pp * TK + tk * 4u; let g = Gs[pp * NTN + tn];
      c0 = c0 + As[ab] * g; c1 = c1 + As[ab + 1u] * g; c2 = c2 + As[ab + 2u] * g; c3 = c3 + As[ab + 3u] * g;
    }
    workgroupBarrier();
  }
${out}}`;
}
function wredKernel(K, cout) {
  return HDR + declare([DU, LU, ['PT', 'r'], ['G', 'rw']]) + `
const K = ${K}u; const KB = ${K + 1}u; const COUT = ${cout}u;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x; if (i >= KB * COUT) { return; }
  let k = i / COUT; let co = i % COUT;
  var s = 0.0;
  for (var c = 0u; c < D.nch; c = c + 1u) { s = s + PT[(c * KB + k) * COUT + co]; }
  if (k < K) { G[L.w + k * COUT + co] = s; } else { G[L.b + co] = s; }
}`;
}
const GRID = `@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nw: vec3<u32>) {`;
const prepKernel = (nc) => HDR + declare([DU, ['XC', 'r'], ['MK', 'rw'], ['NB', 'rw', 'u32']]) + `
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let p = gid.x; if (p >= D.M) { return; }
  MK[p] = XC[p * ${nc}u];
  let b = p / D.hw; let l = p - b * D.hw; let r = l / D.ww; let c = l - r * D.ww;
  for (var t = 0u; t < 9u; t = t + 1u) {
    let rr = i32(r) + i32(t / 3u) - 1; let cc = i32(c) + i32(t % 3u) - 1;
    var q = ${INV}u;
    if (rr >= 0 && rr < i32(D.hh) && cc >= 0 && cc < i32(D.ww)) { q = b * D.hw + u32(rr) * D.ww + u32(cc); }
    NB[p * 9u + t] = q;
  }
}`;
const polF = (C) => HDR + declare([DU, LU, ['X', 'r'], ['Wt', 'r'], ['Y', 'rw']]) + `const C = ${C}u;
${GRID}
  let tot = D.M * 8u;
  for (var i = gid.x; i < tot; i = i + nw.x * 256u) {
    let p = i / 8u; let k = i % 8u; var s = Wt[L.b + k];
    for (var c = 0u; c < C; c = c + 1u) { s = s + X[p * C + c] * Wt[L.w + c * 8u + k]; }
    Y[i] = s;
  }
}`;
const polB = (C) => HDR + declare([DU, LU, ['DL', 'r'], ['Wt', 'r'], ['X', 'r'], ['Y', 'rw']]) + `const C = ${C}u;
${GRID}
  let tot = D.M * C;
  for (var i = gid.x; i < tot; i = i + nw.x * 256u) {
    let p = i / C; let c = i % C; var s = 0.0;
    for (var k = 0u; k < 8u; k = k + 1u) { s = s + DL[p * 8u + k] * Wt[L.w + c * 8u + k]; }
    Y[i] = select(0.0, s, X[i] > 0.0);
  }
}`;
// 全图池化：均值（只除以地图内格数）+ 最大值，并记下最大值位置（反传用）
const poolF = (C) => HDR + declare([DU, ['X', 'r'], ['SM', 'r', 'u32'], ['PO', 'rw'], ['AM', 'rw', 'u32']]) + `const C = ${C}u;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let b = wg.x; let base = b * D.hw; let cnt = bitcast<f32>(SM[b * ${SMW}u + 3u]);
  for (var c = li; c < C; c = c + 64u) {
    var s = 0.0; var mx = X[base * C + c]; var am = 0u;
    for (var l = 0u; l < D.hw; l = l + 1u) { let v = X[(base + l) * C + c]; s = s + v; if (v > mx) { mx = v; am = l; } }
    PO[b * 2u * C + c] = s / cnt; PO[b * 2u * C + C + c] = mx; AM[b * C + c] = am;
  }
}`;
const headF = (C) => HDR + declare([LU, ['PO', 'r'], ['Wt', 'r'], ['D1', 'rw'], ['V', 'rw'], ['SM', 'r', 'u32']]) + `const I = ${2 * C}u;
var<workgroup> sh: array<f32, 64>;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) j: u32) {
  let b = wg.x; let vp = bitcast<f32>(L.z0); var s = 0.0;       // vp：价值头读主干特征的强度（v22 默认 0 = 只读全局标量；1 = v21）
  if (vp != 0.0) { for (var i = 0u; i < I; i = i + 1u) { s = s + PO[b * I + i] * Wt[L.w + i * 64u + j]; } s = s * vp; }
  s = s + Wt[L.b + j];
  var zo = 0.0;      // 全局标量（SM 里 f32）：一路进 d1 的预激活，一路直连输出
  for (var k = 0u; k < ${NSV}u; k = k + 1u) { let sc = bitcast<f32>(SM[b * ${SMW}u + ${SCB}u + k]); s = s + sc * Wt[L.w3 + k * 64u + j]; zo = zo + sc * Wt[L.w4 + k]; }
  let d = max(s, 0.0); D1[b * 64u + j] = d; sh[j] = d * Wt[L.w2 + j];
  workgroupBarrier();
  for (var st = 32u; st > 0u; st = st >> 1u) { if (j < st) { sh[j] = sh[j] + sh[j + st]; } workgroupBarrier(); }
  if (j == 0u) { V[b] = tanh(clamp(sh[0] + Wt[L.b2] + zo, -15.0, 15.0)); }
}`;
// 策略损失（每个样本一个工作组）：只在合法动作上做 softmax。合法 = 起点是可走格 且 目标格在地图内。
function lossKernel(evalMode) {
  const decls = [DU, ['LG', 'r'], ['SM', 'r', 'u32'], ['NB', 'r', 'u32'], ['MK', 'r'], ['V', 'r']];
  if (evalMode) decls.push(['EV', 'rw']); else decls.push(['DL', 'rw'], ['PA', 'rw']);
  return HDR + declare(decls) + `
var<workgroup> red: array<f32, 256>;
fn legal(b: u32, a: u32) -> bool {
  let l = a >> 3u; let w = SM[b * ${SMW}u + 4u + (l >> 5u)];
  if (((w >> (l & 31u)) & 1u) == 0u) { return false; }
  let d = (a & 7u) >> 1u;
  let t = 1u + select(0u, 6u, d == 1u) + select(0u, 2u, d == 2u) + select(0u, 4u, d == 3u);
  let q = NB[(b * D.hw + l) * 9u + t];
  return q != ${INV}u && MK[q] > 0.0;
}
fn reduceMax(li: u32) { for (var st = 128u; st > 0u; st = st >> 1u) { if (li < st) { red[li] = max(red[li], red[li + st]); } workgroupBarrier(); } }
fn reduceSum(li: u32) { for (var st = 128u; st > 0u; st = st >> 1u) { if (li < st) { red[li] = red[li] + red[li + st]; } workgroupBarrier(); } }
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let b = wg.x; let n = D.hw * 8u; let base = b * n; let lab = SM[b * ${SMW}u];
  var mx = -3.0e38;
  for (var a = li; a < n; a = a + 256u) { if (legal(b, a)) { mx = max(mx, LG[base + a]); } }
  red[li] = mx; workgroupBarrier(); reduceMax(li); let gmax = red[0]; workgroupBarrier();
  var s = 0.0;
  for (var a = li; a < n; a = a + 256u) { if (legal(b, a)) { s = s + exp(LG[base + a] - gmax); } }
  red[li] = s; workgroupBarrier(); reduceSum(li); let lse = gmax + log(red[0]); workgroupBarrier();
  let w = bitcast<f32>(SM[b * ${SMW}u + 1u]); let nll = lse - LG[base + lab];
` + (evalMode ? `
  let ll = LG[base + lab]; var cnt = 0.0;
  for (var a = li; a < n; a = a + 256u) { if (legal(b, a) && LG[base + a] > ll) { cnt = cnt + 1.0; } }
  red[li] = cnt; workgroupBarrier(); reduceSum(li);
  if (li == 0u) { let o = (D.eoff + b) * 4u; EV[o] = nll; EV[o + 1u] = red[0]; EV[o + 2u] = V[b]; EV[o + 3u] = w; }
}` : `
  // PPO（v25）：po = nllOld + 1。ratio r = π/π_old；优势 A 存在 w 里（可以为负）。没被裁剪时梯度 = A·r·(softmax − onehot)/denom，被裁剪时为 0
  let po = bitcast<f32>(SM[b * ${SMW}u + ${SPO}u]); var sc = w / D.denom; var lossP = nll * sc; var clip = -1.0;
  if (po >= 1.0) {
    let r = exp(min(po - 1.0 - nll, 20.0)); let rc = clamp(r, ${1 - PPO_EPS}, ${1 + PPO_EPS});
    let clipped = (w > 0.0 && r > ${1 + PPO_EPS}) || (w < 0.0 && r < ${1 - PPO_EPS});
    sc = select(w * r / D.denom, 0.0, clipped); lossP = -min(r * w, rc * w) / D.denom; clip = select(0.0, 1.0, clipped);
  }
  for (var a = li; a < n; a = a + 256u) {
    var g = 0.0;
    if (legal(b, a)) { g = exp(LG[base + a] - lse); if (a == lab) { g = g - 1.0; } g = g * sc; }
    DL[base + a] = g;
  }
  if (li == 0u) { PA[b * 3u] = lossP; let dv = V[b] - bitcast<f32>(SM[b * ${SMW}u + 2u]); PA[b * 3u + 1u] = dv * dv * D.invB; PA[b * 3u + 2u] = clip; }
}`);
}
const headB = (C) => HDR + declare([DU, LU, ['SM', 'r', 'u32'], ['V', 'r'], ['D1', 'r'], ['Wt', 'r'], ['DP1', 'rw'], ['DP2', 'rw'], ['DPO', 'rw']]) + `const I = ${2 * C}u;
var<workgroup> sh: array<f32, 64>;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) j: u32) {
  let b = wg.x; let v = V[b]; let dv = (v - bitcast<f32>(SM[b * ${SMW}u + 2u])) * D.invB * D.vw; let dp2 = dv * (1.0 - v * v);     // vw：价值损失权重
  if (j == 0u) { DP2[b] = dp2; }
  let dp1 = select(0.0, dp2 * Wt[L.w2 + j], D1[b * 64u + j] > 0.0);
  DP1[b * 64u + j] = dp1; sh[j] = dp1;
  workgroupBarrier();
  for (var i = j; i < I; i = i + 64u) {
    var s = 0.0; for (var q = 0u; q < 64u; q = q + 1u) { s = s + sh[q] * Wt[L.w + i * 64u + q]; }
    DPO[b * I + i] = s * D.vb * bitcast<f32>(L.z0);      // vb：价值头回传进主干的比例；× vp（前向乘了 vp，链式法则；vp = 0 时主干完全不受价值影响）
  }
}`;
// v21 全局标量两个张量的梯度：vs[k,j] = Σ_b s[b,k]·DP1[b,j]；vo[k] = Σ_b s[b,k]·DP2[b]（s 从 SM 里读，不是连续数组，所以单独一个内核）
const vsGrad = HDR + declare([DU, LU, ['SM', 'r', 'u32'], ['DP1', 'r'], ['DP2', 'r'], ['G', 'rw']]) + `
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx < ${NSV * 64}u) { let k = idx / 64u; let j = idx % 64u; var s = 0.0;
    for (var b = 0u; b < D.B; b = b + 1u) { s = s + bitcast<f32>(SM[b * ${SMW}u + ${SCB}u + k]) * DP1[b * 64u + j]; } G[L.w3 + idx] = s; }
  else if (idx < ${NSV * 64 + NSV}u) { let k = idx - ${NSV * 64}u; var s = 0.0;
    for (var b = 0u; b < D.B; b = b + 1u) { s = s + bitcast<f32>(SM[b * ${SMW}u + ${SCB}u + k]) * DP2[b]; } G[L.w4 + k] = s; }
}`;
// 全连接层的权重梯度：dW[i,o] = Σ_b X[b,i]·Dd[b,o]，db[o] = Σ_b Dd[b,o]
const denseW = (I, O, vpScaled) => HDR + declare([DU, LU, ['X', 'r'], ['DD', 'r'], ['G', 'rw']]) + `const I = ${I}u; const O = ${O}u;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx < I * O) { let i = idx / O; let o = idx % O; var s = 0.0; for (var b = 0u; b < D.B; b = b + 1u) { s = s + X[b * I + i] * DD[b * O + o]; } G[L.w + idx] = s${vpScaled ? ' * bitcast<f32>(L.z0)' : ''}; }
  else if (idx < I * O + O) { let o = idx - I * O; var s = 0.0; for (var b = 0u; b < D.B; b = b + 1u) { s = s + DD[b * O + o]; } G[L.b + o] = s; }
}`;
// 池化的反传（逐元素）：out = [out] + 掩码·d均值/格数 + (最大值位置 ? d最大值 : 0)，可选 relu 门控
const poolB = (C, add, gate) => HDR + declare([DU, ['MK', 'r'], ['SM', 'r', 'u32'], ['DP', 'r'], ['AM', 'r', 'u32'], ...(gate ? [['GT', 'r']] : []), ['Y', 'rw']]) + `const C = ${C}u;
${GRID}
  let tot = D.M * C;
  for (var i = gid.x; i < tot; i = i + nw.x * 256u) {
    let p = i / C; let c = i % C; let b = p / D.hw; let l = p - b * D.hw;
    var v = MK[p] * DP[b * 2u * C + c] / bitcast<f32>(SM[b * ${SMW}u + 3u]);
    if (AM[b * C + c] == l) { v = v + DP[b * 2u * C + C + c]; }
    ${add ? 'v = v + Y[i];' : ''} ${gate ? 'v = select(0.0, v, GT[i] > 0.0);' : ''}
    Y[i] = v;
  }
}`;
const gpF1 = (C) => HDR + declare([DU, LU, ['PG', 'r'], ['Wt', 'r'], ['GB', 'rw']]) + `const C = ${C}u;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x; if (i >= D.B * C) { return; }
  let b = i / C; let c = i % C; var s = Wt[L.b + c];
  for (var k = 0u; k < 2u * C; k = k + 1u) { s = s + PG[b * 2u * C + k] * Wt[L.w + k * C + c]; }
  GB[i] = s;
}`;
const gpF2 = (C) => HDR + declare([DU, ['X', 'r'], ['MK', 'r'], ['GB', 'r'], ['Y', 'rw']]) + `const C = ${C}u;
${GRID}
  let tot = D.M * C;
  for (var i = gid.x; i < tot; i = i + nw.x * 256u) { let p = i / C; let c = i % C; let b = p / D.hw; Y[i] = max(X[i] + MK[p] * GB[b * C + c], 0.0); }
}`;
const gpB1 = (C) => HDR + declare([DU, LU, ['X', 'r'], ['MK', 'r'], ['Wt', 'r'], ['DGB', 'rw'], ['DPG', 'rw']]) + `const C = ${C}u;
var<workgroup> sh: array<f32, ${C}>;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let b = wg.x; let base = b * D.hw;
  for (var c = li; c < C; c = c + 64u) {
    var s = 0.0; for (var l = 0u; l < D.hw; l = l + 1u) { s = s + X[(base + l) * C + c] * MK[base + l]; }
    DGB[b * C + c] = s; sh[c] = s;
  }
  workgroupBarrier();
  for (var i = li; i < 2u * C; i = i + 64u) {
    var s = 0.0; for (var c = 0u; c < C; c = c + 1u) { s = s + sh[c] * Wt[L.w + i * C + c]; }
    DPG[b * 2u * C + i] = s;
  }
}`;
const isBad = (x) => `((bitcast<u32>(${x}) & 0x7f800000u) == 0x7f800000u)`;
// 梯度平方和，分两段：[0, split) 是主干 + 策略头，[split, n) 是价值头（v22 起两段各自裁剪，价值头的梯度不再影响策略的步长）
const K_SSQ = (n, split) => HDR + declare([['G', 'r'], ['SP', 'rw']]) + `
var<workgroup> red: array<f32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(local_invocation_index) li: u32, @builtin(workgroup_id) wg: vec3<u32>, @builtin(num_workgroups) nw: vec3<u32>) {
  var s = 0.0; var t = 0.0;
  for (var i = gid.x; i < ${n}u; i = i + nw.x * 256u) { let g = G[i]; if (i < ${split}u) { s = s + g * g; } else { t = t + g * g; } }
  red[li] = s; workgroupBarrier();
  for (var st = 128u; st > 0u; st = st >> 1u) { if (li < st) { red[li] = red[li] + red[li + st]; } workgroupBarrier(); }
  if (li == 0u) { SP[wg.x] = red[0]; }
  workgroupBarrier(); red[li] = t; workgroupBarrier();
  for (var st = 128u; st > 0u; st = st >> 1u) { if (li < st) { red[li] = red[li] + red[li + st]; } workgroupBarrier(); }
  if (li == 0u) { SP[${NCH}u + wg.x] = red[0]; }
}`;
const K_FIN = HDR + declare([DU, ['SP', 'r'], ['PA', 'r'], ['GN', 'rw'], ['MET', 'rw'], ['D1', 'r'], ['V', 'r']]) + `
var<workgroup> red: array<f32, 256>;
fn rsum(li: u32) -> f32 { workgroupBarrier(); for (var st = 128u; st > 0u; st = st >> 1u) { if (li < st) { red[li] = red[li] + red[li + st]; } workgroupBarrier(); } let r = red[0]; workgroupBarrier(); return r; }
@compute @workgroup_size(256)
fn main(@builtin(local_invocation_index) li: u32) {
  var s0 = 0.0; if (li < ${NCH}u) { s0 = SP[li]; } red[li] = s0; let ss = rsum(li);
  var s1 = 0.0; if (li < ${NCH}u) { s1 = SP[${NCH}u + li]; } red[li] = s1; let sv = rsum(li);
  var a = 0.0; for (var b = li; b < D.B; b = b + 256u) { a = a + PA[b * 3u]; } red[li] = a; let pol = rsum(li);
  var c = 0.0; for (var b = li; b < D.B; b = b + 256u) { c = c + PA[b * 3u + 1u]; } red[li] = c; let val = rsum(li);
  var cc = 0.0; var cn = 0.0; for (var b = li; b < D.B; b = b + 256u) { let x = PA[b * 3u + 2u]; if (x >= 0.0) { cn = cn + 1.0; cc = cc + x; } } red[li] = cc; let nclip = rsum(li); red[li] = cn; let nppo = rsum(li);     // PPO 样本里被裁剪的比例
  var na = 0.0; for (var i = li; i < D.B * 64u; i = i + 256u) { if (D1[i] > 0.0) { na = na + 1.0; } } red[li] = na; let nact = rsum(li);     // 诊断：d1 的 64 个单元有多少是活的
  var av = 0.0; for (var b = li; b < D.B; b = b + 256u) { av = av + abs(V[b]); } red[li] = av; let sav = rsum(li);                            // 诊断：价值输出的平均绝对值（≈0 说明输出恒定）
  if (li == 0u) {
    let gn = sqrt(ss); let gv = sqrt(sv); let bad = ${isBad('gn')} || ${isBad('gv')} || ${isBad('pol')} || ${isBad('val')};
    GN[0] = gn; GN[1] = select(0.0, 1.0, bad); GN[2] = gv;
    if (bad) { MET[4] = MET[4] + 1.0; } else { MET[0] = MET[0] + pol; MET[1] = MET[1] + val; MET[2] = MET[2] + gn; MET[3] = MET[3] + 1.0; MET[5] = MET[5] + nact / f32(D.B * 64u); MET[6] = MET[6] + sav / f32(D.B); MET[7] = MET[7] + gv; MET[8] = MET[8] + nclip; MET[9] = MET[9] + nppo; }
  }
}`;
const K_ADAM = HDR + declare([['A', 'u', 'AU'], ['GN', 'r'], ['G', 'r'], ['W', 'rw'], ['M1', 'rw'], ['M2', 'rw']]) + `
${GRID}
  if (GN[1] != 0.0) { return; }
  let sc = min(1.0, A.clip / (GN[0] + 1e-6)); let sv = min(1.0, A.clip / (GN[2] + 1e-6));     // 主干+策略、价值头各自按自己的梯度范数裁剪
  for (var i = gid.x; i < A.n; i = i + nw.x * 256u) {
    let g = G[i] * select(sc, sv, i >= A.split);
    let m = A.b1 * M1[i] + (1.0 - A.b1) * g; let v = A.b2 * M2[i] + (1.0 - A.b2) * g * g;
    M1[i] = m; M2[i] = v; W[i] = W[i] - A.lr * A.c1 * m / (sqrt(v * A.c2) + A.eps);
  }
}`;
// 权重滑动平均（EMA）：WE += a·(W − WE)。验证、对局、导出都用平均权重，比当前权重稳、准（学习率还高时差得最明显）
const K_EMA = HDR + declare([['E', 'u', 'EU'], ['GN', 'r'], ['W', 'r'], ['WE', 'rw']]) + `
${GRID}
  if (GN[1] != 0.0) { return; }
  for (var i = gid.x; i < E.n; i = i + nw.x * 256u) { WE[i] = WE[i] + E.a * (W[i] - WE[i]); }
}`;
const EMA_DECAY = 0.999, EVN = 4096;     // EVN：一次验证最多多少个样本（evaluateBoth 用两倍的空间）

// ---------- 设备 ----------
async function createDevice() {
  if (typeof navigator === 'undefined' || !navigator.gpu) throw Error('这个浏览器没有 WebGPU（需要 iPadOS 26 的 Safari，或在 设置 › Safari › 高级 › 功能标志 里打开 WebGPU）');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw Error('WebGPU 没有可用的 GPU 适配器');
  const lim = adapter.limits, G1 = 1 << 30;
  const device = await adapter.requestDevice({ requiredLimits: {
    maxStorageBufferBindingSize: Math.min(lim.maxStorageBufferBindingSize, G1), maxBufferSize: Math.min(lim.maxBufferSize, G1) } });
  const info = adapter.info ? [adapter.info.vendor, adapter.info.architecture, adapter.info.device, adapter.info.description].filter(Boolean).join(' ') : '';
  return { adapter, device, info, limits: { maxBufferSize: device.limits.maxBufferSize, maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize } };
}

// ---------- 引擎 ----------
class Engine {
  static async create(device, cfg, Bcap) { const e = new Engine(device, cfg, Bcap); await e._build(); return e; }
  constructor(device, cfg, Bcap) {
    this.dev = device; this.cfg = Object.assign({}, cfg); this.Bcap = Bcap; this.lay = layout(cfg); this.n = this.lay.n; this.nc = inC(cfg);
    this.split = this.lay.net.d1.w.off;     // 价值头参数（d1、d2、vs、vo）在布局里是连续的最后一段 [split, n)
    this.bytes = 0; this.buffers = []; this.t = 0; this.pipes = new Map(); this._si = 0; this._pending = null; this.dead = false;
    this.vw = 1; this.vb = 1; this.vp = 1;     // 价值损失权重 / 价值头回传进主干的比例（setValueCfg 设置）
  }
  _buf(bytes, usage) {
    const size = Math.max(16, Math.ceil(bytes / 16) * 16);
    if (size > this.dev.limits.maxBufferSize) throw Error('单个缓冲 ' + (size / 1048576).toFixed(0) + 'MB 超过设备上限，请减小批大小');
    const b = this.dev.createBuffer({ size, usage: usage || (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC) });
    this.buffers.push(b); this.bytes += size; return b;
  }
  _uni(bytes) { return this._buf(bytes, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST); }
  async _pipe(code) {
    let p = this.pipes.get(code); if (p) return p;
    const mod = this.dev.createShaderModule({ code });
    if (mod.getCompilationInfo) { const ci = await mod.getCompilationInfo(); const errs = ci.messages.filter(m => m.type === 'error'); if (errs.length) throw Error('着色器编译失败：' + errs.map(m => m.lineNum + ':' + m.linePos + ' ' + m.message).join(' | ')); }
    p = this.dev.createComputePipelineAsync({ layout: 'auto', compute: { module: mod, entryPoint: 'main' } });
    this.pipes.set(code, p); return p;
  }
  async _build() {
    const dev = this.dev;
    dev.pushErrorScope('out-of-memory'); dev.pushErrorScope('validation');
    let thrown = null;
    try { await this._buildInner(); } catch (e) { thrown = e; }
    const e1 = await dev.popErrorScope(), e2 = await dev.popErrorScope();
    if (thrown || e1 || e2) { this.destroy(); throw thrown || Error('建模型时 GPU 报错：' + ((e1 || e2).message || e1 || e2)); }
    this.setWeights(initWeights(this.cfg));
    this.resetAdam();
  }
  async _buildInner() {
    const dev = this.dev, { net } = this.lay, C = net.C, B = this.Bcap, M = B * P * P, S = 4;
    // 参数 / 梯度 / Adam
    this.W = this._buf(this.n * S); this.G = this._buf(this.n * S); this.M1 = this._buf(this.n * S); this.M2 = this._buf(this.n * S);
    this.WE = this._buf(this.n * S); this.WT = this._buf(this.n * S);
    this.bD = this._uni(48); this.bA = this._uni(48); this.bE = this._uni(16);
    const act = () => this._buf(M * C * S);
    this.XC = this._buf(M * this.nc * S); this.SM = this._buf(B * SMW * S); this.MK = this._buf(M * S); this.NB = this._buf(M * 9 * S);
    this.h0 = act();
    for (const blk of net.blocks) { blk.a = act(); blk.hn = act(); if (blk.gp) { blk.hg = act(); blk.pg = this._buf(B * 2 * C * S); blk.am = this._buf(B * C * S); blk.gb = this._buf(B * C * S); } }
    this.PH = act(); this.LG = this._buf(M * 8 * S); this.DL = this._buf(M * 8 * S); this.gX = act(); this.gY = act();
    this.PO = this._buf(B * 2 * C * S); this.AMv = this._buf(B * C * S); this.D1 = this._buf(B * 64 * S); this.V = this._buf(B * S);
    this.DP1 = this._buf(B * 64 * S); this.DP2 = this._buf(B * S); this.DPO = this._buf(B * 2 * C * S); this.DGB = this._buf(B * C * S); this.DPG = this._buf(B * 2 * C * S);
    this.PA = this._buf(B * 3 * S);
    const kmax = Math.max(...[net.stem, ...net.blocks.flatMap(b => [b.c1, b.c2]), net.ph, net.pol].map(c => (c.k * c.k * c.cin + 1) * c.cout));
    this.PT = this._buf(NCH * kmax * S); this.SP = this._buf(2 * NCH * S); this.GN = this._buf(4 * S); this.MET = this._buf(12 * S);
    this.EV = this._buf(2 * EVN * 4 * S);
    this.stage = [0, 1, 2].map(() => this._buf(48, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST));
    // 每层的偏移量（常量，写一次）
    const layU = (w, b, w2, b2, w3, w4) => { const u = this._uni(32); dev.queue.writeBuffer(u, 0, new Uint32Array([w, b, w2 || 0, b2 || 0, w3 || 0, w4 || 0, 0, 0])); return u; };
    const convs = [net.stem, ...net.blocks.flatMap(b => [b.c1, b.c2]), net.ph, net.pol];
    for (const c of convs) c.u = layU(c.w.off, c.b.off);
    for (const b of net.blocks) if (b.gp) b.gp.u = layU(b.gp.w.off, b.gp.b.off);
    net.d1.u = layU(net.d1.w.off, net.d1.b.off, net.d2.w.off, net.d2.b.off, net.vs.off, net.vo.off); net.d2.u = layU(net.d2.w.off, net.d2.b.off);
    dev.queue.writeBuffer(net.d1.u, 24, new Float32Array([this.vp]));      // Lay.z0 = vp（f32）
    // ---- 命令表 ----
    const F = [], T = [], E = [], self = this;
    const ceil = (a, b) => Math.ceil(a / b), ew = (d, c) => [Math.min(ceil(d.M * c, 256), 16384)];
    const op = async (list, code, bufs, grid) => {
      const pipe = await this._pipe(code);
      const bg = dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: bufs.map((buffer, binding) => ({ binding, resource: { buffer } })) });
      list.push({ pipe, bg, grid });
    };
    const conv = (list, c, X, Y, o) => op(list, convKernel('f', c.cin, c.cout, o), [this.bD, c.u, X, this.W, this.NB, this.MK, ...(o.res ? [o.res] : []), Y], d => [ceil(d.M, 64), c.cout / tileN(c.cout)]);
    const convB = (list, c, G, Y, o) => op(list, convKernel('b', c.cout, c.cin, o), [this.bD, c.u, G, this.W, this.NB, ...(o.gate ? [o.gate] : []), Y], d => [ceil(d.M, 64), c.cin / tileN(c.cin)]);
    const convW = async (list, c, X, G) => {
      const taps = c.k * c.k, K = taps * c.cin;
      await op(list, convWKernel(c.cin, c.cout, taps), [this.bD, X, G, ...(taps === 9 ? [this.NB] : []), this.PT], d => [ceil(K + 1, 64), c.cout / tileN(c.cout), d.nch]);
      await op(list, wredKernel(K, c.cout), [this.bD, c.u, this.PT, this.G], () => [ceil((K + 1) * c.cout, 64)]);
    };
    // 正向
    await op(F, prepKernel(this.nc), [this.bD, this.XC, this.MK, this.NB], d => [ceil(d.M, 64)]);
    await conv(F, net.stem, this.XC, this.h0, { relu: true });
    let h = this.h0;
    for (const blk of net.blocks) {
      blk.hin = h;
      await conv(F, blk.c1, h, blk.a, { relu: true });
      await conv(F, blk.c2, blk.a, blk.hn, { res: h });
      h = blk.hn;
      if (blk.gp) {
        await op(F, poolF(C), [this.bD, blk.hn, this.SM, blk.pg, blk.am], d => [d.B]);
        await op(F, gpF1(C), [this.bD, blk.gp.u, blk.pg, this.W, blk.gb], d => [ceil(d.B * C, 64)]);
        await op(F, gpF2(C), [this.bD, blk.hn, this.MK, blk.gb, blk.hg], d => ew(d, C));
        h = blk.hg;
      }
    }
    this.hF = h;
    await conv(F, net.ph, h, this.PH, { relu: true });
    await op(F, polF(C), [this.bD, net.pol.u, this.PH, this.W, this.LG], d => ew(d, 8));
    await op(F, poolF(C), [this.bD, h, this.SM, this.PO, this.AMv], d => [d.B]);
    await op(F, headF(C), [net.d1.u, this.PO, this.W, this.D1, this.V, this.SM], d => [d.B]);
    // 评估
    await op(E, lossKernel(true), [this.bD, this.LG, this.SM, this.NB, this.MK, this.V, this.EV], d => [d.B]);
    // 反传
    await op(T, lossKernel(false), [this.bD, this.LG, this.SM, this.NB, this.MK, this.V, this.DL, this.PA], d => [d.B]);
    await op(T, headB(C), [this.bD, net.d1.u, this.SM, this.V, this.D1, this.W, this.DP1, this.DP2, this.DPO], d => [d.B]);
    await op(T, denseW(2 * C, 64, true), [this.bD, net.d1.u, this.PO, this.DP1, this.G], () => [ceil(2 * C * 64 + 64, 64)]);
    await op(T, denseW(64, 1), [this.bD, net.d2.u, this.D1, this.DP2, this.G], () => [ceil(65, 64)]);
    await op(T, vsGrad, [this.bD, net.d1.u, this.SM, this.DP1, this.DP2, this.G], () => [ceil(NSV * 64 + NSV, 64)]);
    await op(T, polB(C), [this.bD, net.pol.u, this.DL, this.W, this.PH, this.gY], d => ew(d, C));
    await convW(T, net.pol, this.PH, this.DL);
    await convW(T, net.ph, h, this.gY);
    await op(T, poolB(C, false, false), [this.bD, this.MK, this.SM, this.DPO, this.AMv, this.gX], d => ew(d, C));
    await convB(T, net.ph, this.gY, this.gX, { res: true, gate: h });
    for (let i = net.blocks.length - 1; i >= 0; i--) {
      const blk = net.blocks[i];
      if (blk.gp) {
        await op(T, gpB1(C), [this.bD, blk.gp.u, this.gX, this.MK, this.W, this.DGB, this.DPG], d => [d.B]);
        await op(T, denseW(2 * C, C), [this.bD, blk.gp.u, blk.pg, this.DGB, this.G], () => [ceil(2 * C * C + C, 64)]);
        await op(T, poolB(C, true, true), [this.bD, this.MK, this.SM, this.DPG, blk.am, blk.hn, this.gX], d => ew(d, C));
      }
      await convW(T, blk.c2, blk.a, this.gX);
      await convB(T, blk.c2, this.gX, this.gY, { gate: blk.a });
      await convW(T, blk.c1, blk.hin, this.gY);
      await convB(T, blk.c1, this.gY, this.gX, { res: true, gate: blk.hin });
    }
    await convW(T, net.stem, this.XC, this.gX);
    await op(T, K_SSQ(this.n, this.split), [this.G, this.SP], () => [NCH]);
    await op(T, K_FIN, [this.bD, this.SP, this.PA, this.GN, this.MET, this.D1, this.V], () => [1]);
    await op(T, K_ADAM, [this.bA, this.GN, this.G, this.W, this.M1, this.M2], () => [Math.min(ceil(this.n, 256), 4096)]);
    await op(T, K_EMA, [this.bE, this.GN, this.W, this.WE], () => [Math.min(ceil(this.n, 256), 4096)]);
    this.ops = { fwd: F, train: F.concat(T), eval: F.concat(E) };
  }
  // ----- 参数 -----
  // 旧存档/旧权重文件没有 v21 追加的价值头张量（全局标量 → d1 / 输出）：补 0，行为和以前完全一样
  _padFlat(flat, what) {
    if (flat.length === this.n) return flat;
    if (flat.length === this.lay.nBase) { const f = new Float32Array(this.n); f.set(flat); return f; }
    throw Error(what + '大小不匹配：' + flat.length + ' vs ' + this.n);
  }
  setWeights(flatOrList) {
    let flat = flatOrList;
    if (Array.isArray(flatOrList)) {
      const ts = this.lay.tensors, len = flatOrList.length; if (len !== ts.length && len !== ts.length - this.lay.nNew) throw Error('权重个数不匹配：文件 ' + len + ' vs 模型 ' + ts.length);
      flat = new Float32Array(this.n);
      ts.forEach((t, i) => { if (i >= len) return; const a = flatOrList[i]; if (a.length !== t.size) throw Error('第 ' + i + ' 个权重大小不匹配'); flat.set(a, t.off); });
    }
    flat = this._padFlat(flat, '参数');
    this.dev.queue.writeBuffer(this.W, 0, flat); this.dev.queue.writeBuffer(this.WE, 0, flat);     // 平均权重从当前权重开始
  }
  setEma(flat) { if (!flat) throw Error('平均权重大小不匹配'); this.dev.queue.writeBuffer(this.WE, 0, this._padFlat(Float32Array.from(flat), '平均权重')); }
  // vw：价值损失权重；vb：价值梯度回传进主干的比例；vp：价值头读主干特征的强度（0 = 只读全局标量）
  setValueCfg(vw, vb, vp) {
    const ok = (x) => isFinite(x) && x >= 0;
    this.vw = ok(vw) ? +vw : 1; this.vb = ok(vb) ? +vb : 1; if (vp !== undefined) this.vp = ok(vp) ? +vp : 1;
    if (this.lay && this.lay.net.d1.u) this.dev.queue.writeBuffer(this.lay.net.d1.u, 24, new Float32Array([this.vp]));
  }
  // 在 fn 运行期间用平均权重替换当前权重（GPU 上拷贝，命令按顺序执行，不影响训练状态）
  async withEma(fn) {
    const nb = this.n * 4; let enc = this.dev.createCommandEncoder();
    enc.copyBufferToBuffer(this.W, 0, this.WT, 0, nb); enc.copyBufferToBuffer(this.WE, 0, this.W, 0, nb); this.dev.queue.submit([enc.finish()]);
    try { return await fn(); }
    finally { enc = this.dev.createCommandEncoder(); enc.copyBufferToBuffer(this.WT, 0, this.W, 0, nb); this.dev.queue.submit([enc.finish()]); }
  }
  resetAdam() { const z = new Float32Array(this.n); this.dev.queue.writeBuffer(this.M1, 0, z); this.dev.queue.writeBuffer(this.M2, 0, z); this.t = 0; }
  setAdam(s) {
    if (!s || !s.m || !s.v) throw Error('Adam 状态大小不匹配');
    this.dev.queue.writeBuffer(this.M1, 0, this._padFlat(Float32Array.from(s.m), 'Adam m')); this.dev.queue.writeBuffer(this.M2, 0, this._padFlat(Float32Array.from(s.v), 'Adam v')); this.t = s.t | 0;
  }
  async _read(parts) {     // parts: [[buffer, floatOffset, floats], ...] → 一次 mapAsync 读回
    const total = parts.reduce((s, p) => s + p[2], 0), st = this.dev.createBuffer({ size: Math.max(16, total * 4), usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = this.dev.createCommandEncoder(); let o = 0;
    for (const [b, off, len] of parts) { enc.copyBufferToBuffer(b, off * 4, st, o * 4, len * 4); o += len; }
    this.dev.queue.submit([enc.finish()]);
    try { await st.mapAsync(GPUMapMode.READ); const out = new Float32Array(st.getMappedRange().slice(0, total * 4)); st.unmap(); return out; }
    finally { st.destroy(); }
  }
  async snapshot() {     // 权重（按层切开）+ Adam + 平均权重（ema：整块；emaW：按层切开，导出用）
    const n = this.n, a = await this._read([[this.W, 0, n], [this.M1, 0, n], [this.M2, 0, n], [this.WE, 0, n]]);
    const split = (o) => this.lay.tensors.map(t => ({ shape: t.shape.slice(), data: a.slice(o + t.off, o + t.off + t.size) }));
    return { w: split(0), adam: { m: a.slice(n, 2 * n), v: a.slice(2 * n, 3 * n), t: this.t }, ema: a.slice(3 * n, 4 * n), emaW: split(3 * n) };
  }
  // ----- 运行 -----
  _dims(batch, eoff) {
    const B = batch.B, hh = batch.hh, ww = batch.ww, hw = hh * ww, M = B * hw;
    if (B > this.Bcap) throw Error('这一批 ' + B + ' 超过引擎容量 ' + this.Bcap);
    if (batch.nc && batch.nc !== this.nc) throw Error('输入通道数不匹配：数据 ' + batch.nc + '，模型 ' + this.nc);
    const mc = Math.max(16, Math.ceil(M / NCH / 16) * 16), nch = Math.ceil(M / mc);
    const d = { B, hh, ww, hw, M, nch, mc }, buf = new ArrayBuffer(48), u = new Uint32Array(buf), f = new Float32Array(buf);
    u.set([B, hh, ww, hw, M, nch, mc, eoff || 0]); f[8] = batch.denom || 1; f[9] = 1 / B; f[10] = this.vw; f[11] = this.vb;
    const q = this.dev.queue;
    q.writeBuffer(this.bD, 0, buf);
    q.writeBuffer(this.XC, 0, batch.x, 0, M * this.nc);
    q.writeBuffer(this.SM, 0, batch.sm, 0, B * SMW);
    return d;
  }
  _run(ops, d, extra) {
    const enc = this.dev.createCommandEncoder(), pass = enc.beginComputePass();
    for (const o of ops) { const g = o.grid(d); if (!(g[0] > 0)) continue; pass.setPipeline(o.pipe); pass.setBindGroup(0, o.bg); pass.dispatchWorkgroups(g[0], g[1] || 1, g[2] || 1); }
    pass.end(); if (extra) extra(enc); this.dev.queue.submit([enc.finish()]);
  }
  // 一步训练：只排队，不等 GPU。lr 已含预热/衰减；clip = 梯度范数上限
  trainStep(batch, lr, clip) {
    const d = this._dims(batch);
    this.t++; const b1 = 0.9, b2 = 0.999, au = new ArrayBuffer(48), f = new Float32Array(au);
    f.set([lr, 1 / (1 - Math.pow(b1, this.t)), 1 / (1 - Math.pow(b2, this.t)), clip == null ? 1 : clip, b1, b2, 1e-7]); new Uint32Array(au)[7] = this.n; new Uint32Array(au)[8] = this.split;
    this.dev.queue.writeBuffer(this.bA, 0, au);
    const dec = Math.min(EMA_DECAY, (1 + this.t) / (10 + this.t)), eu = new ArrayBuffer(16); new Float32Array(eu)[0] = 1 - dec; new Uint32Array(eu)[1] = this.n;
    this.dev.queue.writeBuffer(this.bE, 0, eu);
    this._run(this.ops.train, d);
  }
  // 读回自上次以来的平均损失。流水线：返回的是“上一次”调用排队的读数，GPU 不会因此空等。
  // 返回 null 表示还没有读数；{pol,val,gnorm,steps,bad}
  async sync(wait) {
    const st = this.stage[this._si++ % 3], enc = this.dev.createCommandEncoder();
    enc.copyBufferToBuffer(this.MET, 0, st, 0, 48); this.dev.queue.submit([enc.finish()]);
    this.dev.queue.writeBuffer(this.MET, 0, new Float32Array(12));
    const prom = st.mapAsync(GPUMapMode.READ).then(() => { const a = new Float32Array(st.getMappedRange().slice(0)); st.unmap(); const k = Math.max(1, a[3]); return { pol: a[0] / k, val: a[1] / k, gnorm: a[2] / k, steps: a[3], bad: a[4], act: a[5] / k, absV: a[6] / k, gnV: a[7] / k, clipN: a[8], ppoN: a[9] }; });
    const prev = this._pending; this._pending = prom;
    if (wait) { if (prev) await prev; this._pending = null; return prom; }
    return prev ? prev : null;
  }
  async finish() { const r = await this.sync(true); return r; }
  // 验证：batches 是可迭代的批（每批 ≤ Bcap）。全部排队后一次读回。
  // 价值指标：vAcc（符号对不对）、vMse，以及不用网络的两个基线：只看谁兵多（base.army）、只看谁地多（base.land），用同一批局面算，方便对照
  _valSummary(ev, base, off, vt, sA, sT) {
    let nPol = 0, top1 = 0, top5 = 0, pol = 0, vAcc = 0, vMse = 0, bA = 0, bT = 0;
    for (let i = 0; i < off; i++) {
      const j = (base + i) * 4, nll = ev[j], rank = ev[j + 1], v = ev[j + 2], w = ev[j + 3];
      if (w > 0) { nPol++; pol += nll; if (rank < 0.5) top1++; if (rank < 4.5) top5++; }
      if ((v > 0) === (vt[i] > 0)) vAcc++; vMse += (v - vt[i]) ** 2;
      bA += sA[i] === 0 ? 0.5 : ((sA[i] > 0) === (vt[i] > 0) ? 1 : 0); bT += sT[i] === 0 ? 0.5 : ((sT[i] > 0) === (vt[i] > 0) ? 1 : 0);
    }
    const k = Math.max(1, off);
    return { top1: top1 / Math.max(1, nPol), top5: top5 / Math.max(1, nPol), pol: pol / Math.max(1, nPol), vAcc: vAcc / k, vMse: vMse / k, n: off, nPol, base: { army: bA / k, land: bT / k } };
  }
  async evaluate(batches, cancel) {
    let off = 0; const vt = [], sA = [], sT = [];
    for (const batch of batches) {
      if (cancel && cancel()) return null;
      if (off + batch.B > EVN) break;
      const d = this._dims(batch, off); this._run(this.ops.eval, d);
      for (let i = 0; i < batch.B; i++) { vt.push(batch.smf[i * SMW + 2]); sA.push(batch.smf[i * SMW + SCB]); sT.push(batch.smf[i * SMW + SCB + 2]); }
      off += batch.B;
      await new Promise(r => setTimeout(r, 0));
    }
    const ev = await this._read([[this.EV, 0, off * 4]]);
    return this._valSummary(ev, 0, off, vt, sA, sT);
  }
  // 一遍验证同时算当前权重和平均权重（每批只上传一次数据、CPU 只生成一次）。返回 { raw, ema }，格式同 evaluate
  async evaluateBoth(batches, cancel) {
    let off = 0; const vt = [], sA = [], sT = [], nb = this.n * 4, q = this.dev.queue, eo = new Uint32Array(1);
    const swap = (a, b) => { const enc = this.dev.createCommandEncoder(); enc.copyBufferToBuffer(a, 0, this.WT, 0, nb); enc.copyBufferToBuffer(b, 0, a, 0, nb); enc.copyBufferToBuffer(this.WT, 0, b, 0, nb); q.submit([enc.finish()]); };
    for (const batch of batches) {
      if (cancel && cancel()) return null;
      if (off + batch.B > EVN) break;
      const d = this._dims(batch, off); this._run(this.ops.eval, d);         // 当前权重 → EV[off..]
      eo[0] = EVN + off; q.writeBuffer(this.bD, 28, eo);
      swap(this.W, this.WE); this._run(this.ops.eval, d); swap(this.W, this.WE);     // 平均权重 → EV[EVN+off..]，再换回来
      for (let i = 0; i < batch.B; i++) { vt.push(batch.smf[i * SMW + 2]); sA.push(batch.smf[i * SMW + SCB]); sT.push(batch.smf[i * SMW + SCB + 2]); }
      off += batch.B;
      await new Promise(r => setTimeout(r, 0));
    }
    const ev = await this._read([[this.EV, 0, off * 4], [this.EV, EVN * 4, off * 4]]);
    return { raw: this._valSummary(ev, 0, off, vt, sA, sT), ema: this._valSummary(ev, off, off, vt, sA, sT) };
  }
  // 推理：返回紧凑 logits [B, hh, ww, 8] 和价值 [B]
  async predict(batch) {
    const d = this._dims(batch); this._run(this.ops.fwd, d);
    const a = await this._read([[this.LG, 0, d.M * 8], [this.V, 0, d.B]]);
    return { logits: a.subarray(0, d.M * 8), v: a.subarray(d.M * 8) };
  }
  async readBuffer(name, len) { return this._read([[this[name], 0, len]]); }   // 调试/测试用
  destroy() { this.dead = true; for (const b of this.buffers) { try { b.destroy(); } catch (e) {} } this.buffers = []; this.bytes = 0; }
}

const GEngine = { P, NC, NCF, NCF2, NSV, SCB, SPO, PPO_EPS, inC, SMW, EMA_DECAY, PRESETS, layout, paramCount, initWeights, memEstimate, createDevice, Engine, mulberry32, _kernels: { convKernel, convWKernel, lossKernel } };
if (typeof module !== 'undefined' && module.exports) module.exports = GEngine; else root.GEngine = GEngine;
})(typeof self !== 'undefined' ? self : this);
