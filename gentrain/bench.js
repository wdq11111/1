/* Shared numerical qualification and timing for the page, Worker and tests. */
(function (root) {
'use strict';

const TOLERANCE = 1e-4;
const SEED = 73031;
const LIMIT_MIB = 704;

function speedPlan(plan, kind) {
  if (kind !== 'splitk') return plan;
  return { ...plan, cap: Math.min(plan.cap, 512), hard: Math.min(plan.hard, LIMIT_MIB) };
}

function maxDiff(a, b) {
  if (a.length !== b.length) throw Error('自检数据长度不一致');
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (!Number.isFinite(d)) throw Error('自检遇到 NaN/Inf');
    max = Math.max(max, d);
  }
  return max;
}

function compare(ref, actual) {
  const expected = [...(ref.intermediate || []), ref.snapshot];
  const observed = [...(actual.intermediate || []), actual.snapshot];
  if (expected.length !== observed.length) throw Error('自检更新次数不一致');
  const diff = { weights: 0, m: 0, v: 0, loss: maxDiff(ref.losses, actual.losses) };
  for (let i = 0; i < expected.length; i++) {
    const a = expected[i], b = observed[i];
    if (a.adam.t !== b.adam.t || a.w.length !== b.w.length) throw Error('自检参数/Adam 步数不一致');
    diff.weights = Math.max(diff.weights, ...a.w.map((w, j) => maxDiff(w.data, b.w[j].data)));
    diff.m = Math.max(diff.m, maxDiff(a.adam.m, b.adam.m));
    diff.v = Math.max(diff.v, maxDiff(a.adam.v, b.adam.v));
  }
  return diff;
}

function checkDiff(diff) {
  const report = Object.entries(diff).map(([k, v]) => k + ' ' + v.toExponential(3)).join(' / ');
  if (Object.values(diff).some(d => !Number.isFinite(d) || d > TOLERANCE)) throw Error('数值自检超过 ' + TOLERANCE + '（' + report + '）');
  return report;
}

function submit(tf, GM, trainer, raw, lr, clip) {
  const t = GM.toTensors(raw);
  try { return trainer.step(t, lr, clip); } finally { tf.dispose(t); }
}

async function withGPUScopes(backend, fn) {
  const dev = backend && backend.device;
  if (!dev || typeof dev.pushErrorScope !== 'function') return fn();
  const scopes = [];
  try {
    for (const type of ['internal', 'out-of-memory', 'validation']) {
      dev.pushErrorScope(type);
      scopes.push(type);
    }
    return await fn();
  } finally {
    const errors = await Promise.all(scopes.reverse().map(() => dev.popErrorScope()));
    const error = errors.find(e => e);
    if (error) throw Error('WebGPU ' + error.constructor.name + '：' + error.message);
  }
}

async function run(tf, GM, budget, options, hooks = {}) {
  const { cfg, kind, checkRaw, reference, timedRaw } = options;
  const plan = speedPlan(options.plan, kind), lr = options.lr ?? 1e-4, clip = options.clip ?? 1;
  const backend = tf.getBackend() === 'webgpu' ? tf.backend() : null;
  const packSnapshot = !!backend && cfg.C <= 48 && !options.autoTune;
  const gpu = backend && budget.install(backend);
  const oldHard = gpu && gpu.hard;
  const active = () => { if (hooks.cancelled && hooks.cancelled()) throw Error('测速已取消'); };
  let phaseName = '';
  const progress = (phase) => { active(); phaseName = phase; if (hooks.progress) hooks.progress(phase); };
  function beforeChunk(start, end, total) {
    active();
    if (options.autoTune && hooks.progress) hooks.progress(phaseName + ' · ' + start + '/' + total);
  }
  const barrier = async () => {
    active();
    if (backend) await budget.drain(backend, plan.cap * budget.MiB, hooks.cancelled);
    else if (tf.getBackend() === 'webgl') {
      const gl = tf.backend().gpgpu?.gl;
      if (gl) { gl.finish(); if (gl.isContextLost()) throw Error('WebGL context lost'); }
    }
    active();
  };
  const microBarrier = budget.microBarrier(backend, plan, barrier);
  let model, trainer;
  const setMicro = (micro) => {
    if (trainer) { trainer.dispose(); trainer = null; }
    trainer = GM.makeTrainer(model, { grad: kind, micro });
  };
  async function step(raw) {
    active();
    const r = plan.turbo && !trainer.micro
      ? submit(tf, GM, trainer, raw, lr, clip)
      : await trainer.stepBounded(raw, lr, clip, { barrier: microBarrier, before: beforeChunk });
    try {
      active();
      const [pol, val, norm] = await GM.readStep(r, !!backend && !options.autoTune);
      if (plan.turbo || !options.autoTune) await barrier();
      if (![pol, val, norm].every(Number.isFinite)) throw Error('训练出现 NaN/Inf');
      return [pol, val, pol + 0.5 * val];
    } finally { tf.dispose(r); }
  }
  try {
    if (gpu) {
      gpu.hard = plan.hard * budget.MiB;
      gpu.peakUsed = backend.bufferManager.numBytesUsed;
      gpu.peakAllocated = backend.bufferManager.numBytesAllocated;
    }
    progress('初始化');
    if (backend) await budget.drain(backend, 0, hooks.cancelled);
    active();
    model = GM.buildModel(cfg, SEED);
    // Seeded weights are still CPU-resident at this point.
    const initial = !options.autoTune && checkRaw && timedRaw ? await GM.snapshot(model) : null;
    active();
    let check, diff, stats;
    if (checkRaw) {
      setMicro(options.checkMicro ?? plan.micro);
      if (options.initialState) GM.restoreSnapshot(model, trainer, options.initialState);
      check = await withGPUScopes(backend, async () => {
        const losses = [], intermediate = [], checkSteps = options.checkSteps ?? 1;
        for (let i = 0; i < checkSteps; i++) {
          progress('数值自检第 ' + (i + 1) + ' 步');
          losses.push(...await step(options.checkBatches?.[i] || checkRaw));
          if (options.autoTune && i + 1 < checkSteps) {
            progress('读取第 ' + (i + 1) + ' 次更新');
            intermediate.push(await GM.snapshot(model, trainer, packSnapshot));
          }
        }
        progress('读取自检权重与 Adam');
        return { losses, intermediate, snapshot: await GM.snapshot(model, trainer, packSnapshot) };
      });
      active();
      if (reference) {
        diff = compare(reference, check);
        checkDiff(diff);
      }
      if (hooks.checked) hooks.checked(check, diff);
    }
    if (timedRaw) {
      if (initial) GM.restoreSnapshot(model, null, initial);
      if (!trainer || !options.autoTune) setMicro(plan.micro);
      if (gpu && !options.autoTune) {
        await barrier();
        gpu.peakUsed = backend.bufferManager.numBytesUsed;
        gpu.peakAllocated = backend.bufferManager.numBytesAllocated;
        gpu.denied = 0;
      }
      const warm = options.warm ?? 2, timed = options.timed ?? 4;
      stats = await withGPUScopes(backend, async () => {
        for (let i = 0; i < warm; i++) {
          progress('预热 ' + (i + 1) + '/' + warm);
          await step(timedRaw);
        }
        const start = performance.now();
        for (let i = 0; i < timed; i++) {
          progress('计时 ' + (i + 1) + '/' + timed);
          await step(timedRaw);
        }
        const ms = (performance.now() - start) / timed;
        return { ms, sps: 1000 * timedRaw.B / ms, peakUsed: gpu && gpu.peakUsed, peakAllocated: gpu && gpu.peakAllocated };
      });
    }
    active();
    return { check, diff, stats };
  } finally {
    if (trainer) trainer.dispose();
    if (model) model.dispose();
    if (gpu) gpu.hard = oldHard;
  }
}

const api = { TOLERANCE, speedPlan, compare, checkDiff, run };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.GIOTrainerBench = api;
})(globalThis);
