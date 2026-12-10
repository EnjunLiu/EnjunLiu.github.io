import * as T from './vendor/three/build/three.module.min.js';

const directions=24,lines=directions/2,quantiles=32,resolution=2048;
const tau=2*Math.PI,gravity=9.80665;
const phaseAcross=2.2,phaseAlong=4.7,phaseFraction=.48;

function packetHash(x,y,group,seed){
  let h=Math.imul(x,0x9e3779b9)^Math.imul(y,0x85ebca6b)^Math.imul(group+1,0x27d4eb2d)^seed;
  h=Math.imul(h^(h>>>16),0x7feb352d);
  h=Math.imul(h^(h>>>15),0x846ca68b);
  return (h^(h>>>16))>>>0;
}

export function openSpectrum(data,weather,depth,seed){
  const axes=[],rows=[],bands=[],lanes=[];
  let total=0;
  for(let i=0;i<directions*quantiles;i++)total+=data[2*i+1]**2;
  const variance=weather.spectrum.reduce((sum,b)=>sum+b[2],0);
  const scale=variance/total;
  let rand=(seed^0x9e3779b9)>>>0;
  function random(){rand=(Math.imul(1664525,rand)+1013904223)>>>0;return rand/4294967296;}
  for(let j=0;j<directions;j++){
    const angle=weather.waveFromDeg*Math.PI/180+tau*j/directions;
    const inverseLength=j<lines?1/(1280+448*random()):axes[j-lines].z,dk=tau*inverseLength;
    const axis=new T.Vector3(-Math.sin(angle),Math.cos(angle),inverseLength);
    const frequency=n=>Math.sqrt(gravity*n*dk*Math.tanh(n*dk*depth))/tau;
    const energies=new Map();
    let n=1,low=frequency(n),high=frequency(n+1);
    for(let i=0;i<quantiles;i++){
      const at=2*(j*quantiles+i),f=data[at]/(8192*weather.wavePeriodS),energy=scale*data[at+1]**2;
      while(high<f){n++;low=high;high=frequency(n+1);}
      const w=T.MathUtils.clamp((f-low)/(high-low),0,1);
      energies.set(n,(energies.get(n)??0)+energy*(1-w));
      energies.set(n+1,(energies.get(n+1)??0)+energy*w);
    }
    const row=[];
    for(const [n,energy] of energies){
      if(!energy)continue;
      const k=n*dk,kh=k*depth;
      const b={kx:k*axis.x,ky:-k*axis.y,omega:frequency(n)*tau,amplitude:Math.sqrt(2*energy/(1+.16**2)),
        phase:tau*random(),orbit:1/(k*Math.tanh(kh)),harmonicOrbit:.16/(k*Math.tanh(2*kh)),n};
      row.push(b);bands.push(b);
    }
    rows.push(row);axes.push(axis);
  }
  for(let j=0;j<lines;j+=4){
    let energy=0,length=0,vx=0,vz=0;
    for(let i=j;i<j+4;i++)for(const r of [i,i+lines])for(const b of rows[r]){
      const e=b.amplitude**2,k=b.n*tau*axes[r].z,kh=k*depth;
      const speed=.5*b.omega/k*(1+2*kh/Math.sinh(2*kh));
      energy+=e;length+=e*tau/k;vx+=e*speed*axes[r].x;vz+=e*speed*axes[r].y;
    }
    const wavelength=length/energy,width=(1.2+.8*random())*wavelength,reach=(4.5+1.5*random())*wavelength;
    const mid=new T.Vector2(axes[j+1].x+axes[j+2].x,axes[j+1].y+axes[j+2].y).normalize();
    for(const [x,z] of [[-mid.y/width,mid.x/width],[mid.x/reach,mid.y/reach]])
      lanes.push(new T.Vector4(x,z,(x*vx+z*vz)/energy,random()));
  }
  const sample=new T.Vector3(),step=tau/(resolution-1);
  return {bands,axes,rows,lanes,seed:seed>>>0,sample(p,time){
    sample.set(0,0,0);
    for(let group=0;group<lines/4;group++){
      const across=lanes[2*group],along=lanes[2*group+1];
      const amplitude=phaseFraction/Math.hypot(across.x,across.y);
      const u=phaseAcross*(across.x*p.x+across.y*p.z-across.z*time+across.w);
      const v=phaseAlong*(along.x*p.x+along.y*p.z-along.z*time+along.w);
      const x=Math.floor(u),z=Math.floor(v),fx=u-x,fz=v-z;
      const wx=fx*fx*(3-2*fx),wz=fz*fz*(3-2*fz);
      const a=packetHash(x,z,group,seed),b=packetHash(x+1,z,group,seed);
      const c=packetHash(x,z+1,group,seed),d=packetHash(x+1,z+1,group,seed);
      for(let i=0;i<4;i++){
        const row=4*group+i,axis=axes[row],byte=8*i;
        const h00=(a>>>byte)&255,h10=(b>>>byte)&255,h01=(c>>>byte)&255,h11=(d>>>byte)&255;
        const low=h00+wx*(h10-h00),high=h01+wx*(h11-h01);
        const offset=amplitude*((low+wz*(high-low))/255-.5);
        const du=amplitude/255*6*fx*(1-fx)*phaseAcross*((1-wz)*(h10-h00)+wz*(h11-h01));
        const dv=amplitude/255*6*fz*(1-fz)*phaseAlong*(high-low);
        const gx=axis.x+du*across.x+dv*along.x,gz=axis.y+du*across.y+dv*along.y;
        const phase=(p.x*axis.x+p.z*axis.y+offset)*axis.z;
        const s=(phase-Math.floor(phase))*(resolution-1),index=Math.floor(s),f=s-index;
        let height=0,slope=0;
        for(const sign of [1,-1])for(const band of rows[sign===1?row:row+lines]){
          const delta=sign*step*band.n,angle=delta*index+band.phase-band.omega*time;
          const s0=Math.sin(angle),c0=Math.cos(angle),s1=Math.sin(angle+delta),c1=Math.cos(angle+delta);
          height+=band.amplitude*((1-f)*(s0-.16*(1-2*s0*s0))+f*(s1-.16*(1-2*s1*s1)));
          slope+=sign*band.amplitude*band.n*tau*axis.z*((1-f)*c0*(1+.64*s0)+f*c1*(1+.64*s1));
        }
        sample.x+=height;sample.y+=gx*slope;sample.z+=gz*slope;
      }
    }
    return sample;
  }};
}

