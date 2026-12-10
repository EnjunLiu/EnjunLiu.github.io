const gravity = 9.80665;
const sinc=x=>Math.abs(x)<1e-6?1:Math.sin(x)/x;
const hullNodes=[-.9602898565,-.7966664774,-.5255324099,-.1834346425,.1834346425,.5255324099,.7966664774,.9602898565];
const hullWeights=[.0506142681,.1111905172,.156853323,.1813418917,.1813418917,.156853323,.1111905172,.0506142681];

export const WAVE_COMPONENTS = [
  {periodScale:1.8,weight:.10,spreadRad:-.28},
  {periodScale:1.25,weight:.20,spreadRad:-.13},
  {periodScale:1,weight:.40,spreadRad:0},
  {periodScale:.8,weight:.20,spreadRad:.13},
  {periodScale:.62,weight:.10,spreadRad:.28},
];

export function waveSpectrum(weather,seed=0) {
  function band(kx,ky,omega,amplitude,phase){
    const k=Math.hypot(kx,ky),kh=k*(weather.waterDepthM??Infinity);
    return {kx,ky,omega,amplitude,phase,orbit:1/(k*Math.tanh(kh)),harmonicOrbit:.16/(k*Math.tanh(2*kh))};
  }
  const bands=[];
  let random=seed>>>0;
  function draw(){
    random=(Math.imul(1664525,random)+1013904223)>>>0;
    return random/4294967296;
  }
  if(weather.spectrum){
    for(const [frequencyHz,fromDeg,varianceM2] of weather.spectrum){
      const from=fromDeg*Math.PI/180,omega=2*Math.PI*frequencyHz;
      const depth=weather.waterDepthM,x=omega*omega*depth/gravity;
      let kh=Math.max(x,Math.sqrt(x));
      for(let i=0;i<4;i++){
        const t=Math.tanh(kh);
        kh-=(kh*t-x)/(t+kh*(1-t*t));
      }
      const k=kh/depth;
      bands.push(band(-k*Math.sin(from),-k*Math.cos(from),omega,Math.sqrt(2*varianceM2/(1+.16**2)),2*Math.PI*draw()));
    }
  }else{
    const from=weather.waveFromDeg*Math.PI/180;
    const direction=Math.atan2(-Math.cos(from),-Math.sin(from));
    const varianceWeight=WAVE_COMPONENTS.reduce((sum,b)=>sum+b.weight**2*(1+.16**2)/2,0);
    const height=weather.waveHeightM/(4*Math.sqrt(varianceWeight));
    WAVE_COMPONENTS.forEach(({periodScale,weight,spreadRad},i)=>{
      const omega=2*Math.PI/(weather.wavePeriodS*periodScale),k=omega*omega/gravity,angle=direction+spreadRad;
      bands.push(band(k*Math.cos(angle),k*Math.sin(angle),omega,height*weight,((seed*.61803398875+i*.75487766625)%1)*2*Math.PI));
    });
  }
  if(weather.windSpeed10mMps>0){
    const u19=weather.windSpeed10mMps*1.95**.11,cutoff=.74*(gravity/(2*Math.PI*u19))**4;
    const density=.0081*gravity**2/(2*Math.PI)**4;
    random=(seed^0xa511e9b3)>>>0;
    for(let i=0;i<4;i++){
      const low=.5+.15*i,high=low+.15;
      const start=Math.exp(-cutoff/low**4),end=Math.exp(-cutoff/high**4);
      const variance=density*(end-start)/(4*cutoff);
      if(variance===0)continue;
      for(let half=0;half<2;half++){
        const quantile=.5*(half+draw());
        const f=(-cutoff/Math.log(start+(end-start)*quantile))**.25,omega=2*Math.PI*f,k=omega**2/gravity;
        let spread;
        do{spread=draw()*Math.PI/2;}while(draw()>Math.cos(spread)**2);
        const from=weather.windFromDeg*Math.PI/180+(half===i%2?-spread:spread);
        bands.push(band(-k*Math.sin(from),-k*Math.cos(from),omega,Math.sqrt(variance/(1+.16**2)),2*Math.PI*draw()));
      }
    }
  }
  return bands;
}

export function waveAt(x,y,timeS,weather,seed=0,bands=waveSpectrum(weather,seed),footprint=null,pile=null) {
  let waveM=0,gx=0,gy=0,wz=0,offsetX=0,offsetY=0;
  const current=weather.currentMps;
  let wx=current[0],wy=current[1];
  const cHeading=footprint?Math.cos(footprint.headingRad):1,sHeading=footprint?Math.sin(footprint.headingRad):0;
  if(footprint){x+=footprint.centerXM*cHeading-footprint.centerYM*sHeading;y+=footprint.centerXM*sHeading+footprint.centerYM*cHeading;}
  for(const {kx,ky,omega,amplitude:a,phase,orbit,harmonicOrbit} of bands){
    const theta=kx*x+ky*y-omega*timeS+phase,s=Math.sin(theta),c=Math.cos(theta),s2=2*s*c,c2=1-2*s*s;
    let fundamental=1,harmonic=1;
    if(footprint){
      const along=(kx*cHeading+ky*sHeading)*footprint.lengthM/2,across=(-kx*sHeading+ky*cHeading)*footprint.widthM/2;
      fundamental=sinc(along)*sinc(across);
      harmonic=fundamental*Math.cos(along)*Math.cos(across);
    }
    const derivative=c*fundamental+.32*c2*harmonic,intrinsic=omega-kx*current[0]-ky*current[1];
    waveM+=a*(s*fundamental+.16*s2*harmonic);
    gx+=a*derivative*kx;gy+=a*derivative*ky;
    const speed=a*intrinsic*(s*fundamental*orbit+2*s2*harmonic*harmonicOrbit);
    const offset=a*(orbit*c*fundamental+harmonicOrbit*c2*harmonic);
    wx+=speed*kx;wy+=speed*ky;wz-=a*intrinsic*derivative;
    offsetX+=offset*kx;offsetY+=offset*ky;
  }
  if(pile){
    const scattered=new Float64Array(8);
    if(footprint){
      for(let i=0;i<hullNodes.length;i++)for(let j=0;j<hullNodes.length;j++){
        const along=hullNodes[i]*footprint.lengthM/2,across=hullNodes[j]*footprint.widthM/2;
        pile.add(scattered,x+along*cHeading-across*sHeading,y+along*sHeading+across*cHeading,timeS,hullWeights[i]*hullWeights[j]);
      }
    }else pile.add(scattered,x,y,timeS);
    waveM+=scattered[0];gx+=scattered[1];gy+=scattered[2];
    wx+=scattered[3];wy+=scattered[4];wz+=scattered[5];offsetX+=scattered[6];offsetY+=scattered[7];
  }
  const tideOmega=2*Math.PI/weather.tidePeriodS,tidePhase=tideOmega*timeS+weather.tidePhaseRad;
  const tide=weather.tideM+weather.tideAmplitudeM*Math.sin(tidePhase);
  wz+=weather.tideAmplitudeM*tideOmega*Math.cos(tidePhase);
  const slope=Math.hypot(gx,gy);
  return {elevationM:tide+waveM,waveM,tideM:tide,velocityMps:[wx,wy,wz],orbitalOffsetM:[offsetX,offsetY],
    normal:[-gx,-gy,1].map(v=>v/Math.hypot(slope,1))};
}
