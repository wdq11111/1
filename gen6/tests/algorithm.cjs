const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), { createRequire } = require('node:module');
const path = require('node:path'), local = createRequire(path.join(__dirname,'..','mcts.js'));
const GIO = local('./sim.js'), MBOT = local('./mbot.js'), GENE = local('./gbot.js'), MATCH = local('./match.js');
const comp = { exports:{} };
const src = fs.readFileSync(path.join(__dirname,'..','mcts.js'),'utf8').replace('isBot: true, isMcts: true, budget,','isBot: true, isMcts: true, budget, probe: { knowledge, determinize, candidates, danger },');
vm.runInNewContext(src,{module:comp,require:local,structuredClone});
const M = comp.exports;
function pos(w,h,gens,t,tiles=[],cities=[],cityArmies=[],mountains=[]) {
  const j = new MATCH.MatchJournal(w*h), g = new GIO.Game({w,h,generals:gens,mountains,cities,cityArmies},j);
  g.turn=t;
  for (const [i,p,a] of tiles) {g.owner[i]=p;g.army[i]=a;}
  for(let i=0;i<g.n;i++) j.touch(i);
  j.sync(g);
  return {g,j, mem:p=>j.views[p].mem};
}
function decode(a,W) { if(a<0)return null; const r=(a>>3)/26|0,s=r*W+(a>>3)%26,d=(a&7)>>1; return [s,s+GIO.DR[d]*W+GIO.DC[d],a&1];}
function act(z,p,state) {
  const b=MBOT.create(GENE.seed5()), st={...b.newState(),...state};
  return decode(b.act(st,z.g,p,z.mem(p),()=>0),z.g.W);
}
let count=0;
function test(name,fn){fn(); count++; console.log('PASS',name);}
test('paired normal/stress, weighted scoring and terminal thresholds',()=>{
  assert.deepEqual([0,1,2,3,4,5].map(i=>JSON.stringify(M.scenario(i,.25))),
    ['{"stress":false,"world":0}','{"stress":true,"world":0}','{"stress":false,"world":1}','{"stress":false,"world":2}','{"stress":false,"world":3}','{"stress":true,"world":1}']);
  assert.ok(Math.abs(M.blended(.9,0,1,1,.25)-.675)<1e-10);
  for(const p of [0,1]) { assert.equal(M.limitScore([120,100],p),.5); assert.equal(M.limitScore([121,100],p),1-p); }
});
test('reinforce on even first move; intercept on odd first move',()=>{
  const a=pos(5,3,[6,14],24,[[6,0,5],[5,0,9],[7,1,12]]);
  assert.deepEqual(act(a,0,{phase:'expand'}),[5,6,0]); a.g.move(0,5,6,0);a.g.move(1,7,6,0);assert.equal(a.g.owner[6],0);
  const b=pos(5,3,[14,6],25,[[6,1,5],[2,1,9],[7,0,12]]);
  assert.deepEqual(act(b,1,{phase:'expand'}),[2,7,0]); b.g.move(1,2,7,0); b.g.move(0,7,6,0);assert.equal(b.g.owner[6],1);
});
test('weak enemy does not cancel a healthy city attack',()=>{
  const z=pos(10,3,[0,29],64,[[0,0,40],[1,0,1],[17,0,25],[2,1,3]],[18],[5]);
  assert.deepEqual(act(z,0,{phase:'expand',force:{k:'attack',intent:'city',s:17,t:18,until:79}}),[17,18,0]);
});
test('fog-hidden enemy position does not pick an expansion direction',()=>{
  function scenario(i) {return pos(7,7,[24,48],40,[[24,0,12],[i,1,1]]);}
  const force={k:'expand',until:50};
  assert.deepEqual(act(scenario(10),0,{force:{...force}}),act(scenario(38),0,{force:{...force}}));
});
test('cannot continue an already disproved capital',()=>{
  const z=pos(10,4,[0,39],34,[[0,0,7],[18,0,12]]), b=M.create({budget:16,horizon:2}), s=b.newState(), mem=z.mem(0);
  assert.equal(mem.vis[17],1);
  const f={k:'attack',intent:'genG',t:17,s:18,until:45};
  assert.equal(MBOT.validForce(f,z.g,0,mem,s.b.seen),false);
  s.b.force=f; s.last={k:'genG'};
  assert.ok(!b.probe.candidates(s,z.g,0,mem,b.probe.knowledge(s,z.g,0,mem)).some(c=>c.k==='cont'));
  s.b.force={k:'expand',until:34}; s.last={k:'expand'};
  const cs=b.probe.candidates(s,z.g,0,mem,b.probe.knowledge(s,z.g,0,mem));
  assert.equal(cs.filter(c=>c.force?.k==='expand').length,1);
});
test('visible army unchanged and hidden city fills public residual',()=>{
  const z=pos(7,7,[24,25],120,[[25,1,4],[27,1,14]]), b=M.create(), s=b.newState(), mem=z.mem(0);
  s.cityA=new Int32Array(z.g.n).fill(-1);
  const w=b.probe.determinize(s,z.g,0,mem,b.probe.knowledge(s,z.g,0,mem),MATCH.rng32(21));
  assert.equal(w.army[25],4);
  assert.equal(w.army.reduce((n,x,i)=>n+(w.owner[i]===1?x:0),0),18);
  const c=pos(4,1,[0,3],120,[[2,1,25],[3,1,20]],[2],[25]), m=c.mem(0);
  s.cityA=new Int32Array(4).fill(-1);
  const x=b.probe.determinize(s,c.g,0,m,b.probe.knowledge(s,c.g,0,m),MATCH.rng32(21));
  assert.equal(x.owner[2],1); assert.equal(x.army[2]+x.army[3],45);
});
test('each candidate gets both scenarios within the hard cap',()=>{
  for(const budget of [4,50,100]){
    const z=pos(10,4,[0,39],34,[[0,0,7],[18,0,12]]), b=M.create({budget,horizon:2}), s=b.newState();
    b.act(s,z.g,0,z.mem(0),MATCH.rng32(9));
    assert.ok(s.last.n<=budget);
    assert.ok(s.last.all.length>=2);
    assert.ok(s.last.all.every(c=>c.normal>=1 && c.stress>=1));
  }
});
test('stale gather plan cannot drain below the current reserve',()=>{
  const z=pos(8,3,[0,7],100,[[0,0,16],[1,0,1],[7,1,45]]);
  const result=act(z,0,{phase:'gather',root:1,kp:[0],kpi:0,kRoot:1,kpar:[1]});
  assert.ok(!result || result[0]!==0);
});
test('half send keeps a previously safe capital safe',()=>{
  const z=pos(5,3,[6,14],24,[[6,0,19],[7,1,10]]);
  const move=act(z,0,{phase:'expand',force:{k:'expand',until:34}});
  if(move) z.g.move(0,...move);
  z.g.move(1,7,6,0);
  assert.equal(z.g.owner[6],0);
});
test('automatic fallback cannot retry the same losing edge',()=>{
  const z=pos(10,3,[0,9],100,[[0,0,60],[16,0,50],[28,0,1],[17,1,55]],[18],[40]);
  const move=act(z,0,{phase:'attack',lastStack:16,force:{k:'attack',intent:'city',t:18,s:16,until:120}});
  assert.ok(!move || move[0]!==16 || move[1]!==17);
});
test('capital does not open itself to a second adjacent attacker',()=>{
  const z=pos(5,3,[6,14],24,[[6,0,12],[7,1,9],[11,1,8]]);
  const move=act(z,0,{phase:'expand',force:{k:'expand',until:34}});
  if(move) z.g.move(0,...move);
  z.g.move(1,11,6,0);
  assert.equal(z.g.owner[6],0);
});
test('after a blocked direct route, detour preserves the stack and reaches the city',()=>{
  const z=pos(10,3,[0,9],100,[[0,0,60],[9,1,60],[16,0,50],[28,0,1],[17,1,55]],[18],[40]);
  const b=MBOT.create(GENE.seed5()), st={...b.newState(),phase:'attack',lastStack:16,
    force:{k:'attack',intent:'city',t:18,s:16,until:115}}, path=[];
  for(let step=0;step<4;step++){
    const m=decode(b.act(st,z.g,0,z.mem(0),()=>0),10);
    assert.ok(m && st.force && m[1]!==17 && !path.includes(m[1]));
    if(step) assert.equal(path.at(-1),m[0]);
    assert.ok(z.g.move(0,...m)); path.push(m[1]); z.g.tick(); z.j.sync(z.g);
  }
  assert.equal(z.g.owner[18],0); assert.ok(z.g.army[18]>=6); console.log('DETOUR',path.join('→'));
});
test('capital threat accounts for walls, intervening defenders, ties and merges',()=>{
  const b=M.create(), dd=b.probe.danger;
  const wall=pos(5,3,[6,14],24,[[6,0,5],[8,1,20]],[],[],[2,7,12]);
  assert.equal(dd(wall.g,0),0);
  const guarded=pos(5,3,[6,14],24,[[6,0,5],[7,0,5],[8,1,10]]);
  assert.equal(dd(guarded.g,0),0);
  const merged=pos(5,3,[6,14],24,[[6,0,5],[7,1,5],[8,1,7]]);
  assert.ok(dd(merged.g,0)>.3);
  const tie=pos(5,3,[6,14],24,[[6,0,5],[7,1,6]]);
  const beat=pos(5,3,[6,14],24,[[6,0,5],[7,1,7]]);
  assert.equal(dd(tie.g,0),0); assert.ok(dd(beat.g,0)>0);
});
test('search ignores a duplicate own-capital rally direction',()=>{
  const z=pos(10,3,[0,29],64,[[0,0,40],[1,0,8],[17,0,25],[18,1,5]],[18],[5]);
  const b=M.create({budget:100}), s=b.newState(), mem=z.mem(0);
  const C=b.probe.candidates(s,z.g,0,mem,b.probe.knowledge(s,z.g,0,mem));
  assert.equal(C.filter(c=>c.k==='gather'||c.k==='defend').length,1);
});
test('strict first-move capital win bypasses search, a tie or second move does not',()=>{
  for(const [army,tick,wins] of [[7,24,true],[6,24,false],[7,25,false]]){
    const x=pos(5,3,[6,7],tick,[[6,0,army],[7,1,5]]);
    const b=M.create({budget:16,horizon:2}), st=b.newState();
    const m=decode(b.act(st,x.g,0,x.mem(0),MATCH.rng32(42)),5);
    assert.equal(st.last.n===0,wins);
    if(wins){assert.deepEqual(m,[6,7,0]);x.g.move(0,...m);assert.equal(x.g.winner(),0);}
  }
});
test('city candidate uses a nearby army with exactly enough to capture',()=>{
  const z=pos(10,3,[0,29],164,[[0,0,25],[29,1,25],[15,0,42]],[16],[40]);
  const b=M.create(), s=b.newState(), mem=z.mem(0);
  const c=b.probe.candidates(s,z.g,0,mem,b.probe.knowledge(s,z.g,0,mem)).find(c=>c.t===16);
  assert.equal(c.k,'city'); assert.equal(c.force.s,15);
  const m=act(z,0,{phase:'attack',force:{...c.force}});
  assert.deepEqual(m,[15,16,0]);z.g.move(0,...m);assert.equal(z.g.owner[16],0);
});
console.log(count,'targeted cases; no full matches.');
