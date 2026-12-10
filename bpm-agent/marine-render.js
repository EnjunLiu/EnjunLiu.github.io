import * as T from './vendor/three/build/three.module.min.js';
import {readSeekableZstd} from './seekable-zstd.js';
import {readTexturePack} from './offshore-textures.js';
import {openSpectrum,waveProfiles,profileGLSL} from './open-sea-profiles.js';

// Measured from the original HDR, using the same orientation as the visible sky.
const sunDirection = new T.Vector3();
const sunRight = new T.Vector3();
const sunUp = new T.Vector3();
const airColor = new T.Color(.47, .62, .78);
const waterColor = new T.Color(0x193c62);
const shadowSize = 4096;
export const vesselShadowGLSL=`
  uniform sampler2D vesselDepth;
  vec2 receiverSlope(vec3 p){
    vec3 dx=dFdx(p),dy=dFdy(p);
    float area=dx.x*dy.y-dy.x*dx.y;
    return abs(area)>1.e-13?vec2(dx.z*dy.y-dy.z*dx.y,dx.x*dy.z-dy.x*dx.z)/area:vec2(0.);
  }
  float vesselVisibility(vec3 p){
    if(any(greaterThan(abs(p-.5),vec3(.498))))return 1.;
    vec2 size=vec2(textureSize(vesselDepth,0)),pixel=p.xy*size-.5,f=fract(pixel);
    vec2 slope=receiverSlope(p);float light=0.;
    for(int y=0;y<2;y++)for(int x=0;x<2;x++){
      ivec2 texel=ivec2(floor(pixel))+ivec2(x,y);
      vec2 offset=(vec2(texel)+.5)/size-p.xy,weight=mix(1.-f,f,vec2(x,y));
      light+=weight.x*weight.y*step(p.z+dot(offset,slope)-.000025,texelFetch(vesselDepth,texel,0).r);
    }
    return light;
  }`;
