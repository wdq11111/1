// 用法：node tests/tactics-duel.cjs <甲> <乙> [地图数=200] [起始地图=1000]；甲/乙 = seed4|seed5|seed6|c59|old，可加 +{JSON} 覆盖基因，例如 seed5+{"expDirW":1}。输出甲的得分率（换边，每张图两局）。
const path=require('path');const {Worker,isMainThread,parentPort,workerData}=require('worker_threads');
const os=require('os');
if(isMainThread){
  const [,, aSpec, bSpec, nMaps='200', start='1000']=process.argv;
  const N=+nMaps, S=+start, T=Math.min(os.cpus().length,8);
  let done=0,score=0,games=0,idx=0;const jobs=[];
  for(let i=0;i<N;i++)jobs.push(i);
  let active=0;
  const t0=Date.now();
  for(let w=0;w<T;w++){
    const wk=new Worker(__filename,{workerData:{aSpec,bSpec,S,N,w,T}});
    active++;
    wk.on('message',m=>{score+=m.s;games+=2;});
    wk.on('exit',()=>{if(--active===0){const wr=score/games;const se=Math.sqrt(wr*(1-wr)/games);
      console.log(JSON.stringify({a:aSpec,b:bSpec,games,rate:+(wr*100).toFixed(2),se:+(se*100).toFixed(2),sec:(Date.now()-t0)/1000}));}});
  }
}else{
  const {aSpec,bSpec,S,N,w,T}=workerData;
  const G=path.join(__dirname,'..')+'/';
  const GIO=require(G+'sim.js');const GENE=require(G+'gbot.js');require(G+'fbot.js');
  const MATCH=require(G+'match.js');
  const maps=require(G+'maps.json');
  function spec(s){ // "seed5" or "seed5+{json}" or "old" or "c59"
    if(s==='old')return 'old';
    if(s==='c59')return {gen3:GENE.C59};
    const [base,ov]=s.split('+');let g=GENE[base]();if(ov)Object.assign(g,JSON.parse(ov));return g;}
  const A=spec(aSpec),B=spec(bSpec);
  for(let i=w;i<N;i+=T){
    const mi=S+i; const r=MATCH.job({a:A,b:B,map:mi,sym:mi*7+3,seed:mi*131+7},maps);
    parentPort.postMessage({s:r.s});
  }
}
