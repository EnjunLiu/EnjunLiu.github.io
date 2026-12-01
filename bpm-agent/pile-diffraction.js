const tau=2*Math.PI;
const angles=160,radii=48,layer=angles*radii*4;

function hankel01(x) {
  if(x<12){
    let term=1,j0=1,j1=0,series=0,derivative=0,h=0;
    for(let m=1;m<=32;m++){
      term*=-x*x/(4*m*m);h+=1/m;
      j0+=term;j1-=2*m*term/x;
      series-=h*term;derivative-=2*m*h*term/x;
    }
    const log=Math.log(x/2)+.5772156649015329;
    return [j0,2/Math.PI*(j0*log+series),j1,2/Math.PI*(j1*log-j0/x-derivative)];
  }
  const h=[];
  for(let n=0;n<2;n++){
    let re=1,im=0,term=1;
    for(let m=1;m<=16;m++){
      term*=(4*n*n-(2*m-1)**2)/(8*x*m);
      if(m%2)im+=m%4===1?term:-term;else re+=m%4===0?term:-term;
    }
    const phase=x-n*Math.PI/2-Math.PI/4,scale=Math.sqrt(2/(Math.PI*x));
    const c=scale*Math.cos(phase),s=scale*Math.sin(phase);
    h.push(re*c-im*s,re*s+im*c);
  }
  return h;
}

function hankel(x,count){
  const h=hankel01(x);
  for(let n=1;n<=count;n++)h.push(2*n/x*h[2*n]-h[2*n-2],2*n/x*h[2*n+1]-h[2*n-1]);
  return h;
}

function buildLayer(data,start,ka,direction){
  const count=Math.ceil(ka+4*Math.cbrt(ka)+4),wall=hankel(ka,count);
  const samples=2**Math.ceil(Math.log2(2*(ka+count+8))),cr=[],ci=[];
  for(let n=0;n<=count;n++){
    let jp=0;
    for(let j=0;j<samples;j++){
      const t=tau*(j+.5)/samples;
      jp+=Math.sin(n*t-ka*Math.sin(t))*Math.sin(t)/samples;
    }
    const yp=n/ka*wall[2*n+1]-wall[2*n+3],norm=jp*jp+yp*yp;
    const re=-jp*jp/norm,im=jp*yp/norm,f=n?2:1;
    cr[n]=f*[re,-im,-re,im][n%4];ci[n]=f*[im,re,-im,-re][n%4];
  }
  const cos=new Float64Array(angles*(count+1)),sin=cos.slice();
  for(let j=0;j<angles;j++)for(let n=0;n<=count;n++){
    const theta=n*(tau*j/angles-direction);
    cos[j*(count+1)+n]=Math.cos(theta);sin[j*(count+1)+n]=Math.sin(theta);
  }
  let maxHeightSquared=0,maxGradientSquared=0;
  for(let i=0;i<radii;i++){
    const rho=i/(radii-1),z=ka/rho,h=i?hankel(z,count):null;
    const phase=i?ka-z:ka-Math.PI/4,scale=i?1/Math.sqrt(rho):Math.sqrt(2/(Math.PI*ka));
    const c=scale*Math.cos(phase),s=scale*Math.sin(phase);
    const modes=[];
    for(let n=0;n<=count;n++){
      const ur=c*cr[n]-s*ci[n],ui=s*cr[n]+c*ci[n];
      const hr=i?h[2*n]:[1,0,-1,0][n%4],hi=i?h[2*n+1]:[0,-1,0,1][n%4];
      const dr=i?n/z*hr-h[2*n+2]:-hi,di=i?n/z*hi-h[2*n+3]:hr;
      modes.push([ur*hr-ui*hi,ur*hi+ui*hr,ur*dr-ui*di,ur*di+ui*dr]);
    }
    for(let j=0;j<angles;j++){
      let re=0,im=0,radRe=0,radIm=0,tanRe=0,tanIm=0;
      for(let n=0;n<=count;n++){
        const m=modes[n],idx=j*(count+1)+n,co=cos[idx],dn=-n*rho/ka*sin[idx];
        re+=m[0]*co;im+=m[1]*co;radRe+=m[2]*co;radIm+=m[3]*co;tanRe+=m[0]*dn;tanIm+=m[1]*dn;
      }
      const x=Math.cos(tau*j/angles),y=Math.sin(tau*j/angles),idx=start+4*(i*angles+j);
      data[idx]=re;data[idx+1]=im;
      data[idx+2]=x*radRe-y*tanRe;data[idx+3]=x*radIm-y*tanIm;
      data[idx+layer]=y*radRe+x*tanRe;data[idx+layer+1]=y*radIm+x*tanIm;
      maxHeightSquared=Math.max(maxHeightSquared,re*re+im*im);
      maxGradientSquared=Math.max(maxGradientSquared,radRe*radRe+radIm*radIm+tanRe*tanRe+tanIm*tanIm);
    }
  }
  return [Math.sqrt(maxHeightSquared),Math.sqrt(maxGradientSquared)];
}

export function createPileDiffraction(bands,radius,center,current) {
  const data=new Float32Array(2*layer*bands.length);
  let crestBoundM=0,orbitBoundM=0;
  const waves=bands.map((b,i)=>{
    const k=Math.hypot(b.kx,b.ky);
    const [height,gradient]=buildLayer(data,2*layer*i,k*radius,Math.atan2(b.ky,b.kx));
    crestBoundM+=b.amplitude*height;orbitBoundM+=b.amplitude*k*b.orbit*gradient;
    return {...b,k,phase:b.phase+b.kx*center[0]+b.ky*center[1],intrinsic:b.omega-b.kx*current[0]-b.ky*current[1]};
  });
  function add(values,x,y,time,weight=1){
    x-=center[0];y-=center[1];
    const r=Math.max(radius,Math.hypot(x,y)),rho=radius/r;
    const angle=angles*(Math.atan2(y,x)/tau+1),j=Math.floor(angle),fj=angle-j;
    const v=(radii-1)*rho,i=Math.min(radii-2,Math.floor(v)),fv=v-i;
    let a=4*(i*angles+j%angles),b=4*(i*angles+(j+1)%angles);
    const row=4*angles,w00=(1-fj)*(1-fv),w10=fj*(1-fv),w01=(1-fj)*fv,w11=fj*fv;
    const read=d=>w00*data[a+d]+w10*data[b+d]+w01*data[a+row+d]+w11*data[b+row+d];
    const scale=weight*Math.sqrt(rho);
    for(const wave of waves){
      const phase=wave.phase-wave.omega*time+wave.k*(r-radius);
      const s=scale*wave.amplitude*Math.sin(phase),c=scale*wave.amplitude*Math.cos(phase);
      const re=read(0),im=read(1),xr=read(2)*wave.k,xi=read(3)*wave.k;
      const yr=read(layer)*wave.k,yi=read(layer+1)*wave.k;
      const gx=s*xr+c*xi,gy=s*yr+c*yi;
      values[0]+=s*re+c*im;values[1]+=gx;values[2]+=gy;
      values[3]-=wave.intrinsic*wave.orbit*(c*xr-s*xi);
      values[4]-=wave.intrinsic*wave.orbit*(c*yr-s*yi);
      values[5]+=-wave.omega*(c*re-s*im)+current[0]*gx+current[1]*gy;
      values[6]+=wave.orbit*gx;values[7]+=wave.orbit*gy;
      a+=2*layer;b+=2*layer;
    }
  }
  return {data,angles,radii,center,radius,crestBoundM,orbitBoundM,add};
}