const receiverShadows=T.ShaderChunk.shadowmap_pars_fragment.replace(
  /(#elif defined\( SHADOWMAP_TYPE_PCF_SOFT \))([\s\S]*?)(#elif defined\( SHADOWMAP_TYPE_VSM \))/,
  (_,pcf,taps,next)=>`${pcf}
    vec2 slope=receiverSlope(shadowCoord.xyz);
    #define compareReceiver(sm,tap,depth) texture2DCompare(sm,tap,(depth)+dot((tap)-shadowCoord.xy,slope))
    ${taps.replaceAll('texture2DCompare(', 'compareReceiver(')}
    #undef compareReceiver
    ${next}`).replace('return mix( 1.0, shadow, shadowIntensity );','return mix(1.,min(shadow,vesselVisibility(vesselShadowPoint)),shadowIntensity);');

const skyAzimuth=2.92;

async function loadSky() {
  const prefix='./assets/offshore/daylight-';
  async function readTexture(name,stride){
    const pixels=new Uint16Array(await readSeekableZstd(prefix+name));
    for(let i=stride;i<pixels.length;i++)pixels[i]+=pixels[i-stride];
    return pixels;
  }
  const [lighting,panorama,indirect,reflection]=await Promise.all([
    fetch(prefix+'lighting.json').then(r=>r.json()),readTexture('sky.rgba16.zst',4),
    readTexture('indirect.rgba16.zst',4),readTexture('environment.rgb9e5-d16.zst',2)
  ]);
  const {width,height}=lighting,indirectHeight=384;
  const sky=new T.DataTexture(panorama,width,height/2,T.RGBAFormat,T.HalfFloatType);
  const indirectSky=new T.DataTexture(indirect,2*indirectHeight,indirectHeight,T.RGBAFormat,T.HalfFloatType);
  const environment=new T.DataTexture(new Uint32Array(reflection.buffer),1536,2048,T.RGBFormat,T.UnsignedInt5999Type);
  for(const map of [sky,indirectSky,environment]){
    map.colorSpace=T.LinearSRGBColorSpace;
    map.magFilter=T.LinearFilter;
    map.needsUpdate=true;
  }
  for(const map of [sky,indirectSky]){
    map.wrapS=T.RepeatWrapping;
    map.minFilter=T.LinearMipmapLinearFilter;
    map.generateMipmaps=true;
  }
  environment.mapping=T.CubeUVReflectionMapping;
  environment.minFilter=T.LinearFilter;
  return {sky,indirectSky,environment,lighting};
}

export const effectiveEarthRadius=7430000,marineLayerHeight=650;
const earthCurveGLSL=`float earthDrop(vec2 offset){return dot(offset,offset)/${(2*effectiveEarthRadius).toFixed(1)};}`;
const airColumnGLSL=`
  uniform vec2 marineExtinction;uniform float waterLevel;
  float airColumn(vec3 ray){
    float eye=cameraPosition.y-waterLevel,object=eye+ray.y,top=max(eye,object);
    if(top<=0.)return 0.;
    float base=max(0.,min(eye,object)),span=top-base,q=span/${marineLayerHeight.toFixed(1)};
    float lengthInAir=length(ray)*(min(eye,object)<0.?span/abs(ray.y):1.);
    float mean=q<.015?1.-q*(.5-q/6.):(1.-exp(-q))/q;
    return marineExtinction.x*lengthInAir*exp(-base/${marineLayerHeight.toFixed(1)})*mean;
  }`;
const horizonGLSL = /* glsl */ `
  uniform sampler2D indirectSkyMap;
  uniform float skyRadianceScale;
  uniform float skyAzimuth;
  uniform vec2 marineExtinction;
  uniform vec4 lensPlane;
  uniform vec3 waterDiffuse,waterBeam;
  uniform float wetExposure;

  vec2 skyLatitude(float y,float horizonDip){
    float elevation=asin(clamp(y,-1.,1.)),h=elevation+horizonDip;
    const float width=radians(24.),lift=radians(5.5),knee=radians(.52);
    float fade=max(0.,1.-abs(h)/width),inv=1./(abs(h)+knee);
    float shift=horizonDip+lift*h*inv;
    float scale=1.+fade*(fade*lift*knee*inv*inv-2.*sign(h)*shift/width);
    return vec2(elevation+fade*fade*shift,scale);
  }
  vec2 skyUV(vec3 d,float latitude) {
    return vec2((atan(d.z,d.x)+skyAzimuth)*.159154943+.5,latitude*.318309886+.5);
  }
  vec2 skyFootprint(vec3 r,vec3 dr,float latitudeScale){
    float h=max(1.e-10,dot(r.xz,r.xz));
    return vec2(.159154943*dot(vec2(-r.z,r.x),dr.xz)/h,
      latitudeScale*.318309886*(h*dr.y-r.y*dot(r.xz,dr.xz))/(dot(r,r)*sqrt(h)));
  }
  float portWetness(vec3 ray){
    #if defined(DRY_PORT) || NUM_CLIPPING_PLANES > 0
    return 0.;
    #else
    if(lensPlane.w!=.5)return lensPlane.w;
    return 1.-smoothstep(-.001,.001,dot(normalize(ray),lensPlane.xyz));
    #endif
  }
  vec3 airTransmission(float opticalDepth){return exp(-opticalDepth*vec3(.82,1.,1.40));}
  vec3 horizonLight(vec3 d){
    return textureLod(indirectSkyMap,skyUV(d,0.),0.).rgb*skyRadianceScale;
  }`;

const subseaGLSL = /* glsl */ `
  uniform highp sampler3D hullUnderlight;
  uniform sampler2D vesselPenumbra;
  uniform mat4 vesselShadowMatrix;
  uniform vec4 lightPile;
  uniform vec2 shadowFootprint;
  uniform vec3 submergedSun,submergedBeam,submergedSky,waterBack,waterScatter;
  uniform sampler2D waterSight;
  uniform vec4 sightSize;
  uniform float sightLogRange,sightColor;

  vec2 positiveRun(float b,float v){
    if(abs(v)<.000001)return b>=0.?vec2(0.,1.):vec2(1.,0.);
    float t=clamp(-b/v,0.,1.);
    return v>0.?vec2(t,1.):vec2(0.,t);
  }
  vec2 diskRun(vec2 p,vec2 v){
    float a=dot(v,v),b=dot(p,v),c=dot(p,p)-lightPile.z*lightPile.z;
    if(a<.0000001)return c<0.?vec2(0.,1.):vec2(1.,0.);
    float det=b*b-a*c;
    if(det<=0.)return vec2(1.,0.);
    return clamp((-b+vec2(-1.,1.)*sqrt(det))/a,0.,1.);
  }
  vec2 pileShadowRun(vec3 origin,vec3 delta,float d0,float d1){
    vec2 axis=normalize(sunDirection.xz);
    mat2 basis=mat2(axis,vec2(-axis.y,axis.x));
    vec2 p=(origin.xz-lightPile.xy)*basis,v=delta.xz*basis;
    float tanWater=length(submergedSun.xz)/submergedSun.y;
    float reach=d0*tanWater+lightPile.w*length(sunDirection.xz)/sunDirection.y,change=(d1-d0)*tanWater;
    vec2 a=positiveRun(-p.x,-v.x),b=positiveRun(p.x+reach,v.x+change);
    vec2 c=positiveRun(lightPile.z+p.y,v.y),d=positiveRun(lightPile.z-p.y,-v.y);
    vec2 run=vec2(max(max(a.x,b.x),max(c.x,d.x)),min(min(a.y,b.y),min(c.y,d.y)));
    if(run.x>=run.y)run=vec2(1.,0.);
    a=diskRun(p,v);b=diskRun(p+vec2(reach,0.),v+vec2(change,0.));
    if(a.y>a.x)run=vec2(min(run.x,a.x),max(run.y,a.y));
    if(b.y>b.x)run=vec2(min(run.x,b.x),max(run.y,b.y));
    return run.y>run.x?run:vec2(0.);
  }
  float waterSky(vec3 p,float depth){
    vec3 dims=vec3(textureSize(hullUnderlight,0));
    float r=max(lightPile.z,length(p.xz-lightPile.xy));
    vec3 pile=vec3(sqrt(1.-lightPile.z/r),depth/(depth+lightPile.z),lightPile.w/(lightPile.w+lightPile.z));
    return textureLod(hullUnderlight,(pile*vec3(79.,47.,79.)+.5)/dims,0.).a;
  }
  vec3 waterShadowCoord(vec3 p,float depth){
    return (vesselShadowMatrix*vec4(p+depth*(submergedSun/submergedSun.y-sunDirection/sunDirection.y),1.)).xyz*.5+.5;
  }
  float hullSun(float depth,vec3 coord,vec2 span){
    vec2 radius=shadowFootprint*(.045+.13*depth),width=abs(span)+radius;
    if(any(greaterThan(abs(coord.xy-.5),.5+width)))return 1.;
    vec2 crossAxis=length(span)>0.?normalize(vec2(-span.y,span.x)):vec2(0.,1.);
    vec2 along=length(span)>length(radius)?span:radius*vec2(crossAxis.y,-crossAxis.x);
    vec2 mask=textureGrad(vesselPenumbra,coord.xy,along,radius*crossAxis).rg;
    float behind=smoothstep(-.002,.002,coord.z-mask.g/max(.0001,mask.r));
    return 1.-mask.r*behind;
  }
  float pathFraction(float u,float k){
    return abs(k)<.001?u:-log(mix(1.,exp(clamp(-k,-80.,60.)),u))/k;
  }
  vec2 pathMass(vec2 t,float k){
    return abs(k)<.001?t:(1.-exp(clamp(-t*k,-80.,60.)))/(1.-exp(clamp(-k,-80.,60.)));
  }
  vec3 waterIntegral(vec3 k,float d0,float d1,float range){
    vec3 a=k*d0,b=k*d1+waterBack*range,h=abs(b-a);
    vec3 mean=mix(vec3(1.)-.5*h,(1.-exp(-h))/max(h,vec3(.00001)),greaterThan(h,vec3(.001)));
    return exp(-min(a,b))*mean*range;
  }
  vec3 beamIntegral(float d0,float d1,float range){
    return submergedBeam.g>0.?waterIntegral(waterBeam/submergedSun.y,d0,d1,range):vec3(0.);
  }
  vec4 pathVisibility(vec3 origin,vec3 ray,float d0,float d1,float range,vec3 beam){
    float k=waterBack.g*range+waterDiffuse.g*(d1-d0);
    vec2 t=vec2(pathFraction(.211325,k),pathFraction(.788675,k));
    float sky=.5*(waterSky(origin+t.x*range*ray,mix(d0,d1,t.x))+waterSky(origin+t.y*range*ray,mix(d0,d1,t.y)));
    vec3 sunlight=vec3(1.);
    vec3 peak=beam*submergedBeam*waterScatter*(5.95*wetExposure);
    if(max(peak.r,max(peak.g,peak.b))>.00006){
      k=waterBack.g*range+waterBeam.g*(d1-d0)/submergedSun.y;
      vec2 blocked=pileShadowRun(origin,range*ray,d0,d1),depths=mix(vec2(d0),vec2(d1),blocked);
      vec3 litBeam=beam;
      if(blocked.y>blocked.x)litBeam-=exp(-waterBack*range*blocked.x)*waterIntegral(waterBeam/submergedSun.y,depths.x,depths.y,range*(blocked.y-blocked.x));
      vec3 start=waterShadowCoord(origin,d0),end=waterShadowCoord(origin+range*ray,d1),delta=end-start;
      vec2 width=shadowFootprint*(.045+.13*max(d0,d1));
      if(blocked.y-blocked.x<.999999&&all(greaterThan(max(start.xy,end.xy),-width))&&all(lessThan(min(start.xy,end.xy),1.+width))){
        vec2 mass=pathMass(blocked,k);
        float gap=mass.y-mass.x,light=0.;
        for(int i=0;i<8;i++){
          vec3 u=(vec3(0.,.5,1.)+float(i))*((1.-gap)/8.);
          u+=step(vec3(mass.x),u)*gap;
          float s=pathFraction(u.y,k),t0=pathFraction(u.x,k),t1=u.z>=.999999?1.:pathFraction(u.z,k);
          light+=hullSun(mix(d0,d1,s),start+s*delta,(t1-t0)*delta.xy);
        }
        litBeam*=light/8.;
      }
      sunlight=clamp(litBeam/max(beam,vec3(1.e-12)),0.,1.);
    }
    return vec4(sunlight,sky);
  }
  vec3 waterRadiance(vec3 ray,float d0,float d1,float range,vec4 visible,vec3 beam){
    vec3 diffuse=waterIntegral(waterDiffuse,d0,d1,range);
    vec3 source=diffuse*submergedSky*(.9+.34*ray.y)*visible.a;
    if(submergedBeam.g>0.){
      float h=1.36-1.2*dot(ray,submergedSun),phase=.45+.55*.64/(h*sqrt(h));
      source+=submergedBeam*(.46*(diffuse-beam)*visible.a+beam*visible.rgb*phase);
    }
    return waterScatter*source;
  }
  vec3 waterVolume(vec3 origin,vec3 ray,float d0,float d1,float range){
    vec3 beam=beamIntegral(d0,d1,range);
    return waterRadiance(ray,d0,d1,range,pathVisibility(origin,ray,d0,d1,range,beam),beam);
  }
  vec2 sightUV(int slice,vec2 uv){
    return (vec2(slice%8,slice/8)+(.5+uv*(sightSize.xy-1.))/sightSize.xy)/vec2(8.,4.);
  }
  vec3 portVolume(vec3 ray,float d0,float d1,float range){
    #ifdef SUBSEA_REFERENCE
    vec3 light=waterVolume(cameraPosition,ray,d0,d1,range);
    #else
    vec2 uv=gl_FragCoord.xy/sightSize.zw;
    float z=min(31.,log2(1.+range)*sightLogRange);
    int lo=int(z);
    vec4 visibility=mix(textureLod(waterSight,sightUV(lo,uv),0.),textureLod(waterSight,sightUV(min(31,lo+1),uv),0.),fract(z));
    if(sightColor>.5)return visibility.rgb;
    vec3 light=waterRadiance(ray,d0,d1,range,visibility,beamIntegral(d0,d1,range));
    #endif
    return light;
  }
  float farPath(vec3 ray,float depth){
    float range=10./waterBack.g;
    if(ray.y>0.&&depth>.01)range=min(range,depth/ray.y);
    return range;
  }
`;

export const skyGLSL = /* glsl */ `
  ${horizonGLSL}
  uniform sampler2D skyMap;
  vec3 skyRadiance(vec3 ray,float horizonDip){
    vec2 uv=skyUV(ray,skyLatitude(ray.y,horizonDip).x)*vec2(1.,2.)-vec2(0.,1.);
    vec2 dx=dFdx(uv),dy=dFdy(uv);
    dx.x-=round(dx.x);dy.x-=round(dy.x);
    return textureGrad(skyMap,uv,dx,dy).rgb*skyRadianceScale;
  }

`;

const waterFresnelGLSL = `
  vec2 waterReflectance(float cosine){
    float c=clamp(cosine,0.,1.),eta2=1.333*1.333,k=sqrt(eta2-1.+c*c);
    vec2 r=(vec2(c,eta2*c)-k)/(vec2(c,eta2*c)+k);
    return r*r;
  }
  float waterFresnel(float cosine){
    return dot(waterReflectance(cosine),vec2(.5));
  }
`;

export const sprayReflectionGLSL = `
  ${skyGLSL}
  ${waterFresnelGLSL}
  vec4 sprayReflection(vec3 position,vec3 normal,float coverage){
    vec3 view=normalize(cameraPosition-position),ray=reflect(-view,normal);
    vec3 light=mix(vec3(.008,.035,.065),skyRadiance(ray,0.),smoothstep(-.06,.035,ray.y));
    return vec4(light,coverage*waterFresnel(abs(dot(view,normal))));
  }
`;

const waveNoiseGLSL = /* glsl */ `
  uint seaHash(ivec2 cell,uint seed){
    uint h=uint(cell.x)*0x9e3779b9u^uint(cell.y)*0x85ebca6bu^seed;
    h=(h^(h>>16u))*0x7feb352du;
    h=(h^(h>>15u))*0x846ca68bu;
    return h^(h>>16u);
  }
  vec3 windCorner(ivec2 cell,vec2 d){
    const vec2 dirs[8]=vec2[8](vec2(1,0),vec2(.7071,.7071),vec2(0,1),vec2(-.7071,.7071),
      vec2(-1,0),vec2(-.7071,-.7071),vec2(0,-1),vec2(.7071,-.7071));
    vec2 g=dirs[seaHash(cell,0u)&7u];
    float w=max(0.,.5-dot(d,d)),w2=w*w,v=dot(g,d);
    return vec3(w2*w2*v,w2*w*(w*g-8.*v*d));
  }
  vec3 windNoise(vec2 p){
    vec2 cell=floor(p+.366025404*(p.x+p.y));
    vec2 d=p-cell+.211324865*(cell.x+cell.y),next=d.x>d.y?vec2(1,0):vec2(0,1);
    ivec2 i=ivec2(cell);
    return 44.*(windCorner(i,d)+windCorner(i+ivec2(next),d-next+.211324865)+windCorner(i+1,d-.577350269));
  }
`;

const hullWavesGLSL = /* glsl */ `
  uniform vec4 boatWakes[2];
  uniform float vesselScale;
  vec3 hullWaves(vec2 p,vec2 dx,vec2 dy){
    vec2 offset=p-boatWakes[0].xy,velocity=boatWakes[0].zw;
    float speed2=dot(velocity,velocity);
    if(speed2<.16*vesselScale || dot(offset,offset)>400.*vesselScale*vesselScale)return vec3(0.);
    vec2 forward=velocity*inversesqrt(speed2),side=vec2(-forward.y,forward.x);
    float kx=1.225*9.81/speed2,amp=.044*min(speed2,9.*vesselScale)*smoothstep(.16,.8,speed2/vesselScale);
    vec3 result=vec3(0.);
    for(int i=0;i<2;i++){
      vec2 delta=p-boatWakes[i].xy;
      float x=dot(delta,forward),y=dot(delta,side),aft=max(-x,0.);
      float width=.33*vesselScale+.08*aft,band=(abs(y)-.24*vesselScale-.354*aft)/width;
      float envelope=exp(-.5*band*band-.22*aft/vesselScale-5.*pow(max(x,0.)/vesselScale,2.));
      vec2 k=kx*(forward+.707*sign(y)*side);
      float phase=kx*(x+.707*(abs(y)-.24*vesselScale));
      float span=max(abs(dot(k,dx)),abs(dot(k,dy)));
      float amplitude=amp*envelope*exp(-.2*span*span);
      float peak=cos(phase);
      float along=x<0.?(.22/vesselScale-band*(.354+.08*band)/width):-10.*x/(vesselScale*vesselScale);
      vec2 grad=along*forward-(band/width)*sign(y)*side;
      result+=amplitude*vec3(peak,peak*grad-sin(phase)*k);
    }
    return result;
  }
`;

const refractionGLSL = /* glsl */ `
  uniform sampler2D submergedColor;
  uniform sampler2D submergedDepth;
  uniform mat4 waterProjection;
  uniform mat4 inverseWaterProjection;
  uniform vec3 vesselLow,vesselHigh;
  uniform sampler2D boundaryColor,boundaryDepth;
  uniform vec4 boundaryOrigin;
  uniform vec4 boundaryRects[6];
  uniform vec2 boundaryClip[6];
  uniform vec4 wetMin;
  uniform vec3 wetMax;

  vec4 boundaryUV(vec3 p){
    vec3 a=abs(p);vec2 face,uv;float z;
    if(a.x>=a.y&&a.x>=a.z){
      z=a.x;face=vec2(p.x>0.?0.:1.,0.);uv=vec2(sign(p.x)*p.z,p.y);
    }else if(a.y>=a.z){
      z=a.y;face=vec2(p.y>0.?2.:0.,p.y>0.?0.:1.);uv=vec2(p.x,sign(p.y)*p.z);
    }else{
      z=a.z;face=vec2(p.z>0.?1.:2.,1.);uv=vec2(-sign(p.z)*p.x,p.y);
    }
    float edge=.5/boundaryOrigin.w;
    uv=clamp(.5+.5*uv/z,edge,1.-edge);
    float index=face.x+3.*face.y;
    vec4 rect=boundaryRects[int(index)];
    return vec4((face+uv)/vec2(3.,2.),all(greaterThanEqual(uv,rect.xy))&&all(lessThanEqual(uv,rect.zw))?z:-z,index);
  }

  vec4 boundaryHit(vec3 origin,vec3 ray,vec2 interval,out float coverage){
    coverage=0.;
    if(boundaryOrigin.w==0.||interval.y<interval.x)return vec4(0.);
    float offset=length(origin),along=dot(origin,ray);
    float seed=max(interval.x,max(.12,.4*offset));
    for(int i=0;i<6;i++){
      vec3 p=origin+ray*min(seed,interval.y);
      vec4 uv=boundaryUV(p);
      float z=uv.z>0.?textureLod(boundaryDepth,uv.xy,0.).r:1.;
      if(z<1.){
        vec2 clip=boundaryClip[int(uv.w)];
        vec3 q=p*(clip.x/(1.-z*clip.y))/uv.z;
        float t=dot(q,ray)-along,last=min(seed,interval.y),previous=last,step=0.;
        for(int j=0;j<4;j++){
          if(t<interval.x-.015||t>interval.y+.015)break;
          float error=length(q-origin-t*ray);
          if(error<max(.012,1.7*length(q)/boundaryOrigin.w)){
            vec4 c=textureLod(boundaryColor,uv.xy,0.);
            coverage=c.a;return vec4(c.rgb,t);
          }
          float delta=t-last,next=t;
          if(j>0&&abs(delta-step)>.001){
            float secant=last-delta*(last-previous)/(delta-step);
            if(secant>interval.x&&secant<interval.y&&abs(secant-t)<max(1.,.7*t))next=secant;
          }
          previous=last;last=next;step=delta;p=origin+next*ray;
          uv=boundaryUV(p);z=uv.z>0.?textureLod(boundaryDepth,uv.xy,0.).r:1.;
          if(z>=1.)break;
          clip=boundaryClip[int(uv.w)];
          q=p*(clip.x/(1.-z*clip.y))/uv.z;t=dot(q,ray)-along;
        }
      }
      if(seed>=interval.y)break;
      seed=i==4?interval.y:max(seed*3.5,interval.x+.2);
    }
    return vec4(0.);
  }

  vec2 screenUV(vec3 point) {
    vec4 clip = waterProjection*vec4(point,1.);
    return clip.xy/clip.w*.5+.5;
  }

  vec4 submergedPoint(vec2 uv, vec3 surface, vec3 up) {
    if (min(min(uv.x,uv.y),1.-max(uv.x,uv.y)) < .002) return vec4(0.);
    float depth = texture2D(submergedDepth,uv).r;
    if (depth > .999998) return vec4(0.);
    vec4 position = inverseWaterProjection*vec4(uv*2.-1.,depth*2.-1.,1.);
    vec3 point = position.xyz/position.w;
    vec3 delta = point-surface;
    float valid = smoothstep(.0015,.014,-delta.z)*(1.-smoothstep(.004,.025,dot(delta,up)));
    return vec4(point,valid);
  }

  float submergedGap(vec3 point,bool smoothDepth){
    vec2 uv=screenUV(point),size=vec2(textureSize(submergedDepth,0));
    if(point.z>=-.025||any(greaterThanEqual(abs(uv-.5),.5-.5/size)))return 1000.;
    if(!smoothDepth){
      float z=textureLod(submergedDepth,uv,0.).r;
      return point.z+waterProjection[3].z/(2.*z-1.+waterProjection[2].z);
    }
    vec2 xy=uv*size-.5,f=fract(xy);
    ivec2 cell=ivec2(floor(xy));
    vec4 q=vec4(texelFetch(submergedDepth,cell,0).r,texelFetch(submergedDepth,cell+ivec2(1,0),0).r,
      texelFetch(submergedDepth,cell+ivec2(0,1),0).r,texelFetch(submergedDepth,cell+ivec2(1,1),0).r);
    float spread=max(max(q.x,q.y),max(q.z,q.w))-min(min(q.x,q.y),min(q.z,q.w));
    if(spread>=abs(.035*waterProjection[3].z/point.z))f=step(vec2(.5),f);
    float z=mix(mix(q.x,q.y,f.x),mix(q.z,q.w,f.x),f.y);
    return point.z+waterProjection[3].z/(2.*z-1.+waterProjection[2].z);
  }

  vec3 transmittedLight(vec3 surface, vec3 direction, float cone, vec3 scatter, vec3 extinction) {
    vec3 eyeSurface = (viewMatrix*vec4(surface,1.)).xyz;
    vec3 ray = mat3(viewMatrix)*direction;
    vec3 up = mat3(viewMatrix)*vec3(0.,1.,0.);
    vec2 uv = screenUV(eyeSurface);
    vec3 inv=1./mix(vec3(.000001),direction,greaterThan(abs(direction),vec3(.000001)));
    vec3 a=(vesselLow-surface)*inv,b=(vesselHigh-surface)*inv,lo=min(a,b),hi=max(a,b);
    float start=max(.001,max(lo.x,max(lo.y,lo.z))),end=min(16.,min(hi.x,min(hi.y,hi.z)));
    if(end>start){
      float front=max(.0001,start-.02),g0=submergedGap(eyeSurface+front*ray,true);
      for(int i=1;i<=9;i++){
        float t=mix(start,end+.02,float(i)/9.),g1=submergedGap(eyeSurface+t*ray,false);
        if(g0>0.&&g1<=0.){
          float low=front,high=t,a=g0,b=g1;
          for(int j=0;j<4;j++){
            float m=mix(low,high,clamp(a/(a-b),.10,.90)),g=submergedGap(eyeSurface+m*ray,true);
            if(g>0.){low=m;a=g;}else{high=m;b=g;}
          }
          if(a< -b){high=low;b=-a;}
          if(-b<max(.045,-.014*(eyeSurface.z+high*ray.z))){
            vec3 contact=eyeSurface+high*ray;
            float footprint=cone*high*waterProjection[1].y*float(textureSize(submergedColor,0).y)/max(.025,-contact.z);
            vec4 c=textureLod(submergedColor,screenUV(contact),log2(max(1.,footprint)));
            float depth=max(0.,-high*direction.y);
            float sky=.16+.84*waterSky(surface+high*direction,depth);
            return mix(scatter,c.rgb*sky*exp(-waterDiffuse*depth)+(1.-c.a)*scatter,exp(-extinction*high));
          }
        }
        front=t;g0=g1;
      }
    }
    vec4 hit=submergedPoint(uv,eyeSurface,up);
    if (hit.w == 0.) return scatter;
    vec3 primary=surface+(hit.xyz-eyeSurface)*mat3(viewMatrix);
    if(all(greaterThanEqual(primary,vesselLow-.02))&&all(lessThanEqual(primary,vesselHigh+.02)))return scatter;

    float path = length(hit.xyz-eyeSurface), depth=max(0.,dot(eyeSurface-hit.xyz,up));
    vec4 color = texture2D(submergedColor,uv);
    float distanceAlongRay = (hit.z-eyeSurface.z)/min(ray.z,-.025);
    if (ray.z < -.025 && distanceAlongRay < 10.) {
      vec2 displaced = screenUV(eyeSurface+ray*distanceAlongRay);
      vec4 candidate = submergedPoint(displaced,eyeSurface,up);
      if (candidate.w > 0.) {
        float margin = min(min(displaced.x,displaced.y),1.-max(displaced.x,displaced.y));
        float depthMatch = 1.-smoothstep(.18,.80,abs(candidate.z-hit.z));
        float blend = candidate.w*depthMatch*smoothstep(.002,.045,margin);
        path = mix(path,length(candidate.xyz-eyeSurface),blend);
        depth=mix(depth,max(0.,dot(eyeSurface-candidate.xyz,up)),blend);
        color = mix(color,texture2D(submergedColor,displaced),blend);
      }
    }
    return mix(scatter,color.rgb*exp(-waterDiffuse*depth)+(1.-color.a)*scatter,exp(-extinction*path)*hit.w);
  }
`;

export const wavesGLSL = /* glsl */ `
  uniform float oceanTime;
  uniform vec4 physicalBands[WAVE_COUNT];
  uniform float physicalPhases[WAVE_COUNT];
  uniform vec4 orbitalFactors[WAVE_COUNT];
  #ifdef FRAME_SPECTRUM
  uniform vec4 frameBands[WAVE_COUNT];
  #endif
  #ifndef PILE_DIFFRACTION
  #define PILE_DIFFRACTION 0
  #endif
  uniform vec2 pileCenters[1];
  uniform float pileRadius;
  #if PILE_DIFFRACTION
  uniform highp sampler2DArray pileDiffractionMap;
  uniform vec4 scatterK[SCATTER_GROUPS],scatterOmega[SCATTER_GROUPS],scatterPhase[SCATTER_GROUPS];
  uniform vec4 scatterAmplitude[SCATTER_GROUPS],scatterOrbit[SCATTER_GROUPS];
  vec3 pileDiffractionWaves(vec2 p,vec2 dx,vec2 dy,out vec2 orbit){
    vec2 radial=p-pileCenters[0];
    float r=max(pileRadius,length(radial)),rho=pileRadius/r;
    ivec3 dimensions=textureSize(pileDiffractionMap,0);
    vec2 uv=vec2(fract(atan(-radial.y,radial.x)/6.28318530718+1.)+.5/float(dimensions.x),
                 ((float(dimensions.y)-1.)*rho+.5)/float(dimensions.y));
    float span=max(abs(dot(radial/r,dx)),abs(dot(radial/r,dy)));
    vec3 waves=vec3(0.);orbit=vec2(0.);
    for(int i=0;i<SCATTER_GROUPS;i++){
      vec4 k=scatterK[i],footprint=k*span;
      if(all(greaterThanEqual(footprint,vec4(3.1))))continue;
      vec4 scale=scatterAmplitude[i]*sqrt(rho)*exp(-.24*footprint*footprint)*(1.-smoothstep(1.2,3.1,footprint));
      vec4 phase=scatterPhase[i]-scatterOmega[i]*oceanTime+k*(r-pileRadius);
      vec4 s=scale*sin(phase),c=scale*cos(phase);
      float layer=float(i*6);
      vec4 h=s*textureLod(pileDiffractionMap,vec3(uv,layer),0.)+c*textureLod(pileDiffractionMap,vec3(uv,layer+1.),0.);
      vec4 gx=k*(s*textureLod(pileDiffractionMap,vec3(uv,layer+2.),0.)+c*textureLod(pileDiffractionMap,vec3(uv,layer+3.),0.));
      vec4 gz=-k*(s*textureLod(pileDiffractionMap,vec3(uv,layer+4.),0.)+c*textureLod(pileDiffractionMap,vec3(uv,layer+5.),0.));
      waves+=vec3(dot(h,vec4(1.)),dot(gx,vec4(1.)),dot(gz,vec4(1.)));
      orbit+=vec2(dot(gx,scatterOrbit[i]),dot(gz,scatterOrbit[i]));
    }
    return waves;
  }
  #endif
  ${waveNoiseGLSL}

  #ifdef WATER_PIXEL
  uniform float packetWeights[WAVE_COUNT];
  uniform vec4 sunSteps[WAVE_COUNT];
  #endif
  #ifdef PROFILE_DIRS
  ${profileGLSL}
  #ifdef WATER_PIXEL
  vec3 filteredWind(vec2 p,vec2 dx,vec2 dy);
  #endif
  uniform vec2 profileWindDir;
  uniform vec2 waterPile,waterHull,contactRadius2;
  uniform vec4 shortWaveResidual;
  uniform float packetRatio;
  vec3 profileMoment(vec2 axis){
    vec2 d=vec2(dot(axis,profileWindDir),dot(axis,vec2(-profileWindDir.y,profileWindDir.x)));
    return vec3(d*d,d.x*d.y);
  }
  vec3 outsideContact(vec2 delta){
    float u=clamp((dot(delta,delta)-contactRadius2.x)*contactRadius2.y,0.,1.);
    return vec3(u*u*(3.-2.*u),12.*u*(1.-u)*contactRadius2.y*delta);
  }
  #endif
  vec4 surfaceBlend(vec2 p){
    #ifdef PROFILE_DIRS
    vec3 g=outsideContact(p-waterHull);
    vec3 h=outsideContact(p-waterPile);
    g=vec3(g.x*h.x,g.yz*h.x+h.yz*g.x);
    if(g.x==1.)return vec4(0.,1.,0.,0.);
    if(g.x!=0.)return vec4(cos(1.57079633*g.x),sin(1.57079633*g.x),1.57079633*g.yz);
    #endif
    return vec4(1.,0.,0.,0.);
  }
  vec3 bandGain(int i,vec4 blend){
    #ifdef PROFILE_DIRS
    if(i<CONTACT_BANDS)return vec3(blend.x,-blend.y*blend.zw);
    #endif
    return vec3(1.,0.,0.);
  }
  vec2 shortWaveRms(vec2 local,vec4 blend){
    #ifdef PROFILE_DIRS
    return sqrt(max(vec2(.0001),shortWaveResidual.xy+blend.y*blend.y*shortWaveResidual.zw));
    #else
    return local;
    #endif
  }
  vec3 swellRange(vec2 p,vec2 dx,vec2 dy,vec4 blend,int firstBand,int lastBand,bool packets,out vec2 orbit,out vec3 lostVariance,out vec2 relief,out vec3 packet){
    relief=vec2(0.);packet=vec3(0.);
    orbit=vec2(0.);lostVariance=vec3(0.);
    vec3 waves=vec3(0.);
    #ifdef PROFILE_DIRS
    if(blend.x==0.)firstBand=max(firstBand,CONTACT_BANDS);
    #endif
    for (int i=firstBand;i<lastBand;i++) {
      vec3 gain=bandGain(i,blend);
      if(gain.x==0.)continue;
      #ifdef FRAME_SPECTRUM
      vec4 band=frameBands[i];
      float phase=dot(band.xy,p)+band.z;
      #else
      vec4 band=physicalBands[i];
      float phase=dot(band.xy,p)-band.z*oceanTime+physicalPhases[i];
      #endif
      gain.yz*=band.w;band.w*=gain.x;
      vec2 k=band.xy;
      vec2 phaseStep=vec2(dot(k,dx),dot(k,dy));
      vec2 q2=phaseStep*phaseStep;
      float span2=max(q2.x,q2.y);
      vec4 factors=orbitalFactors[i];
      vec3 moment=vec3(factors.zw*factors.zw,factors.z*factors.w)*(gain.x*gain.x);
      if(span2>=9.61){lostVariance+=1.1024*moment;continue;}
      #if defined(WATER_PIXEL) && !defined(GRID_OPTICS)
      vec2 first=1.+q2*(-1./24.+q2*(1./1920.-q2/322560.));
      vec2 second=1.+q2*(-1./6.+q2*(1./120.-q2/5040.));
      float fundamentalMean=first.x*first.y,harmonicMean=second.x*second.y;
      #else
      float transfer=exp(-(q2.x+q2.y)/24.);
      float fundamentalMean=transfer,harmonicMean=transfer*transfer*transfer*transfer;
      #endif
      float resolved=fundamentalMean,harmonic=harmonicMean;
      if(span2>.36){
        float footprint=sqrt(span2);
        resolved*=1.-smoothstep(1.2,3.1,footprint);
        harmonic*=1.-smoothstep(.60,1.55,footprint);
      }
      float s=sin(phase),c=cos(phase);
      float c2=1.-2.*s*s;
      #ifdef WATER_PIXEL
      float w=packetWeights[i]*gain.x*resolved;
      packet+=vec3(w*s,w*c,.5*w*w);
      vec4 stepPhase=sunSteps[i];
      relief+=band.w*(resolved*(s*stepPhase.xz+c*stepPhase.yw)+.32*harmonic*stepPhase.yw*(c2*(1.+stepPhase.xz)-2.*s*c*stepPhase.yw));
      #endif
      float height=s*(resolved+.32*harmonic*c);
      waves+=band.w*vec3(height,k*(resolved*c+.32*harmonic*c2));
      waves.yz+=height*gain.yz;
      orbit+=band.w*k*dot(factors.xy,vec2(resolved*c,harmonic*c2));
      lostVariance+=moment*((1.-resolved*resolved)+.1024*(1.-harmonic*harmonic));
    }
    #ifdef PROFILE_DIRS
    if(packets&&blend.y>0.)for(int group=0;group<PROFILE_DIRS/4;group++){
      vec4 across=packetLanes[2*group],along=packetLanes[2*group+1];
      vec2 xSpan=vec2(dot(across.xy,dx),dot(along.xy,dx)),ySpan=vec2(dot(across.xy,dy),dot(along.xy,dy));
      vec2 footprint=(xSpan*xSpan+ySpan*ySpan)*phaseScale*phaseScale;
      float span=sqrt(max(footprint.x,footprint.y));
      float resolved=1.-smoothstep(.4,2.5,span);
      float packetWidth=inversesqrt(dot(across.xy,across.xy));
      vec2 packetPosition=vec2(dot(across.xy,p),dot(along.xy,p))-oceanTime*vec2(across.z,along.z)+vec2(across.w,along.w);
      vec2 q=packetPosition*phaseScale,f=fract(q),w=f*f*(3.-2.*f);
      ivec2 cell=ivec2(floor(q));
      vec4 a=phaseCorner(cell,group),b=phaseCorner(cell+ivec2(1,0),group);
      vec4 c=phaseCorner(cell+ivec2(0,1),group),d=phaseCorner(cell+ivec2(1),group);
      vec4 low=mix(a,b,w.x),high=mix(c,d,w.x);
      float amplitude=phaseFraction*packetWidth;
      vec4 offset=amplitude*mix(low,high,w.y);
      vec2 derivative=amplitude*6.*f*(1.-f)*phaseScale;
      vec4 du=derivative.x*mix(b-a,d-c,w.y),dv=derivative.y*(high-low);
      #ifdef WATER_PIXEL
      float power=1.;
      if(resolved<1.){
        const vec2 setScale=vec2(.045,.32);
        float envelope=filteredWind(setScale*packetPosition+vec2(across.w,along.w)*64.,setScale*xSpan,setScale*ySpan).x;
        power=mix(clamp(1.+2.8*envelope,.12,1.88),1.,resolved);
      }
      packet.z+=blend.y*blend.y*packetMeanEnergy[group];
      #endif
      for(int i=0;i<4;i++){
        int row=4*group+i;vec3 axis=profileAxes[row];
        float phase=(dot(axis.xy,p)+offset[i])*axis.z;
        vec2 gradient=axis.xy+resolved*(du[i]*across.xy+dv[i]*along.xy);
        vec3 info=rowFactors(gradient,dx,dy,axis.z,(1.-resolved)*.28*packetWidth);
        vec4 g;vec3 energy;vec2 sun;
        if(resolved==0.){
          vec4 farWave=farProfile(row,phase,info);
          g=vec4(farWave.xy,0.,max(0.,farWave.z-farWave.y*farWave.y));
          energy=vec3(0.,0.,farWave.w);sun=vec2(0.);
        }else{
          readProfile(row,phase,info,g,energy,sun);
        }
        waves+=blend.y*vec3(g.x,g.y*gradient);
        waves.yz+=g.x*blend.x*blend.zw;
        orbit+=blend.y*resolved*g.z*normalize(gradient);
        #ifdef WATER_PIXEL
        lostVariance+=blend.y*blend.y*power*g.w*profileMoment(gradient);
        packet.xy+=blend.y*resolved*energy.xy;
        packet.z-=blend.y*blend.y*power*(energy.z+(1.-resolved*resolved)*.5*dot(energy.xy,energy.xy));
        relief+=blend.y*resolved*sun;
        #endif
      }
    }
    #ifdef WATER_PIXEL
    float scale=inversesqrt(1.+blend.y*blend.y*packetRatio);
    packet*=vec3(scale,scale,scale*scale);
    #endif
    #endif
    #if PILE_DIFFRACTION && !defined(WATER_GRID_WIDTH)
    vec2 diffractionOrbit;
    waves+=pileDiffractionWaves(p,dx,dy,diffractionOrbit);
    orbit+=diffractionOrbit;
    #endif
    return waves;
  }

  vec3 swellWaves(vec2 p,vec2 dx,vec2 dy,vec4 blend,out vec2 orbit,out vec3 lostVariance,out vec2 relief,out vec3 packet){
    return swellRange(p,dx,dy,blend,0,WAVE_COUNT,true,orbit,lostVariance,relief,packet);
  }
  vec3 swellWaves(vec2 p,vec2 dx,vec2 dy,out vec2 orbit,out vec3 lostVariance,out float relief){
    vec2 rises;vec3 packet;
    vec3 wave=swellWaves(p,dx,dy,surfaceBlend(p),orbit,lostVariance,rises,packet);
    relief=rises.x;
    return wave;
  }
`;

function skyDome(uniforms,defines) {
  const material = new T.ShaderMaterial({
    name:'PhotographicSky',
    side: T.BackSide,
    depthWrite: false,
    uniforms,defines,
    vertexShader: /* glsl */ `
      varying vec3 direction;
      void main() {
        direction = position;
        vec4 clip = projectionMatrix * modelViewMatrix * vec4(position,1.);
        gl_Position = clip.xyww;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 direction;
      uniform float cameraWaterline,waterLevel,skyHorizonDip;
      uniform vec3 sunDirection;
      ${skyGLSL}
      ${subseaGLSL}
      void main() {
        vec3 ray=normalize(direction);
        float wet=portWetness(ray);
        gl_FragColor=vec4(0.,0.,0.,1.);
        if(wet>0.){
          float depth=max(0.,cameraWaterline-cameraPosition.y),range=farPath(ray,depth);
          gl_FragColor.rgb=wetExposure*portVolume(ray,depth,max(0.,depth-range*ray.y),range);
        }
        if(wet<1.){
          vec3 sky=skyRadiance(ray,skyHorizonDip);
          gl_FragColor.rgb=mix(sky,gl_FragColor.rgb,wet);
        }
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const dome = new T.Mesh(new T.SphereGeometry(20, 36, 24), material);
  dome.frustumCulled = false;
  dome.renderOrder = -100;
  return dome;
}

function windFieldMap(renderer,windMap){
  const map=new T.WebGLRenderTarget(512,512,{depthBuffer:false,generateMipmaps:true,minFilter:T.LinearMipmapLinearFilter});
  map.texture.wrapS=map.texture.wrapT=T.RepeatWrapping;
  map.texture.anisotropy=renderer.capabilities.getMaxAnisotropy();
  const material=new T.ShaderMaterial({uniforms:{windSeaMap:{value:windMap}},depthTest:false,depthWrite:false,
    vertexShader:'void main(){gl_Position=vec4(position.xy,0.,1.);}',
    fragmentShader:`${waveNoiseGLSL.replace('seaHash(cell,0u)','seaHash(cell & ivec2(63),0u)')}
      uniform sampler2D windSeaMap;
      void main(){
        vec2 lattice=gl_FragCoord.xy/8.;
        vec3 n=windNoise(lattice-.211324865*(lattice.x+lattice.y));
        vec3 wave=texelFetch(windSeaMap,ivec2(gl_FragCoord.xy),0).rgb;
        float lip=smoothstep(.79,.925,wave.b)*smoothstep(.045,.245,.5-wave.r);
        gl_FragColor=vec4(.5+n*vec3(.5,.125,.125),lip);
      }`});
  const quad=new T.Mesh(new T.PlaneGeometry(2,2),material),scene=new T.Scene();
  quad.frustumCulled=false;scene.add(quad);
  const previous=renderer.getRenderTarget();
  renderer.setRenderTarget(map);renderer.render(scene,new T.Camera());renderer.setRenderTarget(previous);
  quad.geometry.dispose();material.dispose();
  return map;
}

const windCoordinatesGLSL = /* glsl */ `
      vec2 windUV(vec2 p){return (p+.366025404*(p.x+p.y))/64.;}
      vec3 windGradient(vec2 p){
        ivec2 size=textureSize(windField,0),wrap=size-1;
        vec2 q=windUV(p)*vec2(size)-.5,f=fract(q);
        ivec2 i=ivec2(floor(q));
        vec3 a=mix(texelFetch(windField,i&wrap,0).rgb,texelFetch(windField,(i+ivec2(1,0))&wrap,0).rgb,f.x);
        vec3 b=mix(texelFetch(windField,(i+ivec2(0,1))&wrap,0).rgb,texelFetch(windField,(i+ivec2(1,1))&wrap,0).rgb,f.x);
        return (mix(a,b,f.y)-.5)*vec3(2.,8.,8.);
      }
      vec3 filteredWind(vec2 p,vec2 dx,vec2 dy){
        vec2 u=windUV(dx),v=windUV(dy),size=vec2(textureSize(windField,0));
        if(max(length(u*size),length(v*size))<=1.)return windGradient(p);
        return (textureGrad(windField,windUV(p),u,v).rgb-.5)*vec3(2.,8.,8.);
      }
      const mat2 crossSea=mat2(.92,.392,-.392,.92);
      const mat2 crossing=mat2(.74,-.673,.673,.74);
      const mat2 gustAxes=mat2(.8,.6,-.6,.8);
      const vec2 rippleGain=vec2(1.12),crossingGain=vec2(.82,.70);
      const vec2 shearM=vec2(20.,16.);
      vec2 windChart(vec2 water,float t,out mat2 slopes){
        vec2 q=(water-vec2(1.59,.12)*t)*gustAxes+vec2(31.,-47.)*physicalPhases[0];
        const vec2 sizeA=vec2(112.,74.),sizeB=vec2(85.,126.);
        vec3 a=windGradient(q/sizeA),b=windGradient((q*crossing)/sizeB+61.7);
        mat2 bend=mat2(shearM.x*a.yz/sizeA,shearM.y*crossing*(b.yz/sizeB));
        slopes=mat2(1.)+gustAxes*bend*transpose(gustAxes);
        return water+gustAxes*(shearM*vec2(a.x,b.x));
      }
      vec4 windGust(vec2 water,float t,vec2 dx,vec2 dy){
        vec2 p=water-vec2(1.59,.12)*t,offset=vec2(2.7,-3.9)*physicalPhases[0];
        const vec2 a=vec2(78.,43.),b=vec2(610.,205.),c=vec2(1720.,535.);
        float fine=filteredWind(p*gustAxes/a+offset,dx*gustAxes/a,dy*gustAxes/a).x;
        mat2 outer=transpose(crossSea);
        vec3 broad=filteredWind(p*outer/c+offset-25.1,dx*outer/c,dy*outer/c);
        vec2 bend=.85*outer*(broad.yz/c);
        vec3 middle=filteredWind(p*crossSea/b+offset+vec2(17.3,17.3+.85*broad.x),
          dx*crossSea/b+vec2(0.,dot(dx,bend)),dy*crossSea/b+vec2(0.,dot(dy,bend)));
        float gain=exp2(.62*fine+1.15*middle.x+1.05*broad.x);
        float span=max(length(dx),length(dy));
        middle*=1.-smoothstep(.10*b.y,b.y,span);
        broad*=1.-smoothstep(.15*c.y,c.y,span);
        return vec4(gain,10.*middle.x+30.*broad.x,10.*(crossSea*(middle.yz/b)+middle.z*bend)+30.*outer*(broad.yz/c));
      }
      const vec2 windSlopeRms=vec2(.3880,.3791);
      vec2 windCrest(float height){
        const float faceSlope=.4901,lipSlope=.6025;
        float d=height-.15,r=sqrt(d*d+.068*.068);
        return vec2(faceSlope*height+lipSlope*(d+r)-.0542,faceSlope+lipSlope*(1.+d/r));
      }
      vec2 shortWaveEnvelope(float h,float span){
        float u=clamp((h+.05)/.38,0.,1.);
        vec2 envelope=vec2(.55+1.42*u*u*(3.-2.*u),1.42*6./.38*u*(1.-u));
        return mix(envelope,vec2(1.,0.),smoothstep(1.6,5.,span));
      }
      vec2 chopUV(vec2 warped,float t){return (warped-vec2(3.18,.18)*t)/64.;}
      const vec2 rippleDrift=vec2(3.1,1.4);
      vec2 rippleUV(vec2 water,float t,float crossHeight){return ((water+rippleDrift*crossHeight)*crossSea-vec2(1.43,-.10)*t)/13.+.38;}
      vec2 crossingUV(vec2 water,float t){return (water*crossing-vec2(2.13,.24)*t)/29.+.23;}
`;

function cacheWaterGrid(renderer,sea,margin,vertical,orbitBound,optimized){
  const widthSegments=480,w=widthSegments+1,radii=[0,.06,.14,.25];
  for(let i=1;i<=80;i++)radii.push(i*.4);
  for(let r=32;r<16000;){
    r+=(.4+.017*r)*(1+7*T.MathUtils.smoothstep(r,1200,4500));
    radii.push(r);
  }
  for(let r=20000;r<550000;r*=1.25)radii.push(r);
  const h=radii.length,heightSegments=h-1,data=new Float32Array(4*w*h);
  const angles=Array.from({length:w},(_,j)=>j*2*Math.PI/widthSegments);
  const cos=angles.map(Math.cos),sin=angles.map(Math.sin),halfChord=Math.sin(Math.PI/widthSegments);
  if(!optimized)sea.geometry=new T.PlaneGeometry(2,2,widthSegments,heightSegments);
  for(let ring=0;ring<h;ring++){
    const r=radii[ring],dr=(radii[Math.min(ring+1,h-1)]-radii[Math.max(ring-1,0)])*.5;
    const chord=r===0?dr:2*r*halfChord;
    for(let j=0;j<w;j++){
      const i=ring*w+j,x=r*cos[j],z=-r*sin[j];
      data[4*i]=x;data[4*i+1]=z;data[4*i+2]=dr;data[4*i+3]=chord;
      if(!optimized)sea.geometry.attributes.position.setXYZ(i,x,0,z);
    }
  }
  sea.material.defines.WATER_GRID_WIDTH=w;
  const cells=new T.DataTexture(data,w,h,T.RGBAFormat,T.FloatType);
  cells.needsUpdate=true;
  const tiles=[],columns=24,rows=11,sector=2*Math.PI*columns/widthSegments;
  const bounds=new T.Box3();
  if(optimized){
    const tileGrid=new T.InstancedBufferGeometry().copy(new T.PlaneGeometry(1,1,columns,rows));
    for(let row=0;row<heightSegments;row+=rows){
      const last=Math.min(row+rows,heightSegments),outer=data[4*w*last],inner=data[4*w*row]*Math.cos(.5*sector);
      const middle=.5*(outer+inner),radial=.5*(outer-inner),tangent=outer*Math.sin(.5*sector);
      for(let col=0;col<widthSegments;col+=columns){
        const angle=2*Math.PI*col/widthSegments+.5*sector,c=Math.cos(angle),s=Math.sin(angle);
        tiles.push({row,col,last,inner,outer,x:middle*c,z:-middle*s,dx:Math.abs(c)*radial+Math.abs(s)*tangent+margin,
          dz:Math.abs(s)*radial+Math.abs(c)*tangent+margin});
      }
    }
    tileGrid.setAttribute('tileStart',new T.InstancedBufferAttribute(new Float32Array(2*tiles.length),2).setUsage(T.DynamicDrawUsage));
    sea.geometry=tileGrid;
    Object.assign(sea.material.defines,{WATER_TILE_WIDTH:columns+1,WATER_LAST_RING:heightSegments});
    sea.material.uniforms.waterCells={value:cells};
  }
  const target=new T.WebGLRenderTarget(w,h,{format:T.RGBAIntegerFormat,type:T.UnsignedIntType,count:optimized?2:1,
    minFilter:T.NearestFilter,magFilter:T.NearestFilter,depthBuffer:false});
  target.scissorTest=true;
  const frustum=new T.Frustum(),projection=new T.Matrix4();
  const center={value:new T.Vector4()},focal={value:new T.Vector2()};
  const material=new T.ShaderMaterial({glslVersion:T.GLSL3,defines:sea.material.defines,
    uniforms:{...sea.material.uniforms,cells:{value:cells},center,focal,gridMargin:{value:margin}},depthTest:false,depthWrite:false,
    vertexShader:'void main(){gl_Position=vec4(position.xy,0.,1.);}',
    fragmentShader:`
      #ifdef WATER_TILE_WIDTH
      #define GRID_OPTICS
      #define WATER_PIXEL
      layout(location=1) out highp uvec4 longWaves;
      #endif
      ${earthCurveGLSL}
      ${wavesGLSL}
      ${hullWavesGLSL}
      uniform sampler2D windField;
      ${windCoordinatesGLSL}
      uniform sampler2D windMoments;
      uniform vec2 windDirection,windRms,surfaceCurrent;
      uniform sampler2D cells;
      uniform vec4 center;
      uniform vec4 portSurface;
      uniform vec2 focal;
      uniform float waterLevel,lensNear,gridMargin;
      layout(location=0) out highp uvec4 grid;
      void main(){
        vec4 cell=texelFetch(cells,ivec2(gl_FragCoord.xy),0);
        vec2 p=center.xy+cell.xy,radial=dot(cell.xy,cell.xy)>0.?normalize(cell.xy):vec2(1.,0.);
        vec3 eye=(viewMatrix*vec4(p.x,waterLevel-earthDrop(p-center.zw),p.y,1.)).xyz;
        float margin=gridMargin+2.*max(cell.z,cell.w);
        if(any(greaterThan(abs(eye.xy)*focal,-eye.zz+margin*sqrt(1.+focal*focal)))){
          grid=uvec4(0);
          #ifdef GRID_OPTICS
          longWaves=uvec4(0);
          #endif
          return;
        }
        vec2 dx=1.15*cell.z*radial,dy=1.15*cell.w*vec2(-radial.y,radial.x);
        vec2 orbit,relief;vec3 lost,packet;vec4 blend=surfaceBlend(p);
        vec3 swell=swellWaves(p,dx,dy,blend,orbit,lost,relief,packet)+hullWaves(p,dx,dy);
        float height=swell.x;
        vec3 scatter=vec3(0.);
        #if PILE_DIFFRACTION
        vec2 scatteredOrbit;
        scatter=pileDiffractionWaves(p,dx,dy,scatteredOrbit);
        height+=scatter.x;orbit+=scatteredOrbit;
        #endif
        float wall=length(p-pileCenters[0])-pileRadius;
        float cellWidth=max(cell.z,cell.w);
        #ifdef GRID_OPTICS
        longWaves=uvec4(0);
        if(cellWidth<1.28){
          vec2 displacement,sun;vec3 variance,group;
          vec2 slope=swellRange(p,vec2(0.),vec2(0.),blend,0,CONTACT_BANDS,true,displacement,variance,sun,group).yz;
          longWaves=uvec4(packHalf2x16(slope),packHalf2x16(sun),packHalf2x16(group.xy),
            packHalf2x16(vec2(group.z,1.-smoothstep(.55,1.05,cellWidth))));
        }
        #endif
        float weight=smoothstep(0.,.25*pileRadius,wall)*(1.-smoothstep(2.,5.,cellWidth));
        if(weight>0.){
          mat2 axes=mat2(windDirection,vec2(-windDirection.y,windDirection.x));
          vec2 water=(p-(1.-smoothstep(128.,240.,distance(p,center.zw)))*orbit-surfaceCurrent*oceanTime)*axes;
          vec4 gust=windGust(water,oceanTime,dx*axes,dy*axes);
          mat2 slopes;
          vec2 chart=windChart(water,oceanTime,slopes)+vec2(gust.y,0.);
          float span=1.5*cellWidth*float(textureSize(windMoments,0).x);
          vec2 uv=chopUV(chart,oceanTime);
          float lod=log2(span/64.),h=textureLod(windMoments,uv,lod).a;
          float crossH=textureLod(windMoments,crossingUV(chart,oceanTime),log2(span/29.)).a;
          float ripple=textureLod(windMoments,rippleUV(chart,oceanTime,crossH),log2(span/13.)).a*13./64.;
          vec2 gain=.5*sqrt(.84)*shortWaveRms(windRms,blend)/windSlopeRms;
          float hullDistance=distance(p,waterHull);
          weight*=smoothstep(6.*vesselScale,10.*vesselScale,hullDistance);
          vec2 shortHeight=crossingGain*(29./64.)*crossH+rippleGain*ripple;
          float bandGain=dot(gain,vec2(.62,.51));
          float windHeight=h+shortWaveEnvelope(h,cellWidth).x*dot(gain,shortHeight)/bandGain;
          height+=weight*sqrt(mix(1.,gust.x,.45))*bandGain*windCrest(windHeight).x;
        }
        if(portSurface.w>0.){
          vec2 offset=p-center.zw;
          float local=portSurface.w*(1.-smoothstep(2.*lensNear,6.*lensNear,length(offset)));
          height=mix(height,portSurface.z+dot(portSurface.xy,offset),local);
        }
        grid=uvec4(floatBitsToUint(height),packHalf2x16(orbit),packHalf2x16(scatter.yz),floatBitsToUint(scatter.x));
      }`});
  const scene=new T.Scene(),quad=new T.Mesh(new T.PlaneGeometry(2,2),material);
  quad.frustumCulled=false;scene.add(quad);
  const previousTarget=renderer.getRenderTarget();
  renderer.setRenderTarget(target);renderer.compile(scene,new T.Camera());renderer.setRenderTarget(previousTarget);
  sea.material.uniforms.waterGrid={value:target.texture};
  if(optimized)sea.material.uniforms.opticalGrid={value:target.textures[1]};
  return (camera,range)=>{
    center.value.set(sea.position.x,sea.position.z,camera.position.x,camera.position.z);
    focal.value.set(camera.projectionMatrix.elements[0],camera.projectionMatrix.elements[5]);
    frustum.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse));
    let minRadius=0,ring=0;
    for(const plane of frustum.planes){
      const gap=-plane.distanceToPoint(sea.position)-margin;
      if(gap>0&&plane.normal.y>=0)minRadius=Math.max(minRadius,gap/Math.hypot(plane.normal.x,plane.normal.z));
    }
    while(ring<heightSegments && data[4*w*(ring+1)]<minRadius)ring++;
    let last=heightSegments,left=0,right=widthSegments;
    if(range<Infinity){
      const reach=(range+margin+Math.hypot(sea.position.x-camera.position.x,sea.position.z-camera.position.z))/Math.cos(.5*sector);
      while(last>ring&&data[4*w*(last-1)]>reach)last--;
      if(ring>=last)return false;
    }
    if(optimized){
      let n=0;const limit=last,offset=margin+Math.hypot(sea.position.x-camera.position.x,sea.position.z-camera.position.z),inset=margin-orbitBound;
      let first=heightSegments;last=0;left=widthSegments;right=0;
      const starts=sea.geometry.attributes.tileStart;
      for(const tile of tiles){
        if(tile.last<=ring||tile.row>=limit)continue;
        const x=sea.position.x+tile.x,z=sea.position.z+tile.z;
        bounds.min.set(x-tile.dx,sea.position.y-vertical-(tile.outer+offset)**2/(2*effectiveEarthRadius),z-tile.dz);
        bounds.max.set(x+tile.dx,sea.position.y+vertical-Math.max(0,tile.inner-offset)**2/(2*effectiveEarthRadius),z+tile.dz);
        if(!frustum.intersectsBox(bounds))continue;
        first=Math.min(first,tile.row);last=Math.max(last,tile.last);
        left=Math.min(left,tile.col);right=Math.max(right,tile.col+columns);
        bounds.min.x+=inset;bounds.min.z+=inset;bounds.max.x-=inset;bounds.max.z-=inset;
        if(frustum.intersectsBox(bounds))starts.setXY(n++,tile.col,tile.row);
      }
      sea.geometry.instanceCount=n;
      if(first>last)return false;
      if(n){starts.addUpdateRange(0,2*n);starts.needsUpdate=true;}
      ring=Math.max(ring,first);
    }else sea.geometry.setDrawRange(6*widthSegments*ring,6*widthSegments*(last-ring));
    target.scissor.set(left,ring,right-left+1,last-ring+1);
    const previous=renderer.getRenderTarget();
    renderer.setRenderTarget(target);renderer.render(scene,camera);renderer.setRenderTarget(previous);
    return true;
  };
}

function capillaryGlints(anisotropy){
  const size=512,data=new Uint16Array(size*size*4),rates=[1/32,1/8,1/2,2];
  let state=4100;
  function arrival(){
    state=(Math.imul(1664525,state)+1013904223)>>>0;
    return -Math.log((state+.5)/4294967296);
  }
  for(let i=0;i<data.length;i+=4){
    let next=arrival(),count=0;
    for(let j=0;j<4;j++){
      while(next<rates[j]){count++;next+=arrival();}
      data[i+j]=T.DataUtils.toHalfFloat(count/rates[j]);
    }
  }
  const map=new T.DataTexture(data,size,size,T.RGBAFormat,T.HalfFloatType);
  map.wrapS=map.wrapT=T.RepeatWrapping;
  map.minFilter=T.LinearMipmapLinearFilter;map.magFilter=T.LinearFilter;
  map.generateMipmaps=true;map.anisotropy=anisotropy;map.needsUpdate=true;
  return map;
}

function visibleSlopeTable(windMoments){
  const size=128,width=size+32,steps=256,rgba=new Uint16Array(8*width),mass=new Float64Array(steps);
  const faceSigma=.616,crestSigma=1.98,faceShare=.825;
  const facePrecision=1/faceSigma**2,crestPrecision=1/crestSigma**2;
  for(let i=0;i<2*size;i++){
    const mixed=i>=size,tail=mixed?crestSigma:1;
    const q=2*(i%size)/(size-1)-1,t=q/Math.max(1.e-4,1-Math.abs(q)),edge=Math.min(0,t);
    const low=t<0?0:Math.max(-t,-9*tail),span=t<0?16*tail*tail:9*tail-low;
    const faceWeight=faceShare/faceSigma*Math.exp(-.5*edge*edge*(facePrecision-crestPrecision));
    let total=0;
    for(let j=0;j<steps;j++){
      const u=low+(j+.5)*span/steps,x=u/(1-edge);
      const exponent=edge*x-.5*x*x;
      const density=mixed
        ?faceWeight*Math.exp(exponent*facePrecision)+(1-faceShare)/crestSigma*Math.exp(exponent*crestPrecision)
        :Math.exp(exponent);
      mass[j]=(t<0?x:x+t)*density;
      total+=mass[j];
    }
    let cdf=0;
    const moments=[0,0,0,0];
    for(let j=0;j<steps;j++){
      const u=low+(j+.5)*span/steps,w=mass[j]/total,first=Math.min(w,Math.max(0,.5-cdf));
      moments[0]+=2*first*u;moments[1]+=2*first*u*u;
      moments[2]+=2*(w-first)*u;moments[3]+=2*(w-first)*u*u;cdf+=w;
    }
    for(const j of [0,2])moments[j+1]=Math.sqrt(moments[j+1]-moments[j]**2);
    rgba.set(moments.map(T.DataUtils.toHalfFloat),4*(i%size+(mixed?width:0)));
  }
  const mip=windMoments.mipmaps[2],n=mip.width;
  const height=(x,y)=>T.DataUtils.fromHalfFloat(mip.data[4*((y&(n-1))*n+(x&(n-1)))+3]);
  for(let cell=0;cell<32;cell++){
    const x0=cell%8*n/8,y0=Math.floor(cell/8)*n/4;
    let peak=-Infinity,px,py;
    for(let y=y0;y<y0+n/4;y++)for(let x=x0;x<x0+n/8;x++){
      const h=height(x,y);
      if(h<=peak||h<Math.max(height(x-1,y),height(x+1,y),height(x,y-1),height(x,y+1),
        height(x-1,y-1),height(x+1,y-1),height(x-1,y+1),height(x+1,y+1)))continue;
      peak=h;px=x;py=y;
    }
    const xx=2*peak-height(px-1,py)-height(px+1,py),yy=2*peak-height(px,py-1)-height(px,py+1);
    const xy=.25*(height(px+1,py-1)+height(px-1,py+1)-height(px-1,py-1)-height(px+1,py+1));
    const gap=Math.hypot(xx-yy,2*xy),angle=.5*Math.atan2(2*xy,xx-yy)+Math.PI/2;
    const length=T.MathUtils.clamp((64/n)*Math.sqrt(.45*peak/Math.max(.012,.5*(xx+yy-gap))),.55,2.1);
    const breadth=T.MathUtils.clamp((64/n)*Math.sqrt(.25*peak/Math.max(.018,.5*(xx+yy+gap))),.2,.75);
    const at=4*(size+cell);
    rgba.set([(px+.5)/n,(py+.5)/n,length*Math.cos(angle),length*Math.sin(angle)].map(T.DataUtils.toHalfFloat),at);
    rgba.set([peak,breadth].map(T.DataUtils.toHalfFloat),at+4*width);
  }
  const table=new T.DataTexture(rgba,width,2,T.RGBAFormat,T.HalfFloatType);
  table.magFilter=table.minFilter=T.LinearFilter;table.needsUpdate=true;
  return table;
}

function waterSurface(uniforms, reflection, submerged, piles, options, waveDefines) {
  const sunSamples=options.quality==='reference'?64:16;
  const disc=Array.from({length:sunSamples},(_,i)=>{
    const r=Math.sqrt((i+.5)/sunSamples),a=2.39996323*i;
    return 'vec2('+[r*Math.cos(a),r*Math.sin(a)].map(x=>x.toFixed(6)).join(',')+')';
  }).join(',');
  const material = new T.ShaderMaterial({
    name:'OceanSurface',
    defines:waveDefines,
    side: T.DoubleSide,
    forceSinglePass: true,
    lights: true,
    uniforms: {
      ...T.UniformsUtils.clone(T.UniformsLib.lights),
      ...uniforms,
      reflectionMap: {value: reflection.texture},
      reflectionDepth: {value: reflection.depthTexture},
      sampleCounts:{value:new T.Vector2(sunSamples,2)},
      capillaryCounts:{value:capillaryGlints(uniforms.windField.value.anisotropy)},
      reflectionMatrix: {value: new T.Matrix4()},
      submergedColor: {value: submerged.texture},
      submergedDepth: {value: submerged.depthTexture},
      boundaryColor:{value:null},boundaryDepth:{value:null},boundaryOrigin:{value:new T.Vector4(0,0,0,0)},
      boundaryRects:{value:Array.from({length:6},()=>new T.Vector4())},
      boundaryClip:{value:Array.from({length:6},()=>new T.Vector2())},
      wetMin:{value:new T.Vector4()},wetMax:{value:new T.Vector3()},
      waterProjection: {value: new T.Matrix4()},
      inverseWaterProjection: {value: new T.Matrix4()},
      vesselLow:{value:options.vesselBounds.min},vesselHigh:{value:options.vesselBounds.max},
      pileCenters: {value: piles.map(([x,z]) => new T.Vector2(x,z))},
      boatWakes: {value: [new T.Vector4(),new T.Vector4()]},
      vesselScale:{value:options.vesselScale},
      pileRadius: {value: options.pileRadiusM},
      refractionEnabled: {value: 1},
    },
    vertexShader: /* glsl */ `
      ${earthCurveGLSL}
      varying vec3 surfacePosition;
      varying vec2 gridPoint;
      uniform vec2 waterPile;
      varying float siteDistance;
      #include <common>
      #include <shadowmap_pars_vertex>
      uniform highp usampler2D waterGrid;
      #ifdef WATER_TILE_WIDTH
      attribute vec2 tileStart;
      uniform sampler2D waterCells;
      uniform highp usampler2D opticalGrid;
      varying vec4 longSlopeSun,longGroup;
      #endif
      varying vec3 meshScatter;
      varying vec2 meshOrbit;
      void main() {
        #ifdef WATER_TILE_WIDTH
        ivec2 ij=ivec2(tileStart)+ivec2(gl_VertexID%WATER_TILE_WIDTH,gl_VertexID/WATER_TILE_WIDTH);
        ij.y=min(ij.y,WATER_LAST_RING);
        vec2 point=texelFetch(waterCells,ij,0).xy;
        uvec4 optics=texelFetch(opticalGrid,ij,0);
        longSlopeSun=vec4(unpackHalf2x16(optics.x),unpackHalf2x16(optics.y));
        longGroup=vec4(unpackHalf2x16(optics.z),unpackHalf2x16(optics.w));
        vec4 worldPosition=modelMatrix*vec4(point.x,0.,point.y,1.);
        #else
        ivec2 ij=ivec2(gl_VertexID%WATER_GRID_WIDTH,gl_VertexID/WATER_GRID_WIDTH);
        vec4 worldPosition = modelMatrix*vec4(position,1.);
        #endif
        float horizontalRange = length(worldPosition.xz-cameraPosition.xz);
        gridPoint=worldPosition.xz;
        uvec4 grid=texelFetch(waterGrid,ij,0);
        meshOrbit=unpackHalf2x16(grid.g);
        meshScatter=vec3(uintBitsToFloat(grid.a),unpackHalf2x16(grid.b));
        worldPosition.y+=uintBitsToFloat(grid.r);
        worldPosition.xz+=smoothstep(128.,240.,horizontalRange)*meshOrbit;
        surfacePosition = worldPosition.xyz;
        siteDistance=distance(surfacePosition.xz,waterPile);
        vec3 transformedNormal = normalize(mat3(viewMatrix)*vec3(0.,1.,0.));
        #include <shadowmap_vertex>
        worldPosition.y-=earthDrop(worldPosition.xz-cameraPosition.xz);
        gl_Position = projectionMatrix*viewMatrix*worldPosition;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 surfacePosition;
      varying float siteDistance;
      varying vec3 meshScatter;
      varying vec2 meshOrbit;
      varying vec2 gridPoint;
      #ifdef WATER_TILE_WIDTH
      varying vec4 longSlopeSun,longGroup;
      #endif
      uniform sampler2D reflectionMap,reflectionDepth;
      uniform mat4 reflectionMatrix;
      uniform float cameraWaterline,waterLevel;
      uniform vec4 portSurface;
      uniform float lensNear;
      uniform float refractionEnabled;
      uniform bool receiveShadow;
      uniform ivec2 sampleCounts;
      #include <common>
      #include <packing>
      #include <shadowmap_pars_fragment>
      #include <shadowmask_pars_fragment>
      ${skyGLSL}
      #define WATER_PIXEL
      ${wavesGLSL}
      ${hullWavesGLSL}
      uniform vec3 sunDirection,solarIrradiance;
      uniform vec2 surfaceCurrent;
      ${vesselShadowGLSL}
      #if NUM_DIR_LIGHT_SHADOWS > 0
      uniform float solarFootprint;
      float solarVisibility(){
        vec3 p=vDirectionalShadowCoord[0].xyz/vDirectionalShadowCoord[0].w;
        if(any(greaterThan(abs(p-.5),vec3(.5))))return 1.;
        p.z+=directionalLightShadows[0].shadowBias;
        vec2 size=directionalLightShadows[0].shadowMapSize,texel=1./size;
        const vec2 disk[${sunSamples}]=vec2[${sunSamples}](${disc});
        float search=solarFootprint*p.z;
        float center=unpackRGBAToDepth(texture2D(directionalShadowMap[0],p.xy));
        float depth=max(0.,p.z-center),count=step(1.e-7,depth);
        for(int i=0;i<sampleCounts.x;i++){
          vec2 offset=search*disk[i];
          float d=p.z-unpackRGBAToDepth(texture2D(directionalShadowMap[0],p.xy+offset));
          float possible=step(length(offset),solarFootprint*d+texel.x)*step(1.e-7,d);
          depth+=possible*d;count+=possible;
        }
        if(count==0.)return 1.;
        float radius=solarFootprint*depth/count;
        if(radius<texel.x)return getShadowMask();
        float lit=0.;
        for(int i=0;i<sampleCounts.x;i++){
          vec2 uv=(p.xy+radius*disk[i])*size-.5,f=fract(uv),lo=(floor(uv)+.5)*texel;
          float a=texture2DCompare(directionalShadowMap[0],lo,p.z);
          float b=texture2DCompare(directionalShadowMap[0],lo+vec2(texel.x,0.),p.z);
          float c=texture2DCompare(directionalShadowMap[0],lo+vec2(0.,texel.y),p.z);
          float d=texture2DCompare(directionalShadowMap[0],lo+texel,p.z);
          lit+=mix(mix(a,b,f.x),mix(c,d,f.x),f.y);
        }
        return lit/${sunSamples}.;
      }
      #endif
      ${subseaGLSL}
      ${refractionGLSL}
      uniform sampler2D windSeaMap,windField;
      uniform sampler2D washMap;
      uniform vec4 washArea;
      uniform vec2 lightReach;
      uniform vec2 windDirection,windRms;
      #ifndef PROFILE_DIRS
      uniform sampler2D visibleSlopes;
      #endif
      uniform sampler2D capillaryCounts;
      vec3 reflectedSlopeDelta(vec3 v,vec3 n,vec2 axis){
        vec3 a=vec3(axis.x,0.,axis.y),dn=-n.y*(a-n*dot(n,a));
        return 2.*(dot(v,dn)*n+dot(v,n)*dn);
      }
      vec2 reflectedObjectFootprint(vec3 v,vec3 n,vec2 axis,vec4 clip,float travel){
        vec4 d=reflectionMatrix*vec4(travel*reflectedSlopeDelta(v,n,axis),0.);
        float w=max(.001,clip.w);
        return .5*(d.xy-clip.xy*d.w/w)/w;
      }
      ${waterFresnelGLSL}
      vec2 facetFresnel(vec3 v,vec2 g){
        return waterReflectance((v.y-dot(v.xz,g))*inversesqrt(1.+dot(g,g)));
      }
      float hiddenProjectedArea(vec3 d,mat2 axes,vec3 covariance);
      vec4 waterOptics(vec2 index){
        #ifdef PROFILE_DIRS
        return textureLod(waveProfiles,(index+vec2(.5,float(3*PROFILE_DIRS)+.5))/vec2(textureSize(waveProfiles,0)),0.);
        #else
        return textureLod(visibleSlopes,(index+.5)/vec2(textureSize(visibleSlopes,0)),0.);
        #endif
      }
      vec3 oceanSkyReflection(vec3 v,vec2 slope,vec2 broadSlope,vec3 covariance,mat2 axes,vec3 waterLight,float facetBalance,float unresolved,out float fresnel){
        float sx=sqrt(covariance.x),cor=covariance.z/sx;
        vec2 ax=axes*vec2(sx,cor),ay=axes*vec2(0.,sqrt(max(0.,covariance.y-cor*cor)));
        vec2 projected=-vec2(dot(ax,v.xz),dot(ay,v.xz));
        float sigma=length(projected),t=(v.y-dot(v.xz,slope))/max(1.e-7,sigma);
        vec2 dir=sigma>1.e-7?projected/sigma:vec2(1.,0.);
        vec2 along=ax*dir.x+ay*dir.y,across=ay*dir.x-ax*dir.y;
        float u=127.*(.5+.5*t/(1.+abs(t)));
        vec4 bins=waterOptics(vec2(u,unresolved));
        if(t<0.){bins/=1.-t;bins.xz-=t;}
        vec3 sum=vec3(0.);float weights=0.;
        for(int i=0;i<sampleCounts.y;i++){
          vec2 stats=i==0?bins.xy:bins.zw,g=slope+stats.x*along;
          vec3 n=normalize(vec3(-g.x,1.,-g.y)),r=reflect(-v,n);
          vec2 latitude=skyLatitude(r.y,0.),uv=skyUV(r,latitude.x);
          float share=i==0?.5+.5*facetBalance:.5-.5*facetBalance;
          vec2 f=share*(facetFresnel(v,g-stats.y*along)+facetFresnel(v,g+stats.y*along));
          vec3 dx=2.*stats.y*reflectedSlopeDelta(v,n,along),dy=2.*reflectedSlopeDelta(v,n,across);
          vec3 incoming=skyRadianceScale*textureGrad(indirectSkyMap,uv,skyFootprint(r,dx,latitude.y),skyFootprint(r,dy,latitude.y)).rgb;
          float height=r.y-dot(broadSlope,r.xz);
          float clear=max(0.,height);
          float hidden=hiddenProjectedArea(vec3(r.x,abs(height),r.z),axes,covariance);
          float visibility=clear/max(.00001,clear+hidden);
          if(visibility<.997){
            vec2 ray=r.xz/max(.001,length(r.xz)),q=ray*axes;
            float rms=sqrt(max(.00001,dot(q*q,covariance.xy)+2.*q.x*q.y*covariance.z));
            float rise=max(dot(broadSlope,ray)+1.25*rms,r.y/max(.001,length(r.xz))+.45*rms);
            vec3 otherFace=normalize(vec3(-rise*ray.x,1.,-rise*ray.y));
            vec3 second=reflect(r,otherFace);
            vec2 secondUV=skyUV(second,skyLatitude(max(0.,second.y),0.).x);
            vec3 sky=skyRadianceScale*textureLod(indirectSkyMap,secondUV,log2(max(1.,float(textureSize(indirectSkyMap,0).y)*rms*.64))).rgb;
            incoming=mix(mix(waterLight,sky,waterFresnel(-dot(r,otherFace))),incoming,visibility);
          }
          sum+=dot(f,vec2(.08,.92))*incoming;
          weights+=dot(f,vec2(.5));
        }
        fresnel=.5*weights;
        return sum/weights;
      }
      ${windCoordinatesGLSL}
      uniform sampler2D windMoments;
      float distantCrestCoverage(vec2 uv,vec2 dx,vec2 dy,vec2 major,vec2 minor,vec2 up,float masking){
        mat2 screen=inverse(mat2(dx,dy));
        vec2 center=uv-.20*(up.x*dx+up.y*dy);
        bool swapAxis=abs(major.y)>abs(major.x);
        vec2 m=swapAxis?major.yx:major,p=swapAxis?center.yx:center;
        m*=sign(m.x);
        float radius=1.55+.27*length(up),margin=.09+1.55*length(minor);
        vec2 lo=p-radius*m,hi=p+radius*m;
        float cover=0.;
        uint seed=floatBitsToUint(physicalPhases[0]);
        for(int x=int(floor(lo.x-margin));x<=int(floor(hi.x+margin));x++){
          vec2 u=clamp(vec2(x,x+1),lo.x,hi.x);
          vec2 y=p.y+(u-p.x)*m.y/m.x;
          for(int z=int(floor(min(y.x,y.y)-2.*margin));z<=int(floor(max(y.x,y.y)+2.*margin));z++){
            ivec2 cell=swapAxis?ivec2(z,x):ivec2(x,z);
            uint h=seaHash(cell,seed);
            float phase=oceanTime*(.10+.065*float(h&255u)/255.)+float(h>>16u)/65536.;
            uint event=seaHash(cell,h^uint(floor(phase))*0x9e3779b9u);
            float column=128.+float(event&31u);
            vec4 head=waterOptics(vec2(column,0.));
            vec2 shape=waterOptics(vec2(column,1.)).xy;
            float gain=.62+1.06*float((event>>8u)&255u)/255.;
            vec2 along=screen*(head.zw*(1.08*gain/64.));
            vec2 tangent=normalize(head.zw);
            vec2 across=screen*(vec2(-tangent.y,tangent.x)*(.59*shape.y*gain/64.));
            vec2 rise=up*(.095*gain);
            vec2 offset=screen*(vec2(cell)+head.xy-uv)+up*(.20*gain);
            vec3 xAxis=vec3(along.x,across.x,rise.x),yAxis=vec3(along.y,across.y,rise.y);
            vec3 q=vec3(dot(xAxis,xAxis),dot(yAxis,yAxis),dot(xAxis,yAxis));
            float area=length(cross(xAxis,yAxis));
            q.xy+=vec2(.14);
            float det=q.x*q.y-q.z*q.z;
            float d=(dot(q.yx,offset*offset)-2.*q.z*offset.x*offset.y)/det;
            float age=fract(phase),life=smoothstep(0.,.18,age)*(1.-smoothstep(.38,.96,age));
            float horizon=log(1.+exp(-4.25*shape.x*gain));
            cover+=exp(-masking*horizon)*life*area*inversesqrt(det)*exp(-.5*d);
          }
        }
        return cover;
      }
      vec4 capillaryGroups(vec2 chart,out float roughnessVariation){
        vec2 water=chart-vec2(.84,.12)*oceanTime;
        vec2 uv=windUV(water/vec2(.95,4.5)+physicalPhases[0]);
        vec2 wind=texture2D(windField,uv).rg-.5;
        roughnessVariation=wind.x+1.1*wind.y;
        vec2 group=water*mat2(.78,.626,-.626,.78)/vec2(.085,.14)+12.*physicalPhases[0];
        group=(group+4.*wind)/512.+.31;
        return texture2D(capillaryCounts,group);
      }
      float capillaryGlitter(vec2 water,float density,vec3 h,float vh,vec4 groups){
        const float cell=.048,capillaryLength=.0027,solarSolidAngle=.000068;
        float count=pow(cell/capillaryLength,2.)*solarSolidAngle*density/max(.0001,4.*vh*h.y*h.y*h.y);
        vec2 uv=((water-vec2(.23,.035)*oceanTime)/cell+140.*h.xz/max(.06,h.y))/512.;
        vec4 samples=textureGrad(capillaryCounts,uv,dFdx(uv),dFdy(uv));
        float level=clamp(.5*log2(max(count,1.e-6)*32.),0.,3.);
        vec4 weights=max(vec4(0.),1.-abs(vec4(0.,1.,2.,3.)-level));
        float variation=min(1.,sqrt(2./max(count,1.e-6)));
        float cluster=1.+.83*(dot(groups,weights)-1.)*variation;
        return cluster*(1.+.78*(dot(samples,weights)-1.)*variation);
      }
      float hiddenProjectedArea(vec3 d,mat2 axes,vec3 covariance){
        vec2 along=d.xz*axes;
        float width=sqrt(2.*max(0.,dot(covariance.xy,along*along)+2.*covariance.z*along.x*along.y));
        float height=max(0.,d.y);
        if(height>=1.6*width)return 0.;
        float a=height/width;
        return width*max(0.,1.-1.259*a+.396*a*a)/(3.535+2.181*a);
      }
      vec4 windSample(vec2 uv,mat2 axes,vec2 amplitude,float lodBias,inout vec3 covariance){
        vec3 mean=texture2D(windSeaMap,uv,lodBias).rgb-.5;
        vec4 moments=texture2D(windMoments,uv,lodBias);
        vec3 local=moments.rgb-mean.xyx*mean.xyy;
        local.xy=max(local.xy,vec2(0.));
        float limit=sqrt(local.x*local.y);
        local.z=clamp(local.z,-limit,limit);
        mat2 basis=mat2(axes[0]*amplitude.x,axes[1]*amplitude.y);
        mat2 rotated=basis*mat2(local.x,local.z,local.z,local.y)*transpose(basis);
        covariance+=vec3(rotated[0][0],rotated[1][1],rotated[0][1]);
        return vec4(basis*mean.xy,mean.z,moments.a);
      }
      vec2 windSea(vec2 chart,mat2 slopes,mat2 basis,vec2 rms,float roughnessVariation,out vec3 covariance,out vec2 crest){
        vec3 lost=vec3(0.),shortLost=vec3(0.);
        vec4 chop=windSample(chopUV(chart,oceanTime),mat2(1.),vec2(.62,.51),0.,lost);
        float footprint=max(length(dFdx(chart)),length(dFdy(chart)));
        vec2 envelope=shortWaveEnvelope(chop.w,footprint);
        vec4 oblique=windSample(crossingUV(chart,oceanTime),crossing,envelope.x*crossingGain,0.,shortLost);
        vec2 crossGradient=crossing*((oblique.xy*crossing)*vec2(69.4,44.9)/(29.*envelope.x*crossingGain));
        mat2 rippleAxes=crossSea+outerProduct(crossGradient,rippleDrift*crossSea);
        vec4 ripple=windSample(rippleUV(chart,oceanTime,oblique.w),rippleAxes,envelope.x*rippleGain,0.,shortLost);
        vec2 shortHeight=rippleGain*(13./64.)*ripple.w+crossingGain*(29./64.)*oblique.w;
        vec2 gain=rms/windSlopeRms;
        float windHeight=chop.w+envelope.x*dot(gain,shortHeight)/dot(gain,vec2(.62,.51));
        float crestSlope=windCrest(windHeight).y;
        vec2 broadGain=1.+envelope.y*shortHeight/vec2(.62,.51);
        vec2 slope=crestSlope*(broadGain*chop.xy+ripple.xy+oblique.xy);
        float slopePower=mix(crestSlope*crestSlope,1.414,smoothstep(.9,4.5,footprint));
        lost=slopePower*(lost*vec3(broadGain*broadGain,broadGain.x*broadGain.y)+shortLost);
        float crestGain=.62+.94*smoothstep(-.10,.27,windHeight+.55*ripple.w+.18*oblique.w);
        vec3 fineLost=vec3(0.);
        vec2 fineUV=(chart*transpose(crossing)-vec2(.92,.12)*oceanTime)/vec2(4.8,3.8)+.67;
        vec4 fine=windSample(fineUV,transpose(crossing),crestGain*vec2(1.42,1.17),.20,fineLost);
        float tipSlope=.55+1.30*smoothstep(-.035,.22,fine.w);
        slope+=tipSlope*fine.xy;
        lost+=mix(tipSlope*tipSlope,1.186,smoothstep(.13,.8,footprint))*fineLost;
        vec2 capillaryUV=(chart*crossing-vec2(.50,.12)*oceanTime)/1.7+.21;
        vec4 capillary=windSample(capillaryUV,crossing,sqrt(crestGain)*vec2(.35,.28),1.1,lost);
        slope+=capillary.xy;
        crest.x=chop.w+envelope.x*(.20*ripple.w+.45*oblique.w);
        float tip=texture2D(windSeaMap,capillaryUV).b-.5;
        crest.y=1.35*fine.z-.75*fine.x+.18*ripple.z+.20*oblique.z+3.4*tip-1.2*capillary.x;
        gain*=sqrt(.84);
        mat2 gainBasis=mat2(slopes[0]*gain.x,slopes[1]*gain.y);
        mat2 filtered=gainBasis*mat2(lost.x,lost.z,lost.z,lost.y)*transpose(gainBasis);
        float variation=3.6*(ripple.x+.60*oblique.x)+2.6*fine.x+1.9*fine.z+1.4*capillary.z;
        float capillaryGain=clamp(1.+.65*mix(variation,6.5*roughnessVariation+(5.8+3.*roughnessVariation)*ripple.z,smoothstep(.35,2.2,footprint)),.63,1.45);
        covariance=capillaryGain*capillaryGain*(vec3(.16*rms*rms,0.)+vec3(filtered[0][0],filtered[1][1],filtered[0][1]));
        return basis*(gainBasis*slope);
      }

      void main() {
        vec2 p = surfacePosition.xz;
        vec3 toEye = cameraPosition-surfacePosition;
        float range = length(toEye);
        vec3 v = normalize(toEye);
        vec2 wavePoint = gridPoint;
        vec2 dx = dFdx(wavePoint), dy = dFdy(wavePoint);
        float pixelSpan = max(length(dx),length(dy));
        vec2 orbit,relief;vec3 lostVariance,packet;
        vec4 blendWeights=surfaceBlend(wavePoint);
        #ifdef WATER_TILE_WIDTH
        float gridWeight=longGroup.w*(1.-smoothstep(.16,.45,pixelSpan));
        vec3 swell=swellRange(wavePoint,dx,dy,blendWeights,CONTACT_BANDS,WAVE_COUNT,false,orbit,lostVariance,relief,packet);
        vec2 longSlope=longSlopeSun.xy,longSun=longSlopeSun.zw;vec3 group=longGroup.xyz;
        if(gridWeight<.9999){
          vec2 o,sun;vec3 variance,g;
          vec2 slope=swellRange(wavePoint,dx,dy,blendWeights,0,CONTACT_BANDS,true,o,variance,sun,g).yz;
          longSlope=mix(slope,longSlope,gridWeight);longSun=mix(sun,longSun,gridWeight);
          group=mix(g,group,gridWeight);lostVariance+=(1.-gridWeight)*variance;
        }
        swell.yz+=longSlope;relief+=longSun;packet+=group;
        #else
        vec3 swell=swellWaves(wavePoint,dx,dy,blendWeights,orbit,lostVariance,relief,packet);
        #endif
        swell+=meshScatter;orbit=meshOrbit;
        vec2 a=dFdx(p),b=dFdy(p),dh=vec2(dot(swell.yz,dx),dot(swell.yz,dy));
        swell.yz=(dh.x*vec2(b.y,-b.x)+dh.y*vec2(-a.y,a.x))/(a.x*b.y-a.y*b.x);
        vec3 hull=hullWaves(wavePoint,dx,dy);
        mat2 windAxes=mat2(windDirection,vec2(-windDirection.y,windDirection.x));
        vec3 covariance=vec3(0.);
        vec2 materialPoint=p-orbit;
        vec2 water=(materialPoint-surfaceCurrent*oceanTime)*windAxes;
        mat2 chartSlopes;
        vec4 gust=windGust(water,oceanTime,dx*windAxes,dy*windAxes);
        vec2 chart=windChart(water,oceanTime,chartSlopes)+vec2(gust.y,0.);
        float roughnessVariation;
        vec4 facets=capillaryGroups(chart,roughnessVariation);
        float patchDetail=1.-smoothstep(8.,40.,pixelSpan);
        vec2 alongWind=vec2(1.,0.)+gust.zw;
        chartSlopes=mat2(alongWind,vec2(0.,1.))+patchDetail*(chartSlopes-mat2(1.));
        vec2 rms=shortWaveRms(windRms,blendWeights);
        float pixelArea=abs(dx.x*dy.y-dx.y*dy.x);
        float acrossSpan=pixelArea/max(.00001,pixelSpan);
        float windSpan=max(acrossSpan,pixelSpan/8.);
        float windDetail=1.-smoothstep(.5,2.,windSpan*(9.84/64.));
        vec2 chop=vec2(0.);
        vec2 shortCrest=vec2(0.);
        if(windDetail>0.)chop=windDetail*windSea(chart,chartSlopes,windAxes,rms,roughnessVariation,covariance,shortCrest);
        vec2 lipUV=chopUV(chart,oceanTime),lipX=dFdx(lipUV),lipY=dFdy(lipUV);
        float filteredLip=0.,windLoss=1.-windDetail;
        vec3 viewRay=mat3(viewMatrix)*(-v);
        vec2 planeRay=viewRay.xy/(-viewRay.z);
        vec2 upPixels=(viewMatrix[1].xy+planeRay*viewMatrix[1].z)*gl_FragCoord.w/vec2(dFdx(planeRay.x),dFdy(planeRay.y));
        float grazingWeight=smoothstep(6.,28.,pixelSpan)*smoothstep(5.,14.,pixelSpan/max(.0001,acrossSpan));
        vec2 major=vec2(0.),minor=vec2(0.);
        if(pixelSpan>.3){
          vec2 guide=dot(lipX,lipX)>dot(lipY,lipY)?lipX:lipY;
          vec2 axis=normalize(vec2(dot(lipX,guide),dot(lipY,guide)));
          major=lipX*axis.x+lipY*axis.y;minor=lipY*axis.x-lipX*axis.y;
          float segments=clamp(length(major)/(6.*length(minor)),1.,mix(10.,3.,grazingWeight));
          vec2 filteredSlope=vec2(0.);
          for(int i=0;i<int(ceil(segments));i++){
            float start=float(i)/segments,width=min(1./segments,1.-start);
            vec2 uv=lipUV+(start+.5*width-.5)*major,span=width*major;
            filteredLip+=width*textureGrad(windField,uv,minor,span).a;
            if(windLoss>0.)filteredSlope+=width*(textureGrad(windSeaMap,uv,minor,span).rg-.5);
          }
          vec2 slopeGain=sqrt(.84)*vec2(.62,.51)*rms/windSlopeRms;
          chop+=windLoss*windAxes*(chartSlopes*(slopeGain*filteredSlope));
        }
        vec2 alongRms=alongWind*rms.x;
        vec3 gustVariance=vec3(alongRms*alongRms+vec2(0.,rms.y*rms.y),alongRms.x*alongRms.y);
        covariance=mix(gustVariance,covariance,windDetail*windDetail);
        float groupRange=smoothstep(32.,128.,range);
        float groupEnergy=.5*dot(packet.xy,packet.xy)-packet.z;
        float windGain=mix(1.,gust.x,.45);
        float roughnessGain=mix(windGain,gust.x*clamp(1.+.7*groupEnergy+.3*packet.x,.35,2.8),groupRange);
        float unresolved=smoothstep(.35,2.2,pixelSpan);
        vec2 peakK=physicalBands[PEAK_BAND].xy;
        float groupSpan=max(abs(dot(peakK,dx)),abs(dot(peakK,dy)));
        vec3 sunVariance=covariance*mix(roughnessGain,windGain,smoothstep(PI,4.*PI,groupSpan))+lostVariance;
        chop*=sqrt(roughnessGain);
        covariance*=mix(roughnessGain,windGain,unresolved);
        covariance+=lostVariance;
        vec2 slope=swell.yz+hull.yz+chop;
        if(portSurface.w>0.)slope=mix(slope,portSurface.xy,portSurface.w*(1.-smoothstep(1.2*lensNear,3.4*lensNear,length(toEye.xz))));
        vec3 n = normalize(vec3(-slope.x,1.,-slope.y));
        vec3 color=vec3(0.);
        #ifdef WATER_PORT
        const float immersed=float(WATER_PORT);
        #else
        float immersed=portWetness(-v);
        #endif
        if (immersed>0.) {
          vec3 face=dot(-v,n)>=0.?n:-n;
          vec3 above = refract(-v,-face,1.333);
          float depth=max(0.,cameraWaterline-cameraPosition.y);
          vec3 down=reflect(-v,-n),origin=surfacePosition-boundaryOrigin.xyz;
          float coverage=0.;
          vec4 reflected=vec4(0.);
          vec3 boundary=vec3(0.);
          if(wetMin.w>range){
            vec3 inv=1./mix(vec3(.000001),down,greaterThan(abs(down),vec3(.000001)));
            vec3 a=(wetMin.xyz-surfacePosition)*inv,b=(wetMax-surfacePosition)*inv;
            vec3 lo=min(a,b),hi=max(a,b);
            vec2 interval=vec2(max(.001,max(lo.x,max(lo.y,lo.z))),min(wetMin.w-range,min(hi.x,min(hi.y,hi.z))));
            reflected=boundaryHit(origin,down,interval,coverage);
          }
          if(coverage<1.){
            float far=farPath(down,0.);
            boundary=(1.-coverage)*waterVolume(surfacePosition,down,0.,max(0.,-far*down.y),far);
          }
          if(coverage>0.){
            float objectDepth=max(0.,-reflected.w*down.y);
            float vis=waterSky(surfacePosition+reflected.w*down,objectDepth);
            boundary+=coverage*waterVolume(surfacePosition,down,0.,objectDepth,reflected.w)
              +reflected.rgb*(.16+.84*vis)*exp(-objectDepth*waterDiffuse-reflected.w*waterBeam);
          }
          if(dot(above,above)>0.){
            float r=waterFresnel(dot(above,face));
            vec3 sky=skyRadiance(above,0.);
            vec4 air=boundaryHit(origin,above,vec2(.001,20000.),coverage);
            boundary=mix(air.rgb+(1.-coverage)*sky,boundary,r);
          }
          float interfaceWeight=lensPlane.w==.5?smoothstep(lensNear,2.*lensNear,1./gl_FragCoord.w):1.;
          color=wetExposure*(portVolume(-v,depth,0.,range)+boundary*(interfaceWeight*exp(-range*waterBeam)));
          if(interfaceWeight<1.){
            float far=farPath(-v,depth);
            color+=wetExposure*(1.-interfaceWeight)*portVolume(-v,depth,max(0.,depth+far*v.y),far)*exp(-range*waterBeam);
          }
        }
        if(immersed<1.){
          vec3 submerged=color;
          vec2 hullGap=max(max(vesselLow.xz-p,p-vesselHigh.xz),vec2(0.));
          #ifdef WATER_PORT
          vec4 plane=reflectionMatrix*vec4(surfacePosition,1.);
          vec3 reflectionNormal=normalize(mix(vec3(0.,1.,0.),n,.32));
          vec3 bounce=reflect(-v,reflectionNormal);
          vec4 ray=reflectionMatrix*vec4(bounce,0.);
          float horizontal=max(.001,dot(bounce.xz,bounce.xz));
          float travel=max(0.,dot(lightPile.xy-p,bounce.xz)/horizontal);
          vec2 miss=p+travel*bounce.xz-lightPile.xy;
          travel=max(0.,travel-sqrt(max(0.,lightPile.z*lightPile.z-dot(miss,miss))/horizontal));
          vec2 ship=.5*(vesselLow.xz+vesselHigh.xz);
          float toShip=dot(ship-p,bounce.xz)/horizontal;
          if(toShip>0.&&distance(p+toShip*bounce.xz,ship)<.5*length(vesselHigh.xz-vesselLow.xz))travel=toShip;
          travel=max(travel,min(max(0.,siteDistance-pileRadius),length(hullGap))/sqrt(horizontal));
          vec4 projected=plane;
          for(int i=0;i<2;i++){
            vec2 probe=.5+.5*projected.xy/max(.001,projected.w);
            float depth=textureLod(reflectionDepth,probe,0.).r,z=2.*depth-1.,denom=ray.z-z*ray.w;
            if(depth<1.&&abs(denom)>.000001&&all(lessThan(abs(probe-.5),vec2(.5)))){
              float hit=(z*plane.w-plane.z)/denom;
              if(hit>0.)travel=hit;
            }
            projected=plane+travel*ray;
          }
          vec2 uv=.5+.5*projected.xy/max(.001,projected.w),flatUv=.5*plane.xy/max(.001,plane.w);
          float sx=sqrt(covariance.x),corr=covariance.z/sx;
          vec2 ax=windAxes*vec2(sx,corr),ay=windAxes[1]*sqrt(max(0.,covariance.y-corr*corr));
          vec2 du=reflectedObjectFootprint(v,reflectionNormal,ax,projected,travel),dv=reflectedObjectFootprint(v,reflectionNormal,ay,projected,travel);
          vec4 reflectedScene=textureGrad(reflectionMap,uv,dFdx(flatUv)+.65*du,dFdy(flatUv)+.65*dv);
          float frameEdge=.5-max(abs(uv.x-.5),abs(uv.y-.5));
          float phase=travel*length(physicalBands[PEAK_BAND].xy);
          float waterAtHit=mix(waterLevel,surfacePosition.y+travel*dot(swell.yz,bounce.xz),exp(-.5*phase*phase));
          float reflectionWeight=reflectedScene.a*smoothstep(0.,.015,frameEdge)*step(.001,projected.w)
            *smoothstep(-.045,.045,surfacePosition.y+travel*bounce.y-waterAtHit);
          vec3 objectRadiance=reflectedScene.rgb/max(.001,reflectedScene.a);
          #endif
          float airDepth=range*marineExtinction.y;

          vec3 extinction = waterBeam;
          vec2 faceSlope=swell.yz+hull.yz+.32*chop;
          vec3 face=normalize(vec3(-faceSlope.x,1.,-faceSlope.y));
          float sunVisible=0.;
          #if NUM_DIR_LIGHTS > 0
          sunVisible=vesselVisibility((vesselShadowMatrix*vec4(surfacePosition,1.)).xyz*.5+.5);
          #if NUM_DIR_LIGHT_SHADOWS > 0
          sunVisible*=solarVisibility();
          #endif
          vec2 skyline=relief/lightReach;
          float sunSlope=sunDirection.y/max(.001,length(sunDirection.xz));
          sunVisible*=smoothstep(-.035,.035,sunSlope-max(skyline.x,skyline.y));
          #endif
          vec3 body=waterScatter/(waterBack+waterDiffuse);
          float contactLight=1.-smoothstep(0.,lightPile.z,min(length(hullGap),length(p-lightPile.xy)-lightPile.z));
          float ambient=contactLight>0.?mix(1.,waterSky(surfacePosition,0.),contactLight):1.;
          float sunOnFace=max(0.,dot(face,sunDirection))/sunDirection.y;
          vec3 scatter=body*(submergedSky*ambient+submergedBeam*sunVisible*mix(1.,sunOnFace,groupRange));
          float fresnel;
          float hiddenArea=hiddenProjectedArea(v,windAxes,covariance);
          float projectedAreaRatio=1.+unresolved*2.*hiddenArea/max(.012,abs(v.y));
          float facetBalance=windDetail*mix(.65,.95,smoothstep(-.12,.30,shortCrest.x))
            *clamp(sqrt(projectedAreaRatio)*(facets.b-facets.a+.26*(facets.g-facets.a)),-1.,1.);
          if(grazingWeight>0.){
            const float heightRms=${(options.seaWeather.waveHeightM/4).toFixed(6)};
            vec2 footprint=major*sqrt(1.+12.*heightRms*heightRms*dot(upPixels,upPixels));
            vec2 sight=(v.xz*windAxes)*chartSlopes*(vec2(.62,.51)*rms);
            vec3 projection=vec3(sight*sight,2.*sight.x*sight.y);
            float neighborhood=dot(textureGrad(windMoments,lipUV,10.*minor,footprint).rgb,projection);
            float slices=clamp(length(footprint)/(8.*length(minor)),1.,9.);
            float power=0.;
            for(int i=0;i<int(ceil(slices));i++){
              float start=float(i)/slices,width=min(1./slices,1.-start);
              vec2 uv=lipUV+(start+.5*width-.5)*footprint;
              power+=width*dot(textureGrad(windMoments,uv,minor,width*footprint).rgb,projection);
            }
            float balance=1.18*sqrt(projectedAreaRatio)*(1.-power/neighborhood);
            facetBalance=mix(facetBalance,balance/(1.+abs(balance)),grazingWeight*mix(.68,1.,windLoss));
          }
          vec3 reflectedSky=oceanSkyReflection(v,slope,-face.xz/max(.12,face.y),covariance,windAxes,scatter,facetBalance,unresolved,fresnel);
          #ifdef WATER_PORT
          vec3 reflection=mix(reflectedSky,objectRadiance,reflectionWeight);
          #else
          float coverage;
          vec4 air=boundaryHit(surfacePosition-boundaryOrigin.xyz,reflect(-v,n),vec2(.001,20000.),coverage);
          vec3 reflection=air.rgb+(1.-coverage)*reflectedSky;
          #endif
          vec3 transmission = scatter;
          float refractionWeight = smoothstep(.09,.30,v.y)*(1.-smoothstep(.35,1.5,pixelSpan));
          if (refractionEnabled > .5 && refractionWeight > 0.) {
            vec3 broadNormal = normalize(mix(face,n,.55));
            vec3 refractedRay = refract(-v,broadNormal,1./1.333);
            float ci=clamp(dot(v,broadNormal),0.,1.),ct=sqrt(1.-(1.-ci*ci)/(1.333*1.333));
            float cone=(1.-ci/(1.333*ct))*sqrt(.5*(covariance.x+covariance.y));
            vec3 refracted = transmittedLight(surfacePosition,refractedRay,cone,scatter,extinction);
            transmission = mix(scatter,refracted,refractionWeight);
          }
          vec3 glint=vec3(0.);
          #if NUM_DIR_LIGHTS > 0
          vec3 halfVector=normalize(v+sunDirection);
          float solarCos=max(0.,dot(v,halfVector));
          float solarFresnel=waterFresnel(solarCos);
          vec2 mismatch=(slope+halfVector.xz/max(.06,halfVector.y))*windAxes;
          float determinant=sunVariance.x*sunVariance.y-sunVariance.z*sunVariance.z;
          float exponent=dot(sunVariance.yx,mismatch*mismatch)-2.*sunVariance.z*mismatch.x*mismatch.y;
          float density=exp(-.5*exponent/determinant)/(6.28318*sqrt(determinant));
          float distribution=density/max(.04,pow(halfVector.y,4.));
          float visibleArea=max(0.,v.y)*(1.+hiddenProjectedArea(sunDirection,windAxes,sunVariance)/sunDirection.y)+hiddenProjectedArea(v,windAxes,sunVariance);
          glint=solarIrradiance*solarFresnel*distribution/max(.0001,4.*visibleArea);
          glint*=capillaryGlitter(chart,density,halfVector,solarCos,facets);
          glint*=sunVisible;
          #endif

          color = mix(transmission,reflection,fresnel) + glint;
          float peak=packet.x-.55*abs(packet.y);
          float breaking=smoothstep(-.2,2.,peak);
          vec2 excess=shortCrest-mix(vec2(.48,.45),vec2(.15,.085),breaking);
          excess.y+=.28*max(0.,excess.x);
          vec2 edge=max(vec2(.025),.65*fwidth(excess));
          edge.y=max(edge.y,.27*smoothstep(.10,.85,windSpan));
          vec2 crestCoverage=smoothstep(-edge,edge+.075,excess);
          float cap=crestCoverage.x*crestCoverage.y*mix(.55,1.,breaking)*windDetail;
          vec3 incident=submergedSky*ambient+solarIrradiance*(sunVisible*max(0.,dot(face,sunDirection))*.31831);
          float specks=smoothstep(.65,3.25,facets.g);
          cap*=mix(.035+.79*specks,.17+.60*crestCoverage.x*breaking,smoothstep(.04,.105,pixelArea));
          float rollSlope=rms.y+.85*rms.x*max(0.,dot(v.xz,windDirection));
          float lipProjection=1.+rollSlope/max(.001,max(0.,v.y)+.045*hiddenArea);
          float activity=mix(.27*gust.x,1.,breaking)*mix(.16,1.,windLoss*windLoss);
          float smallCap=smoothstep(.3,2.,pixelSpan)*min(.9,filteredLip*lipProjection*activity);
          float individual=1.-smoothstep(250.,850.,pixelSpan),headCover=0.;
          if(grazingWeight*individual>0.)headCover=individual*distantCrestCoverage(lipUV,lipX,lipY,major,minor,upPixels,.82*hiddenArea/max(.001,v.y));
          float heads=min(.94,.9*headCover*mix(.70,1.,breaking)*sqrt(gust.x));
          cap=max(cap,mix(smallCap,mix(.20*smallCap,1.,heads),grazingWeight));
          color=mix(color,.65*incident,cap);
          vec2 parcel=materialPoint-surfaceCurrent*oceanTime,washUV=(parcel-washArea.xy)*washArea.zw;
          if(washArea.z>0.&&all(lessThan(abs(washUV-.5),vec2(.5)))){
            vec2 du=dx*washArea.zw,dv=dy*washArea.zw;
            vec2 wash=textureGrad(washMap,washUV,du,dv).rg;
            if(wash.g>.002){
              vec2 eddy=textureGrad(windSeaMap,parcel/17.+.003*oceanTime*windDirection,dx/17.,dy/17.).rg-.5;
              vec2 swirl=vec2(-eddy.y,eddy.x),streak=parcel+1.8*swirl;
              wash=textureGrad(washMap,washUV+.8*swirl*washArea.zw,du,dv).rg;
              float folds=textureGrad(windSeaMap,streak/8.,dx/8.,dy/8.).b;
              float pores=textureGrad(windSeaMap,streak*crossSea/1.7,dx*crossSea/1.7,dy*crossSea/1.7).g;
              float strands=smoothstep(.30,.72,folds+.64*(pores-.5));
              float foam=(1.-exp(-2.1*wash.r))*mix(.10+.10*wash.r,1.,strands);
              color+=(1.-fresnel)*wash.g*incident*vec3(.055,.165,.18);
              color=mix(color,.52*incident,foam);
            }
          }
          color=mix(horizonLight(-v),color,airTransmission(airDepth));
          color=mix(color,submerged,immersed);
        }
        gl_FragColor = vec4(color,1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });

  const surface = new T.Mesh(undefined, material);
  surface.frustumCulled = false;
  surface.receiveShadow = true;
  surface.renderOrder = 3;
  return surface;
}

function openSeaField(options,data){
  const weather=options.seaWeather,field=openSpectrum(data,weather,options.depthM,options.seed);
  const count=weather.spectrum.length;
  const [[pile],[hull]]=options.submergedSites;
  const inner=Math.max(10,2*options.pileRadiusM,options.workRadiusM);
  const outer=inner+Math.min(34,.8*9.80665*weather.wavePeriodS**2/(2*Math.PI)),inverse=1/(outer**2-inner**2);
  const ship=new T.Vector2(),local=options.waveBands.slice(0,count);
  return {...field,count,
    uniforms:{waterPile:{value:new T.Vector2(pile.x,pile.z)},waterHull:{value:ship},contactRadius2:{value:new T.Vector2(inner**2,inverse)}},
    sample(p,time,surface){
      ship.set(hull.x,hull.z);
      let support=1,dsx=0,dsz=0;
      function contact(x,z){
        const dx=p.x-x,dz=p.z-z,u=T.MathUtils.clamp((dx*dx+dz*dz-inner**2)*inverse,0,1);
        const s=u*u*(3-2*u),d=12*u*(1-u)*inverse*support;
        dsx=s*dsx+d*dx;dsz=s*dsz+d*dz;support*=s;
      }
      contact(ship.x,ship.y);
      contact(pile.x,pile.z);
      if(support===0)return;
      const angle=Math.PI/2*support,c=Math.cos(angle),s=Math.sin(angle),gain=c-1,gradient=Math.PI/2*s;
      let gx=-surface.normal[0]/surface.normal[2],gz=surface.normal[1]/surface.normal[2];
      for(const {kx,ky,omega,amplitude,phase} of local){
        const a=kx*p.x-ky*p.z-omega*time+phase,sn=Math.sin(a),cs=Math.cos(a);
        const h=amplitude*sn*(1+.32*cs),slope=gain*amplitude*(cs+.32*(1-2*sn*sn));
        surface.elevationM+=gain*h;gx+=kx*slope-gradient*dsx*h;gz+=-ky*slope-gradient*dsz*h;
      }
      const open=field.sample(p,time),edge=Math.PI/2*c*open.x;
      surface.elevationM+=s*open.x;gx+=s*open.y+edge*dsx;gz+=s*open.z+edge*dsz;
      const norm=Math.hypot(gx,gz,1);surface.normal=[-gx/norm,gz/norm,1/norm];
    }};
}

async function loadMarineMaps(){
  const pack=document.querySelector('link[data-marine]'),loader=new T.TextureLoader();
  if(!pack)return Promise.all([loader.loadAsync('./assets/offshore/wind-sea.png'),
    fetch('./assets/offshore/hull-underlight.rgba8.zlib').then(r=>new Response(r.body.pipeThrough(new DecompressionStream('deflate'))).arrayBuffer()),
    fetch('./assets/offshore/open-water-spectrum.u16').then(r=>r.arrayBuffer())]);
  const [wind,hull,spectrum]=await readTexturePack(pack);
  const url=URL.createObjectURL(new Blob([wind],{type:'image/png'}));
  try{
    const [map,volume]=await Promise.all([loader.loadAsync(url),
      new Response(new Blob([hull]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer()]);
    return [map,volume,spectrum];
  }finally{URL.revokeObjectURL(url);}
}

export async function loadMarineAssets(){
  const [sky,maps]=await Promise.all([loadSky(),loadMarineMaps()]);
  return [sky,...maps];
}

export function createMarineEnvironment(scene,renderer,piles,options,assets){
  const [{sky,indirectSky,environment,lighting},windMap,hullVolume,spectralData]=assets;
  const hullUnderlight=new T.Data3DTexture(new Uint8Array(hullVolume),80,48,80);
  let mediumTurbidity;
  hullUnderlight.format=T.RGBAFormat;
  hullUnderlight.minFilter=hullUnderlight.magFilter=T.LinearFilter;
  hullUnderlight.needsUpdate=true;
  windMap.flipY=false;
  windMap.wrapS=windMap.wrapT=T.RepeatWrapping;
  windMap.anisotropy=Math.min(8,renderer.capabilities.getMaxAnisotropy());
  const windMoments=options.windMoments;
  windMoments.wrapS=windMoments.wrapT=T.RepeatWrapping;
  windMoments.magFilter=T.LinearFilter;windMoments.minFilter=T.LinearMipmapLinearFilter;
  windMoments.anisotropy=windMap.anisotropy;
  sunDirection.fromArray(lighting.sunDirection).applyAxisAngle(new T.Vector3(0,1,0),skyAzimuth).normalize();
  sunRight.set(sunDirection.z,0,-sunDirection.x).normalize();
  sunUp.crossVectors(sunDirection,sunRight);
  const hdrTargets = renderer.extensions.has('EXT_color_buffer_float');
  if (hdrTargets) {
    scene.environment = environment;
    scene.environmentIntensity = lighting.radianceScale;
    scene.environmentRotation.y=skyAzimuth;
  }
  const physicalSpectrum=options.waveBands;
  const openField=openSeaField(options,new Uint16Array(spectralData)),spectrum=physicalSpectrum.concat(openField.bands);
  const peakOmega=2*Math.PI/options.seaWeather.wavePeriodS;
  const peak=physicalSpectrum.reduce((best,b,i)=>Math.abs(b.omega-peakOmega)<Math.abs(physicalSpectrum[best].omega-peakOmega)?i:best,0);
  const waveDefines={WAVE_COUNT:physicalSpectrum.length,PEAK_BAND:peak,PILE_DIFFRACTION:options.pileDiffraction?1:0};
  if(options.quality==='reference')waveDefines.SUBSEA_REFERENCE=1;
  function surfaceBound(measure){
    const sum=bands=>bands.reduce((s,b)=>s+measure(b),0);
    return sum(physicalSpectrum.slice(openField.count))+Math.hypot(sum(physicalSpectrum.slice(0,openField.count)),sum(openField.bands));
  }
  const crestLimit=surfaceBound(b=>1.16*b.amplitude)+(options.pileDiffraction?.crestBoundM??0);
  const contactCrest=physicalSpectrum.reduce((h,b)=>h+1.16*b.amplitude,options.pileDiffraction?.crestBoundM??0);
  const highestCapture=options.seaWeather.tideM+Math.abs(options.seaWeather.tideAmplitudeM)+contactCrest+.035;
  options.coat.maxSeaHeight=highestCapture;
  const partBounds=new T.Box3();
  options.landing.updateWorldMatrix(true,true);
  for(const part of options.landing.getObjectsByProperty('isMesh',true)){
    if(partBounds.setFromObject(part).min.y>highestCapture)part.layers.set(3);
  }
  const windSpeed=options.seaWeather.windSpeed10mMps*1.25**.11;
  const peakWave=physicalSpectrum[peak],current=options.seaWeather.currentMps;
  const from=options.seaWeather.windFromDeg*Math.PI/180;
  const windDirection=new T.Vector2(-Math.sin(from),Math.cos(from));
  const towardSun=new T.Vector2(sunDirection.x,sunDirection.z).normalize();
  const transmittedSine=Math.hypot(sunDirection.x,sunDirection.z)/1.333;
  const lightReach=new T.Vector2(1.8*transmittedSine/Math.sqrt(1-transmittedSine**2),.9/Math.max(.06,Math.hypot(peakWave.kx,peakWave.ky)));
  const sunSteps=spectrum.map(({kx,ky})=>{
    const k=kx*towardSun.x-ky*towardSun.y,a=k*lightReach.x,b=k*lightReach.y;
    return new T.Vector4(Math.cos(a)-1,Math.sin(a),Math.cos(b)-1,Math.sin(b));
  });
  const packetWeights=spectrum.map(({kx,ky,omega,amplitude})=>{
    const k=Math.hypot(kx,ky),along=kx*windDirection.x-ky*windDirection.y;
    const alignment=k>0?Math.max(0,along/k):0;
    const steepness=amplitude*k*(1-T.MathUtils.smoothstep(omega,1.6*peakOmega,2.7*peakOmega));
    return steepness*alignment**4;
  });
  const packetRms=Math.SQRT1_2*Math.hypot(...packetWeights.slice(0,physicalSpectrum.length))||1;
  const visibleSlopes=visibleSlopeTable(windMoments);
  const profiles=waveProfiles(renderer,openField,packetRms,
    sunSteps.slice(physicalSpectrum.length),packetWeights.slice(physicalSpectrum.length),visibleSlopes);
  Object.assign(openField.uniforms,profiles.uniforms,{profileWindDir:{value:windDirection}});
  const shortVariance=new T.Vector2(.00316*windSpeed,.003+.00192*windSpeed);
  const openVariance=shortVariance.clone();
  const orbitalFactors=spectrum.map(({kx,ky,amplitude,orbit,harmonicOrbit},i)=>{
    const x=kx*windDirection.x-ky*windDirection.y,y=-kx*windDirection.y-ky*windDirection.x;
    const sx=Math.SQRT1_2*amplitude*x,sy=Math.SQRT1_2*amplitude*y;
    if(i<physicalSpectrum.length){shortVariance.x-=1.1024*sx*sx;shortVariance.y-=1.1024*sy*sy;}
    if(i>=openField.count){openVariance.x-=1.1024*sx*sx;openVariance.y-=1.1024*sy*sy;}
    return new T.Vector4(orbit,harmonicOrbit,sx,sy);
  });
  openField.uniforms.shortWaveResidual={value:new T.Vector4(shortVariance.x,shortVariance.y,openVariance.x-shortVariance.x,openVariance.y-shortVariance.y)};
  const openRms=Math.SQRT1_2*Math.hypot(...packetWeights.slice(openField.count))||1;
  openField.uniforms.packetRatio={value:(openRms/packetRms)**2-1};
  let pileDiffractionMap=null;
  const scatterUniforms={};
  if(options.pileDiffraction){
    const {data,angles,radii,center}=options.pileDiffraction,layer=4*angles*radii;
    const groups=waveDefines.SCATTER_GROUPS=Math.ceil(physicalSpectrum.length/4);
    const packed=new Uint16Array(6*groups*layer);
    function lanes(read){
      const value=new Float32Array(groups*4);
      physicalSpectrum.forEach((band,i)=>{value[i]=read(band);});
      return {value};
    }
    scatterUniforms.scatterK=lanes(b=>Math.hypot(b.kx,b.ky));
    scatterUniforms.scatterOmega=lanes(b=>b.omega);
    scatterUniforms.scatterPhase=lanes(b=>b.phase+b.kx*center[0]+b.ky*center[1]);
    scatterUniforms.scatterAmplitude=lanes(b=>b.amplitude);
    scatterUniforms.scatterOrbit=lanes(b=>b.orbit);
    physicalSpectrum.forEach((band,i)=>{
      const g=i>>2,c=i%4;
      for(let field=0;field<6;field++){
        const src=2*i*layer+(field<4?field:layer+field-4),dst=(6*g+field)*layer+c;
        for(let j=0;j<layer;j+=4)packed[dst+j]=T.DataUtils.toHalfFloat(data[src+j]);
      }
    });
    pileDiffractionMap=new T.DataArrayTexture(packed,angles,radii,6*groups);
    pileDiffractionMap.format=T.RGBAFormat;
    pileDiffractionMap.type=T.HalfFloatType;
    pileDiffractionMap.wrapS=T.RepeatWrapping;
    pileDiffractionMap.wrapT=T.ClampToEdgeWrapping;
    pileDiffractionMap.magFilter=T.LinearFilter;
    pileDiffractionMap.minFilter=T.LinearFilter;
    pileDiffractionMap.generateMipmaps=false;
    pileDiffractionMap.colorSpace=T.NoColorSpace;
    pileDiffractionMap.needsUpdate=true;
  }
  const vesselExtent=options.workRadiusM,vesselLens=new T.OrthographicCamera(-vesselExtent,vesselExtent,vesselExtent,-vesselExtent,.1,vesselExtent*(3.+1./sunDirection.y));
  vesselLens.layers.set(5);
  const vesselTarget=new T.WebGLRenderTarget(768,768,{format:T.RedFormat,depthTexture:new T.DepthTexture(768,768,T.UnsignedIntType)});
  const vesselPass=new T.MeshDepthMaterial({side:T.DoubleSide,colorWrite:false});
  const penumbra=new T.WebGLRenderTarget(256,256,{format:T.RGFormat,type:hdrTargets?T.HalfFloatType:T.UnsignedByteType,depthBuffer:false,
    minFilter:T.LinearMipmapLinearFilter,generateMipmaps:true,anisotropy:windMap.anisotropy});
  const shadowFilter=new T.Scene(),filterQuad=new T.Mesh(new T.PlaneGeometry(2,2),new T.ShaderMaterial({
    uniforms:{vesselDepth:{value:vesselTarget.depthTexture}},depthTest:false,depthWrite:false,
    vertexShader:'void main(){gl_Position=vec4(position.xy,0.,1.);}',
    fragmentShader:`uniform sampler2D vesselDepth;
      void main(){
        ivec2 p=3*ivec2(gl_FragCoord.xy);vec2 moments=vec2(0.);
        for(int y=0;y<3;y++)for(int x=0;x<3;x++){
          float z=texelFetch(vesselDepth,p+ivec2(x,y),0).r;
          if(z<1.)moments+=vec2(1.,z);
        }
        gl_FragColor=vec4(moments/9.,0.,1.);
      }`}));
  filterQuad.frustumCulled=false;filterQuad.layers.enableAll();shadowFilter.add(filterQuad);
  let shadowFilterDirty=true;
  const mu=sunDirection.y,waterMu=Math.sqrt(1.-transmittedSine**2);
  const transmission=1.-.5*(((mu-1.333*waterMu)/(mu+1.333*waterMu))**2+((1.333*mu-waterMu)/(1.333*mu+waterMu))**2);
  const windField=windFieldMap(renderer,windMap);
  const uniforms = {
    vesselDepth:{value:vesselTarget.depthTexture},vesselShadowMatrix:{value:new T.Matrix4()},
    vesselPenumbra:{value:penumbra.texture},shadowFootprint:{value:new T.Vector2()},solarFootprint:{value:0},
    hullUnderlight:{value:hullUnderlight},lightPile:{value:new T.Vector4()},
    submergedSun:{value:new T.Vector3(sunDirection.x/1.333,waterMu,sunDirection.z/1.333)},
    submergedBeam:{value:new T.Vector3(...lighting.sunIrradiance).multiplyScalar(mu*transmission/Math.PI)},
    submergedSky:{value:new T.Vector3(...lighting.skyDiffuse).multiplyScalar(.934)},waterBack:{value:new T.Vector3()},waterScatter:{value:new T.Vector3()},
    waterSight:{value:null},sightSize:{value:new T.Vector4()},sightLogRange:{value:1},sightColor:{value:0},
    lightReach:{value:lightReach},sunSteps:{value:sunSteps.slice(0,physicalSpectrum.length)},
    skyMap: {value: sky},
    indirectSkyMap: {value: indirectSky},
    windSeaMap:{value:windMap},windField:{value:windField.texture},
    washMap:{value:null},washArea:{value:new T.Vector4(0,0,0,0)},
    pileDiffractionMap:{value:pileDiffractionMap},...scatterUniforms,
    windMoments:{value:windMoments},
    ...openField.uniforms,visibleSlopes:{value:visibleSlopes},
    packetWeights:{value:packetWeights.slice(0,physicalSpectrum.length).map(w=>w/packetRms)},
    windDirection:{value:windDirection},
    windRms:{value:new T.Vector2(Math.sqrt(Math.max(.0001,shortVariance.x)),Math.sqrt(Math.max(.0001,shortVariance.y)))},
    surfaceCurrent:{value:new T.Vector2(current[0],-current[1])},
    skyAzimuth:{value:skyAzimuth},skyHorizonDip:{value:0},
    marineExtinction:{value:new T.Vector2()},
    waterDiffuse:{value:new T.Vector3()},waterBeam:{value:new T.Vector3()},wetExposure:{value:1},
    lensPlane:{value:new T.Vector4()},lensNear:{value:0},portSurface:{value:new T.Vector4()},
    skyRadianceScale: {value: lighting.radianceScale},
    sunDirection: {value: sunDirection},
    solarIrradiance: {value: new T.Vector3(...lighting.sunIrradiance)},
    oceanTime: {value: 0},
    physicalBands: {value: physicalSpectrum.map(b=>new T.Vector4(b.kx,-b.ky,b.omega,b.amplitude))},
    physicalPhases: {value: physicalSpectrum.map(b=>b.phase)},
    orbitalFactors:{value:orbitalFactors.slice(0,physicalSpectrum.length)},
    turbidity: {value: .27},
    waterLevel: {value: 0},
    cameraWaterline: {value: 0},
  };
  const sightMaps=[0,1].map(()=>new T.WebGLRenderTarget(8,4,{depthBuffer:false,type:hdrTargets?T.HalfFloatType:T.UnsignedByteType}));
  const sightScene=new T.Scene(),sightProjection=new T.Vector4(),sightClip=new T.Vector2();
  const sightQuad=new T.Mesh(filterQuad.geometry,new T.ShaderMaterial({uniforms:{...uniforms,sightProjection:{value:sightProjection},sightClip:{value:sightClip}},
    depthTest:false,depthWrite:false,vertexShader:filterQuad.material.vertexShader,
    fragmentShader:`uniform vec3 sunDirection;uniform float cameraWaterline,waterLevel;uniform vec4 portSurface,sightProjection;uniform vec2 sightClip;
      ${horizonGLSL}
      ${subseaGLSL}
      void main(){
        vec2 pixel=floor(gl_FragCoord.xy),tile=floor(pixel/sightSize.xy);
        vec2 ndc=2.*mod(pixel,sightSize.xy)/(sightSize.xy-1.)-1.;
        vec3 ray=normalize(vec3((ndc+sightProjection.zw)/sightProjection.xy,-1.)*mat3(viewMatrix));
        float slice=tile.x+8.*tile.y,previous=exp2(max(0.,slice-1.)/sightLogRange)-1.;
        float up=ray.y-sightClip.y;
        bool dry=lensPlane.w==.5&&dot(ray,lensPlane.xyz)>.001+length(lensPlane.xyz)*sightClip.y;
        if(dry||slice==0.&&sightColor>.5||up>0.&&previous*up>sightClip.x){
          gl_FragColor=vec4(1.-sightColor);return;
        }
        float range=exp2(slice/sightLogRange)-1.;
        vec3 delta=ray*range;
        float d0=max(0.,cameraWaterline-cameraPosition.y);
        float wave=(cameraWaterline-waterLevel+dot(portSurface.xy,delta.xz))*exp(-.035*dot(delta.xz,delta.xz));
        float d1=max(0.,waterLevel+wave-cameraPosition.y-delta.y);
        vec3 beam=beamIntegral(d0,d1,range);
        vec4 vis=pathVisibility(cameraPosition,ray,d0,d1,range,beam);
        gl_FragColor=sightColor>.5?vec4(waterRadiance(ray,d0,d1,range,vis,beam),1.):vis;
      }`}));
  sightQuad.frustumCulled=false;sightQuad.layers.enableAll();sightScene.add(sightQuad);
  const finishes=new Set(options.vesselMaterials);
  scene.traverse(object=>{if(object.isMesh && object.material.fog)finishes.add(object.material);});
  const surfaceKeys=Array.from(finishes,finish=>finish.customProgramCacheKey());
  function selectPort(){
    const dry=uniforms.lensPlane.value.w===0;
    if(this.defines.DRY_PORT!==dry){this.defines.DRY_PORT=dry;this.needsUpdate=true;}
  }
  for(const finish of finishes){
    finish.defines={...finish.defines,DRY_PORT:true};
    finish.onBeforeRender=selectPort;
    const surfaceShader=finish.onBeforeCompile,programKey='marine/'+options.quality+'/'+surfaceKeys.indexOf(finish.customProgramCacheKey());
    finish.customProgramCacheKey=()=>programKey;
    finish.onBeforeCompile=shader=>{
      surfaceShader.call(finish,shader,renderer);
      if(options.quality==='reference')shader.defines.SUBSEA_REFERENCE=1;
      for(const key of ['indirectSkyMap','skyRadianceScale','skyAzimuth','marineExtinction','vesselDepth','vesselShadowMatrix','vesselPenumbra','shadowFootprint','lensPlane','portSurface','sunDirection','solarIrradiance','cameraWaterline','waterLevel','waterDiffuse','waterBeam','wetExposure','hullUnderlight','lightPile','submergedSun','submergedBeam','submergedSky','waterBack','waterScatter','waterSight','sightSize','sightLogRange','sightColor'])shader.uniforms[key]=uniforms[key];
      shader.vertexShader=earthCurveGLSL+airColumnGLSL+'varying float airDepth;varying vec3 marineRay,vesselShadowPoint;uniform mat4 vesselShadowMatrix;\n'+shader.vertexShader.replace('#include <fog_vertex>',
        '#include <fog_vertex>\nmarineRay=(vec4(mvPosition.xyz,0.)*viewMatrix).xyz;airDepth=airColumn(marineRay);gl_Position-=projectionMatrix*viewMatrix[1]*earthDrop(marineRay.xz);vesselShadowPoint=(vesselShadowMatrix*vec4(marineRay+cameraPosition,1.)).xyz*.5+.5;');
      shader.fragmentShader=horizonGLSL+vesselShadowGLSL+'\nuniform float cameraWaterline,waterLevel;uniform vec4 portSurface;uniform vec3 sunDirection,solarIrradiance;varying float airDepth;varying vec3 marineRay,vesselShadowPoint;\n'+subseaGLSL+shader.fragmentShader
        .replace('#include <shadowmap_pars_fragment>',receiverShadows)
        .replace('#include <tonemapping_fragment>',`float range2=dot(marineRay,marineRay),portCover=portWetness(marineRay);
          vec3 surfaceRadiance=gl_FragColor.rgb;
          if(portCover<1.&&airDepth>.0001)gl_FragColor.rgb=mix(horizonLight(marineRay),surfaceRadiance,airTransmission(airDepth));
          if(portCover>0.){
            vec3 point=cameraPosition+marineRay;
            float depth=max(0.,cameraWaterline-cameraPosition.y);
            float localWave=(cameraWaterline-waterLevel+dot(portSurface.xy,marineRay.xz))*exp(-.035*dot(marineRay.xz,marineRay.xz));
            float objectDepth=max(0.,waterLevel+localWave-point.y);
            float openSky=.16+.84*waterSky(point,objectDepth),range=sqrt(range2);
            vec3 ambient=exp(-waterDiffuse*objectDepth)*openSky,lit=surfaceRadiance*ambient,transmission=exp(-range*waterBeam);
            #ifdef STANDARD
              vec3 direct=reflectedLight.directDiffuse+reflectedLight.directSpecular;
              float up=(normal*mat3(viewMatrix)).y;
              vec3 fill=material.diffuseColor*solarIrradiance*(.12*sunDirection.y*(.53+.47*up));
              vec3 beam=exp(-waterBeam*objectDepth/submergedSun.y);
              float sunlit=0.;
              vec3 peak=wetExposure*direct*beam*transmission;
              if(max(peak.r,max(peak.g,peak.b))>.00006&&pileShadowRun(point,vec3(0.),objectDepth,objectDepth).y==0.)
                sunlit=hullSun(objectDepth,waterShadowCoord(point,objectDepth),vec2(0.));
              lit+=fill*(ambient-openSky*beam)+direct*(beam*sunlit-ambient);
            #endif
            vec3 scatter=portVolume(marineRay/range,depth,objectDepth,range);
            gl_FragColor.rgb=mix(gl_FragColor.rgb,wetExposure*(scatter+lit*transmission),portCover);
          }
          #include <tonemapping_fragment>`)
        .replace('#include <fog_fragment>','');
    };
  }
  const type = hdrTargets ? T.HalfFloatType : T.UnsignedByteType;
  const reflectionOptions = {type, generateMipmaps: true, minFilter: T.LinearMipmapLinearFilter};
  const reflection = new T.WebGLRenderTarget(1, 1, {...reflectionOptions,depthTexture:new T.DepthTexture(1,1)});
  const bowReflection = new T.WebGLRenderTarget(1, 1, {...reflectionOptions,depthTexture:new T.DepthTexture(1,1)});
  reflection.texture.anisotropy=bowReflection.texture.anisotropy=8;
  const submerged = new T.WebGLRenderTarget(1, 1, {...reflectionOptions,depthTexture:new T.DepthTexture(1,1)});
  const bowSubmerged = new T.WebGLRenderTarget(1, 1, {...reflectionOptions,depthTexture:new T.DepthTexture(1,1)});
  const boundaryMaps=[reflection,bowReflection].map(()=>new T.WebGLRenderTarget(3,2,{type,depthTexture:new T.DepthTexture(3,2)}));
  for(const map of boundaryMaps)map.scissorTest=true;
  const boundaryLens=new T.PerspectiveCamera(90,1,.10,20000);
  boundaryLens.layers.enable(1);boundaryLens.layers.enable(3);
  const axes=[[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].map(a=>new T.Vector3(...a));
  const fixedBounds=[options.landing,...options.shadowSite.children.filter(o=>o.name!=='yaw')].map(o=>new T.Box3().setFromObject(o));
  const movingObjects=[options.shadowSite.getObjectByName('yaw'),...options.movingObjects];
  const movingBounds=movingObjects.map(o=>o===options.movingObjects[0]?options.vesselBounds:new T.Box3());
  const sceneBounds=fixedBounds.concat(movingBounds);
  const faceBounds=new T.Box3(),wetArea=new T.Box3(),captureArea=new T.Box3(),viewBounds=[],viewAxis=new T.Vector3(),extent=new T.Vector3(),toBox=new T.Vector3();
  const mirror = new T.PerspectiveCamera();
  mirror.layers.enable(1);mirror.layers.enable(3);
  const reflectClip = new T.Plane(new T.Vector3(0,1,0));
  const reflectPlanes = [reflectClip];
  const submergedClip = new T.Plane(new T.Vector3(0,-1,0));
  const submergedPlanes = [submergedClip];
  const mirrorAim = new T.Vector3(),portNormal=new T.Vector3(),portAxis=new T.Vector3(),clearColor=new T.Color();
  const coat=options.coat,boat=coat.frame,deckClip=new T.Plane(),deckPlanes=[deckClip];
  const deckMaps=[0,1].map(()=>new T.WebGLRenderTarget(1,1,reflectionOptions));
  const deckFrames=deckMaps.map(()=>({matrix:new T.Matrix4(),rotor:new T.Box2(),pose:-1,time:-Infinity}));
  const blades=options.shadowSite.getObjectByName('rotor').getObjectsByProperty('isMesh',true);
  const deckFrustum=new T.Frustum();
  const dirty=new T.Box2(),corner=new T.Vector4();
  const deckCorners=[0,1,2,3].map(()=>new T.Vector3()),rect=new T.Box2(),pixel=new T.Vector2(),crop=new T.Matrix4();
  let deckFocal;
  function refreshDeck(onboard,time){
    const frame=deckFrames[+onboard],map=deckMaps[+onboard],matrix=coat.matrix.value;
    let reuse=frame.pose===coat.pose&&frame.width===map.width&&frame.height===map.height&&frame.matrix.equals(matrix);
    if(reuse&&time===frame.seen)return false;
    frame.seen=time;reuse&&=time-frame.time<(sun.visible?1/30:.1)-1e-6;
    rect.makeEmpty();
    for(const o of blades){
      const box=o.geometry.boundingBox;
      deckFrustum.setFromProjectionMatrix(crop.multiplyMatrices(matrix,o.matrixWorld));
      if(!deckFrustum.intersectsBox(box))continue;
      for(let j=0;j<8;j++){
        corner.set((j&1?box.max:box.min).x,(j&2?box.max:box.min).y,(j&4?box.max:box.min).z,1.).applyMatrix4(crop);
        if(corner.w<mirror.near){rect.min.set(0,0);rect.max.set(1,1);break;}
        rect.expandByPoint(pixel.set(.5+.5*corner.x/corner.w,.5+.5*corner.y/corner.w));
      }
    }
    dirty.copy(frame.rotor).union(rect);frame.rotor.copy(rect);
    map.scissorTest=reuse;
    if(reuse){
      const w=map.width,h=map.height,l=Math.max(0,Math.floor(dirty.min.x*w)-1),r=Math.min(w,Math.ceil(dirty.max.x*w)+1);
      const b=Math.max(0,Math.floor(dirty.min.y*h)-1),t=Math.min(h,Math.ceil(dirty.max.y*h)+1);
      if(r<=l||t<=b)return false;
      map.viewport.set(l,b,r-l,t-b);map.scissor.copy(map.viewport);
      mirror.projectionMatrix.premultiply(crop.set(w/(r-l),0,0,(w-r-l)/(r-l),0,h/(t-b),0,(h-t-b)/(t-b),0,0,1,0,0,0,0,1));
      mirror.projectionMatrixInverse.copy(mirror.projectionMatrix).invert();
    }else{
      map.viewport.set(0,0,map.width,map.height);
      frame.matrix.copy(matrix);frame.pose=coat.pose;frame.time=time;frame.width=map.width;frame.height=map.height;
    }
    return true;
  }
  function reflectCamera(camera,plane){
    mirror.position.copy(camera.position).addScaledVector(plane.normal,-2*plane.distanceToPoint(camera.position));
    mirror.up.set(0,1,0).applyQuaternion(camera.quaternion).reflect(plane.normal);
    mirror.lookAt(camera.getWorldDirection(mirrorAim).reflect(plane.normal).add(mirror.position));
    mirror.projectionMatrix.copy(camera.projectionMatrix);mirror.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    mirror.near=camera.near;mirror.far=camera.far;mirror.updateMatrixWorld();
  }
  function prepareDeck(camera,height,onboard){
    const normal=deckClip.normal.setFromMatrixColumn(boat.matrixWorld,1).normalize();
    deckClip.constant=-normal.dot(portAxis.copy(coat.rim[0]).applyMatrix4(boat.matrixWorld));
    if(deckClip.distanceToPoint(camera.position)<=0)return false;
    reflectCamera(camera,deckClip);
    crop.multiplyMatrices(mirror.matrixWorldInverse,boat.matrixWorld);
    const p=mirror.projectionMatrix.elements;
    coat.rim.forEach((corner,i)=>deckCorners[i].copy(corner).applyMatrix4(crop));
    rect.makeEmpty();
    const include=v=>rect.expandByPoint(pixel.set(.5-.5*(p[0]*v.x/v.z+p[8]),.5-.5*(p[5]*v.y/v.z+p[9])));
    for(let i=0;i<4;i++){
      const a=deckCorners[i],b=deckCorners[(i+1)%4];
      if(a.z<=-mirror.near)include(a);
      if((a.z<-mirror.near)!==(b.z<-mirror.near))include(portAxis.lerpVectors(a,b,(-mirror.near-a.z)/(b.z-a.z)));
    }
    const w=height*camera.aspect,l=Math.max(0,rect.min.x),r=Math.min(1,rect.max.x),b=Math.max(0,rect.min.y),t=Math.min(1,rect.max.y);
    if((r-l)*w<4||(t-b)*height<4)return false;
    const sx=1/(r-l),sy=1/(t-b);
    mirror.projectionMatrix.premultiply(crop.set(sx,0,0,(1-r-l)*sx,0,sy,0,(1-t-b)*sy,0,0,1,0,0,0,0,1));
    mirror.projectionMatrixInverse.copy(mirror.projectionMatrix).invert();
    coat.matrix.value.multiplyMatrices(mirror.projectionMatrix,mirror.matrixWorldInverse);
    coat.plane.value.set(normal.x,normal.y,normal.z,deckClip.constant);
    deckClip.constant-=.014;
    const map=deckMaps[+onboard],focalLimit=coat.wetDeck?240:4/.36**2;
    const size=(px,fov)=>T.MathUtils.ceilPowerOfTwo(Math.min(.35*px,2*focalLimit/fov,512));
    map.setSize(Math.max(1,size(w/sx,p[0])),Math.max(1,size(height/sy,p[5])));
    deckFocal=.5*map.height*p[5];
    return true;
  }
  const refractionFrustum=new T.Frustum(),refractionView=new T.Matrix4(),wetBounds=new T.Sphere();
  const dome = skyDome(uniforms,waveDefines);
  dome.renderOrder=4;
  const surfaceDefines={...waveDefines,CONTACT_BANDS:openField.count,
    ...profiles.defines};
  const frameBands=options.quality==='optimized'&&physicalSpectrum.map(b=>new T.Vector4(b.kx,-b.ky,b.phase,b.amplitude));
  let waveFrameTime;
  if(frameBands){
    surfaceDefines.FRAME_SPECTRUM=1;uniforms.frameBands={value:frameBands};
  }
  const sea = waterSurface(uniforms, reflection, submerged, piles, options, surfaceDefines);
  const seaUniforms = sea.material.uniforms;
  const orbit=surfaceBound(b=>b.amplitude*Math.hypot(b.kx,b.ky)*(b.orbit+b.harmonicOrbit));
  const orbitBound=orbit+(options.pileDiffraction?.orbitBoundM??0);
  const vertical=1.+crestLimit,displacement=Number(Math.hypot(2.3+orbitBound,vertical).toFixed(3));
  const updateGrid=cacheWaterGrid(renderer,sea,displacement,vertical,orbitBound,options.quality==='optimized');
  const waterMaterial=sea.material;
  const sides=[0,.5,1].map(cover=>cover===.5?waterMaterial:new T.ShaderMaterial({
    name:waterMaterial.name,defines:{...waterMaterial.defines,WATER_PORT:cover},uniforms:seaUniforms,
    vertexShader:waterMaterial.vertexShader,fragmentShader:waterMaterial.fragmentShader,
    lights:true,side:cover===0?T.FrontSide:T.BackSide,forceSinglePass:true
  }));
  sea.material=sides[0];
  let bowViewHeight;
  const fill = new T.HemisphereLight(0xd9e8ff,0x24384c,hdrTargets ? 0 : 1.10);
  const sun=new T.DirectionalLight(new T.Color(...lighting.sunIrradiance));
  renderer.shadowMap.enabled=sun.visible=uniforms.solarIrradiance.value.lengthSq()>0;
  sun.castShadow = true;
  const shadowResolution=options.quality==='optimized'?2048:shadowSize;
  sun.shadow.mapSize.set(shadowResolution, shadowResolution);
  sun.shadow.camera.near = .5;
  sun.shadow.camera.far = 70;
  sun.shadow.normalBias = .0003;
  sun.shadow.bias = -.000012;
  sun.shadow.radius = 2;
  sun.shadow.intensity = 1;
  scene.add(dome, sea, fill, sun, sun.target);
  scene.fog = new T.FogExp2(airColor, .003);
  renderer.compile(sea,options.camera,scene);
  const lightBasis=new T.Matrix4().makeBasis(sunRight,sunUp,sunDirection),toLight=lightBasis.clone().transpose();
  const siteBounds=new T.Box3(),shadowBounds=new T.Box3(),vesselBounds=new T.Box3(),boatLight=new T.Vector3();
  const hub=options.shadowSite.getObjectByName('rotor').getWorldPosition(new T.Vector3()).applyMatrix4(toLight);
  siteBounds.setFromObject(options.shadowSite).applyMatrix4(toLight);
  siteBounds.union(new T.Box3().setFromCenterAndSize(hub,new T.Vector3().setScalar(240*options.shadowSite.scale.x)));
  function drawBoundary(camera,onboard,height,tide,reach,straddling){
    const boundaryMap=boundaryMaps[Number(onboard)];
    seaUniforms.boundaryColor.value=boundaryMap.texture;seaUniforms.boundaryDepth.value=boundaryMap.depthTexture;
    const projection=camera.projectionMatrix.elements;
    const size=Math.min(options.quality==='reference'?1024:640,Math.ceil(height*projection[5]*.38));
    boundaryMap.setSize(3*size,2*size);
    boundaryLens.position.copy(camera.position);
    if(!onboard)boundaryLens.position.y=uniforms.cameraWaterline.value;
    seaUniforms.boundaryOrigin.value.set(boundaryLens.position.x,boundaryLens.position.y,boundaryLens.position.z,size);
    wetArea.makeEmpty();captureArea.makeEmpty();
    const cone=Math.atan(Math.hypot(1/projection[0],1/projection[5]))+Math.acos(1/1.333),sin=Math.sin(cone),cos=Math.cos(cone);
    camera.getWorldDirection(viewAxis);viewBounds.length=0;
    movingObjects.forEach((o,j)=>{
      const b=movingBounds[j];
      if(b===options.vesselBounds)return;
      if(!o.visible)b.makeEmpty();else b.setFromObject(o);
    });
    for(const box of sceneBounds){
      if(box.isEmpty())continue;
      box.getCenter(toBox).sub(camera.position);
      const forward=toBox.dot(viewAxis),side=Math.sqrt(Math.max(0,toBox.lengthSq()-forward*forward));
      const submerged=box.min.y<=tide+vertical&&box.distanceToPoint(camera.position)<reach;
      if(submerged)wetArea.union(box);
      if(straddling||submerged||forward*sin-side*cos>=-.5*box.getSize(extent).length()){
        viewBounds.push(box);captureArea.union(box);
      }
    }
    const low=seaUniforms.wetMin.value,high=seaUniforms.wetMax.value;
    low.set(0,0,0,-1);
    if(!wetArea.isEmpty()){
      low.set(wetArea.min.x,wetArea.min.y,wetArea.min.z,reach);high.copy(wetArea.max);high.y=Math.min(high.y,tide+vertical);
    }
    const inside=viewBounds.some(box=>box.containsPoint(boundaryLens.position));
    if(inside)boundaryLens.clearViewOffset();
    for(const [i,axis] of axes.entries()){
      boundaryLens.up.set(0,axis.y===0?1:0,axis.y);
      boundaryLens.lookAt(portAxis.copy(boundaryLens.position).add(axis));
      boundaryLens.updateMatrixWorld();
      let left=inside?0:size,bottom=left,right=size-left,top=right;
      let nearest=inside ? .1 : 20000,farthest=inside ? -faceBounds.copy(captureArea).applyMatrix4(boundaryLens.matrixWorldInverse).min.z : .1;
      if(!inside)for(const box of viewBounds){
        const {min,max}=faceBounds.copy(box).applyMatrix4(boundaryLens.matrixWorldInverse);
        const far=-min.z;if(far<=.1||-max.z>=20000)continue;
        const near=Math.max(.1,-max.z),s=.5*size;
        const x0=s*(1+min.x/(min.x<0?near:far)),x1=s*(1+max.x/(max.x>0?near:far));
        const y0=s*(1+min.y/(min.y<0?near:far)),y1=s*(1+max.y/(max.y>0?near:far));
        if(x1<0||x0>size||y1<0||y0>size)continue;
        nearest=Math.min(nearest,near);farthest=Math.max(farthest,far);
        left=Math.min(left,x0);bottom=Math.min(bottom,y0);right=Math.max(right,x1);top=Math.max(top,y1);
      }
      const rect=seaUniforms.boundaryRects.value[i];
      if(right<=left||top<=bottom||farthest<=.1){rect.set(1,1,0,0);continue;}
      left=Math.max(0,Math.floor(left)-2);bottom=Math.max(0,Math.floor(bottom)-2);
      right=Math.min(size,Math.ceil(right)+2);top=Math.min(size,Math.ceil(top)+2);
      rect.set(left/size,bottom/size,right/size,top/size);
      boundaryLens.near=Math.max(.1,nearest-.1);boundaryLens.far=Math.min(20000,farthest+.1);
      seaUniforms.boundaryClip.value[i].set(boundaryLens.near,1-boundaryLens.near/boundaryLens.far);
      if(inside)boundaryLens.updateProjectionMatrix();
      else boundaryLens.setViewOffset(size,size,left,size-top,right-left,top-bottom);
      boundaryMap.viewport.set(i%3*size+left,Math.floor(i/3)*size+bottom,right-left,top-bottom);
      boundaryMap.scissor.copy(boundaryMap.viewport);
      renderer.setRenderTarget(boundaryMap);
      renderer.render(scene,boundaryLens);
    }
  }
  function setView(camera) {
    const tide = uniforms.waterLevel.value;
    dome.position.copy(camera.position);
    sea.position.set(camera.position.x,tide,camera.position.z);
    const underwater = camera.position.y <= uniforms.cameraWaterline.value;
    sea.material=sides[2*uniforms.lensPlane.value.w];
    scene.background = underwater ? waterColor : airColor;
    scene.fog.color.copy(scene.background);
    scene.fog.density = underwater ? .115 + .53*uniforms.turbidity.value : .003;
  }

  return {
    uniforms:seaUniforms,waveDefines,sampleOpenSea:openField.sample,
    dispose(){sky.dispose();indirectSky.dispose();environment.dispose();visibleSlopes.dispose();profiles.dispose();vesselTarget.dispose();vesselPass.dispose();hullUnderlight.dispose();penumbra.dispose();filterQuad.geometry.dispose();filterQuad.material.dispose();sightQuad.material.dispose();for(const map of [windField,reflection,bowReflection,...boundaryMaps,...deckMaps,...sightMaps])map.dispose();},
    shadowBoat(changed){
      if(!sun.visible)return;
      const {min,max}=vesselBounds.copy(options.vesselBounds).applyMatrix4(toLight);
      const right=.125*Math.ceil(4*(max.x-min.x))+.04,top=.125*Math.ceil(4*(max.y-min.y))+.04;
      const redraw=changed||right!==vesselLens.right||top!==vesselLens.top;
      vesselLens.right=right;vesselLens.left=-right;vesselLens.top=top;vesselLens.bottom=-top;
      uniforms.shadowFootprint.value.set(.5/right,.5/top);
      vesselLens.updateProjectionMatrix();
      vesselBounds.getCenter(boatLight).applyMatrix4(lightBasis);
      vesselLens.position.copy(boatLight).addScaledVector(sunDirection,2*vesselExtent);
      vesselLens.lookAt(boatLight);vesselLens.updateMatrixWorld();
      uniforms.vesselShadowMatrix.value.multiplyMatrices(vesselLens.projectionMatrix,vesselLens.matrixWorldInverse);
      if(!redraw)return;
      const target=renderer.getRenderTarget();
      scene.overrideMaterial=vesselPass;renderer.shadowMap.enabled=false;
      renderer.setRenderTarget(vesselTarget);renderer.render(scene,vesselLens);renderer.setRenderTarget(target);
      renderer.shadowMap.enabled=true;scene.overrideMaterial=null;shadowFilterDirty=true;
    },
    setWake(index, position, velocity) {
      seaUniforms.boatWakes.value[index].set(position.x,position.z,velocity.x,velocity.z);
    },
    resize(width, height, bowWidth = width, bowHeight = height) {
      bowViewHeight=bowHeight;
      const views = [[width, height, reflection, submerged], [bowWidth, bowHeight, bowReflection, bowSubmerged]];
      for (const [i,[w, h, reflected, refracted]] of views.entries()) {
        sightMaps[i].setSize(8*Math.max(2,Math.ceil(w/16)),4*Math.max(2,Math.ceil(h/16)));
        const longest = Math.max(w, h, 1);
        const reflectionMax = options.quality==='reference' ? 2048 : 960;
        const reflectionScale = Math.min(.75, reflectionMax / longest)*(options.quality==='optimized'?.5:1);
        reflected.setSize(Math.max(1, Math.round(w * reflectionScale)), Math.max(1, Math.round(h * reflectionScale)));
        refracted.setSize(w,h);
      }
    },
    update(camera, focus, time, tide, turbidity, cameraWaterline,normal) {
      uniforms.oceanTime.value = time;
      profiles.update(time);
      if(frameBands&&time!==waveFrameTime){
        physicalSpectrum.forEach((b,i)=>{frameBands[i].z=(b.phase-b.omega*time)%(2*Math.PI);});
        waveFrameTime=time;
      }
      uniforms.turbidity.value = turbidity;
      if(mediumTurbidity!==turbidity){
        mediumTurbidity=turbidity;
        uniforms.waterDiffuse.value.set(.34+.33*turbidity,.07+.195*turbidity,.028+.16*turbidity);
        uniforms.waterBeam.value.set(.65+1.15*turbidity,.22+1.02*turbidity,.13+.72*turbidity);
        uniforms.waterBack.value.set(.47+.82*turbidity,.14+.76*turbidity,.065+.83*turbidity);
        uniforms.waterScatter.value.set(.0016+.007*turbidity,.0009+.012*turbidity,.012+.024*turbidity);
      }
      const depth=Math.max(0,cameraWaterline-camera.position.y);
      uniforms.wetExposure.value=Math.exp(Math.min(Math.log(16),.78*uniforms.waterDiffuse.value.y*depth));
      uniforms.waterLevel.value = tide;
      uniforms.cameraWaterline.value = cameraWaterline;
      uniforms.lensNear.value=camera.near;
      camera.getWorldDirection(mirrorAim);
      portNormal.set(normal[0],normal[2],-normal[1]);
      const close=1-T.MathUtils.smoothstep(Math.abs(camera.position.y-cameraWaterline),2*camera.near,4*camera.near);
      uniforms.portSurface.value.set(-portNormal.x/portNormal.y,-portNormal.z/portNormal.y,cameraWaterline-tide,close);
      const proj=camera.projectionMatrix.elements,gap=(camera.position.y-cameraWaterline)*portNormal.y;
      const mid=gap+camera.near*portNormal.dot(mirrorAim);
      const span=camera.near*(Math.abs(portNormal.dot(portAxis.setFromMatrixColumn(camera.matrixWorld,0)))/proj[0]+Math.abs(portNormal.dot(portAxis.setFromMatrixColumn(camera.matrixWorld,1)))/proj[5]);
      const port=uniforms.lensPlane.value;
      port.set(gap*mirrorAim.x+camera.near*portNormal.x,gap*mirrorAim.y+camera.near*portNormal.y,gap*mirrorAim.z+camera.near*portNormal.z,mid>span+.002?0:mid<-span-.002?1:.5);
      setView(camera);
      const eyeHeight=Math.max(0,camera.position.y-tide);
      uniforms.skyHorizonDip.value=Math.atan(Math.sqrt(2*eyeHeight/effectiveEarthRadius));
      const bottomRay=portAxis.setFromMatrixColumn(camera.matrixWorld,1).multiplyScalar(-1/proj[5]).add(mirrorAim);
      const forward=bottomRay.x*mirrorAim.x+bottomRay.z*mirrorAim.z;
      if(bottomRay.y<0&&forward>0){
        const firstWater=Math.min(eyeHeight/-bottomRay.y,Math.sqrt(2*effectiveEarthRadius*eyeHeight));
        const lead=(1-close)*firstWater*Math.max(0,1-.4/proj[0])*forward/(mirrorAim.x**2+mirrorAim.z**2);
        sea.position.x+=lead*mirrorAim.x;sea.position.z+=lead*mirrorAim.z;
      }

      const lens=sun.shadow.camera;
      const site=options.shadowSite.position;
      uniforms.lightPile.value.set(site.x,site.z,options.pileRadiusM,Math.max(0.,options.pileTopM+site.y-tide));
      if(!sun.visible)return;
      boatLight.copy(focus).applyMatrix4(toLight);
      shadowBounds.set(boatLight,boatLight).expandByScalar(options.workRadiusM).union(siteBounds);
      const {min,max}=shadowBounds;
      const extent=Math.ceil(.5*Math.max(max.x-min.x,max.y-min.y))+1;
      const bottom=Math.min(min.z,(tide-crestLimit-max.y*sunUp.y)/sunDirection.y);
      const offset=Math.ceil((max.z-bottom)*.5)+1,far=2*offset;
      uniforms.solarFootprint.value=.00465*(far-lens.near)/(2*extent);
      shadowBounds.getCenter(sun.target.position);
      sun.target.position.z=.5*(max.z+bottom);
      sun.target.position.applyMatrix4(lightBasis);
      sun.shadow.bias=-.000012*70/far;
      if(extent!==lens.top || far!==lens.far){
        lens.far=far;
        lens.left = lens.bottom = -extent;
        lens.right = lens.top = extent;
        lens.updateProjectionMatrix();
      }
      const texel = 2*extent/shadowResolution;
      for (const axis of [sunRight,sunUp]) {
        const value = sun.target.position.dot(axis);
        sun.target.position.addScaledVector(axis,Math.round(value/texel)*texel-value);
      }
      sun.position.copy(sun.target.position).addScaledVector(sunDirection,offset);
    },
    captureWater(renderer, camera, onboard = false) {
      const tide = uniforms.waterLevel.value;
      const height=onboard?bowViewHeight:renderer.domElement.height,time=uniforms.oceanTime.value;
      const port=uniforms.lensPlane.value,immersion=port.w;
      if(immersion>0.){
        const target=renderer.getRenderTarget();
        if(sun.visible&&shadowFilterDirty){
          renderer.setRenderTarget(penumbra);renderer.render(shadowFilter,camera);shadowFilterDirty=false;
        }
        if(options.quality==='optimized'){
          const map=sightMaps[+onboard],projection=camera.projectionMatrix.elements;
          uniforms.sightColor.value=hdrTargets&&immersion===1?1:0;
          uniforms.sightSize.value.set(map.width/8,map.height/4,Math.round(height*camera.aspect),height);
          uniforms.sightLogRange.value=31/Math.log2(1+12/uniforms.waterBack.value.y);
          sightProjection.set(projection[0],projection[5],projection[8],projection[9]);
          const margin=2*Math.hypot(1/(projection[0]*(map.width/8-1)),1/(projection[5]*(map.height/4-1)));
          sightClip.set(uniforms.cameraWaterline.value-camera.position.y>.01?tide+vertical-camera.position.y:1e6,
            margin);
          renderer.setRenderTarget(map);renderer.render(sightScene,camera);uniforms.waterSight.value=map.texture;
        }
        renderer.setRenderTarget(target);
      }
      camera.getWorldDirection(mirrorAim);
      const basis=camera.matrixWorld.elements,projection=camera.projectionMatrix.elements;
      const span=Math.abs(basis[1])/projection[0]+Math.abs(basis[5])/projection[5],lowerRay=mirrorAim.y-span;
      const missesWater=lowerRay>=0&&camera.position.y>tide+vertical||mirrorAim.y+span<=0&&camera.position.y<tide-vertical;
      const beam=uniforms.waterBeam.value,attenuation=Math.min(beam.x,beam.y,beam.z);
      const waterRange=immersion===1?(16+Math.log(uniforms.wetExposure.value))/attenuation:Infinity;
      const eyeLevel=Math.max(0,camera.position.y-tide);
      const seaRange=immersion===0?Math.min(7/uniforms.marineExtinction.value.y,
        Math.sqrt(2*effectiveEarthRadius*eyeLevel)+Math.sqrt(2*effectiveEarthRadius*vertical)):waterRange;
      const waterVisible=!missesWater&&updateGrid(camera,seaRange);
      sea.visible=waterVisible;
      const reach=(9+Math.log(uniforms.wetExposure.value))/attenuation;
      const captureBoundary=immersion>0&&tide-vertical-camera.position.y<reach;
      seaUniforms.boundaryOrigin.value.w=0;
      coat.image.value=null;coat.pixels.value=0;
      const deckVisible=immersion<1&&prepareDeck(camera,height,onboard);
      if (!deckVisible&&(!waterVisible||immersion===1&&!captureBoundary)) return;
      const target = renderer.getRenderTarget();
      const clipping = renderer.clippingPlanes;
      const shadowUpdate = renderer.shadowMap.autoUpdate;
      const layers = camera.layers.mask;
      const background = scene.background;
      renderer.getClearColor(clearColor);
      const clearAlpha = renderer.getClearAlpha();
      submergedClip.constant = tide + contactCrest + .035;
      sea.visible = false;
      dome.visible = false;
      renderer.shadowMap.autoUpdate = false;
      try {
        port.w=0;
        scene.background = null;
        renderer.setClearColor(0x000000,0);
        if(deckVisible&&refreshDeck(onboard,time)){
          const map=deckMaps[+onboard];
          renderer.clippingPlanes=deckPlanes;renderer.setRenderTarget(map);
          renderer.render(scene,mirror);
          renderer.clippingPlanes=clipping;
        }
        if(!waterVisible)return;
        if(captureBoundary){
          drawBoundary(camera,onboard,height,tide,reach,immersion===.5);
          if(immersion===1)return;
        }
        refractionFrustum.setFromProjectionMatrix(refractionView.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse));
        const pixelLimit=.75*height*projection[5]*Math.hypot(1,1/projection[0],1/projection[5]);
        const transmissionRange=Math.min(pixelLimit,(camera.position.y-tide+crestLimit)/.09);
        const captureSubmerged=options.quality==='reference'||lowerRay<-.09&&options.submergedSites.some(([p,radius])=>{
          wetBounds.center.set(p.x,tide,p.z);wetBounds.radius=radius+contactCrest;
          return camera.position.distanceToSquared(wetBounds.center)<(transmissionRange+wetBounds.radius)**2&&refractionFrustum.intersectsSphere(wetBounds);
        });
        seaUniforms.refractionEnabled.value=captureSubmerged?1:0;

        if(immersion===0){
          reflectClip.constant=-tide;reflectCamera(camera,reflectClip);reflectClip.constant+=contactCrest+.035;
          seaUniforms.reflectionMatrix.value.multiplyMatrices(mirror.projectionMatrix,mirror.matrixWorldInverse);
          const reflected = onboard ? bowReflection : reflection;
          seaUniforms.reflectionMap.value = reflected.texture;
          seaUniforms.reflectionDepth.value = reflected.depthTexture;
          renderer.clippingPlanes = reflectPlanes;
          renderer.setRenderTarget(reflected);
          renderer.render(scene,mirror);
        }
        if(captureSubmerged){
          const refracted = onboard ? bowSubmerged : submerged;
          seaUniforms.submergedColor.value = refracted.texture;
          seaUniforms.submergedDepth.value = refracted.depthTexture;
          seaUniforms.waterProjection.value.copy(camera.projectionMatrix);
          seaUniforms.inverseWaterProjection.value.copy(camera.projectionMatrixInverse);
          camera.layers.set(0);camera.layers.enable(4);
          renderer.clippingPlanes = submergedPlanes;
          coat.underwater.value=1;
          renderer.setRenderTarget(refracted);
          renderer.render(scene,camera);
        }
      } finally {
        port.w=immersion;
        coat.underwater.value=0;
        camera.layers.mask = layers;
        renderer.setRenderTarget(target);
        renderer.clippingPlanes = clipping;
        renderer.shadowMap.autoUpdate = shadowUpdate;
        scene.background = background;
        renderer.setClearColor(clearColor,clearAlpha);
        dome.position.copy(camera.position);
        dome.visible = true;
        sea.visible = waterVisible;
        if(deckVisible){
          const map=deckMaps[+onboard];coat.image.value=map.texture;
          coat.pixels.value=deckFocal;
        }
      }
    },
  };
}
