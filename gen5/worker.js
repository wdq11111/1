/* worker.js — 后台下棋：收一批对局任务，下完把分数送回去 */
const V = new URL(self.location.href).searchParams.get('v') || '0';
importScripts('sim.js?v=' + V, 'gbot.js?v=' + V, 'fbot.js?v=' + V, 'sbot4.js?v=' + V, 'pbot.js?v=' + V, 'match.js?v=' + V);
let maps = null;
const ready = fetch('maps.json?v=' + V).then(r => { if (!r.ok) throw Error('读不到地图库（' + r.status + '）'); return r.json(); }).then(m => { maps = m; });
self.onmessage = async (e) => {
  const { id, js } = e.data;
  try { await ready; const res = js.map(j => self.MATCH.job(j, maps)); self.postMessage({ id, res }); }
  catch (err) { self.postMessage({ id, err: String(err && err.message || err) }); }
};