export function waveProfiles(renderer,field,packetRms,sunSteps,packetWeights,visibleSlopes){
  const {rows,axes}=field,levels=Math.log2(resolution)+1;
  const index=new Map(field.bands.map((band,i)=>[band,i]));
  const paired=rows.slice(0,lines).map((row,j)=>[...row,...rows[j+lines]].sort((a,b)=>a.n-b.n));
  const cols=1+Math.max(...paired.map(row=>row.length)),stride=4*lines*cols;
  const data=new Float32Array((3+levels)*stride);
  const packetMeanEnergy=new Float32Array(lines/4);
  paired.forEach((row,j)=>{
    row.forEach((b,i)=>{
      const at=4*(j*cols+i),n=index.get(b),k=Math.hypot(b.kx,b.ky),sign=Math.sign(b.kx*axes[j].x-b.ky*axes[j].y);
      data.set([sign*b.n,b.phase,b.omega,b.amplitude],at);
      const w=packetWeights[n]/packetRms;
      data.set([sign*b.orbit*k,sign*b.harmonicOrbit*k,w],at+stride);
      sunSteps[n].toArray(data,at+2*stride);
      const stats=4*(j*cols+cols-1);
      packetMeanEnergy[Math.floor(j/4)]+=.5*w*w;
      for(let level=0;level<levels;level++){
        const size=resolution>>level,q=level?2*tau*b.n/Math.max(1,size-1):0;
        const r=(1-T.MathUtils.smoothstep(q,1.8,Math.PI))*Math.exp(-q*q/24);
        const h=(1-T.MathUtils.smoothstep(2*q,1.8,Math.PI))*Math.exp(-q*q/6);
        const offset=(3+level)*stride;
        data.set([r,h],at+offset);
        if(r>0)data[offset+stats]=i+1;
      }
    });
  });
  const modes=new T.DataTexture(data,cols,lines*(3+levels),T.RGBAFormat,T.FloatType);modes.needsUpdate=true;
  const raw=new T.WebGLRenderTarget(2*resolution,2*lines,{format:T.RGBAIntegerFormat,type:T.UnsignedIntType,
    minFilter:T.NearestFilter,magFilter:T.NearestFilter,depthBuffer:false});
  const target=new T.WebGLRenderTarget(2*resolution,3*lines+2,{type:T.HalfFloatType,
    minFilter:T.LinearFilter,magFilter:T.LinearFilter,depthBuffer:false});

  const uniforms={waveProfiles:{value:target.texture},profileAxes:{value:axes.slice(0,lines)},
    packetLanes:{value:field.lanes},packetSeed:{value:field.seed},packetMeanEnergy:{value:packetMeanEnergy}};
  const mat=new T.ShaderMaterial({glslVersion:T.GLSL3,defines:{PROFILE_SIZE:resolution,PROFILE_DIRS:lines,PROFILE_LEVELS:levels},
    uniforms:{modes:{value:modes},profileAxes:uniforms.profileAxes,time:{value:0}},depthTest:false,depthWrite:false,
    vertexShader:'void main(){gl_Position=vec4(position.xy,0.,1.);}',
    fragmentShader:`
      uniform highp sampler2D modes;
      uniform vec3 profileAxes[PROFILE_DIRS];
      uniform float time;
      layout(location=0) out highp uvec4 wave;
      void main(){
        ivec2 ij=ivec2(gl_FragCoord.xy);
        bool optical=ij.y>=PROFILE_DIRS;ij.y%=PROFILE_DIRS;
        int size=1<<int(floor(log2(float(max(1,2*PROFILE_SIZE-1-ij.x))))),start=2*(PROFILE_SIZE-size);
        float u=float(ij.x-start)/float(max(1,size-1)),dk=6.28318530718*profileAxes[ij.y].z;
        int filterRow=(3+PROFILE_LEVELS-1-int(log2(float(size))))*PROFILE_DIRS+ij.y;
        int count=int(texelFetch(modes,ivec2(textureSize(modes,0).x-1,filterRow),0).x);
        vec3 geometry=vec3(0.);vec2 packet=vec2(0.),sun=vec2(0.);
        for(int i=0;i<count;i++){
          ivec2 addr=ivec2(i,ij.y);vec4 b=texelFetch(modes,addr,0),props=texelFetch(modes,addr+ivec2(0,PROFILE_DIRS),0);
          vec2 filters=texelFetch(modes,ivec2(i,filterRow),0).xy;float r=filters.x,h=filters.y,k=dk*b.x;
          float ph=6.28318530718*b.x*u+b.y-b.z*time,s=sin(ph),c=cos(ph),s2=2.*s*c,c2=1.-2.*s*s;
          if(!optical){
            geometry+=b.w*vec3(r*s-.16*h*c2,k*(r*c+.32*h*s2),props.x*r*c+props.y*h*s2);
            packet+=props.z*r*vec2(s,c);
            continue;
          }
          vec4 steps=texelFetch(modes,addr+ivec2(0,2*PROFILE_DIRS),0);
          sun+=b.w*(r*(s*steps.xz+c*steps.yw)+.32*h*steps.yw*(s2*(1.+steps.xz)+c2*steps.yw));
        }
        wave=uvec4(packHalf2x16(geometry.xy),packHalf2x16(vec2(geometry.z,geometry.y*geometry.y)),packHalf2x16(packet),
                   packHalf2x16(vec2(.5*dot(packet,packet),0.)));
        if(optical)wave=uvec4(packHalf2x16(sun),0u,0u,0u);
      }`});
  const moments=new T.ShaderMaterial({glslVersion:T.GLSL3,defines:mat.defines,uniforms:{raw:{value:raw.texture},visibleSlopes:{value:visibleSlopes}},
    depthTest:false,depthWrite:false,vertexShader:mat.vertexShader,fragmentShader:`
      uniform highp usampler2D raw;
      uniform sampler2D visibleSlopes;
      layout(location=0) out highp vec4 wave;
      void main(){
        ivec2 ij=ivec2(gl_FragCoord.xy);
        int band=ij.y/PROFILE_DIRS;ij.y%=PROFILE_DIRS;
        if(band==3){wave=texelFetch(visibleSlopes,ivec2(min(ij.x,textureSize(visibleSlopes,0).x-1),ij.y),0);return;}
        uvec4 g=texelFetch(raw,ij,0);
        if(band==2){
          wave=vec4(unpackHalf2x16(g.z),unpackHalf2x16(texelFetch(raw,ij+ivec2(0,PROFILE_DIRS),0).x));return;
        }
        wave=vec4(unpackHalf2x16(g.x),unpackHalf2x16(g.y));
        if(band==0)return;
        wave.zw=vec2(wave.w,unpackHalf2x16(g.w).x);
        if(ij.x<PROFILE_SIZE)return;
        int size=1<<int(log2(float(max(1,2*PROFILE_SIZE-1-ij.x)))),start=2*(PROFILE_SIZE-size);
        float spacing=float(PROFILE_SIZE-1)/float(max(1,size-1));
        int count=min(PROFILE_SIZE-1,int(round(2.*spacing))),first=int(round(float(ij.x-start)*spacing-.5*float(count-1)));
        vec2 sum=vec2(0.);
        for(int j=0;j<count;j++){
          uvec4 v=texelFetch(raw,ivec2((first+j+PROFILE_SIZE-1)%(PROFILE_SIZE-1),ij.y),0);
          sum+=vec2(unpackHalf2x16(v.y).y,unpackHalf2x16(v.w).x);
        }
        wave.zw=sum/float(count);
      }`});
  const scene=new T.Scene(),quad=new T.Mesh(new T.PlaneGeometry(2,2),mat),camera=new T.Camera();
  quad.frustumCulled=false;scene.add(quad);
  let last,epoch=0;
  return {uniforms,defines:{PROFILE_SIZE:resolution,PROFILE_DIRS:lines},
    update(time){
      if(time===last)return;
      last=time;
      const origin=256*Math.floor(time/256);
      if(origin!==epoch){
        epoch=origin;
        paired.forEach((row,j)=>row.forEach((b,i)=>{data[4*(j*cols+i)+1]=(b.phase-b.omega*epoch)%tau;}));
        modes.needsUpdate=true;
      }
      mat.uniforms.time.value=time-epoch;
      const previous=renderer.getRenderTarget();
      quad.material=mat;renderer.setRenderTarget(raw);renderer.render(scene,camera);
      quad.material=moments;renderer.setRenderTarget(target);renderer.render(scene,camera);
      renderer.setRenderTarget(previous);
    },
    dispose(){modes.dispose();raw.dispose();target.dispose();quad.geometry.dispose();mat.dispose();moments.dispose();}};
}

