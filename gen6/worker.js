/* worker.js — 后台下棋：MCTS 对 gen5 冠军。
 * 消息：{ id, kind:'job', j }   → { id, kind:'job', res:{s,t}, ms }
 *       { id, kind:'watch', w:{budget,map,sym,seed} } → { id, kind:'watch', r,t,log,R,info }（整局下完才回） */
const V = new URL(self.location.href).searchParams.get('v') || '0';
importScripts('sim.js?v=' + V, 'gbot.js?v=' + V, 'fbot.js?v=' + V, 'sbot4.js?v=' + V, 'pbot.js?v=' + V, 'mbot.js?v=' + V, 'mcts.js?v=' + V, 'match.js?v=' + V);
let maps = null;
const ready = fetch('maps.json?v=' + V).then(r => { if (!r.ok) throw Error('读不到地图库（' + r.status + '）'); return r.json(); }).then(m => { maps = m; });
self.onmessage = async (e) => {
  const d = e.data, id = d.id;
  try {
    await ready;
    const t0 = Date.now();
    if (d.kind === 'watch') {
      const w = d.w, r = self.MATCH.play({ mcts: { budget: w.budget } }, self.GENE.seed5(), maps[w.map % maps.length], w.sym, w.seed, true);
      self.postMessage({ id, kind: 'watch', r: r.r, t: r.t, log: r.log, R: r.R, info: r.info || null });
    } else {
      const j = d.j; if (!j.b) j.b = self.GENE.seed5();
      const res = self.MATCH.job(j, maps);
      self.postMessage({ id, kind: 'job', res, ms: Date.now() - t0 });
    }
  } catch (err) { self.postMessage({ id, kind: d.kind, err: String(err && err.message || err) }); }
};

