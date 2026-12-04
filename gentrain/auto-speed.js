/* Device-local, disposable WebGPU trials. Each worker owns at most one model. */
(function (root) {
'use strict';
const BASE = { kind: 'builtin', micro: 4, burst: 1, shape: [26, 26] };
const HARD_MIB = 640; // v12 fixed4
const MIB = 1048576;
function valid(route, bs, shape) {
  if (!route || !['builtin', 'splitk'].includes(route.kind) ||
      ![4, 8, 16, 32, 64].includes(route.micro) || ![1, 4].includes(route.burst) ||
      !Array.isArray(route.shape) || route.shape.length !== 2 ||
      !route.shape.every((n, i) => Number.isInteger(n) && n >= shape[i] && n <= 26) ||
      !(Number.isSafeInteger(route.limit) && route.limit > 0 && route.limit <= HARD_MIB * MIB)) return false;
  return route.micro === 4 || route.micro <= bs;
}
function plan(route) {
  const hard = route.limit / MIB;
  return { crop: false, shape: route.shape, micro: route.micro, burst: route.burst, valBs: 4,
    hard, cap: Math.min(320, hard), name: '自动 ' + route.shape.join('×') + ' / 每份 ' + route.micro + ' / 最多连续 ' + route.burst + ' 份' };
}
async function choose({ bs, shape, splitk, maxMicro = 64, trial, active, log }) {
  const baseline = { ...BASE, limit: HARD_MIB * MIB };
  const first = await trial(baseline, null);
  const limit = first.stats.peakAllocated;
  if (!first.check || !Number.isSafeInteger(limit) || limit <= 0 || limit > baseline.limit ||
      !Number.isFinite(first.stats.ms) || first.stats.ms <= 0) throw Error('安全 4 基准无效');
  let best = { ...baseline, limit, ms: first.stats.ms };
  log('安全 4 基准 ' + first.stats.ms.toFixed(1) + ' ms/步，候选缓冲硬上限 ' + (limit / MIB).toFixed(2) + ' MiB');
  for (const kind of splitk ? ['builtin', 'splitk'] : ['builtin']) {
    for (const micro of [4, 8, 16, 32, 64]) {
      if (!active()) throw Error('测速已停止');
      if (micro > maxMicro || micro > bs && micro !== 4) break;
      const route = { kind, micro, burst: 4, shape, limit };
      try {
        const r = await trial(route, first.check);
        if (!r.diff || !['weights', 'm', 'v', 'loss'].every(k => Number.isFinite(r.diff[k]) && r.diff[k] <= 1e-4))
          throw Error('缺少有效的权重、Adam 或损失对照');
        if (!(r.stats.peakAllocated > 0 && r.stats.peakAllocated <= limit)) throw Error('GPU budget 超限');
        if (!(r.stats.ms > 0 && Number.isFinite(r.stats.ms))) throw Error('无有效计时');
        log(kind + ' / ' + micro + '：' + r.stats.ms.toFixed(1) + ' ms/步，权重差 ' +
          r.diff.weights.toExponential(2) + '，峰值 ' + (r.stats.peakAllocated / MIB).toFixed(2) + ' MiB');
        if (r.stats.ms < best.ms) best = { ...route, ms: r.stats.ms };
      } catch (e) {
        if (e.deviceUncertain || e.pageFailure) throw e;
        log(kind + ' / ' + micro + ' 跳过：' + (e.message || e));
        // A failed or oversized kernel is never tried at a larger batch size.
        break;
      }
      if (micro >= bs) break;
    }
  }
  return best;
}
const api = { choose, valid, plan };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.GIOAutoSpeed = api;
})(globalThis);
