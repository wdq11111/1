/* sampler-worker.js — v26.1：训练时在后台线程取数据（回放 → 训练批），主线程只录 GPU 命令，训练时页面不再点不动。
 * 协议：init { recs, opts, bs, depth } → 先做 depth 批；之后主线程每用完一批就把缓冲 recycle 回来，这边再做一批（缓冲来回转移，不复制、不重新分配）。 */
'use strict';
importScripts('sim.js?v=26.1', 'engine.js?v=26.1', 'data.js?v=26.1');
let S = null, bs = 64, nc = 0;
const free = [];
const wrap = (xb, sb) => ({ cap: bs, nc, B: 0, hh: GIO.P, ww: GIO.P, denom: 1, x: new Float32Array(xb), sm: new Uint32Array(sb), smf: new Float32Array(sb) });
function produce() {
  while (S && free.length) {
    const b = free.pop();
    try { S.nextBatch(bs, b); } catch (e) { postMessage({ type: 'error', msg: String((e && e.message) || e) }); S = null; return; }
    postMessage({ type: 'batch', B: b.B, hh: b.hh, ww: b.ww, denom: b.denom, x: b.x.buffer, s: b.sm.buffer }, [b.x.buffer, b.sm.buffer]);
  }
}
onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'init') {
    try {
      bs = m.bs; S = new GD.Sampler(m.recs, m.opts); nc = S.nc;
      for (let i = 0; i < (m.depth || 3); i++) free.push(GD.newBatch(bs, nc));
    } catch (e) { postMessage({ type: 'error', msg: String((e && e.message) || e) }); S = null; return; }
    produce();
  } else if (m.type === 'recycle') { free.push(wrap(m.x, m.s)); produce(); }
};
