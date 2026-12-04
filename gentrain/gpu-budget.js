/* v9: TF.js 4.22 WebGPU buffer-manager adapter. Never destroys queued buffers. */
(function(root){
'use strict';
const MiB = 1048576;
function install(backend, onLimit) {
  const bm = backend.bufferManager;
  if (!bm || typeof bm.acquireBuffer !== 'function' || !(bm.freeBuffers instanceof Map)) throw Error('Unsupported TF.js WebGPU buffer manager');
  if (bm.gioBudget) return bm.gioBudget;
  const original = bm.acquireBuffer;
  const state = { hard: 768 * MiB, peakUsed: bm.numBytesUsed, peakAllocated: bm.numBytesAllocated, denied: 0, onLimit };
  bm.acquireBuffer = function(size, usage, mapped, reuse = true) {
    const list = this.freeBuffers.get(size + '_' + usage);
    const fresh = !reuse || !list || !list.length;
    const projected = this.numBytesAllocated + (fresh ? size : 0);
    if (projected > state.hard) {
      state.denied++; const message = 'GPU budget: requested ' + size + ' bytes; projected ' + projected + ' > ' + state.hard;
      if (state.onLimit) state.onLimit(message); throw Error(message);
    }
    const buffer = original.apply(this, arguments);
    state.peakUsed = Math.max(state.peakUsed, this.numBytesUsed);
    state.peakAllocated = Math.max(state.peakAllocated, this.numBytesAllocated);
    return buffer;
  };
  bm.gioBudget = state; return state;
}
function submit(backend) {
  if (backend.commandEncoder) { backend.endComputePassEncoder(); backend.submitQueue(); }
}
async function fence(backend) {
  submit(backend);
  await backend.device.queue.onSubmittedWorkDone();
}
// Only called after fence resolves. Retain compatible empty pools: TF.js releaseBuffer
// expects a Map entry for each usage/size key. Pool evictions never touch usedBuffers.
async function drain(backend, cap = Infinity, cancelled) {
  await fence(backend);
  if (cancelled && cancelled()) return 0;
  const bm = backend.bufferManager;
  if (bm.numBytesAllocated <= cap) return 0;
  let freed = 0, count = 0;
  for (const list of bm.freeBuffers.values()) {
    while (list.length) { const b = list[list.length - 1]; b.destroy(); list.pop(); freed += b.size; count++; }
  }
  bm.numFreeBuffers -= count; bm.numBytesAllocated -= freed;
  return freed;
}
// Submissions on one WebGPU queue execute in order. Reuse within that queue is safe
// after TF submits. Destruction and trimming still require a completed fence.
function microBarrier(backend, plan, wait) {
  if (!backend || !(plan.burst > 1)) return wait;
  let pending = 0;
  return async (phase, end, total) => {
    if (phase === 'micro' && ++pending < plan.burst && end < total &&
        backend.bufferManager.numBytesAllocated <= plan.cap * MiB) {
      submit(backend);
      return;
    }
    pending = 0;
    await wait(phase, end, total);
  };
}
const api = { MiB, install, fence, drain, microBarrier };
if(typeof module !== 'undefined' && module.exports) module.exports=api; else root.GIOGpuBudget=api;
})(globalThis);
