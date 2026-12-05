/* nn.js — gen2 手写 WebGPU 训练引擎：U-Net 全卷积网络（24 → 12 → 6 → 12 → 24）、Adam、EMA、冻结主干、GPU 上采样动作。
 * 激活一律 NHWC、通道数是 4 的倍数（vec4）。权重平铺在一个 f32 缓冲里，每个张量 = [K 行][cout] 权重 + [cout] 偏置（连续），
 * 偏移量对齐到 4。输出头（策略头 + 价值头）放在最后，“冻结主干”时只更新 [headLo, n) 这一段。
 * 三套权重：W（当前，训练用）、WE（平均权重 EMA，评估/观看/导出用）、WO（对手，从 CPU 载入）。 */
(function (root) {
'use strict';
const S = 24, N0 = 576, N1 = 144, N2 = 36, NC = 44, NK = 9, NA = N0 * NK, MW = Math.ceil(NA / 32), SIW = 8, PCH = 256, HV = 64;
const PRESETS = { M: { name: 'M', C: [48, 64, 96] }, S: { name: 'S', C: [32, 48, 64] } };

// ---------- 参数布局 ----------
function layout(cfg) {
  const [C0, C1, C2] = cfg.C, T = []; let off = 0;
  const al = () => { off = (off + 3) & ~3; };
  const conv = (name, cin, cout, ks, s, scale, lev) => { al(); const K = ks * ks * cin, t = { name, kind: 'conv', cin, cout, ks, s, K, off, size: (K + 1) * cout, scale, lev }; off += t.size; T.push(t); return t; };
  const dense = (name, I, O, init) => { al(); const t = { name, kind: 'dense', I, O, off, size: (I + 1) * O, init }; off += t.size; T.push(t); return t; };
  const blk = (name, C, lev) => ({ c1: conv(name + '.c1', C, C, 3, 1, 2, lev), c2: conv(name + '.c2', C, C, 3, 1, 0.2, lev) });
  const L = {};
  L.stem = conv('stem', NC, C0, 3, 1, 2, 0);
  L.e0 = [blk('e0a', C0, 0), blk('e0b', C0, 0)];
  L.d1 = conv('down1', C0, C1, 3, 2, 2, 1);
  L.e1 = [blk('e1a', C1, 1), blk('e1b', C1, 1)];
  L.d2 = conv('down2', C1, C2, 3, 2, 2, 2);
  L.e2 = [blk('e2a', C2, 2), blk('e2b', C2, 2)];
  L.gp = dense('gpool', C2, C2, 'zeros');
  L.u2 = conv('up2', C2, C1, 3, 1, 2, 1);
  L.dc1 = blk('dec1', C1, 1);
  L.u1 = conv('up1', C1, C0, 3, 1, 2, 0);
  L.dc0 = blk('dec0', C0, 0);
  al(); const headLo = off;
  L.ph1 = conv('pol1', C0, C0, 3, 1, 2, 0);
  L.ph2 = conv('pol2', C0, 12, 1, 1, 0.5, 0);
  L.v1 = dense('val1', C2, HV, 'glorot');
  L.v2 = dense('val2', HV, 1, 'glorot');
  al();
  return { L, T, n: off, headLo, C: cfg.C };
}
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function initWeights(cfg, seed) {
  const lay = layout(cfg), W = new Float32Array(lay.n), rng = mulberry32(seed == null ? (Math.random() * 2 ** 31) | 0 : seed);
  for (const t of lay.T) {
    if (t.kind === 'conv') { const lim = Math.sqrt(3 * t.scale / t.K); for (let i = 0; i < t.K * t.cout; i++) W[t.off + i] = (rng() * 2 - 1) * lim; }
    else if (t.init === 'glorot') { const lim = Math.sqrt(6 / (t.I + t.O)); for (let i = 0; i < t.I * t.O; i++) W[t.off + i] = (rng() * 2 - 1) * lim; }
  }
  return W;
}

// ---------- WGSL ----------
const U_D = 'struct Dm { B: u32, z1: u32, z2: u32, z3: u32 };\n@group(0) @binding(0) var<uniform> D: Dm;\n';
const IDX = 'let idx = gid.x + gid.y * nw.x * 64u;';
const MAIN = '@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nw: vec3<u32>)';
const CV = 'struct Cv { cin: u32, cout: u32, ks: u32, s: u32, hi: u32, wi: u32, ho: u32, wo: u32, woff: u32, z0: u32, z1: u32, z2: u32 };\n@group(0) @binding(1) var<uniform> L: Cv;\n';
const sb = (i, name, rw, t) => `@group(0) @binding(${i}) var<storage, ${rw ? 'read_write' : 'read'}> ${name}: array<${t || 'vec4<f32>'}>;\n`;

// 卷积都按“一个线程算一行里连续 6 个格子”分块：读进来的一组权重给 6 个格子共用（24/12/6 都能被 6 整除）
const PX = 6, rep = (f) => Array.from({ length: PX }, (_, p) => f(p)).join('\n');
function kConvF(res, relu) {
  return U_D + CV + sb(2, 'X') + sb(3, 'Wt') + (res ? sb(4, 'R') : '') + sb(res ? 5 : 4, 'Y', true) + MAIN + ` {
  ${IDX}
  let co4n = L.cout / 4u; let nseg = L.wo / ${PX}u; let total = D.B * L.ho * nseg * co4n; if (idx >= total) { return; }
  let co4 = idx % co4n; let sg = idx / co4n; let row = sg / nseg; let xs = (sg % nseg) * ${PX}u; let b = row / L.ho; let yo = row % L.ho;
  let cin4 = L.cin / 4u; let pad = (L.ks - 1u) / 2u; let iw = i32(L.wi);
  let bias = Wt[(L.woff + L.ks * L.ks * L.cin * L.cout) / 4u + co4];
${rep(p => `  var a${p} = bias;`)}
  for (var ty = 0u; ty < L.ks; ty = ty + 1u) {
    let yi = i32(yo * L.s + ty) - i32(pad); if (yi < 0 || yi >= i32(L.hi)) { continue; }
    let rb = (b * L.hi + u32(yi)) * L.wi;
    for (var tx = 0u; tx < L.ks; tx = tx + 1u) {
${rep(p => `      let x${p}i = i32((xs + ${p}u) * L.s + tx) - i32(pad); let f${p} = select(0.0, 1.0, x${p}i >= 0 && x${p}i < iw); let i${p} = (rb + u32(clamp(x${p}i, 0, iw - 1))) * cin4;`)}
      let wb = L.woff / 4u + (ty * L.ks + tx) * L.cin * co4n + co4;
      for (var c4 = 0u; c4 < cin4; c4 = c4 + 1u) {
        let wi = wb + c4 * 4u * co4n; let w0 = Wt[wi]; let w1 = Wt[wi + co4n]; let w2 = Wt[wi + 2u * co4n]; let w3 = Wt[wi + 3u * co4n];
${rep(p => `        { let x = X[i${p} + c4] * f${p}; a${p} = a${p} + x.x * w0 + x.y * w1 + x.z * w2 + x.w * w3; }`)}
      }
    }
  }
  let ob = (row * L.wo + xs) * co4n + co4;
${rep(p => `  { var v = a${p};${res ? ` v = v + R[ob + ${p}u * co4n];` : ''}${relu ? ' v = max(v, vec4<f32>(0.0));' : ''} Y[ob + ${p}u * co4n] = v; }`)}
}`;
}
function kConvB(acc) {      // 对输入求导（支持步长 2）
  return U_D + CV + sb(2, 'DY') + sb(3, 'Wt') + sb(4, 'DX', true) + MAIN + ` {
  ${IDX}
  let ci4n = L.cin / 4u; let co4n = L.cout / 4u; let nseg = L.wi / ${PX}u; let total = D.B * L.hi * nseg * ci4n; if (idx >= total) { return; }
  let ci4 = idx % ci4n; let sg = idx / ci4n; let row = sg / nseg; let xs = (sg % nseg) * ${PX}u; let b = row / L.hi; let yi = row % L.hi;
  let pad = (L.ks - 1u) / 2u;
${rep(p => `  var a${p} = vec4<f32>(0.0);`)}
  for (var ty = 0u; ty < L.ks; ty = ty + 1u) {
    let ny = i32(yi + pad) - i32(ty); if (ny < 0) { continue; } if (u32(ny) % L.s != 0u) { continue; } let yo = u32(ny) / L.s; if (yo >= L.ho) { continue; }
    let rb = (b * L.ho + yo) * L.wo;
    for (var tx = 0u; tx < L.ks; tx = tx + 1u) {
${rep(p => `      let n${p} = i32(xs + ${p}u + pad) - i32(tx); let u${p} = u32(max(n${p}, 0)); let v${p} = n${p} >= 0 && (u${p} % L.s) == 0u && (u${p} / L.s) < L.wo; let f${p} = select(0.0, 1.0, v${p}); let d${p} = (rb + select(0u, u${p} / L.s, v${p})) * co4n;`)}
      let wb = L.woff / 4u + ((ty * L.ks + tx) * L.cin + ci4 * 4u) * co4n;
      for (var c = 0u; c < co4n; c = c + 1u) {
        let w0 = Wt[wb + c]; let w1 = Wt[wb + co4n + c]; let w2 = Wt[wb + 2u * co4n + c]; let w3 = Wt[wb + 3u * co4n + c];
${rep(p => `        { let d = DY[d${p} + c] * f${p}; a${p} = a${p} + vec4<f32>(dot(d, w0), dot(d, w1), dot(d, w2), dot(d, w3)); }`)}
      }
    }
  }
  let ob = (row * L.wi + xs) * ci4n + ci4;
${rep(p => acc ? `  DX[ob + ${p}u * ci4n] = DX[ob + ${p}u * ci4n] + a${p};` : `  DX[ob + ${p}u * ci4n] = a${p};`)}
}`;
}
function kConvW() {          // 对权重求导：每个线程算 4 个输入通道 × 4 个输出通道的一小块；按位置分块（每块 256 个位置）先求部分和
  return U_D + CV + sb(2, 'X') + sb(3, 'DY') + sb(4, 'PT', true) + MAIN + ` {
  let ci4n = L.cin / 4u; let co4n = L.cout / 4u; let taps = L.ks * L.ks; let nb = taps * ci4n * co4n; let t = gid.x; if (t >= nb + co4n) { return; }
  let K = taps * L.cin; let ch = gid.y; let P = D.B * L.ho * L.wo; let p0 = ch * ${PCH}u; let p1 = min(P, p0 + ${PCH}u);
  if (t >= nb) { let co4 = t - nb; var s = vec4<f32>(0.0); for (var p = p0; p < p1; p = p + 1u) { s = s + DY[p * co4n + co4]; } PT[(ch * (K + 1u) + K) * co4n + co4] = s; return; }
  let co4 = t % co4n; let r = t / co4n; let ci4 = r % ci4n; let tap = r / ci4n; let ty = tap / L.ks; let tx = tap % L.ks; let pad = (L.ks - 1u) / 2u; let hw = L.ho * L.wo;
  var a0 = vec4<f32>(0.0); var a1 = vec4<f32>(0.0); var a2 = vec4<f32>(0.0); var a3 = vec4<f32>(0.0);
  for (var p = p0; p < p1; p = p + 1u) {
    let b = p / hw; let q = p % hw; let yi = i32((q / L.wo) * L.s + ty) - i32(pad); let xi = i32((q % L.wo) * L.s + tx) - i32(pad);
    if (yi < 0 || yi >= i32(L.hi) || xi < 0 || xi >= i32(L.wi)) { continue; }
    let x = X[((b * L.hi + u32(yi)) * L.wi + u32(xi)) * ci4n + ci4]; let d = DY[p * co4n + co4];
    a0 = a0 + x.x * d; a1 = a1 + x.y * d; a2 = a2 + x.z * d; a3 = a3 + x.w * d;
  }
  let base = (ch * (K + 1u) + tap * L.cin + ci4 * 4u) * co4n + co4;
  PT[base] = a0; PT[base + co4n] = a1; PT[base + 2u * co4n] = a2; PT[base + 3u * co4n] = a3;
}`;
}
function kConvR() {          // 部分和相加，写进梯度（权重和偏置在布局里连续）
  return U_D + CV + sb(2, 'PT') + sb(3, 'G', true) + MAIN + ` {
  ${IDX}
  let co4n = L.cout / 4u; let E = (L.ks * L.ks * L.cin + 1u) * co4n; if (idx >= E) { return; }
  let nch = (D.B * L.ho * L.wo + ${PCH - 1}u) / ${PCH}u; var s = vec4<f32>(0.0);
  for (var c = 0u; c < nch; c = c + 1u) { s = s + PT[c * E + idx]; }
  G[L.woff / 4u + idx] = s;
}`;
}
const DN = 'struct Dn { I: u32, O: u32, off: u32, act: u32 };\n@group(0) @binding(1) var<uniform> L: Dn;\n';
function kDenseF() {
  return U_D + DN + sb(2, 'X', false, 'f32') + sb(3, 'Wt', false, 'f32') + sb(4, 'Y', true, 'f32') + MAIN + ` {
  ${IDX}
  if (idx >= D.B * L.O) { return; } let b = idx / L.O; let o = idx % L.O; var s = Wt[L.off + L.I * L.O + o];
  for (var i = 0u; i < L.I; i = i + 1u) { s = s + X[b * L.I + i] * Wt[L.off + i * L.O + o]; }
  if (L.act == 1u) { s = max(s, 0.0); } Y[idx] = s;
}`;
}
function kDenseB() {
  return U_D + DN + sb(2, 'DY', false, 'f32') + sb(3, 'Wt', false, 'f32') + sb(4, 'DX', true, 'f32') + MAIN + ` {
  ${IDX}
  if (idx >= D.B * L.I) { return; } let b = idx / L.I; let i = idx % L.I; var s = 0.0;
  for (var o = 0u; o < L.O; o = o + 1u) { s = s + DY[b * L.O + o] * Wt[L.off + i * L.O + o]; } DX[idx] = s;
}`;
}
function kDenseW() {
  return U_D + DN + sb(2, 'X', false, 'f32') + sb(3, 'DY', false, 'f32') + sb(4, 'G', true, 'f32') + MAIN + ` {
  ${IDX}
  if (idx >= (L.I + 1u) * L.O) { return; } let i = idx / L.O; let o = idx % L.O; var s = 0.0;
  for (var b = 0u; b < D.B; b = b + 1u) { let x = select(1.0, X[b * L.I + i], i < L.I); s = s + x * DY[b * L.O + o]; } G[L.off + idx] = s;
}`;
}
const EW = 'struct Ew { cnt: u32, hw: u32, c4: u32, z: u32, scale: f32, z1: f32, z2: f32, z3: f32 };\n@group(0) @binding(1) var<uniform> E: Ew;\n';
const kGate = () => U_D + EW + sb(2, 'Dd', true) + sb(3, 'Y') + MAIN + ` { ${IDX} if (idx >= D.B * E.cnt) { return; } Dd[idx] = select(vec4<f32>(0.0), Dd[idx], Y[idx] > vec4<f32>(0.0)); }`;
const kCopy = () => U_D + EW + sb(2, 'Dst', true) + sb(3, 'Src') + MAIN + ` { ${IDX} if (idx >= D.B * E.cnt) { return; } Dst[idx] = Src[idx]; }`;
// 全局均值池化 / 广播加 + relu / 池化的反传（广播加回去）/ 每个通道按格求和
const kPool = () => U_D + EW + sb(2, 'Y') + sb(3, 'Pp', true) + MAIN + ` { ${IDX} if (idx >= D.B * E.c4) { return; } let b = idx / E.c4; let c = idx % E.c4; var s = vec4<f32>(0.0);
  for (var k = 0u; k < E.hw; k = k + 1u) { s = s + Y[(b * E.hw + k) * E.c4 + c]; } Pp[idx] = s * E.scale; }`;
const kBcast = () => U_D + EW + sb(2, 'Y') + sb(3, 'Gg') + sb(4, 'Z', true) + MAIN + ` { ${IDX} if (idx >= D.B * E.cnt) { return; } let b = idx / E.cnt; let c = idx % E.c4;
  Z[idx] = max(Y[idx] + Gg[b * E.c4 + c], vec4<f32>(0.0)); }`;
const kPoolB = () => U_D + EW + sb(2, 'Dd', true) + sb(3, 'Pp') + MAIN + ` { ${IDX} if (idx >= D.B * E.cnt) { return; } let b = idx / E.cnt; let c = idx % E.c4;
  Dd[idx] = Dd[idx] + Pp[b * E.c4 + c] * E.scale; }`;
const kCellSum = () => U_D + EW + sb(2, 'Dd') + sb(3, 'Pp', true) + MAIN + ` { ${IDX} if (idx >= D.B * E.c4) { return; } let b = idx / E.c4; let c = idx % E.c4; var s = vec4<f32>(0.0);
  for (var k = 0u; k < E.hw; k = k + 1u) { s = s + Dd[(b * E.hw + k) * E.c4 + c]; } Pp[idx] = s; }`;
// 最近邻上采样 ×2（E.hw = 低分辨率边长）及其反传
const kUp = () => U_D + EW + sb(2, 'Xl') + sb(3, 'Yh', true) + MAIN + ` { ${IDX} let sh = E.hw * 2u; if (idx >= D.B * sh * sh * E.c4) { return; }
  let c = idx % E.c4; let p = idx / E.c4; let b = p / (sh * sh); let r = p % (sh * sh); let y = r / sh; let x = r % sh;
  Yh[idx] = Xl[((b * E.hw + y / 2u) * E.hw + x / 2u) * E.c4 + c]; }`;
const kUpB = () => U_D + EW + sb(2, 'Dh') + sb(3, 'Dl', true) + MAIN + ` { ${IDX} let sl = E.hw; let sh = sl * 2u; if (idx >= D.B * sl * sl * E.c4) { return; }
  let c = idx % E.c4; let p = idx / E.c4; let b = p / (sl * sl); let r = p % (sl * sl); let y = r / sl; let x = r % sl; let h0 = (b * sh + 2u * y) * sh + 2u * x;
  Dl[idx] = Dh[h0 * E.c4 + c] + Dh[(h0 + 1u) * E.c4 + c] + Dh[(h0 + sh) * E.c4 + c] + Dh[(h0 + sh + 1u) * E.c4 + c]; }`;

// 策略损失：每个样本一个工作组。mode 0 = 模仿（交叉熵 × w），1 = PPO（w = 优势，裁剪 eps）
const LU = 'struct Lu { mode: u32, z0: u32, z1: u32, z2: u32, denom: f32, eps: f32, vcoef: f32, temp: f32 };\n@group(0) @binding(1) var<uniform> LP: Lu;\n';
const RED = `var<workgroup> rv: array<f32, 256>; var<workgroup> ri: array<u32, 256>;
fn bit(m: u32, a: u32) -> bool { return ((MK[m + a / 32u] >> (a % 32u)) & 1u) == 1u; }
fn lg(base: u32, a: u32) -> f32 { return LG[base + (a / ${NK}u) * 12u + a % ${NK}u]; }
fn redMax(li: u32) { workgroupBarrier(); for (var st = 128u; st > 0u; st = st >> 1u) { if (li < st) { if (rv[li + st] > rv[li] || (rv[li + st] == rv[li] && ri[li + st] < ri[li])) { rv[li] = rv[li + st]; ri[li] = ri[li + st]; } } workgroupBarrier(); } }
fn redSum(li: u32) { workgroupBarrier(); for (var st = 128u; st > 0u; st = st >> 1u) { if (li < st) { rv[li] = rv[li] + rv[li + st]; } workgroupBarrier(); } }
`;
function kLoss() {
  return U_D + LU + sb(2, 'LG', false, 'f32') + sb(3, 'MK', false, 'u32') + sb(4, 'SI', false, 'f32') + sb(5, 'DLG', true, 'f32') + sb(6, 'ST', true, 'f32') + RED +
  `@compute @workgroup_size(256) fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let b = wg.x; if (b >= D.B) { return; } let base = b * ${N0 * 12}u; let mb = b * ${MW}u;
  var m = -3.0e38; var mi = 0xffffffffu;
  for (var a = li; a < ${NA}u; a = a + 256u) { if (bit(mb, a)) { let l = lg(base, a); if (l > m) { m = l; mi = a; } } }
  rv[li] = m; ri[li] = mi; redMax(li); let M = rv[0]; let am = ri[0]; workgroupBarrier();
  var s = 0.0; for (var a = li; a < ${NA}u; a = a + 256u) { if (bit(mb, a)) { s = s + exp(lg(base, a) - M); } }
  rv[li] = s; redSum(li); let lse = M + log(rv[0]);
  let t = u32(SI[b * ${SIW}u]); let w = SI[b * ${SIW}u + 1u]; let lp = lg(base, t) - lse;
  var c = w / LP.denom; var clipped = 0.0;
  if (LP.mode == 1u) { let r = exp(clamp(lp - SI[b * ${SIW}u + 2u], -20.0, 20.0));
    if ((w > 0.0 && r > 1.0 + LP.eps) || (w < 0.0 && r < 1.0 - LP.eps)) { c = 0.0; clipped = 1.0; } else { c = w * r / LP.denom; } }
  for (var e = li; e < ${N0 * 12}u; e = e + 256u) {
    let cell = e / 12u; let k = e % 12u; var g = 0.0;
    if (k < ${NK}u) { let a = cell * ${NK}u + k; if (bit(mb, a)) { g = c * (exp(LG[base + e] - lse) - select(0.0, 1.0, a == t)); } }
    DLG[base + e] = g;
  }
  if (li == 0u) { ST[b * 4u] = -lp; ST[b * 4u + 1u] = select(0.0, 1.0, am == t); ST[b * 4u + 2u] = clipped; }
}`;
}
function kValue(train) {     // 价值 = z（线性，夹在 ±4；强化时回报会超出 ±1）；训练时写出 dz
  return U_D + LU + sb(2, 'ZV', false, 'f32') + sb(3, 'SI', false, 'f32') + sb(4, 'V', true, 'f32') + (train ? sb(5, 'DZ', true, 'f32') + sb(6, 'ST', true, 'f32') : '') + MAIN + ` {
  ${IDX}
  ${train ? '' : '_ = LP.mode; _ = SI[0];'}
  if (idx >= D.B) { return; } let v = clamp(ZV[idx], -4.0, 4.0); V[idx] = v;
  ${train ? `let vt = SI[idx * ${SIW}u + 3u]; DZ[idx] = LP.vcoef * 2.0 * (v - vt) / LP.denom; ST[idx * 4u + 3u] = (v - vt) * (v - vt);` : ''}
}`;
}
function kSample() {         // 下棋：GPU 上按温度采样（或取最大），输出 [动作, 温度 1 下的 log 概率, 价值]
  return U_D + LU + sb(2, 'LG', false, 'f32') + sb(3, 'MK', false, 'u32') + sb(4, 'SI', false, 'f32') + sb(5, 'V', false, 'f32') + sb(6, 'OUT', true, 'f32') + RED +
  `var<workgroup> pick: u32;
@compute @workgroup_size(256) fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let b = wg.x; if (b >= D.B) { return; } let base = b * ${N0 * 12}u; let mb = b * ${MW}u;
  var m = -3.0e38; var mi = 0xffffffffu; var mn = -3.0e38; var mni = 0xffffffffu; var pl = -3.0e38; var pli = 0xffffffffu;
  for (var a = li; a < ${NA}u; a = a + 256u) { if (bit(mb, a)) { let l = lg(base, a); if (l > m) { m = l; mi = a; }
    if (a % ${NK}u == 8u) { if (l > pl) { pl = l; pli = a; } } else { if (l > mn) { mn = l; mni = a; } } } }
  rv[li] = m; ri[li] = mi; redMax(li); let M = rv[0]; let am = ri[0]; workgroupBarrier();
  rv[li] = mn; ri[li] = mni; redMax(li); let amn = ri[0]; workgroupBarrier();
  rv[li] = pl; ri[li] = pli; redMax(li); let PL = rv[0]; let apl = ri[0]; workgroupBarrier();
  var s = 0.0; for (var a = li; a < ${NA}u; a = a + 256u) { if (bit(mb, a)) { s = s + exp(lg(base, a) - M); } }
  rv[li] = s; redSum(li); let lse = M + log(rv[0]); workgroupBarrier();
  let T = max(LP.temp, 0.01); let CH = ${Math.ceil(NA / 256)}u; let a0 = li * CH; let a1 = min(a0 + CH, ${NA}u);
  var cs = 0.0; for (var a = a0; a < a1; a = a + 1u) { if (bit(mb, a)) { cs = cs + exp((lg(base, a) - M) / T); } }
  rv[li] = cs; workgroupBarrier();
  if (li == 0u) {
    var tot = 0.0; for (var j = 0u; j < 256u; j = j + 1u) { tot = tot + rv[j]; }
    var tg = SI[b * ${SIW}u + 4u] * tot; var ch = 255u; var acc = 0.0;
    for (var j = 0u; j < 256u; j = j + 1u) { if (acc + rv[j] > tg && rv[j] > 0.0) { ch = j; break; } acc = acc + rv[j]; }
    var sel = am; let c0 = ch * CH; let c1 = min(c0 + CH, ${NA}u); var last = am;
    for (var a = c0; a < c1; a = a + 1u) { if (bit(mb, a)) { last = a; acc = acc + exp((lg(base, a) - M) / T); if (acc > tg) { sel = a; break; } } }
    if (sel == am && acc <= tg) { sel = last; }
    if (LP.mode == 1u || am == 0xffffffffu) {      // 取最大：先决定动不动（“不动”的概率过一半才停手），再在走法里挑最好的一步
      sel = am;
      if (apl != 0xffffffffu && (amn == 0xffffffffu || exp(PL - lse) >= 0.5)) { sel = apl; } else if (amn != 0xffffffffu) { sel = amn; }
    }
    pick = sel;
  }
  workgroupBarrier();
  if (li == 0u) { let a = pick; if (a == 0xffffffffu) { OUT[b * 4u] = -1.0; OUT[b * 4u + 1u] = 0.0; } else { OUT[b * 4u] = f32(a); OUT[b * 4u + 1u] = lg(base, a) - lse; } OUT[b * 4u + 2u] = V[b]; }
}`;
}
const AU = 'struct Au { lr: f32, b1: f32, b2: f32, eps: f32, c1: f32, c2: f32, clip: f32, tau: f32, lo: u32, n: u32, z0: u32, z1: u32 };\n@group(0) @binding(0) var<uniform> A: Au;\n';
const kSsq = () => AU + sb(1, 'G', false, 'f32') + sb(2, 'SP', true, 'f32') + `var<workgroup> r: array<f32, 256>;
@compute @workgroup_size(256) fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  var s = 0.0; for (var i = A.lo + wg.x * 256u + li; i < A.n; i = i + 64u * 256u) { let g = G[i]; s = s + g * g; }
  r[li] = s; workgroupBarrier(); for (var st = 128u; st > 0u; st = st >> 1u) { if (li < st) { r[li] = r[li] + r[li + st]; } workgroupBarrier(); }
  if (li == 0u) { SP[wg.x] = r[0]; } }`;
const kFin = () => AU + sb(1, 'SP', false, 'f32') + sb(2, 'GN', true, 'f32') + `@compute @workgroup_size(1) fn main() {
  var s = 0.0; for (var i = 0u; i < 64u; i = i + 1u) { s = s + SP[i]; } let nrm = sqrt(s);
  var sc = min(1.0, A.clip / (nrm + 1.0e-6)); if (!(nrm < 1.0e30)) { sc = 0.0; } GN[0] = sc; GN[1] = nrm; }`;
const kAdam = () => AU + sb(1, 'GN', false, 'f32') + sb(2, 'G', false, 'f32') + sb(3, 'Wt', true, 'f32') + sb(4, 'M1', true, 'f32') + sb(5, 'M2', true, 'f32') +
  `@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nw: vec3<u32>) {
  let sc = GN[0]; if (sc == 0.0) { return; }
  for (var i = A.lo + gid.x; i < A.n; i = i + nw.x * 256u) { let g = G[i] * sc; let m = A.b1 * M1[i] + (1.0 - A.b1) * g; let v = A.b2 * M2[i] + (1.0 - A.b2) * g * g;
    M1[i] = m; M2[i] = v; Wt[i] = Wt[i] - A.lr * (m * A.c1) / (sqrt(v * A.c2) + A.eps); } }`;
const kEma = () => AU + sb(1, 'Wt', false, 'f32') + sb(2, 'WE', true, 'f32') +
  `@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nw: vec3<u32>) {
  for (var i = gid.x; i < A.n; i = i + nw.x * 256u) { WE[i] = A.tau * WE[i] + (1.0 - A.tau) * Wt[i]; } }`;
const kMet = () => U_D + sb(1, 'ST', false, 'f32') + sb(2, 'GN', false, 'f32') + sb(3, 'MET', true, 'f32') + `@compute @workgroup_size(1) fn main() {
  var a = 0.0; var c = 0.0; var k = 0.0; var v = 0.0;
  for (var b = 0u; b < D.B; b = b + 1u) { a = a + ST[b * 4u]; c = c + ST[b * 4u + 1u]; k = k + ST[b * 4u + 2u]; v = v + ST[b * 4u + 3u]; }
  MET[0] = MET[0] + a; MET[1] = MET[1] + c; MET[2] = MET[2] + k; MET[3] = MET[3] + v; MET[4] = MET[4] + f32(D.B); MET[5] = MET[5] + GN[1]; MET[6] = MET[6] + 1.0; }`;

// ---------- 设备 ----------
async function createDevice() {
  if (typeof navigator === 'undefined' || !navigator.gpu) throw Error('这个浏览器没有 WebGPU（需要较新的 iPadOS Safari）');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw Error('没有可用的 GPU');
  const lim = adapter.limits, G1 = 1 << 30;
  const device = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: Math.min(lim.maxStorageBufferBindingSize, G1), maxBufferSize: Math.min(lim.maxBufferSize, G1), maxStorageBuffersPerShaderStage: Math.min(lim.maxStorageBuffersPerShaderStage, 8) } });
  return device;
}

