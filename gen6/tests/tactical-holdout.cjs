'use strict';
const assert=require('node:assert/strict'), path=require('node:path');
const ref=path.resolve(process.argv[2] || './gen6-speed'), next=path.resolve(process.argv[3] || './gen6-iter');
const maps=require(ref+'/maps.json'), baseline=require(ref+'/mcts.js'), iter=require(next+'/mcts.js'), G=require(ref+'/sim.js'), M=require(ref+'/match.js'), P=require(ref+'/pbot.js'), seed5=require(ref+'/gbot.js').seed5;
const fixed=[[331,0,24],[877,1,94],[1381,4,154],[1931,7,214]];
const rand=(i,p,t)=>M.rng32((630000+2*i+p)^Math.imul(t+1,0x9e3779b1));
function play(x,p,a) {
 if(a<0)return;
 const u=a>>3,r=(u/G.P)|0,c=u-r*G.P,s=r*x.W+c,k=(a&7)>>1;
 x.move(p,s,s+G.DR[k]*x.W+G.DC[k],a&1);
}
function trial(variant,i,side,sym,t) {
 const R=M.mapRec(maps[i],sym), j=new M.MatchJournal(R.w*R.h), g=new G.Game(R,j);
 const old=[P.create(seed5()),P.create(seed5())], st=old.map(x=>x.newState());
 const mem=j.views.map(x=>x.mem);
 for(let k=0;k<g.n;k++) j.touch(k);
 j.sync(g);
 function tick(b,states) {
   const a=b.map((bot,p)=>bot.act(states[p],g,p,mem[p],rand(i,p,g.turn)));
   const p=g.turn&1;play(g,p,a[p]);play(g,1-p,a[1-p]);g.tick();j.sync(g);
 }
 while(!g.over()&&g.turn<t)tick(old,st);
 if(g.over())return null;
 const score0=j.score[side]-j.score[1-side], rival=1-side;
 const b=variant.create({budget:100,start:g.turn}), s=b.newState();
 s.b=structuredClone(st[side]);s.b.aKey=-1;s.b.tKey=-1;s.b.tTgt=-2;s.b.force=null;
 old[side]=b;st[side]=s;
 let elapsed=0;
 const end=t+10;
 while(!g.over()&&g.turn<end){const begin=performance.now();tick(old,st);elapsed+=performance.now()-begin;}
 return {start:score0,t:g.turn,win:g.over()?g.winner()===side?1:-1:0,king:g.generals[side]>=0,delta:j.score[side]-j.score[rival]-score0,elapsed:+elapsed.toFixed(2)};
}
let improved=0,same=0,worse=0,skipped=0;
const result=[];
for(const [i,s,t] of fixed) for(const p of [0,1]){
 const a=trial(baseline,i,p,s,t),b=trial(iter,i,p,s,t);
 if(!a||!b){skipped++; continue;}
 assert.equal(a.start,b.start);
 const d=(b.win-a.win)||(Number(b.king)-Number(a.king))||(b.delta-a.delta);
 if(d>0)improved++;else if(d<0)worse++;else same++;
 result.push({i,s,t,p,old:a,next:b});
}
console.log(JSON.stringify({improved,same,worse,skipped,cases:result},null,2));