export const profileGLSL=`
  uniform highp sampler2D waveProfiles;
  uniform vec3 profileAxes[PROFILE_DIRS];
  uniform vec4 packetLanes[PROFILE_DIRS/2];
  uniform highp uint packetSeed;
  #ifdef WATER_PIXEL
  uniform float packetMeanEnergy[PROFILE_DIRS/4];
  #endif
  const vec2 phaseScale=vec2(${phaseAcross},${phaseAlong});
  const float phaseFraction=${phaseFraction};
  vec4 phaseCorner(ivec2 cell,int group){
    uint h=seaHash(cell,packetSeed^(uint(group+1)*0x27d4eb2du));
    return vec4(uvec4(h,h>>8u,h>>16u,h>>24u)&255u)/255.-.5;
  }
  vec3 rowFactors(vec2 axis,vec2 dx,vec2 dy,float inverse,float minWidth){
    vec2 span=vec2(dot(axis,dx),dot(axis,dy));
    float scale=float(PROFILE_SIZE-1)*inverse;
    float footprintLod=.5*log2(max(1.,max(dot(span,span),minWidth*minWidth)*scale*scale));
    float lod=min(max(.5*footprintLod,footprintLod-1.),log2(float(PROFILE_SIZE))-1.);
    int size=PROFILE_SIZE>>int(lod);
    return vec3(float(size),float(2*(PROFILE_SIZE-size)),fract(lod));
  }
  vec2 profileUV(int row,float u,float size,float start){
    return (vec2(start+fract(u)*(size-1.),float(row))+.5)/vec2(textureSize(waveProfiles,0));
  }
  vec4 farProfile(int row,float u,vec3 info){
    row+=PROFILE_DIRS;
    vec4 value=textureLod(waveProfiles,profileUV(row,u,info.x,info.y),0.);
    if(info.z>.001)value=mix(value,textureLod(waveProfiles,profileUV(row,u,.5*info.x,info.y+info.x),0.),info.z);
    return value;
  }
  void rowAt(int row,float u,int size,int start,out vec4 g,out vec3 b,out vec2 l){
    vec2 uv=profileUV(row,u,float(size),float(start));
    #ifdef WATER_PIXEL
    const vec2 stride=vec2(0.,float(PROFILE_DIRS)/float(3*PROFILE_DIRS+2));
    vec4 a=textureLod(waveProfiles,uv+stride,0.),c=textureLod(waveProfiles,uv+2.*stride,0.);
    g=vec4(a.xy,0.,a.z);b=vec3(c.xy,a.w);l=c.zw;
    #ifdef GRID_OPTICS
    g.z=textureLod(waveProfiles,uv,0.).z;
    #endif
    #else
    g=textureLod(waveProfiles,uv,0.);b=vec3(0.);l=vec2(0.);
    #endif
  }
  void readProfile(int row,float u,vec3 info,out vec4 g,out vec3 b,out vec2 l){
    int size=int(info.x),start=int(info.y);rowAt(row,u,size,start,g,b,l);
    if(info.z>.001){
      vec4 gg;vec3 bb;vec2 ll;rowAt(row,u,size/2,start+size,gg,bb,ll);g=mix(g,gg,info.z);b=mix(b,bb,info.z);l=mix(l,ll,info.z);
    }
    #ifdef WATER_PIXEL
    g.w=max(0.,g.w-g.y*g.y);
    b.z=max(0.,b.z-.5*dot(b.xy,b.xy));
    #endif
  }
`;