// ---------- 引擎 ----------
class Engine {
  static async create(dev, cfg, Bcap) { const e = new Engine(dev, cfg, Bcap); await e._build(); return e; }
  constructor(dev, cfg, Bcap) { this.dev = dev; this.cfg = cfg; this.Bcap = Bcap; this.lay = layout(cfg); this.n = this.lay.n; this.pipes = new Map(); this.bufs = []; this.bytes = 0; this.t = 0; }
  _buf(bytes, usage) { const size = Math.max(16, Math.ceil(bytes / 16) * 16); const b = this.dev.createBuffer({ size, usage: usage || (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC) }); this.bufs.push(b); this.bytes += size; return b; }
  _uni(arr) { const b = this._buf(arr.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST); this.dev.queue.writeBuffer(b, 0, arr); return b; }
  async _pipe(code) {
    let p = this.pipes.get(code); if (p) return p;
    const mod = this.dev.createShaderModule({ code });
    if (mod.getCompilationInfo) { const ci = await mod.getCompilationInfo(); const errs = ci.messages.filter(m => m.type === 'error'); if (errs.length) throw Error('着色器编译失败：' + errs.map(m => m.lineNum + ':' + m.message).join('; ')); }
    p = await this.dev.createComputePipelineAsync({ layout: 'auto', compute: { module: mod, entryPoint: 'main' } });
    this.pipes.set(code, p); return p;
  }
  async _build() {
    const dev = this.dev; dev.pushErrorScope('out-of-memory'); dev.pushErrorScope('validation');
    let err = null; try { await this._buildInner(); } catch (e) { err = e; }
    const e1 = await dev.popErrorScope(), e2 = await dev.popErrorScope();
    if (err || e1 || e2) { this.destroy(); throw err || Error('建模型时 GPU 报错：' + (e1 || e2).message); }
    this.setWeights('W', initWeights(this.cfg)); this.copyWeights('W', 'E'); this.resetAdam();
  }
  async _buildInner() {
    const dev = this.dev, B = this.Bcap, F = 4, { L, headLo, n } = this.lay, [C0, C1, C2] = this.lay.C;
    const act = (cells, C) => this._buf(B * cells * C * F);
    this.W = this._buf(n * F); this.WE = this._buf(n * F); this.WO = this._buf(n * F); this.G = this._buf(n * F); this.M1 = this._buf(n * F); this.M2 = this._buf(n * F);
    this.uD = this._uni(new Uint32Array([B, 0, 0, 0])); this.uL = this._uni(new Float32Array(8)); this.uA = this._uni(new Float32Array(12)); this.uE = this._uni(new Float32Array(12));
    this.X = act(N0, NC); this.MK = this._buf(B * MW * 4); this.SI = this._buf(B * SIW * F);
    // 正向激活
    const blkBufs = (blk, cells, C) => { blk.a = act(cells, C); blk.o = act(cells, C); };
    this.h0 = act(N0, C0); L.e0.forEach(b => blkBufs(b, N0, C0)); this.x1 = act(N1, C1); L.e1.forEach(b => blkBufs(b, N1, C1));
    this.x2 = act(N2, C2); L.e2.forEach(b => blkBufs(b, N2, C2));
    this.pp = this._buf(B * C2 * F); this.gg = this._buf(B * C2 * F); this.z2 = act(N2, C2); this.p2 = this._buf(B * C2 * F); this.hv = this._buf(B * HV * F); this.zv = this._buf(B * F); this.V = this._buf(B * F);
    this.upU2 = act(N1, C2); this.t1 = act(N1, C1); blkBufs(L.dc1, N1, C1); this.upU1 = act(N0, C1); this.t0 = act(N0, C0); blkBufs(L.dc0, N0, C0);
    this.ph = act(N0, C0); this.LG = act(N0, 12);
    // 反传
    this.DLG = act(N0, 12); this.gPH = act(N0, C0); this.D0 = act(N0, C0); this.gA0 = act(N0, C0); this.gU0 = act(N0, C1); this.ds0 = act(N0, C0);
    this.D1 = act(N1, C1); this.gA1 = act(N1, C1); this.gU1 = act(N1, C2); this.ds1 = act(N1, C1); this.D2 = act(N2, C2); this.gA2 = act(N2, C2);
    this.DZ = this._buf(B * F); this.dHv = this._buf(B * HV * F); this.dP2 = this._buf(B * C2 * F); this.dG = this._buf(B * C2 * F); this.dP = this._buf(B * C2 * F);
    this.ST = this._buf(B * 4 * F); this.OUT = this._buf(B * 4 * F); this.SP = this._buf(64 * F); this.GN = this._buf(4 * F); this.MET = this._buf(8 * F);
    let ptMax = 0; for (const t of this.lay.T) if (t.kind === 'conv') { const cells = (S >> t.lev) ** 2; ptMax = Math.max(ptMax, Math.ceil(B * cells / PCH) * (t.K + 1) * t.cout); }
    this.PT = this._buf(ptMax * F);
    // 每层的常量
    for (const t of this.lay.T) {
      if (t.kind === 'conv') { const so = S >> t.lev, si = t.s === 2 ? so * 2 : so; t.ho = so; t.hi = si; t.u = this._uni(new Uint32Array([t.cin, t.cout, t.ks, t.s, si, si, so, so, t.off, 0, 0, 0])); }
      else t.u = this._uni(new Uint32Array([t.I, t.O, t.off, t.name === 'val1' ? 1 : 0]));
    }
    const ewU = (cells, C, scale) => { const a = new ArrayBuffer(32), u = new Uint32Array(a), f = new Float32Array(a); u[0] = cells * C / 4; u[1] = cells; u[2] = C / 4; f[4] = scale || 0; return this._uni(new Uint32Array(a)); };
    const ceil = (a, b) => Math.ceil(a / b), g2 = (g) => g <= 65535 ? [g, 1] : [65535, ceil(g, 65535)];
    const op = async (list, code, bufs, grid) => {
      const pipe = await this._pipe(code);
      const bg = dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: bufs.map((buffer, binding) => ({ binding, resource: { buffer } })) });
      list.push({ pipe, bg, grid });
    };
    const convF = (list, t, Xb, Yb, o, Wb) => op(list, kConvF(!!o.res, !!o.relu), [this.uD, t.u, Xb, Wb, ...(o.res ? [o.res] : []), Yb], (b) => g2(ceil(b * t.ho * (t.ho / PX) * t.cout / 4, 64)));
    const convB = (list, t, DYb, DXb, acc) => op(list, kConvB(!!acc), [this.uD, t.u, DYb, this.W, DXb], (b) => g2(ceil(b * t.hi * (t.hi / PX) * t.cin / 4, 64)));
    const convW = async (list, t, Xb, DYb) => {
      await op(list, kConvW(), [this.uD, t.u, Xb, DYb, this.PT], (b) => [ceil((t.ks * t.ks * t.cin / 4 + 1) * t.cout / 4, 64), ceil(b * t.ho * t.ho, PCH)]);
      await op(list, kConvR(), [this.uD, t.u, this.PT, this.G], () => g2(ceil((t.K + 1) * t.cout / 4, 64)));
    };
    const denseF = (list, t, Xb, Yb, Wb) => op(list, kDenseF(), [this.uD, t.u, Xb, Wb, Yb], (b) => g2(ceil(b * t.O, 64)));
    const denseB = (list, t, DYb, DXb) => op(list, kDenseB(), [this.uD, t.u, DYb, this.W, DXb], (b) => g2(ceil(b * t.I, 64)));
    const denseW = (list, t, Xb, DYb) => op(list, kDenseW(), [this.uD, t.u, Xb, DYb, this.G], () => g2(ceil((t.I + 1) * t.O, 64)));
    const ew = (code, cells, C, scale) => { const u = ewU(cells, C, scale); return (list, bufs, perB) => op(list, code, [this.uD, u, ...bufs], (b) => g2(ceil(b * perB, 64))); };
    const gate = (list, Db, Yb, cells, C) => ew(kGate(), cells, C)(list, [Db, Yb], cells * C / 4);
    const copy = (list, Dst, Src, cells, C) => ew(kCopy(), cells, C)(list, [Dst, Src], cells * C / 4);
    const pool = (list, Yb, Pb, cells, C) => ew(kPool(), cells, C, 1 / cells)(list, [Yb, Pb], C / 4);
    const poolB = (list, Db, Pb, cells, C) => ew(kPoolB(), cells, C, 1 / cells)(list, [Db, Pb], cells * C / 4);
    const up = (list, Xl, Yh, sl, C) => ew(kUp(), sl, C)(list, [Xl, Yh], 4 * sl * sl * C / 4);
    const upB = (list, Dh, Dl, sl, C) => ew(kUpB(), sl, C)(list, [Dh, Dl], sl * sl * C / 4);
    const block = async (list, blk, inb, cells, Wb) => { blk.in = inb; await convF(list, blk.c1, inb, blk.a, { relu: 1 }, Wb); await convF(list, blk.c2, blk.a, blk.o, { relu: 1, res: inb }, Wb); return blk.o; };
    const blockB = async (list, blk, Db, gA, cells, C) => {
      await gate(list, Db, blk.o, cells, C); await convW(list, blk.c2, blk.a, Db); await convB(list, blk.c2, Db, gA);
      await gate(list, gA, blk.a, cells, C); await convW(list, blk.c1, blk.in, gA); await convB(list, blk.c1, gA, Db, true);
    };
    // 正向（三套权重各一份命令表）
    const fwd = async (Wb) => {
      const Fl = [];
      await convF(Fl, L.stem, this.X, this.h0, { relu: 1 }, Wb);
      let h = this.h0; for (const b of L.e0) h = await block(Fl, b, h, N0, Wb); this.s0 = h;
      await convF(Fl, L.d1, this.s0, this.x1, { relu: 1 }, Wb);
      h = this.x1; for (const b of L.e1) h = await block(Fl, b, h, N1, Wb); this.s1 = h;
      await convF(Fl, L.d2, this.s1, this.x2, { relu: 1 }, Wb);
      h = this.x2; for (const b of L.e2) h = await block(Fl, b, h, N2, Wb); this.y2 = h;
      await pool(Fl, this.y2, this.pp, N2, C2); await denseF(Fl, L.gp, this.pp, this.gg, Wb);
      await ew(kBcast(), N2, C2)(Fl, [this.y2, this.gg, this.z2], N2 * C2 / 4);
      await pool(Fl, this.z2, this.p2, N2, C2); await denseF(Fl, L.v1, this.p2, this.hv, Wb); await denseF(Fl, L.v2, this.hv, this.zv, Wb);
      await up(Fl, this.z2, this.upU2, 6, C2); await convF(Fl, L.u2, this.upU2, this.t1, { relu: 1, res: this.s1 }, Wb);
      await block(Fl, L.dc1, this.t1, N1, Wb);
      await up(Fl, L.dc1.o, this.upU1, 12, C1); await convF(Fl, L.u1, this.upU1, this.t0, { relu: 1, res: this.s0 }, Wb);
      await block(Fl, L.dc0, this.t0, N0, Wb);
      await convF(Fl, L.ph1, L.dc0.o, this.ph, { relu: 1 }, Wb); await convF(Fl, L.ph2, this.ph, this.LG, {}, Wb);
      return Fl;
    };
    const FW = await fwd(this.W), FE = await fwd(this.WE), FO = await fwd(this.WO);
    // 损失 + 输出头反传
    const H = [];
    await op(H, kLoss(), [this.uD, this.uL, this.LG, this.MK, this.SI, this.DLG, this.ST], (b) => [b, 1]);
    await op(H, kValue(true), [this.uD, this.uL, this.zv, this.SI, this.V, this.DZ, this.ST], (b) => [ceil(b, 64), 1]);
    await convW(H, L.ph2, this.ph, this.DLG); await convB(H, L.ph2, this.DLG, this.gPH); await gate(H, this.gPH, this.ph, N0, C0); await convW(H, L.ph1, L.dc0.o, this.gPH);
    await denseW(H, L.v2, this.hv, this.DZ); await denseB(H, L.v2, this.DZ, this.dHv); await op(H, kGate(), [this.uD, ewU(1, HV), this.dHv, this.hv], (b) => g2(ceil(b * HV / 4, 64)));
    await denseW(H, L.v1, this.p2, this.dHv); await denseB(H, L.v1, this.dHv, this.dP2);
    // 主干反传
    const T = [];
    await convB(T, L.ph1, this.gPH, this.D0);
    await blockB(T, L.dc0, this.D0, this.gA0, N0, C0);
    await gate(T, this.D0, this.t0, N0, C0); await copy(T, this.ds0, this.D0, N0, C0); await convW(T, L.u1, this.upU1, this.D0); await convB(T, L.u1, this.D0, this.gU0); await upB(T, this.gU0, this.D1, 12, C1);
    await blockB(T, L.dc1, this.D1, this.gA1, N1, C1);
    await gate(T, this.D1, this.t1, N1, C1); await copy(T, this.ds1, this.D1, N1, C1); await convW(T, L.u2, this.upU2, this.D1); await convB(T, L.u2, this.D1, this.gU1); await upB(T, this.gU1, this.D2, 6, C2);
    await poolB(T, this.D2, this.dP2, N2, C2);
    await gate(T, this.D2, this.z2, N2, C2); await ew(kCellSum(), N2, C2)(T, [this.D2, this.dG], C2 / 4);
    await denseW(T, L.gp, this.pp, this.dG); await denseB(T, L.gp, this.dG, this.dP); await poolB(T, this.D2, this.dP, N2, C2);
    for (let i = L.e2.length - 1; i >= 0; i--) await blockB(T, L.e2[i], this.D2, this.gA2, N2, C2);
    await gate(T, this.D2, this.x2, N2, C2); await convW(T, L.d2, this.s1, this.D2); await convB(T, L.d2, this.D2, this.ds1, true);
    for (let i = L.e1.length - 1; i >= 0; i--) await blockB(T, L.e1[i], this.ds1, this.gA1, N1, C1);
    await gate(T, this.ds1, this.x1, N1, C1); await convW(T, L.d1, this.s0, this.ds1); await convB(T, L.d1, this.ds1, this.ds0, true);
    for (let i = L.e0.length - 1; i >= 0; i--) await blockB(T, L.e0[i], this.ds0, this.gA0, N0, C0);
    await gate(T, this.ds0, this.h0, N0, C0); await convW(T, L.stem, this.X, this.ds0);
    // 优化
    const O = [];
    await op(O, kSsq(), [this.uA, this.G, this.SP], () => [64, 1]);
    await op(O, kFin(), [this.uA, this.SP, this.GN], () => [1, 1]);
    await op(O, kAdam(), [this.uA, this.GN, this.G, this.W, this.M1, this.M2], () => [Math.min(ceil(n, 256), 2048), 1]);
    await op(O, kEma(), [this.uE, this.W, this.WE], () => [Math.min(ceil(n, 256), 2048), 1]);
    await op(O, kMet(), [this.uD, this.ST, this.GN, this.MET], () => [1, 1]);
    // 评估 / 下棋
    const EV = []; await op(EV, kLoss(), [this.uD, this.uL, this.LG, this.MK, this.SI, this.DLG, this.ST], (b) => [b, 1]); await op(EV, kValue(true), [this.uD, this.uL, this.zv, this.SI, this.V, this.DZ, this.ST], (b) => [ceil(b, 64), 1]);
    const SA = []; await op(SA, kValue(false), [this.uD, this.uL, this.zv, this.SI, this.V], (b) => [ceil(b, 64), 1]); await op(SA, kSample(), [this.uD, this.uL, this.LG, this.MK, this.SI, this.V, this.OUT], (b) => [b, 1]);
    this.lists = { FW, FE, FO, H, T, O, EV, SA };
  }
  _run(lists, B, copy) {
    const enc = this.dev.createCommandEncoder(), pass = enc.beginComputePass();
    for (const list of lists) for (const o of list) { const [x, y] = o.grid(B); if (x <= 0) continue; pass.setPipeline(o.pipe); pass.setBindGroup(0, o.bg); pass.dispatchWorkgroups(x, y); }
    pass.end(); if (copy) enc.copyBufferToBuffer(copy[0], 0, copy[1], 0, copy[2]); this.dev.queue.submit([enc.finish()]);
  }
  _setB(B) { if (B < 1 || B > this.Bcap) throw Error('批大小超出范围：' + B); this.dev.queue.writeBuffer(this.uD, 0, new Uint32Array([B, 0, 0, 0])); }
  _setL(mode, denom, eps, vcoef, temp) { const a = new ArrayBuffer(32), u = new Uint32Array(a), f = new Float32Array(a); u[0] = mode; f[4] = denom; f[5] = eps; f[6] = vcoef; f[7] = temp; this.dev.queue.writeBuffer(this.uL, 0, a); }
  // batch：{ B, x: Float32Array(B*576*44), mk: Uint32Array(B*MW), si: Float32Array(B*8) }
  upload(bt) {
    const q = this.dev.queue, B = bt.B;
    q.writeBuffer(this.X, 0, bt.x.buffer, bt.x.byteOffset, B * N0 * NC * 4); q.writeBuffer(this.MK, 0, bt.mk.buffer, bt.mk.byteOffset, B * MW * 4); q.writeBuffer(this.SI, 0, bt.si.buffer, bt.si.byteOffset, B * SIW * 4);
  }
  // o：{ mode 0 模仿 / 1 PPO, lr, clip, eps, vcoef, frozen, tau }
  trainStep(bt, o) {
    const B = bt.B; this.upload(bt); this._setB(B); this._setL(o.mode | 0, B, o.eps || 0.2, o.vcoef == null ? 1 : o.vcoef, 1);
    this.t++; const b1 = 0.9, b2 = 0.999, a = new ArrayBuffer(48), f = new Float32Array(a), u = new Uint32Array(a);
    f[0] = o.lr; f[1] = b1; f[2] = b2; f[3] = 1e-8; f[4] = 1 / (1 - b1 ** this.t); f[5] = 1 / (1 - b2 ** this.t); f[6] = o.clip || 1; f[7] = 0; u[8] = o.frozen ? this.lay.headLo : 0; u[9] = this.n;
    this.dev.queue.writeBuffer(this.uA, 0, a);
    const e = new ArrayBuffer(48), ef = new Float32Array(e), eu = new Uint32Array(e); ef[7] = o.tau == null ? 0.999 : o.tau; eu[9] = this.n; this.dev.queue.writeBuffer(this.uE, 0, e);
    this._run(o.frozen ? [this.lists.FW, this.lists.H, this.lists.O] : [this.lists.FW, this.lists.H, this.lists.T, this.lists.O], B);
  }
  async _read(buf, floats) {
    const bytes = floats * 4, st = this.dev.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = this.dev.createCommandEncoder(); enc.copyBufferToBuffer(buf, 0, st, 0, bytes); this.dev.queue.submit([enc.finish()]);
    await st.mapAsync(GPUMapMode.READ); const out = new Float32Array(st.getMappedRange().slice(0)); st.unmap(); st.destroy(); return out;
  }
  async readMetrics() { const m = await this._read(this.MET, 8); this.dev.queue.writeBuffer(this.MET, 0, new Float32Array(8)); return m; }
  async done() { await this.dev.queue.onSubmittedWorkDone(); }
  // 评估一批（平均权重）：返回每个样本 [−logp, 是否猜中, 是否裁剪, 价值平方误差]
  async evalBatch(bt, wsel) { const B = bt.B; this.upload(bt); this._setB(B); this._setL(0, B, 0.2, 1, 1); this._run([this.lists[wsel === 'W' ? 'FW' : 'FE'], this.lists.EV], B); return this._read(this.ST, B * 4); }
  // 下棋：返回 Float32Array(B*4)：[动作, log 概率, 价值, 0]。argmax=1 取最大
  async act(bt, wsel, argmax, temp) { return (await this.act2(bt, wsel, argmax, null, null, 0, temp))[0]; }
  // 两批一起下（比如自己和对手用不同的权重）：两次计算一起提交，只等一次 GPU 回读
  async act2(btA, wA, argA, btB, wB, argB, temp) {
    const one = (bt, w, arg) => {
      const B = bt.B, bytes = B * 16, st = this.dev.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      this.upload(bt); this._setB(B); this._setL(arg ? 1 : 0, B, 0.2, 1, temp || 1);
      this._run([this.lists[w === 'W' ? 'FW' : w === 'O' ? 'FO' : 'FE'], this.lists.SA], B, [this.OUT, st, bytes]); return st;
    };
    const sts = [one(btA, wA, argA)]; if (btB) sts.push(one(btB, wB, argB));
    await Promise.all(sts.map(st => st.mapAsync(GPUMapMode.READ)));
    return sts.map(st => { const out = new Float32Array(st.getMappedRange().slice(0)); st.unmap(); st.destroy(); return out; });
  }
  _wbuf(k) { return k === 'W' ? this.W : k === 'E' ? this.WE : k === 'O' ? this.WO : k === 'M1' ? this.M1 : k === 'M2' ? this.M2 : this.G; }
  setWeights(k, f) { if (f.length !== this.n) throw Error('权重大小不对：' + f.length + ' / ' + this.n); this.dev.queue.writeBuffer(this._wbuf(k), 0, f.buffer, f.byteOffset, this.n * 4); }
  getWeights(k) { return this._read(this._wbuf(k), this.n); }
  copyWeights(a, b) { const enc = this.dev.createCommandEncoder(); enc.copyBufferToBuffer(this._wbuf(a), 0, this._wbuf(b), 0, this.n * 4); this.dev.queue.submit([enc.finish()]); }
  resetAdam() { const z = new Float32Array(this.n); this.setWeights('M1', z); this.setWeights('M2', z); this.t = 0; }
  async getAdam() { return { m1: await this.getWeights('M1'), m2: await this.getWeights('M2'), t: this.t }; }
  setAdam(s) { this.setWeights('M1', s.m1); this.setWeights('M2', s.m2); this.t = s.t; }
  destroy() { for (const b of this.bufs) try { b.destroy(); } catch (e) {} this.bufs = []; }
}

const GE = { S, N0, NC, NK, NA, MW, SIW, PRESETS, layout, initWeights, mulberry32, createDevice, Engine, paramCount: (cfg) => layout(cfg).n };
if (typeof module !== 'undefined' && module.exports) module.exports = GE; else root.GE = GE;
})(typeof self !== 'undefined' ? self : this);
