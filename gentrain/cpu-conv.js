// CPU-only implementation. Activations are frequently zero after ReLU and masking.
// Weight rows for all output channels are contiguous in the HWIO layout.
(function(root) {
  'use strict';
  function createCPUConv(tf, relu, needDx) {
    return tf.customGrad((x,w,b,mask,save)=>{
      const [B,H,W,ci]=x.shape, co=w.shape[3];
      const xv=x.dataSync(), wv=w.dataSync(), bias=b.dataSync(), mv=mask.dataSync();
      const output=new Float32Array(B*H*W*co), sums=new Float64Array(co);
      for(let n=0;n<B;n++) for(let r=0;r<H;r++) for(let c=0;c<W;c++) {
        const pixel=(n*H+r)*W+c;
        if(!mv[pixel]) continue;
        sums.fill(0);
        for(let y=Math.max(-1,-r);y<=Math.min(1,H-1-r);y++) {
          for(let z=Math.max(-1,-c);z<=Math.min(1,W-1-c);z++) {
            let weight=((y+1)*3+z+1)*ci*co;
            const input=(pixel+y*W+z)*ci;
            for(let i=0;i<ci;i++,weight+=co) {
              const v=xv[input+i];
              if(v===0) continue;
              for(let o=0;o<co;o++) sums[o]+=v*wv[weight+o];
            }
          }
        }
        for(let o=0;o<co;o++) {
          const v=sums[o]+bias[o];
          output[pixel*co+o]=relu?Math.max(v,0):v;
        }
      }
      const result=tf.tensor4d(output,[B,H,W,co]);
      save([x,w,result,mask]);
      return {value:result,gradFunc:(dy,[sx,sw,sy,sm])=>{
        const input=sx.dataSync(), weights=sw.dataSync(), out=sy.dataSync(), m=sm.dataSync(), upstream=dy.dataSync();
        const dx=needDx?new Float64Array(input.length):null, dw=new Float64Array(weights.length), db=new Float64Array(co);
        const delta=new Float64Array(co);
        for(let n=0;n<B;n++) for(let r=0;r<H;r++) for(let c=0;c<W;c++) {
          const pixel=(n*H+r)*W+c;
          if(!m[pixel])continue;
          let active=false;
          for(let o=0;o<co;o++) {
            const j=pixel*co+o, v=relu && out[j]<=0?0:upstream[j];
            delta[o]=v;db[o]+=v;if(v!==0)active=true;
          }
          if(!active)continue;
          for(let y=Math.max(-1,-r);y<=Math.min(1,H-1-r);y++) {
            for(let z=Math.max(-1,-c);z<=Math.min(1,W-1-c);z++) {
              const offset=(pixel+y*W+z)*ci;
              let weight=((y+1)*3+z+1)*ci*co;
              for(let i=0;i<ci;i++,weight+=co) {
                const v=input[offset+i];
                if(v!==0) for(let o=0;o<co;o++) dw[weight+o]+=v*delta[o];
                if(needDx) {
                  let dot=0;
                  for(let o=0;o<co;o++) dot+=weights[weight+o]*delta[o];
                  dx[offset+i]+=dot;
                }
              }
            }
          }
        }
        return [needDx?tf.tensor4d(Float32Array.from(dx),sx.shape):tf.zerosLike(sx),
          tf.tensor4d(Float32Array.from(dw),sw.shape), tf.tensor1d(Float32Array.from(db)),tf.zerosLike(sm)];
      }};
    });
  }
  if(typeof module!=='undefined'&&module.exports)module.exports=createCPUConv;
  else root.gioCPUConv=createCPUConv;
})(globalThis);
