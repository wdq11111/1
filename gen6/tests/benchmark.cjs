'use strict';
const path = require('node:path'), assert = require('node:assert/strict');
function load(dir) {
  const d=path.resolve(dir);
  return { M:require(d+'/mcts.js'), Mj:require(d+'/match.js'), G:require(d+'/sim.js'), data:require(d+'/maps.json') };
}
const base = load(process.argv[2] || './gen6-baseline'), fast = load(process.argv[3] || './gen6-speed');
const budgets=[50,100,200,400];
const configs=[{map:0,tick:24,p:0},{map:1,tick:79,p:1},{map:2,tick:179,p:0},{map:17,tick:549,p:1}];
function scenario(x,c,budget) {
  const {Mj,G,M,data}=x, R=Mj.mapRec(data[c.map],c.p?5:0), j=new Mj.MatchJournal(R.w*R.h), g=new G.Game(R,j);
  g.turn=c.tick;
  for(let p=0;p<2;p++) {
    const h=g.generals[p];g.army[h]=25+(c.tick>>3);
    let added=0;
    for(let i=0;i<g.n&&added<22;i++){
      const d=Math.abs((i/g.W|0)-(h/g.W|0))+Math.abs(i%g.W-h%g.W);
      if(d<=4&&!g.obst[i]&&g.owner[i]===G.EMPTY){g.owner[i]=p;g.army[i]=1+(i%4);added++;}
    }
  }
  for(let i=0;i<g.n;i++) j.touch(i);
  j.sync(g);
  const b=M.create({budget,start:c.tick,every:4}), s=b.newState(), mem=j.views[c.p].mem, rng=Mj.rng32(61200+c.map);
  return {b,s,mem,g,j,rng,G};
}
function compare(c,budget,steps) {
  const a=scenario(base,c,budget), b=scenario(fast,c,budget), t=[0,0], p=c.p;
  for(let k=0;k<steps;k++){
    const order=(k+c.map)%2 ? [b,a] : [a,b], moves=[];
    for(const q of order){const t0=performance.now();moves[q===a?0:1]=q.b.act(q.s,q.g,p,q.mem,q.rng);t[q===a?0:1]+=performance.now()-t0;}
    assert.equal(moves[0],moves[1]); assert.deepEqual(a.s.last,b.s.last); assert.deepEqual(a.s.b,b.s.b);
    for(const q of [a,b]){
      const n=moves[0];if(n>=0){const u=n>>3,r=u/q.G.P|0,z=r*q.g.W+u-r*q.G.P,d=(n&7)>>1;q.g.move(p,z,z+q.G.DR[d]*q.g.W+q.G.DC[d],n&1);}
      q.g.tick();q.j.sync(q.g);
    }
  }
  return t;
}
for(const c of configs) compare(c,100,2); // warm both
let compared=0;
for(const budget of budgets){for(const c of configs){compare(c,budget,9);compared+=9;}}
const med=xs=>{xs.sort((a,b)=>a-b);return (xs[(xs.length-1)>>1]+xs[xs.length>>1])/2;};
const paired=[];
for(let run=0;run<4;run++) for(const c of (run%2?[...configs].reverse():configs)) paired.push(compare(c,100,1));
const old=med(paired.map(x=>x[0])), now=med(paired.map(x=>x[1]));
console.log(JSON.stringify({node:process.version,maps:configs.map(x=>x.map),budgets,identicalTicks:compared,paired100:paired.length,oldMedianMs:+old.toFixed(2),newMedianMs:+now.toFixed(2),speedup:+(old/now).toFixed(3),fullMatches:0}));
