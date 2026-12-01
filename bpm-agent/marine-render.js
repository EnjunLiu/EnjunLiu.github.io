import * as T from './vendor/three/build/three.module.min.js';

// Measured from the original HDR, using the same orientation as the visible sky.
const sunDirection = new T.Vector3();
const sunRight = new T.Vector3();
const sunUp = new T.Vector3();
const airColor = new T.Color(.47, .62, .78);
const waterColor = new T.Color(0x193c62);
const shadowSize = 4096;
const skyFile = './assets/kloofendal-48d-hdr.rgba16f.zlib';

async function loadSky(weather,azimuth) {
  const alternate = ['clear','overcast','backlight'].includes(weather);
  const prefix = './assets/offshore/'+weather;
  const embedded = !alternate && document.getElementById('sky-data')?.textContent;
  const embeddedLighting = !alternate && document.getElementById('sky-lighting')?.textContent;
  const [lighting,response]=await Promise.all([embeddedLighting ? JSON.parse(embeddedLighting) :
    fetch(alternate?prefix+'-lighting.json':'./assets/kloofendal-48d-lighting.json').then(r=>{if(!r.ok)throw new Error('无法读取天空光照数据。');return r.json();}),
    fetch(embedded ? 'data:application/octet-stream;base64,' + embedded : alternate?prefix+'.rgba16f.zlib':skyFile)]);
  const {width,height,radianceScale,environmentSunCeiling} = lighting;
  if (!response.ok || !response.body) throw new Error('无法读取实拍天空贴图。');
  const buffer = await new Response(response.body.pipeThrough(new DecompressionStream('deflate'))).arrayBuffer();
  if (buffer.byteLength !== width * height * 8) throw new Error('实拍天空贴图数据不完整。');
  const raw = new Uint16Array(buffer), indirect = raw.slice();
  const {fromHalfFloat,toHalfFloat} = T.DataUtils;
  const radiance=Float64Array.from({length:65536},(_,i)=>fromHalfFloat(i)*radianceScale);
  const opaque=toHalfFloat(1),skyDiffuse=new T.Vector3(),skyX=new T.Vector3(),skyZ=new T.Vector3();
  const longitude=Array.from({length:width},(_,x)=>((x+.5)/width-.5)*2*Math.PI-azimuth);
  const east=longitude.map(Math.cos),north=longitude.map(Math.sin);
  for (let y=0;y<height/2;y++) {
    const cosine = Math.abs(Math.sin(((y+.5)/height-.5)*Math.PI));
    const fresnel = .0204+.9796*(1-cosine)**5;
    const weight=2*Math.PI*cosine*Math.sqrt(1-cosine*cosine)/(width*height);
    const sideWeight=2*Math.PI*(1-cosine*cosine)/(width*height);
    for (let x=0;x<width;x++) {
      const src=4*((height-1-y)*width+x),dst=4*(y*width+x);
      let r=radiance[raw[src]],g=radiance[raw[src+1]],b=radiance[raw[src+2]];
      const keep=Math.min(1,environmentSunCeiling/Math.max(1e-8,.2126*r+.7152*g+.0722*b));
      r*=keep;g*=keep;b*=keep;
      skyDiffuse.x+=weight*r;skyDiffuse.y+=weight*g;skyDiffuse.z+=weight*b;
      const wx=sideWeight*east[x],wz=sideWeight*north[x];
      skyX.x+=wx*r;skyX.y+=wx*g;skyX.z+=wx*b;
      skyZ.x+=wz*r;skyZ.y+=wz*g;skyZ.z+=wz*b;
      if (keep<1) {
        indirect[src]=toHalfFloat(r/radianceScale);
        indirect[src+1]=toHalfFloat(g/radianceScale);
        indirect[src+2]=toHalfFloat(b/radianceScale);
      }
      indirect[dst]=toHalfFloat((r*fresnel+.010*(1-fresnel))/radianceScale);
      indirect[dst+1]=toHalfFloat((g*fresnel+.029*(1-fresnel))/radianceScale);
      indirect[dst+2]=toHalfFloat((b*fresnel+.053*(1-fresnel))/radianceScale);
      indirect[src+3]=indirect[dst+3]=opaque;
    }
  }
  function panorama(data) {
    const map = new T.DataTexture(data,width,height,T.RGBAFormat,T.HalfFloatType);
    map.mapping=T.EquirectangularReflectionMapping;
    map.colorSpace=T.LinearSRGBColorSpace;
    map.wrapS=T.RepeatWrapping;
    map.magFilter=T.LinearFilter;
    map.minFilter=T.LinearMipmapLinearFilter;
    map.generateMipmaps=true;
    map.needsUpdate=true;
    return map;
  }
  const skyIrradiance=new T.Matrix3().set(skyX.x,skyDiffuse.x,skyZ.x,skyX.y,skyDiffuse.y,skyZ.y,skyX.z,skyDiffuse.z,skyZ.z);
  return {sky:panorama(raw),indirectSky:panorama(indirect),lighting,skyDiffuse,skyIrradiance};
}

// Both the sky dome and the underwater view use the same sky radiance.
const skyGLSL = /* glsl */ `
  uniform sampler2D skyMap;
  uniform sampler2D indirectSkyMap;
  uniform float skyRadianceScale;
  uniform float skyAzimuth;
  uniform float marineExtinction;

  vec2 skyUV(vec3 d) {
    return vec2((atan(d.z,d.x)+skyAzimuth)*.159154943 + .5, asin(clamp(d.y,0.,1.))*.318309886 + .5);
  }

  vec3 horizonLight(vec3 d){
    return textureLod(indirectSkyMap,skyUV(normalize(vec3(d.x,.13,d.z))),6.).rgb*skyRadianceScale*1.23;
  }

  vec3 skyRadiance(vec3 d) {
    vec3 light=texture2D(skyMap,skyUV(d)).rgb*skyRadianceScale;
    if(marineExtinction>0.)light=mix(light,horizonLight(d),.65*exp(-22.*max(0.,d.y)));
    return light;
  }

  vec3 underwaterLight(vec3 ray,float depth,float turbidity,vec3 sun){
    vec3 scatter=mix(vec3(.029,.072,.098),vec3(.044,.093,.102),turbidity);
    vec3 absorb=mix(vec3(.50,.24,.16),vec3(.94,.57,.48),turbidity);
    float up=.90+.45*ray.y+.125*ray.y*ray.y;
    return scatter*exp(-depth*absorb)*up*(1.+.28*max(0.,dot(ray,sun))*max(0.,ray.y));
  }

  vec3 skyReflection(vec3 d,float blur) {
    vec3 radiance=texture2D(indirectSkyMap,skyUV(d),.6+1.5*blur).rgb*skyRadianceScale;
    return mix(vec3(.008,.035,.065),radiance,smoothstep(-.06,.035,d.y));
  }
`;

const waveNoiseGLSL = /* glsl */ `
  float noiseHash(vec2 p) {
    vec3 h = fract(vec3(p.xyx) * .1031);
    h += dot(h, h.yzx + 33.33);
    return fract((h.x + h.y) * h.z);
  }

  float seaNoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f*f*(3.-2.*f);
    return mix(mix(noiseHash(i), noiseHash(i+vec2(1.,0.)), f.x),
               mix(noiseHash(i+vec2(0.,1.)), noiseHash(i+1.), f.x), f.y);
  }
`;

const hullWavesGLSL = /* glsl */ `
  uniform vec4 boatWakes[2];
  uniform float vesselScale;
  vec4 hullWaves(vec2 p,vec2 dx,vec2 dy){
    vec2 offset=p-boatWakes[0].xy,velocity=boatWakes[0].zw;
    float speed2=dot(velocity,velocity);
    if(speed2<.16*vesselScale || dot(offset,offset)>400.*vesselScale*vesselScale)return vec4(0.);
    vec2 forward=velocity*inversesqrt(speed2),side=vec2(-forward.y,forward.x);
    float kx=1.225*9.81/speed2,amp=.044*min(speed2,9.*vesselScale)*smoothstep(.16,.8,speed2/vesselScale);
    vec4 result=vec4(0.);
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
      result.xyz+=amplitude*vec3(peak,peak*grad-sin(phase)*k);
      result.w=max(result.w,envelope*smoothstep(.55,1.,peak)*smoothstep(.30,.9,speed2/vesselScale));
    }
    return result;
  }
`;

const waterDetailsGLSL = /* glsl */ `
  uniform vec3 sunDirection;
  uniform vec3 solarIrradiance;
  uniform vec2 surfaceCurrent;
  uniform vec4 wakeTrail[13];
  uniform vec2 wakeDrive[13];
  uniform int wakeLength;
  uniform vec4 wakeBounds;

  float propellerFoam(vec2 p,float crest){
    if(p.x<wakeBounds.x || p.y<wakeBounds.y || p.x>wakeBounds.z || p.y>wakeBounds.w)return 0.;
    vec2 water=p-surfaceCurrent*oceanTime;
    float eddy=seaNoise(water*.83+1.5*seaNoise(water*.33-oceanTime*.12));
    float bubbles=seaNoise(water*5.3+2.7*eddy-oceanTime*.23);
    vec2 q=p+vec2(eddy-.5,bubbles-.5)*(.48*vesselScale);
    float fragments=smoothstep(.26,.72,seaNoise(water*13.+2.*seaNoise(water*3.7)));
    float foam=0.;
    for(int i=1;i<13;i++){
      if(i>=wakeLength)break;
      for(int j=0;j<2;j++){
        vec2 a=j==0?wakeTrail[i-1].xy:wakeTrail[i-1].zw;
        vec2 b=j==0?wakeTrail[i].xy:wakeTrail[i].zw;
        vec2 ab=b-a;
        float t=clamp(dot(q-a,ab)/max(.0001,dot(ab,ab)),0.,1.);
        vec2 offset=q-a-t*ab;
        float air=mix(wakeDrive[i-1][j],wakeDrive[i][j],t);
        float age=.5*(float(i)-1.+t);
        float width=(.32+.08*age)*vesselScale;
        float breakup=mix(1.,fragments,smoothstep(.5,2.5,age));
        foam=max(foam,air*breakup*exp(-dot(offset,offset)/(width*width)));
      }
    }
    float froth=smoothstep(.28,.71,.54*eddy+.46*bubbles+.10*crest);
    return min(1.,1.8*foam)*(.38+.62*froth);
  }

  float wakeFoam(vec2 p) {
    float foam = 0.;
    for (int i=0;i<2;i++) {
      vec4 boat = boatWakes[i];
      float speed = length(boat.zw);
      vec2 delta = p-boat.xy;
      float trailLength = min(24.,4.+8.*speed);
      if (speed < .025 || dot(delta,delta) > trailLength*trailLength) continue;
      vec2 heading = boat.zw/speed;
      float along = -dot(delta,heading)-2.6;
      float across = abs(dot(delta,vec2(-heading.y,heading.x)));
      float band = (across-.24-.21*along)/(.06+.032*max(along,0.));
      float arms = exp(-band*band)*(.55+.45*sin(2.4*along-5.5*oceanTime));
      float propWash = (1.-smoothstep(.16,.34,across))*exp(-.8*max(0.,along));
      float envelope = smoothstep(0.,.55,along)*(1.-smoothstep(1.,trailLength,along));
      float breaks = smoothstep(.32,.71,seaNoise(p*10.+oceanTime*vec2(.6,-.27)));
      foam = max(foam, (.34*arms+.38*propWash)*breaks*envelope*smoothstep(.025,.25,speed));
    }
    return foam;
  }
`;

const refractionGLSL = /* glsl */ `
  uniform sampler2D submergedColor;
  uniform sampler2D submergedDepth;
  uniform mat4 waterProjection;
  uniform mat4 inverseWaterProjection;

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

  vec3 transmittedLight(vec3 surface, vec3 direction, vec3 scatter, vec3 extinction) {
    vec3 eyeSurface = (viewMatrix*vec4(surface,1.)).xyz;
    vec3 ray = mat3(viewMatrix)*direction;
    vec3 up = mat3(viewMatrix)*vec3(0.,1.,0.);
    vec2 uv = screenUV(eyeSurface);
    vec4 hit = submergedPoint(uv,eyeSurface,up);
    if (hit.w == 0.) return scatter;

    float path = length(hit.xyz-eyeSurface), depth=max(0.,dot(eyeSurface-hit.xyz,up));
    vec3 color = texture2D(submergedColor,uv).rgb;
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
        color = mix(color,texture2D(submergedColor,displaced).rgb,blend);
      }
    }
    float incomingCos=sqrt(1.-(1.-sunDirection.y*sunDirection.y)/(1.333*1.333));
    return mix(scatter,color,exp(-extinction*(path+(physicalWaveSpectrum?depth/incomingCos:0.)))*hit.w);
  }
`;

export const wavesGLSL = /* glsl */ `
  uniform float oceanTime;
  #ifndef physicalWaveSpectrum
  #define physicalWaveSpectrum false
  #endif
  #ifndef WAVE_COUNT
  #define WAVE_COUNT 1
  #endif
  uniform vec4 physicalBands[WAVE_COUNT];
  uniform float physicalPhases[WAVE_COUNT];
  uniform vec4 orbitalFactors[WAVE_COUNT];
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

  vec2 waveDomain(vec2 p) {
    if (physicalWaveSpectrum) return p;
    vec2 packet = p*.41 + oceanTime*vec2(-.047,-.019);
    vec2 drift = vec2(seaNoise(packet),seaNoise(packet+vec2(23.3,8.1)))-.5;
    return p+.54*drift;
  }

  // The footprint spans a pixel in the fragment shader or a mesh cell in the vertex shader.
  vec3 waveBand(vec2 p, vec2 dx, vec2 dy, vec2 k, float height, float phase) {
    float phaseStep = max(abs(dot(k,dx)),abs(dot(k,dy)));
    float resolved = exp(-.24*phaseStep*phaseStep)*(1.-smoothstep(1.2,3.1,phaseStep));
    float wavenumber = length(k);
    float frequency = sqrt((9.81*wavenumber + .000074*pow(wavenumber,3.))*tanh(2.12*wavenumber));
    float angle = dot(k,p)-frequency*oceanTime+phase;
    // The skewed crest avoids the repeated round troughs of a plain sine grid.
    float h=sin(angle)+.16*sin(2.*angle);
    float dh=cos(angle)+.32*cos(2.*angle);
    return (height*resolved)*vec3(h,k*dh);
  }

  #if defined(BREAKER_BODY) && !defined(WATER_PIXEL)
  uniform float shoulderCos[WAVE_COUNT];
  #endif
  #ifdef WATER_PIXEL
  uniform vec3 packetWeights[WAVE_COUNT];
  uniform vec4 sunSteps[WAVE_COUNT];
  #endif
  vec2 wavePhaseWidth2(vec2 k,vec2 step,vec2 cellWidth2){
    return mix(step*step,dot(k,k)*cellWidth2,.10);
  }
  vec3 swellWaves(vec2 p,vec2 dx,vec2 dy,out vec2 orbit,out vec3 lostVariance,out vec3 relief,out vec4 packet){
    relief=vec3(0.);packet=vec4(0.);
    orbit=vec2(0.);lostVariance=vec3(0.);
    if (physicalWaveSpectrum) {
      vec3 waves=vec3(0.);
      vec2 cellWidth2=vec2(dot(dx,dx),dot(dy,dy));
      for (int i=0;i<WAVE_COUNT;i++) {
        vec4 band=physicalBands[i];
        vec2 k=band.xy;
        float phase=dot(k,p)-band.z*oceanTime+physicalPhases[i];
        vec2 phaseStep=vec2(dot(k,dx),dot(k,dy));
        vec2 q2=wavePhaseWidth2(k,phaseStep,cellWidth2);
        float span2=max(q2.x,q2.y);
        vec4 factors=orbitalFactors[i];
        vec3 moment=vec3(factors.zw*factors.zw,factors.z*factors.w);
        if(span2>=9.61){lostVariance+=1.1024*moment;continue;}
        float footprint=sqrt(span2);
        #ifdef WATER_PIXEL
        vec2 first=1.+q2*(-1./24.+q2*(1./1920.-q2/322560.));
        vec2 second=1.+q2*(-1./6.+q2*(1./120.-q2/5040.));
        float fundamentalMean=first.x*first.y,harmonicMean=second.x*second.y;
        #else
        float transfer=exp(-.24*footprint*footprint);
        float fundamentalMean=transfer,harmonicMean=transfer*transfer*transfer*transfer;
        #endif
        float resolved=fundamentalMean*(1.-smoothstep(1.2,3.1,footprint));
        float harmonic=harmonicMean*(1.-smoothstep(.60,1.55,footprint));
        float s=sin(phase),c=cos(phase);
        float c2=1.-2.*s*s;
        #ifdef WATER_PIXEL
        vec2 w=packetWeights[i].xy*resolved;
        packet+=vec4(w.x*s,w.x*c,.5*w.x*w.x,w.y*s);
        vec4 stepPhase=sunSteps[i];
        vec2 entry=vec2(s,c)*(1.+stepPhase.x)+vec2(c,-s)*stepPhase.y;
        relief.x+=packetWeights[i].z*entry.x*(resolved+1.28*harmonic*entry.y);
        relief.yz+=band.w*(resolved*(s*stepPhase.xz+c*stepPhase.yw)+.32*harmonic*stepPhase.yw*(c2*(1.+stepPhase.xz)-2.*s*c*stepPhase.yw));
        #endif
        #if defined(BREAKER_BODY) && !defined(WATER_PIXEL)
        float shoulder=shoulderCos[i];
        relief.x+=band.w*s*(1.-shoulder)*(resolved+.64*c*(1.+shoulder)*harmonic);
        #endif
        waves+=band.w*vec3(s*(resolved+.32*harmonic*c),k*(resolved*c+.32*harmonic*c2));
        orbit+=band.w*k*dot(factors.xy,vec2(resolved*c,harmonic*c2));
        lostVariance+=moment*((1.-resolved*resolved)+.1024*(1.-harmonic*harmonic));
      }
      #if PILE_DIFFRACTION && !defined(WATER_GRID_WIDTH)
      vec2 diffractionOrbit;
      waves+=pileDiffractionWaves(p,dx,dy,diffractionOrbit);
      orbit+=diffractionOrbit;
      #endif
      return waves;
    }
    float exposure = mix(.52,1.,smoothstep(1.,12.,length(p)));
    // Unequal wavelengths and a prevailing wind direction avoid cross-hatched waves.
    return exposure*(waveBand(p,dx,dy,vec2(.81,.34),.017,.4)
                   + waveBand(p,dx,dy,vec2(1.37,.23),.011,2.1)
                   + waveBand(p,dx,dy,vec2(1.73,1.16),.008,4.7)
                   + waveBand(p,dx,dy,vec2(2.86,.74),.007,1.3)
                   + waveBand(p,dx,dy,vec2(3.49,2.58),.0052,5.8)
                   + waveBand(p,dx,dy,vec2(5.48,.91),.0040,3.6)
                   + waveBand(p,dx,dy,vec2(6.57,4.68),.0028,.7)
                   + waveBand(p,dx,dy,vec2(9.27,2.14),.0022,2.8)
                   + waveBand(p,dx,dy,vec2(-1.18,2.76),.0023,4.2));
  }

  vec3 swellWaves(vec2 p,vec2 dx,vec2 dy,out vec2 orbit,out vec3 lostVariance,out float relief){
    vec3 rises;vec4 packet;
    vec3 wave=swellWaves(p,dx,dy,orbit,lostVariance,rises,packet);
    relief=rises.x;
    return wave;
  }
  vec3 swellWaves(vec2 p, vec2 dx, vec2 dy) {
    vec2 orbit;vec3 lostVariance;float relief;
    return swellWaves(p,dx,dy,orbit,lostVariance,relief);
  }

  vec2 rippleSlope(vec2 p, vec2 dx, vec2 dy) {
    vec2 wind=vec2(.923,.385),crosswind=vec2(-wind.y,wind.x);
    vec2 windCoordinates=vec2(dot(p,wind)*1.8,dot(p,crosswind)*4.3);
    float roughness=.42+.70*seaNoise(windCoordinates-oceanTime*vec2(.21,.04));
    return roughness*(waveBand(p,dx,dy,vec2(14.3,3.6),.0019,1.1).yz
         + waveBand(p,dx,dy,vec2(19.7,11.1),.0015,3.5).yz
         + waveBand(p,dx,dy,vec2(31.9,8.2),.0010,2.3).yz
         + waveBand(p,dx,dy,vec2(41.2,23.8),.00075,4.7).yz
         + waveBand(p,dx,dy,vec2(63.7,9.1),.00048,0.).yz
         + waveBand(p,dx,dy,vec2(81.4,38.3),.00030,5.2).yz
         + waveBand(p,dx,dy,vec2(119.1,22.7),.00019,2.9).yz);
  }
`;

function skyDome(uniforms) {
  const material = new T.ShaderMaterial({
    name:'PhotographicSky',
    side: T.BackSide,
    depthWrite: false,
    uniforms,
    vertexShader: /* glsl */ `
      varying vec3 direction;
      void main() {
        direction = position;
        vec4 clip = projectionMatrix * modelViewMatrix * vec4(position,1.);
        gl_Position = clip.xyww;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 direction;
      uniform float cameraWaterline,turbidity;
      uniform vec3 sunDirection;
      ${skyGLSL}
      void main() {
        vec3 ray=normalize(direction);
        vec3 color=cameraPosition.y<=cameraWaterline ? underwaterLight(ray,cameraWaterline-cameraPosition.y,turbidity,sunDirection) : skyRadiance(ray);
        gl_FragColor=vec4(color,1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const dome = new T.Mesh(new T.SphereGeometry(20, 36, 24), material);
  dome.frustumCulled = false;
  dome.renderOrder = -100;
  return dome;
}

function foamFilmTexture(windMap){
  const canvas=document.createElement('canvas');
  canvas.width=windMap.image.width;canvas.height=windMap.image.height;
  const ctx=canvas.getContext('2d');
  ctx.drawImage(windMap.image,0,0);
  const data=ctx.getImageData(0,0,canvas.width,canvas.height).data;
  const thresholds=[.535,.576,.629,.712];
  for(let i=0;i<data.length;i+=4){
    const pores=data[i+3]/255;
    for(let j=0;j<4;j++)data[i+j]=255*T.MathUtils.smoothstep(pores,thresholds[j]-.045,thresholds[j]+.045);
  }
  const film=new T.DataTexture(new Uint8Array(data.buffer),canvas.width,canvas.height);
  film.wrapS=film.wrapT=T.RepeatWrapping;
  film.magFilter=T.LinearFilter;film.minFilter=T.LinearMipmapLinearFilter;
  film.generateMipmaps=true;film.anisotropy=windMap.anisotropy;film.needsUpdate=true;
  return film;
}

const activeLipGLSL = /* glsl */ `
      float activeLip(vec3 chop,vec3 ripple,float longCrest){
        float shoulder=(4.3*chop.b+longCrest)*windStrength;
        float breakers=mix(smoothstep(.91,1.71,shoulder),smoothstep(.82,1.82,shoulder+1.9*windStrength*ripple.b),.66);
        float face=.60*chop.r+.40*ripple.r;
        float front=-chop.r/max(.04,chop.b);
        float roller=smoothstep(-.46,-.10,front)*(1.-smoothstep(.33,.92,front));
        return roller*breakers*smoothstep(.40,.94,shoulder)*(1.-smoothstep(.0,.22,face));
      }
      const float foamLife=9.9;
      float foamAge(float i){
        float tail=max(0.,i-10.);
        return i*(.13+.01*i)+.033*tail*tail;
      }
      float filmAtAge(vec4 cover,float fraction){
        float t=clamp(3.*fraction,0.,3.);
        return dot(cover,max(vec4(0.),1.-abs(vec4(0.,1.,2.,3.)-t)));
      }
      float parcelMass(vec4 mass,float age){
        float layer=min(1.,age/1.1)+clamp((age-1.1)/1.925,0.,1.)+max(0.,age-3.025)/6.875;
        return filmAtAge(mass,layer/3.);
      }
      vec4 foamMass(vec4 cover){
        vec3 depth=-log(max(vec3(1./255.),1.-cover.gba)),dense=smoothstep(.48,.94,cover.gba);
        return vec4(.30*cover.r*cover.r,depth*mix(vec3(.08),vec3(.94),dense*dense));
      }
      float entrainedAir(float lip){return lip*smoothstep(.18,.82,lip);}
      float breakingAir(vec3 chop,vec3 ripple,float longCrest){
        float air=entrainedAir(activeLip(chop,ripple,longCrest));
        return air+(1.-air)*.19*entrainedAir(activeLip(ripple,chop,.65*longCrest));
      }
      float windGroupActivity(sampler2D moments,vec2 uv){
        vec2 slopePower=textureLod(moments,uv,5.65).rg;
        return .08+1.52*smoothstep(.037,.055,slopePower.x+slopePower.y);
      }
      float foamDeposit(float air,float mass,float age,float dt){
        float front=.33*min(1.,air)*(1.-smoothstep(.10,.80,age));
        return air*(mass+front)*exp(-.21*age)*(1.-smoothstep(7.2,foamLife,age))*(dt/.26);
      }
`;

const windShearM=[20,16],windWarpMargin=.5*Math.hypot(...windShearM)+1;
const windCoordinatesGLSL = /* glsl */ `
      const mat2 crossSea=mat2(.92,.392,-.392,.92);
      const mat2 crossing=mat2(.74,-.673,.673,.74);
      const mat2 gustAxes=mat2(.8,.6,-.6,.8);
      const vec2 rippleGain=vec2(.88,.74),crossingGain=vec2(.74,.61);
      const vec2 shearM=vec2(${windShearM});
      vec2 windBend(float u){
        float i=floor(u),f=fract(u),a=noiseHash(vec2(i,3.7)),d=noiseHash(vec2(i+1.,3.7))-a;
        return vec2(a-.5+d*f*f*(3.-2.*f),6.*d*f*(1.-f));
      }
      vec2 windChart(vec2 water,float t,bool inverse,out mat2 slopes){
        vec2 q=(water-vec2(1.59,.12)*t)*gustAxes+vec2(31.,-47.)*physicalPhases[0];
        vec2 a,b;
        if(inverse){
          b=windBend(q.x/51.+61.7);
          a=windBend((q.y-shearM.y*b.x)/47.);
        }else{
          a=windBend(q.y/47.);
          b=windBend((q.x+shearM.x*a.x)/51.+61.7);
        }
        vec2 d=shearM*vec2(a.y/47.,b.y/51.);
        slopes=gustAxes*mat2(1.,d.x,d.y,1.+d.x*d.y)*transpose(gustAxes);
        vec2 shift=gustAxes*(shearM*vec2(a.x,b.x));
        return inverse?water-shift:water+shift;
      }
      vec2 windDomain(vec2 water,float t){
        mat2 slopes;
        return windChart(water,t,false,slopes);
      }
      float windExposure(vec2 water,float t){
        vec2 p=(water-vec2(1.59,.12)*t)*gustAxes/vec2(78.,43.)+vec2(2.7,-3.9)*physicalPhases[0];
        return 1.+1.6*(seaNoise(p)-.5);
      }
      float lipExposure(float gust){return 1.8*smoothstep(.48,1.44,gust);}
      vec2 shortWaveEnvelope(float h,float span){
        float u=clamp((h+.05)/.38,0.,1.);
        vec2 envelope=vec2(.55+1.42*u*u*(3.-2.*u),1.42*6./.38*u*(1.-u));
        return mix(envelope,vec2(1.,0.),smoothstep(1.6,5.,span));
      }
      vec2 chopUV(vec2 warped,float t){return (warped-vec2(3.18,.18)*t)/64.;}
      vec2 rippleUV(vec2 water,float t){return (water*crossSea-vec2(1.43,-.10)*t)/13.+.38;}
      vec2 crossingUV(vec2 water,float t){return (water*crossing-vec2(2.13,.24)*t)/29.+.23;}
`;

function bakeFoamCoverage(renderer,windSeaMap,windMoments,parcels,windStrength,steepness,frequency,alongWind,hdrTargets){
  const target=new T.WebGLRenderTarget(256,256,{format:T.RGBAFormat,type:hdrTargets?T.HalfFloatType:T.UnsignedByteType,minFilter:T.LinearMipmapLinearFilter,magFilter:T.LinearFilter,generateMipmaps:true,depthBuffer:false,stencilBuffer:false});
  target.texture.wrapS=target.texture.wrapT=T.RepeatWrapping;
  target.texture.colorSpace=T.NoColorSpace;
  target.texture.anisotropy=Math.min(8,renderer.capabilities.getMaxAnisotropy());
  const material=new T.ShaderMaterial({
    glslVersion:T.GLSL3,
    uniforms:{windSeaMap:{value:windSeaMap},windMoments:{value:windMoments},foamParcelMap:{value:parcels},windStrength:{value:windStrength},crestSteepness:{value:steepness},crestFrequency:{value:frequency},crestAlongWind:{value:alongWind}},
    vertexShader:'out vec2 vUv;void main(){vUv=uv;gl_Position=vec4(position.xy,0.,1.);}',
    fragmentShader:`
      precision highp float;
      uniform sampler2D windSeaMap,windMoments,foamParcelMap;
      uniform float windStrength,crestSteepness,crestFrequency,crestAlongWind;
      in vec2 vUv;
      out vec4 outColor;
      ${activeLipGLSL}
      void main(){
        vec3 coverage=vec3(0.),atCrest=textureLod(windSeaMap,vUv,0.).rgb-.5;
        float source=0.;
        for(int path=0;path<16;path++){
          vec2 ripplePhase=fract((float(path)+.5)*vec2(.61803398875,.75487766625));
          vec2 bubblePhase=fract((float(path)+.5)*vec2(.41421356237,.73205080757));
          source+=.0625*entrainedAir(activeLip(atCrest,textureLod(windSeaMap,ripplePhase,0.).rgb-.5,0.));
          vec3 pathFoam=vec3(0.);
          vec4 parcels=foamMass(textureLod(foamParcelMap,bubblePhase,0.));
          for(int i=0;i<20;i++){
            float age=foamAge(float(i)),dt=foamAge(float(i+1))-age;
            float drift=.12+.03*age;
            vec2 uv=vUv+(vec2(3.18,.18)*age-vec2(drift,0.))/64.;
            vec3 chop=textureLod(windSeaMap,uv,0.).rgb-.5;
            vec3 ripple=textureLod(windSeaMap,ripplePhase-vec2(.92,-.392)*drift/13.+vec2(1.43,-.10)*age/13.,0.).rgb-.5;
            float mass=parcelMass(parcels,age);
            float group=windGroupActivity(windMoments,uv);
            vec3 crest=crestSteepness*sin(vec3(0.,2.0943951,4.1887902)+age*crestFrequency-drift*crestAlongWind);
            for(int j=0;j<3;j++)
              pathFoam[j]+=foamDeposit(group*breakingAir(chop,ripple,crest[j]),mass,age,dt);
          }
          coverage+=(1.-exp(-pathFoam))*.0625;
        }
        outColor=vec4(coverage,source*windGroupActivity(windMoments,vUv));
      }`
  });
  const scene=new T.Scene();
  scene.add(new T.Mesh(new T.PlaneGeometry(2,2),material));
  const camera=new T.OrthographicCamera(-1,1,1,-1,0,1),previous=renderer.getRenderTarget();
  renderer.setRenderTarget(target);
  renderer.render(scene,camera);
  renderer.setRenderTarget(previous);
  material.dispose();
  scene.children[0].geometry.dispose();
  return target;
}

const foamLightGLSL = `
      uniform vec3 skyDiffuse;
      uniform mat3 skyIrradiance;
      vec3 skyOnFace(vec3 face){
        return max(vec3(0.),skyIrradiance*face+.5*(1.-face.y)*skyDiffuse);
      }
      vec3 litFoam(vec3 face,float sunlight){
        return vec3(.78,.88,.96)*(skyOnFace(face)+solarIrradiance*(.31831*max(0.,dot(face,sunDirection))*sunlight));
      }`;

function cacheWaterGrid(renderer,sea){
  const {widthSegments,heightSegments}=sea.geometry.parameters,w=widthSegments+1,h=heightSegments+1;
  const {position,waveCell}=sea.geometry.attributes,data=new Float32Array(w*h*4);
  for(let i=0;i<position.count;i++){
    data[4*i]=position.getX(i);data[4*i+1]=position.getZ(i);
    data[4*i+2]=waveCell.getX(i);data[4*i+3]=waveCell.getY(i);
  }
  const cells=new T.DataTexture(data,w,h,T.RGBAFormat,T.FloatType);
  cells.needsUpdate=true;
  const target=new T.WebGLRenderTarget(w,h,{format:T.RGBAIntegerFormat,type:T.UnsignedIntType,
    minFilter:T.NearestFilter,magFilter:T.NearestFilter,depthBuffer:false});
  const center={value:new T.Vector4()};
  const material=new T.ShaderMaterial({glslVersion:T.GLSL3,defines:sea.material.defines,
    uniforms:{...sea.material.uniforms,cells:{value:cells},center},depthTest:false,depthWrite:false,
    vertexShader:'void main(){gl_Position=vec4(position.xy,0.,1.);}',
    fragmentShader:`
      ${wavesGLSL}
      ${hullWavesGLSL}
      ${windCoordinatesGLSL}
      uniform sampler2D windMoments;
      uniform vec2 windDirection,windRms,surfaceCurrent;
      uniform sampler2D cells;
      uniform vec4 center;
      layout(location=0) out highp uvec4 grid;
      void main(){
        vec4 cell=texelFetch(cells,ivec2(gl_FragCoord.xy),0);
        vec2 p=center.xy+cell.xy,radial=dot(cell.xy,cell.xy)>0.?normalize(cell.xy):vec2(1.,0.);
        vec2 dx=1.15*cell.z*radial,dy=1.15*cell.w*vec2(-radial.y,radial.x);
        vec2 orbit;vec3 lost;float relief;
        float height=swellWaves(p,dx,dy,orbit,lost,relief).x+hullWaves(p,dx,dy).x;
        vec3 scatter=vec3(0.);
        #if PILE_DIFFRACTION
        vec2 scatteredOrbit;
        scatter=pileDiffractionWaves(p,dx,dy,scatteredOrbit);
        height+=scatter.x;orbit+=scatteredOrbit;
        #endif
        float wall=length(p-pileCenters[0])-pileRadius;
        float cellWidth=max(cell.z,cell.w);
        float weight=smoothstep(0.,.25*pileRadius,wall)*(1.-smoothstep(2.,5.,cellWidth));
        if(weight>0.){
          mat2 axes=mat2(windDirection,vec2(-windDirection.y,windDirection.x));
          vec2 water=(p-(1.-smoothstep(128.,240.,distance(p,center.zw)))*orbit-surfaceCurrent*oceanTime)*axes;
          vec2 chart=windDomain(water,oceanTime);
          float span=1.5*cellWidth*float(textureSize(windMoments,0).x);
          float h=textureLod(windMoments,chopUV(chart,oceanTime),log2(span/64.)).a;
          float crossH=textureLod(windMoments,crossingUV(chart,oceanTime),log2(span/29.)).a*29./64.;
          float ripple=textureLod(windMoments,rippleUV(chart,oceanTime),log2(span/13.)).a*13./64.;
          vec2 gain=.5*sqrt(.84)*windRms/vec2(.2034,.1793);
          float hullDistance=distance(p,.5*(boatWakes[0].xy+boatWakes[1].xy));
          weight*=smoothstep(6.*vesselScale,10.*vesselScale,hullDistance);
          vec2 shortHeight=crossingGain*crossH+rippleGain*ripple;
          height+=weight*sqrt(mix(1.,windExposure(water,oceanTime),.45))*dot(gain,vec2(.62,.51)*h+shortWaveEnvelope(h,cellWidth).x*shortHeight);
        }
        grid=uvec4(floatBitsToUint(height),packHalf2x16(orbit),packHalf2x16(scatter.yz),floatBitsToUint(scatter.x));
      }`});
  const scene=new T.Scene(),camera=new T.Camera(),quad=new T.Mesh(new T.PlaneGeometry(2,2),material);
  quad.frustumCulled=false;scene.add(quad);
  sea.material.uniforms.waterGrid={value:target.texture};
  return camera=>{
    center.value.set(sea.position.x,sea.position.z,camera.position.x,camera.position.z);
    const previous=renderer.getRenderTarget();
    renderer.setRenderTarget(target);renderer.render(scene,camera);renderer.setRenderTarget(previous);
  };
}

function crestSpill(segments,sea,defines,bounds){
  const {widthSegments,heightSegments}=sea.geometry.parameters;
  const rings=Float32Array.from({length:heightSegments+1},(_,i)=>sea.geometry.attributes.position.getX(i*(widthSegments+1)));
  const gridRings=new T.DataTexture(rings,heightSegments+1,1,T.RedFormat,T.FloatType);
  gridRings.needsUpdate=true;
  const geometry=new T.InstancedBufferGeometry().copy(new T.PlaneGeometry(1,1,2,8));
  const blocks=Array.from({length:16},()=>[]);
  for(let i=0;i<segments.length;i+=6){
    const block=(segments[i]>>>14)+4*(segments[i+1]>>>14);
    blocks[block].push(...segments.subarray(i,i+6));
  }
  const counts=blocks.map(block=>block.length/6),stride=Math.max(...counts),packed=new Uint16Array(16*stride*6);
  blocks.forEach((block,i)=>packed.set(block,i*stride*6));
  const crestEdges=new T.DataTexture(packed,3,16*stride,T.RGIntegerFormat,T.UnsignedShortType);
  crestEdges.needsUpdate=true;
  const maxBlocks=(Math.ceil(2*(128+windWarpMargin)/16)+1)**2;
  const visibleBlocks=new T.InstancedBufferAttribute(new Float32Array(4*maxBlocks),4,false,stride);
  geometry.setAttribute('crestBlock',visibleBlocks.setUsage(T.DynamicDrawUsage));
  const focalPixels={value:0},crestRange={value:0};
  const material=new T.ShaderMaterial({uniforms:{...sea.material.uniforms,gridRings:{value:gridRings},crestEdges:{value:crestEdges},focalPixels,crestRange},defines:{...defines,BREAKER_BODY:1},lights:true,side:T.DoubleSide,forceSinglePass:true,
    vertexShader:`
      #include <common>
      #include <shadowmap_pars_vertex>
      ${wavesGLSL}
      uniform sampler2D windSeaMap;
      uniform float windStrength,waterLevel;
      uniform vec2 windDirection,surfaceCurrent;
      ${windCoordinatesGLSL}
      ${activeLipGLSL}
      uniform highp usampler2D crestEdges;
      uniform sampler2D foamParcelMap;
      varying vec3 surfacePosition;
      varying vec4 breakerProfile;
      uniform sampler2D gridRings;
      attribute vec4 crestBlock;
      uniform float focalPixels,crestRange,windCrestHeight;
      uniform highp usampler2D waterGrid;
      vec3 meshSurface(vec2 world){
        vec2 local=world-modelMatrix[3].xz;
        const float stepAngle=6.28318530718/${widthSegments}.;
        float sector=floor(atan(-local.y,local.x)/stepAngle),angle=sector*stepAngle;
        int spoke=(int(sector)+${widthSegments})%${widthSegments};
        vec2 u=vec2(cos(angle),-sin(angle)),v=vec2(cos(angle+stepAngle),-sin(angle+stepAngle));
        vec2 ds=vec2(-v.y,v.x)/sin(stepAngle),dt=vec2(u.y,-u.x)/sin(stepAngle);
        float s=dot(local,ds),t=dot(local,dt);
        float radius=s+t;
        int lo=0,hi=${heightSegments};
        for(int i=0;i<${Math.ceil(Math.log2(heightSegments))};i++){
          int j=(lo+hi)/2;
          if(texelFetch(gridRings,ivec2(j,0),0).r<=radius)lo=j;else hi=j;
        }
        float inner=texelFetch(gridRings,ivec2(lo,0),0).r,outer=texelFetch(gridRings,ivec2(lo+1,0),0).r;
        float f=(radius-inner)/(outer-inner);
        float b=uintBitsToFloat(texelFetch(waterGrid,ivec2(spoke,lo+1),0).r);
        float d=uintBitsToFloat(texelFetch(waterGrid,ivec2(spoke+1,lo),0).r);
        vec2 df=(ds+dt)/(outer-inner);
        if(t<(1.-f)*inner && inner>0.){
          float w=t/inner,a=uintBitsToFloat(texelFetch(waterGrid,ivec2(spoke,lo),0).r);
          return vec3((1.-f-w)*a+f*b+w*d,(b-a)*df+(d-a)*dt/inner);
        }
        float w=s/outer,c=uintBitsToFloat(texelFetch(waterGrid,ivec2(spoke+1,lo+1),0).r);
        return vec3(w*b+(f-w)*c+(1.-f)*d,(c-d)*df+(b-c)*ds/outer);
      }
      const mat3x2 profiles[9]=mat3x2[9](
        mat3x2(-3.6,0.,-3.6,0.,-3.6,0.),mat3x2(-2.18,.16,-2.04,.19,-2.,.13),
        mat3x2(-1.12,.48,-.98,.62,-.95,.40),mat3x2(-.36,.84,-.16,.98,-.18,.64),
        mat3x2(.02,.96,.43,1.17,.55,.63),mat3x2(.24,.78,.96,.96,1.12,.32),
        mat3x2(.42,.49,.47,.74,.91,.19),mat3x2(.75,.19,.63,.19,1.42,.10),
        mat3x2(1.45,0.,1.45,0.,2.0,0.));
      vec2 section(int row,vec3 weights,float thickness){
        vec2 p=profiles[row]*weights;
        if(row==6)p.y-=thickness;
        return p;
      }
      void main(){
        mat2 axes=mat2(windDirection,vec2(-windDirection.y,windDirection.x));
        int localEdge=gl_InstanceID%${stride};
        if(localEdge>=int(crestBlock.w)){gl_Position=vec4(2.,2.,2.,1.);return;}
        int segment=int(crestBlock.z)+localEdge;
        vec2 a=vec2(texelFetch(crestEdges,ivec2(0,segment),0).rg)/1024.;
        vec2 b=vec2(texelFetch(crestEdges,ivec2(1,segment),0).rg)/1024.;
        vec2 edge=mod(b-a+32.,64.)-32.;
        vec2 scroll=vec2(3.18,.18)*oceanTime;
        vec2 eye=(cameraPosition.xz-surfaceCurrent*oceanTime)*axes;
        vec2 mid=a+.5*edge+scroll;
        vec2 tile=crestBlock.xy;
        vec2 offset=axes*(mid+tile-eye);
        vec3 view=mat3(viewMatrix)*vec3(offset.x,waterLevel-cameraPosition.y,offset.y);
        vec2 focal=vec2(projectionMatrix[0][0],projectionMatrix[1][1]);
        if(length(offset)>crestRange+${windWarpMargin} || any(greaterThan(abs(view.xy)*focal,-view.zz+${bounds}*sqrt(1.+focal*focal)))){
          gl_Position=vec4(2.,2.,2.,1.);return;
        }
        vec2 target=a+uv.x*edge+scroll+tile;
        mat2 slopes;
        vec2 water=windChart(target,oceanTime,true,slopes);
        vec2 forward=axes*normalize(slopes[0]);
        float distanceToEye=length(water-eye);
        vec2 chart=axes*water+surfaceCurrent*oceanTime,orbit;vec3 lost;
        float relief;
        swellWaves(chart,vec2(0.),vec2(0.),orbit,lost,relief);
        vec2 p=chart+orbit;
        vec4 band=physicalBands[PEAK_BAND];
        float phase=dot(band.xy,p)-band.z*oceanTime+physicalPhases[PEAK_BAND];
        float longCrest=band.w*length(band.xy)*sin(phase);
        vec3 chop=textureLod(windSeaMap,(a+uv.x*edge)/64.,0.).rgb-.5;
        vec3 ripple=textureLod(windSeaMap,rippleUV(target,oceanTime),3.).rgb-.5;
        vec2 endWeight=vec2(texelFetch(crestEdges,ivec2(2,segment),0).rg)/65535.;
        float lip=activeLip(chop,ripple,longCrest);
        const float delay=.32;
        vec2 oldTarget=target-vec2(3.18,.18)*delay;
        vec3 oldRipple=textureLod(windSeaMap,rippleUV(oldTarget,oceanTime-delay),3.).rgb-.5;
        vec2 earlier=windChart(oldTarget,oceanTime-delay,true,slopes);
        float oldPhase=phase+delay*band.z+dot(band.xy,axes*(earlier-water)-surfaceCurrent*delay);
        float oldCrest=band.w*length(band.xy)*sin(oldPhase);
        float previous=activeLip(chop,oldRipple,oldCrest);
        float strength=min(1.,max(lip,.68*previous)*lipExposure(windExposure(water,oceanTime)))*mix(endWeight.x,endWeight.y,uv.x);
        float support=clamp(.54*windCrestHeight+relief,.16*windCrestHeight,windCrestHeight);
        strength*=1.-smoothstep(.83*crestRange,crestRange,distanceToEye);
        strength*=smoothstep(.16,.8,focalPixels*support*strength/max(1.,-view.z));
        float height=support*strength,width=windCrestHeight*sqrt(strength);
        float roll=smoothstep(.07,.63,entrainedAir(previous))*smoothstep(.18,.65,support/max(.001,windCrestHeight));
        vec2 shear=textureLod(windSeaMap,water/15.7+.29,3.).rg-.5;
        float plume=textureLod(foamParcelMap,(water+1.6*shear)/3.25,3.).r;
        float crash=roll*smoothstep(.03,.57,previous-lip+.69*(.44-plume));
        vec3 stages=vec3(1.-roll,roll-crash,crash);
        float load=smoothstep(.12,.83,.39*(lip+previous)+.57*plume+.24*ripple.b);
        float thickness=stages.y*(.01+.36*load);
        height*=mix(.78,1.+.43*plume-.21*crash,roll);
        width*=1.+.35*(1.-roll)+.25*stages.y*(plume-.38);
        int row=int(uv.y*8.+.5);
        vec2 shape=section(row,stages,thickness);
        vec2 tangent=section(min(8,row+1),stages,thickness)-section(max(0,row-1),stages,thickness);
        if(row==0 || row==8)tangent=vec2(1.,0.);
        tangent*=vec2(width,height)+1.e-6;
        p+=forward*width*shape.x;
        vec3 base=meshSurface(p);
        surfacePosition=vec3(p.x,waterLevel+base.x+height*shape.y-.004,p.y);
        float aeration=smoothstep(.21,.53,uv.y)*(1.-.48*smoothstep(.76,1.,uv.y))
          *entrainedAir(.34*lip+.66*previous)*(.82+1.36*load);
        tangent.y+=dot(base.yz,forward)*tangent.x;
        breakerProfile=vec4(normalize(tangent),aeration,uv.y);
        vec4 worldPosition=vec4(surfacePosition,1.);
        vec2 gradient=-(base.yz-forward*dot(base.yz,forward))*tangent.x-forward*tangent.y;
        vec3 transformedNormal=mat3(viewMatrix)*normalize(vec3(gradient.x,tangent.x,gradient.y));
        #include <shadowmap_vertex>
        gl_Position=projectionMatrix*viewMatrix*worldPosition;
      }`,
    fragmentShader:sea.material.fragmentShader});
  const mesh=new T.Mesh(geometry,material);
  mesh.frustumCulled=false;mesh.receiveShadow=true;mesh.layers.set(2);mesh.renderOrder=3;
  const frustum=new T.Frustum(),projection=new T.Matrix4();
  const blockSphere=new T.Sphere(new T.Vector3(),Math.SQRT1_2*16+Number(bounds));
  mesh.selectBlocks=(camera,height)=>{
    const {oceanTime,windDirection,surfaceCurrent,waterLevel}=material.uniforms;
    const w=windDirection.value,t=oceanTime.value;
    const driftX=(surfaceCurrent.value.x+3.18*w.x-.18*w.y)*t;
    const driftZ=(surfaceCurrent.value.y+3.18*w.y+.18*w.x)*t;
    const x=camera.position.x-driftX,z=camera.position.z-driftZ;
    const u=x*w.x+z*w.y,v=-x*w.y+z*w.x;
    focalPixels.value=.5*height*camera.projectionMatrix.elements[5];
    crestRange.value=Math.min(128,material.uniforms.windCrestHeight.value*focalPixels.value/.55);
    const range=crestRange.value+windWarpMargin;
    frustum.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse));
    let count=0;
    for(let j=Math.floor((v-range)/16);j<=Math.floor((v+range)/16);j++){
      for(let i=Math.floor((u-range)/16);i<=Math.floor((u+range)/16);i++){
        const a=(i+.5)*16,b=(j+.5)*16,du=Math.max(0,Math.abs(a-u)-8),dv=Math.max(0,Math.abs(b-v)-8);
        if(du*du+dv*dv>range*range)continue;
        blockSphere.center.set(driftX+w.x*a-w.y*b,waterLevel.value,driftZ+w.y*a+w.x*b);
        if(!frustum.intersectsSphere(blockSphere))continue;
        const block=(i&3)+4*(j&3);
        visibleBlocks.setXYZW(count++,Math.floor(i/4)*64,Math.floor(j/4)*64,block*stride,counts[block]);
      }
    }
    visibleBlocks.needsUpdate=true;
    geometry.instanceCount=count*stride;
  };
  return mesh;
}

function capillaryGlints(){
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
  map.generateMipmaps=true;map.anisotropy=8;map.needsUpdate=true;
  return map;
}

function visibleSlopeTable(){
  const size=128,steps=256,rgba=new Uint16Array(4*size),mass=new Float64Array(steps);
  for(let i=0;i<size;i++){
    const q=2*i/(size-1)-1,t=q/Math.max(1.e-4,1-Math.abs(q)),edge=Math.min(0,t);
    const low=t<0?0:Math.max(-t,-9),span=t<0?16:9-low;
    let total=0;
    for(let j=0;j<steps;j++){
      const u=low+(j+.5)*span/steps,x=u/(1-edge);
      mass[j]=t<0?x*Math.exp(edge*x-.5*x*x):(x+t)*Math.exp(-.5*x*x);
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
    rgba.set(moments.map(T.DataUtils.toHalfFloat),4*i);
  }
  const table=new T.DataTexture(rgba,size,1,T.RGBAFormat,T.HalfFloatType);
  table.magFilter=table.minFilter=T.LinearFilter;table.needsUpdate=true;
  return table;
}

function waterSurface(uniforms, reflection, submerged, piles, options, waveDefines) {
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
      capillaryCounts:{value:options.fullScale?capillaryGlints():null},
      visibleSlopes: {value:options.fullScale?visibleSlopeTable():null},
      reflectionMatrix: {value: new T.Matrix4()},
      submergedColor: {value: submerged.texture},
      submergedDepth: {value: submerged.depthTexture},
      waterProjection: {value: new T.Matrix4()},
      inverseWaterProjection: {value: new T.Matrix4()},
      pileCenters: {value: piles.map(([x,z]) => new T.Vector2(x,z))},
      boatWakes: {value: [new T.Vector4(),new T.Vector4()]},
      vesselScale:{value:options.vesselScale??1},
      wakeBounds:{value:new T.Vector4()},wakeLength:{value:0},
      wakeTrail:{value:Array.from({length:13},()=>new T.Vector4())},
      wakeDrive:{value:Array.from({length:13},()=>new T.Vector2())},
      pileRadius: {value: options.pileRadiusM||.68},
      refractionEnabled: {value: 1},
    },
    vertexShader: /* glsl */ `
      attribute vec2 waveCell;
      varying vec3 surfacePosition;
      varying vec2 gridPoint;
      #include <common>
      #include <shadowmap_pars_vertex>
      #ifdef WATER_GRID_WIDTH
      uniform highp usampler2D waterGrid;
      varying vec3 meshScatter;
      varying vec2 meshOrbit;
      #else
      ${wavesGLSL}
      ${hullWavesGLSL}
      #endif
      void main() {
        vec4 worldPosition = modelMatrix*vec4(position,1.);
        float horizontalRange = length(worldPosition.xz-cameraPosition.xz);
        gridPoint=worldPosition.xz;
        #ifdef WATER_GRID_WIDTH
        uvec4 grid=texelFetch(waterGrid,ivec2(gl_VertexID%WATER_GRID_WIDTH,gl_VertexID/WATER_GRID_WIDTH),0);
        meshOrbit=unpackHalf2x16(grid.g);
        meshScatter=vec3(uintBitsToFloat(grid.a),unpackHalf2x16(grid.b));
        worldPosition.y+=uintBitsToFloat(grid.r);
        worldPosition.xz+=smoothstep(128.,240.,horizontalRange)*meshOrbit;
        #else
        vec2 wavePoint = waveDomain(gridPoint);
        vec2 dx = vec2(1.15*waveCell.x,0.);
        vec2 dy = vec2(0.,1.15*waveCell.y);
        if(physicalWaveSpectrum && dot(position.xz,position.xz)>0.){
          vec2 radial=normalize(position.xz);
          dx=1.15*waveCell.x*radial;
          dy=1.15*waveCell.y*vec2(-radial.y,radial.x);
        }
        vec2 orbit;vec3 lost;float relief;
        float localWaves=swellWaves(wavePoint,dx,dy,orbit,lost,relief).x;
        if(physicalWaveSpectrum){
          localWaves+=hullWaves(wavePoint,dx,dy).x;
          worldPosition.xz+=smoothstep(128.,240.,horizontalRange)*orbit;
        }
        worldPosition.y += physicalWaveSpectrum ? localWaves : localWaves*(1.-smoothstep(7.,26.,horizontalRange));
        #endif
        surfacePosition = worldPosition.xyz;
        vec3 transformedNormal = normalize(mat3(viewMatrix)*vec3(0.,1.,0.));
        #include <shadowmap_vertex>
        gl_Position = projectionMatrix*viewMatrix*worldPosition;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 surfacePosition;
      #ifdef WATER_GRID_WIDTH
      varying vec3 meshScatter;
      varying vec2 meshOrbit;
      #endif
      #ifdef BREAKER_BODY
      varying vec4 breakerProfile;
      #else
      varying vec2 gridPoint;
      #endif
      uniform sampler2D reflectionMap;
      uniform mat4 reflectionMatrix;
      uniform float turbidity;
      uniform float cameraWaterline;
      uniform float horizonHazeDistance;
      uniform float refractionEnabled;
      uniform bool receiveShadow;
      #include <common>
      #include <packing>
      #include <shadowmap_pars_fragment>
      #include <shadowmask_pars_fragment>
      ${skyGLSL}
      #define WATER_PIXEL
      ${wavesGLSL}
      ${hullWavesGLSL}
      ${waterDetailsGLSL}
      ${foamLightGLSL}
      ${refractionGLSL}
      uniform sampler2D windSeaMap;
      uniform sampler2D foamCoverageMap;
      uniform vec2 breakingGroup;
      uniform vec2 lightReach;
      uniform float windStrength;
      uniform vec2 windDirection,windRms;
      uniform sampler2D visibleSlopes,capillaryCounts;
      vec2 reflectedSkyFootprint(vec3 v,vec3 n,vec3 r,vec2 axis){
        vec3 a=vec3(axis.x,0.,axis.y),dn=-n.y*(a-n*dot(n,a));
        vec3 dr=2.*(dot(v,dn)*n+dot(v,n)*dn);
        float h=max(1.e-7,dot(r.xz,r.xz));
        return vec2(.159154943*dot(vec2(-r.z,r.x),dr.xz)/h,.318309886*dr.y*inversesqrt(h));
      }
      float waterFresnel(float cosine){
        float c=clamp(cosine,0.,1.),eta2=1.333*1.333,k=sqrt(eta2-1.+c*c);
        vec2 r=(vec2(c,eta2*c)-k)/(vec2(c,eta2*c)+k);
        return .5*dot(r,r);
      }
      float facetFresnel(vec3 v,vec2 g){
        return waterFresnel((v.y-dot(v.xz,g))*inversesqrt(1.+dot(g,g)));
      }
      float hiddenProjectedArea(vec3 d,mat2 axes,vec3 covariance);
      vec3 oceanSkyReflection(vec3 v,vec2 slope,vec2 broadSlope,vec3 covariance,mat2 axes,vec3 waterLight,out float fresnel){
        float sx=sqrt(covariance.x),cor=covariance.z/sx;
        vec2 ax=axes*vec2(sx,cor),ay=axes*vec2(0.,sqrt(max(0.,covariance.y-cor*cor)));
        vec2 projected=-vec2(dot(ax,v.xz),dot(ay,v.xz));
        float sigma=length(projected),t=(v.y-dot(v.xz,slope))/max(1.e-7,sigma);
        vec2 dir=sigma>1.e-7?projected/sigma:vec2(1.,0.);
        vec2 along=ax*dir.x+ay*dir.y,across=ay*dir.x-ax*dir.y;
        float u=.5+.5*t/(1.+abs(t)),width=float(textureSize(visibleSlopes,0).x);
        vec4 bins=textureLod(visibleSlopes,vec2((u*(width-1.)+.5)/width,.5),0.);
        if(t<0.){bins/=1.-t;bins.xz-=t;}
        vec3 sum=vec3(0.);float weights=0.;
        for(int i=0;i<2;i++){
          vec2 stats=i==0?bins.xy:bins.zw,g=slope+stats.x*along;
          vec3 n=normalize(vec3(-g.x,1.,-g.y)),r=reflect(-v,n);
          vec2 uv=vec2((atan(r.z,r.x)+skyAzimuth)*.159154943+.5,asin(clamp(r.y,-1.,1.))*.318309886+.5);
          float f=.5*(facetFresnel(v,g-stats.y*along)+facetFresnel(v,g+stats.y*along));
          vec3 incoming=skyRadianceScale*textureGrad(indirectSkyMap,uv,2.*stats.y*reflectedSkyFootprint(v,n,r,along),2.*reflectedSkyFootprint(v,n,r,across)).rgb;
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
            vec3 sky=skyRadianceScale*textureLod(indirectSkyMap,skyUV(second),log2(max(1.,float(textureSize(indirectSkyMap,0).y)*rms*.64))).rgb;
            incoming=mix(mix(waterLight,sky,waterFresnel(-dot(r,otherFace))),incoming,visibility);
          }
          sum+=f*incoming;
          weights+=f;
        }
        fresnel=.5*weights;
        return sum/weights;
      }
      ${windCoordinatesGLSL}
      ${activeLipGLSL}
      uniform sampler2D windMoments;
      float capillaryGlitter(vec2 water,float density,vec3 h,float vh){
        const float cell=.048,capillaryLength=.0027,solarSolidAngle=.000068;
        float count=pow(cell/capillaryLength,2.)*solarSolidAngle*density/max(.0001,4.*vh*h.y*h.y*h.y);
        vec2 uv=((water-vec2(.23,.035)*oceanTime)/cell+140.*h.xz/max(.06,h.y))/512.;
        vec4 samples=textureGrad(capillaryCounts,uv,dFdx(uv),dFdy(uv));
        float level=clamp(.5*log2(max(count,1.e-6)*32.),0.,3.);
        vec4 weights=max(vec4(0.),1.-abs(vec4(0.,1.,2.,3.)-level));
        vec2 group=(water-vec2(.84,.12)*oceanTime)*mat2(.78,.626,-.626,.78)/vec2(.42,.67)+12.*physicalPhases[0];
        group+=2.*vec2(seaNoise(group/11.),seaNoise(group/11.+31.7));
        vec4 groups=textureGrad(capillaryCounts,group/512.+.31,dFdx(group)/512.,dFdy(group)/512.);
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
      vec4 windSample(vec2 uv,mat2 axes,vec2 amplitude,inout vec3 covariance){
        vec3 mean=texture2D(windSeaMap,uv).rgb-.5;
        vec4 moments=texture2D(windMoments,uv);
        vec3 local=moments.rgb-mean.xyx*mean.xyy;
        local.xy=max(local.xy,vec2(0.));
        float limit=sqrt(local.x*local.y);
        local.z=clamp(local.z,-limit,limit);
        mat2 basis=mat2(axes[0]*amplitude.x,axes[1]*amplitude.y);
        mat2 rotated=basis*mat2(local.x,local.z,local.z,local.y)*transpose(basis);
        covariance+=vec3(rotated[0][0],rotated[1][1],rotated[0][1]);
        return vec4(basis*mean.xy,mean.z,moments.a);
      }
      vec3 windSea(vec2 chart,mat2 slopes,mat2 basis,out vec3 covariance){
        vec3 lost=vec3(0.),shortLost=vec3(0.);
        vec4 chop=windSample(chopUV(chart,oceanTime),mat2(1.),vec2(.62,.51),lost);
        vec2 envelope=shortWaveEnvelope(chop.w,max(length(dFdx(chart)),length(dFdy(chart))));
        vec4 ripple=windSample(rippleUV(chart,oceanTime),crossSea,envelope.x*rippleGain,shortLost);
        vec4 oblique=windSample(crossingUV(chart,oceanTime),crossing,envelope.x*crossingGain,shortLost);
        vec2 broadGain=1.+envelope.y*(rippleGain*(13./64.)*ripple.w+crossingGain*(29./64.)*oblique.w)/vec2(.62,.51);
        vec2 slope=broadGain*chop.xy+ripple.xy+oblique.xy;
        lost=lost*vec3(broadGain*broadGain,broadGain.x*broadGain.y)+shortLost;
        slope+=windSample((chart-vec2(.65,.07)*oceanTime)/2.7+.67,mat2(1.),vec2(.50,.43),lost).xy;
        slope+=windSample((chart*crossing-vec2(.36,.09)*oceanTime)/.88+.21,crossing,vec2(.27,.23),lost).xy;
        float stretch=1.-clamp((chop.z+.3*ripple.z)*.64,-.20,.19);
        vec2 gain=windRms*sqrt(.84)/(vec2(.2034,.1793)*stretch);
        mat2 gainBasis=mat2(slopes[0]*gain.x,slopes[1]*gain.y);
        mat2 filtered=gainBasis*mat2(lost.x,lost.z,lost.z,lost.y)*transpose(gainBasis);
        covariance=vec3(.16*windRms*windRms,0.)+vec3(filtered[0][0],filtered[1][1],filtered[0][1]);
        return vec3(basis*(gainBasis*slope),(.64*chop.z+.36*ripple.z)*6.7);
      }

      uniform sampler2D foamParcelMap,foamFilmMap;
      uniform float windCrestHeight;
      vec2 parcelDrift(float age,vec2 velocity){
        return vec2(windCrestHeight*(.65+1.45*(1.-exp(-2.8*age))),0.)+age*velocity;
      }
      float integratedBreakingFoam(vec2 p,vec2 water,vec2 chart,vec2 shear,float gust){
        vec4 band=physicalBands[PEAK_BAND];
        float phase=dot(band.xy,p)-band.z*oceanTime+physicalPhases[PEAK_BAND];
        vec2 uv=chopUV(chart,oceanTime);
        vec2 dx=dFdx(uv),dy=dFdy(uv);
        vec2 parcelUV=(windDomain(water,0.)+.75*shear)/vec2(12.,9.6);
        vec2 parcelDx=dFdx(parcelUV),parcelDy=dFdy(parcelUV);
        vec2 rippleDx=dFdx(chart)*crossSea/13.,rippleDy=dFdy(chart)*crossSea/13.;
        float footprint=256.*max(length(dx),length(dy));
        float blend=smoothstep(1.25,2.25,footprint);
        vec4 coverage=textureGrad(foamCoverageMap,uv,dx,dy);
        vec4 parcels=textureGrad(foamParcelMap,parcelUV,parcelDx,parcelDy);
        vec3 distance=abs(mod(phase,6.28318530718)*.47746483-vec3(0.,1.,2.));
        distance=min(distance,3.-distance);
        float exposure=mix(sqrt(gust),lipExposure(gust),.20),areaCoverage=exposure*dot(coverage.rgb,max(vec3(0.),1.-distance));
        const vec3 ages=vec3(.34,.46,.20);
        float mean=dot(textureLod(foamParcelMap,vec2(.5),8.).gba,ages);
        areaCoverage*=mix(1.,dot(parcels.gba,ages)/mean,.40);
        if(blend==1.)return areaCoverage;
        parcels=foamMass(parcels);
        float frequency=band.z-dot(band.xy,surfaceCurrent),steepness=band.w*length(band.xy);
        vec2 driftVelocity=(vec2(.14,0.)+.65*shear)*windStrength;
        float oldGust=windExposure(water-parcelDrift(foamLife,driftVelocity),oceanTime-foamLife);
        float oldExposure=mix(sqrt(oldGust),lipExposure(oldGust),.20);
        vec2 startChart,endChart=windDomain(water-parcelDrift(0.,driftVelocity),oceanTime);
        vec2 waveK=vec2(dot(band.xy,windDirection),dot(band.xy,vec2(-windDirection.y,windDirection.x)));
        float foam=0.,startAge=0.,invSpan=0.;
        for(int i=0;i<20;i++){
          float age=foamAge(float(i)),dt=foamAge(float(i+1))-age,t=oceanTime-age;
          vec2 drift=parcelDrift(age,driftVelocity);
          if(i%5==0){
            float endAge=foamAge(float(i+5));
            startAge=age;invSpan=1./(endAge-age);
            startChart=endChart;
            endChart=windDomain(water-parcelDrift(endAge,driftVelocity),oceanTime-endAge);
          }
          vec2 history=mix(startChart,endChart,(age-startAge)*invSpan);
          vec2 primary=chopUV(history,t),shortWave=rippleUV(history,t);
          float air;
          if(i<8){
            vec3 chop=textureGrad(windSeaMap,primary,dx,dy).rgb-.5;
            vec3 ripple=textureGrad(windSeaMap,shortWave,rippleDx,rippleDy).rgb-.5;
            air=windGroupActivity(windMoments,primary)*breakingAir(chop,ripple,steepness*sin(phase-dot(waveK,drift)+age*frequency));
          }else{
            float lod=log2(max(footprint,4.*(.35+.42*age)));
            air=textureLod(foamCoverageMap,primary,lod).a+.19*textureLod(foamCoverageMap,shortWave,lod+2.30).a;
          }
          air*=mix(exposure,oldExposure,age/foamLife);
          foam+=foamDeposit(air,parcelMass(parcels,age),age,dt);
        }
        return mix(1.-exp(-foam),areaCoverage,blend);
      }
      float crestCoverage(vec4 packet,float chop,float lace,float threshold,float phaseVariance,vec2 water,vec2 shear,vec2 dx,vec2 dy){
        float amplitude=length(packet.xy);
        vec2 phase=packet.xy/max(.001,amplitude);
        float breaking=smoothstep(threshold-.55,threshold+.38,amplitude);
        float lipWidth=.14+.17*breaking;
        float width=sqrt(lipWidth*lipWidth+phaseVariance);
        float crossing=packet.w*.85+chop*.70;
        float pieces=smoothstep(-.74,.78,crossing);
        float age=clamp(atan(phase.y,phase.x+.00001)/physicalBands[PEAK_BAND].z,0.,2.6);
        const vec2 scale=vec2(21.,32.);
        vec2 flow=vec2(.22,0.)+vec2(2.1,.74)*shear;
        vec4 film=textureGrad(foamFilmMap,(water-age*flow)/scale,dx/scale,dy/scale);
        float offset=(phase.y+.10+.22*clamp(crossing,-1.8,1.8)+.32*(film.g-.58))/width;
        float lip=max(0.,phase.x)*exp(-.5*offset*offset)*lipWidth/width;
        float trail=pow(max(0.,dot(phase,vec2(.72,.694))),6.);
        float front=(.06+.94*pieces)*lip;
        front*=mix(film.r,1.,smoothstep(.40,.90,front));
        float tail=.76*(.16+.84*pieces)*lace*trail*filmAtAge(film,age/2.6);
        return breaking*(front+tail);
      }
      float groupWhitecaps(vec4 packet,vec2 p,vec2 dx,vec2 dy,vec3 v,float chop,float holes,float windPatch,vec2 water,vec2 shear,mat2 axes){
        float threshold=sqrt(max(.45,breakingGroup.x-6.82*log(windPatch)));
        float mean=breakingGroup.y*pow(windPatch,3.41);
        float lace=smoothstep(-.8,1.05,chop+1.1*(holes-.5));
        vec2 phaseNormal=vec2(-packet.y,packet.x)/max(.0625,dot(packet.xy,packet.xy));
        vec2 span=vec2(dot(phaseNormal,dFdx(packet.xy)),dot(phaseNormal,dFdy(packet.xy)));
        vec2 wx=dx*axes,wy=dy*axes;
        float coverage=crestCoverage(packet,chop,lace,threshold,dot(span,span)/12.,water,shear,wx,wy);
        coverage=mix(mean,coverage,smoothstep(.035,.65,packet.z));
        bool alongX=dot(dx,dx)>dot(dy,dy);
        vec2 major=alongX?dx:dy,minor=alongX?dy:dx;
        float phaseSpan=length(physicalBands[PEAK_BAND].xy)*length(major);
        float blend=smoothstep(.58,1.5,phaseSpan);
        if(blend==0.)return coverage;
        if(phaseSpan>=32.)return mean;
        vec4 s=vec4(0.),c=vec4(0.),crossing=vec4(0.),slopeToEye=vec4(0.);
        float resolved=0.;
        vec2 cellWidth2=vec2(.0625*dot(major,major),dot(minor,minor));
        for(int i=0;i<WAVE_COUNT;i++){
          vec4 b=physicalBands[i];
          vec2 w=packetWeights[i].xy;
          float step=dot(b.xy,major);
          vec2 q2=wavePhaseWidth2(b.xy,vec2(.25*step,dot(b.xy,minor)),cellWidth2);
          float span2=max(q2.x,q2.y);
          if(w.x+w.y<.015 || span2>=9.61)continue;
          float footprint=sqrt(span2);
          float transfer=(1.-smoothstep(1.2,3.1,footprint))*exp(-footprint*footprint/24.);
          vec4 phases=dot(b.xy,p)-b.z*oceanTime+physicalPhases[i]+vec4(-.375,-.125,.125,.375)*step;
          vec4 sine=sin(phases)*transfer,cosine=cos(phases)*transfer;
          s+=w.x*sine;c+=w.x*cosine;crossing+=w.y*sine;
          resolved+=.5*w.x*w.x*transfer*transfer;
          slopeToEye+=b.w*dot(b.xy,v.xz)*cosine;
        }
        vec4 projected=max(vec4(.002),v.y-slopeToEye),foam;
        vec2 longAxis=major*axes,shortAxis=minor*axes;
        for(int j=0;j<4;j++){
          vec2 parcel=water+(.25*float(j)-.375)*longAxis;
          foam[j]=crestCoverage(vec4(s[j],c[j],resolved,crossing[j]),chop,lace,threshold,.012,parcel,shear,.25*longAxis,shortAxis);
        }
        float area=dot(foam,projected)/dot(projected,vec4(1.));
        area=mix(mean,area,smoothstep(.05,.72,resolved)*(1.-smoothstep(20.,32.,phaseSpan)));
        return mix(coverage,area,blend);
      }
      void main() {
        vec2 p = surfacePosition.xz;
        vec3 toEye = cameraPosition-surfacePosition;
        float range = length(toEye);
        vec3 v = normalize(toEye);
        #ifdef BREAKER_BODY
        vec2 wavePoint = waveDomain(p);
        #else
        vec2 wavePoint = waveDomain(gridPoint);
        #endif
        vec2 dx = dFdx(wavePoint), dy = dFdy(wavePoint);
        float pixelSpan = max(length(dx),length(dy));
        vec2 orbit;vec3 lostVariance,relief;vec4 packet;
        vec3 swell = swellWaves(wavePoint,dx,dy,orbit,lostVariance,relief,packet);
        #ifdef WATER_GRID_WIDTH
        swell+=meshScatter;orbit=meshOrbit;
        #endif
        #ifndef BREAKER_BODY
        if(physicalWaveSpectrum){
          vec2 a=dFdx(p),b=dFdy(p),dh=vec2(dot(swell.yz,dx),dot(swell.yz,dy));
          swell.yz=(dh.x*vec2(b.y,-b.x)+dh.y*vec2(-a.y,a.x))/(a.x*b.y-a.y*b.x);
        }
        #endif
        vec4 hull=physicalWaveSpectrum?hullWaves(wavePoint,dx,dy):vec4(0.);
        mat2 windAxes=mat2(windDirection,vec2(-windDirection.y,windDirection.x));
        vec3 covariance=vec3(0.);
        vec2 materialPoint=p-orbit;
        vec2 water=(materialPoint-surfaceCurrent*oceanTime)*windAxes;
        mat2 chartSlopes;
        vec2 chart=windChart(water,oceanTime,false,chartSlopes);
        float patchDetail=1.-smoothstep(14.,74.,pixelSpan);
        chartSlopes=mat2(1.)+patchDetail*(chartSlopes-mat2(1.));
        float windPatch=1.+patchDetail*(windExposure(water,oceanTime)-1.);
        vec3 chop=physicalWaveSpectrum?windSea(chart,chartSlopes,windAxes,covariance):vec3(0.);
        float groupRange=smoothstep(32.,128.,length(toEye.xz));
        float roughnessGain=mix(mix(1.,windPatch,.45),windPatch*clamp(1.+.56*(.5*dot(packet.xy,packet.xy)-packet.z),.49,2.4),groupRange);
        chop.xy*=sqrt(roughnessGain);
        covariance*=roughnessGain;
        covariance+=lostVariance;
        vec2 slope=swell.yz+hull.yz+(physicalWaveSpectrum?chop.xy:rippleSlope(wavePoint,dx,dy));
        vec3 n = normalize(vec3(-slope.x,1.,-slope.y));
        #ifdef BREAKER_BODY
        vec3 span=dFdx(surfacePosition)*dFdy(breakerProfile.w)-dFdy(surfacePosition)*dFdx(breakerProfile.w);
        if(dot(span.xz,windAxes[1])<0.)span=-span;
        span.y+=dot(chop.xy,span.xz);
        vec2 run=windAxes*normalize(chartSlopes[0])*breakerProfile.x;
        n=normalize(cross(span,vec3(run.x,breakerProfile.y+dot(chop.xy,run),run.y)));
        if(dot(v,n)<0.)n=-n;
        slope=-n.xz/max(.10,n.y);
        #endif
        vec3 color;

        if (cameraPosition.y <= cameraWaterline) {
          vec3 above = refract(-v,-n,1.333);
          float depth=cameraWaterline-cameraPosition.y;
          if(physicalWaveSpectrum){
            vec3 scatter=underwaterLight(-v,depth,turbidity,sunDirection);
            vec3 boundary=underwaterLight(reflect(-v,-n),0.,turbidity,sunDirection);
            if(dot(above,above)>0.){
              float r=waterFresnel(dot(above,n));
              boundary=mix(skyRadiance(above),boundary,r);
            }
            vec3 absorb=mix(vec3(.82,.37,.23),vec3(2.3,1.6,1.2),turbidity);
            color=mix(scatter,boundary,exp(-range*absorb));
          }else{
            color=vec3(.019,.070,.142);
            if(dot(above,above)>.01)
              color=mix(color,skyRadiance(normalize(above)),exp(-depth*mix(.36,1.45,turbidity))*(.23+.65*smoothstep(0.,.12,above.y)));
          }
        } else {
          float sunVisible = getShadowMask();
          float cosView = clamp(dot(n,v),0.,1.);
          float fresnel = .0204 + .9796*pow(1.-cosView,5.);
          float displacement=physicalWaveSpectrum?min(5.,.28+.21*range):min(.62,.10+.14*range);
          vec3 shifted = surfacePosition + vec3(n.x,0.,n.z)*displacement;
          vec4 projected = reflectionMatrix*vec4(shifted,1.);
          vec2 uv = projected.xy/max(.001,projected.w)*.5+.5;
          float frameEdge = min(min(uv.x,uv.y),1.-max(uv.x,uv.y));
          float blur = max(smoothstep(4.,55.,range),smoothstep(.018,.20,pixelSpan));
          // The capture contains objects against transparent black. The photographed
          // sky is sampled with the actual wave normal, not a flat mirrored camera.
          vec4 reflectedScene;
          if(physicalWaveSpectrum){
            vec4 plane=reflectionMatrix*vec4(surfacePosition,1.);
            vec2 texel=.5*plane.xy/max(.001,plane.w)*vec2(textureSize(reflectionMap,0));
            float footprint=max(length(dFdx(texel)),length(dFdy(texel)));
            reflectedScene=textureLod(reflectionMap,clamp(uv,0.,1.),log2(max(1.,footprint))+1.+1.8*blur);
          }else reflectedScene=texture2D(reflectionMap,clamp(uv,0.,1.),1.8*blur);
          float reflectionWeight=reflectedScene.a*smoothstep(.0,.065,frameEdge);
          vec3 objectRadiance=reflectedScene.rgb/max(.001,reflectedScene.a);
          float opticalDepth=range*marineExtinction;
          float distanceHaze=physicalWaveSpectrum?1.-exp(-opticalDepth*opticalDepth):smoothstep(80.,horizonHazeDistance,range);

          vec3 scatter = mix(vec3(.008,.035,.065),vec3(.020,.057,.092),turbidity);
          vec3 face=n;
          vec3 extinction = mix(vec3(.82,.37,.23),vec3(2.3,1.6,1.2),turbidity);
          if(physicalWaveSpectrum){
            #ifndef BREAKER_BODY
            vec2 faceSlope=swell.yz+hull.yz+.32*chop.xy;
            face=normalize(vec3(-faceSlope.x,1.,-faceSlope.y));
            #endif
            vec2 skyline=relief.yz/lightReach;
            float sunSlope=sunDirection.y/max(.001,length(sunDirection.xz));
            sunVisible*=smoothstep(-.035,.035,sunSlope-max(skyline.x,skyline.y));
            float mu=max(0.,dot(face,sunDirection));
            float underwaterCos=sqrt(1.-(1.-mu*mu)/(1.333*1.333));
            vec3 beam=solarIrradiance*(sunVisible*mu*(1.-waterFresnel(mu))*.31831);
            beam*=exp(clamp(relief.x,-.7,.7)-extinction*clamp(relief.y,-.9,1.8)/underwaterCos);
            float crest=smoothstep(-.15,.32,swell.x+hull.x+.13*chop.z);
            float forward=max(0.,dot(-v,sunDirection));
            vec3 body=mix(vec3(.005,.012,.023),vec3(.012,.025,.045),turbidity);
            scatter=body*(skyOnFace(face)+beam)+beam*vec3(.006,.037,.046)*crest*forward*forward;
          }else scatter*=mix(.60,1.,sunVisible);
          vec3 reflectedSky=physicalWaveSpectrum?oceanSkyReflection(v,slope,-face.xz/max(.12,face.y),covariance,windAxes,scatter,fresnel):skyReflection(reflect(-v,n),blur);
          #ifdef BREAKER_BODY
          float upright=smoothstep(.12,.58,n.y);
          reflectedSky=mix(skyReflection(reflect(-v,n),blur),reflectedSky,upright);
          fresnel=mix(waterFresnel(cosView),fresnel,upright);
          #endif
          if(physicalWaveSpectrum)reflectedSky*=mix(vec3(.31,.36,.42),vec3(.80,.93,1.),min(1.,1.6*fresnel));
          vec3 reflection=mix(reflectedSky,objectRadiance,reflectionWeight);
          vec3 transmission = scatter;
          float refractionWeight = smoothstep(.09,.30,v.y)*(physicalWaveSpectrum?
            1.-smoothstep(.35,1.5,pixelSpan):1.-smoothstep(4.,14.,range));
          if (refractionEnabled > .5 && refractionWeight > 0.) {
            vec3 broadNormal = normalize(vec3(-.52*swell.y,1.,-.52*swell.z));
            vec3 refractedRay = refract(-v,broadNormal,1./1.333);
            vec3 refracted = transmittedLight(surfacePosition,refractedRay,scatter,extinction);
            transmission = mix(scatter,refracted,refractionWeight);
          }
          vec3 halfVector=normalize(v+sunDirection);
          float solarCos=max(0.,dot(v,halfVector));
          float solarFresnel=physicalWaveSpectrum?waterFresnel(solarCos):.0204+.9796*pow(1.-solarCos,5.);
          vec3 glint;
          if(physicalWaveSpectrum){
            vec2 mismatch=(slope+halfVector.xz/max(.06,halfVector.y))*windAxes;
            float determinant=covariance.x*covariance.y-covariance.z*covariance.z;
            float exponent=dot(covariance.yx,mismatch*mismatch)-2.*covariance.z*mismatch.x*mismatch.y;
            float density=exp(-.5*exponent/determinant)/(6.28318*sqrt(determinant));
            float distribution=density/max(.04,pow(halfVector.y,4.));
            float visibleArea=max(0.,v.y)*(1.+hiddenProjectedArea(sunDirection,windAxes,covariance)/sunDirection.y)+hiddenProjectedArea(v,windAxes,covariance);
            glint=solarIrradiance*solarFresnel*distribution/max(.0001,4.*visibleArea);
            glint*=capillaryGlitter(chart,density,halfVector,solarCos);
          }else{
            float halfAngle=max(0.,dot(n,halfVector));
            float normalLight=max(0.,dot(n,sunDirection));
            vec3 normalDx=dFdx(n),normalDy=dFdy(n);
            float variance=max(dot(normalDx,normalDx),dot(normalDy,normalDy));
            float alphaSquared=clamp(.00016+.35*variance+.003*blur,.00016,.025);
            float denominator=halfAngle*halfAngle*(alphaSquared-1.)+1.;
            float distribution=alphaSquared/(3.14159265*denominator*denominator);
            float viewMask=2.*cosView/max(.001,cosView+sqrt(alphaSquared+(1.-alphaSquared)*cosView*cosView));
            float lightMask=2.*normalLight/max(.001,normalLight+sqrt(alphaSquared+(1.-alphaSquared)*normalLight*normalLight));
            glint=solarIrradiance*solarFresnel*distribution*viewMask*lightMask/max(.004,4.*cosView);
          }
          glint*=sunVisible*(physicalWaveSpectrum?1.:1.-distanceHaze);

          vec2 pileDelta=p-pileCenters[0];
          float pileDistance=length(pileDelta),pileEdge=pileDistance-pileRadius;
          vec2 outward=pileDelta/max(.001,pileDistance);
          float foam;
          vec2 shear=texture2D(windSeaMap,water/15.7+.29).rg-.5;
          vec2 parcel=water+1.6*shear;
          #ifdef BREAKER_BODY
          vec4 film=texture2D(foamParcelMap,parcel/3.25);
          float column=breakerProfile.z;
          foam=1.-exp(-column*(.19+2.4*film.r+.48*min(1.,column)));
          #else
          if(physicalWaveSpectrum){
            float crest=smoothstep(-.04,.22,swell.x+.12*chop.z);
            float boil=seaNoise(p*1.8+vec2(.18,-.12)*oceanTime);
            float collar=exp(-pow((pileEdge-.12-.42*crest*boil)/(.08+.28*crest),2.));
            float windFace=.32+.68*smoothstep(-.5,.65,-dot(outward,windDirection));
            foam=crest*collar*(.22+.66*boil)*windFace;
            float bubbles=texture2D(windSeaMap,(parcel+.28*(chop.xy*windAxes))/3.25).a;
            float holes=smoothstep(.39,.83,bubbles);
            foam*=.19+1.42*holes;
            foam=max(foam,propellerFoam(p,chop.z));
            foam=max(foam,hull.w*(.12+.63*holes)*(.45+.55*boil));
            float film=integratedBreakingFoam(p,water,chart,shear,windPatch);
            float filmTransmission=1.-waterFresnel(clamp(dot(face,v),0.,1.));
            foam=max(foam,film*mix(filmTransmission,1.,smoothstep(.55,.92,film)));
            foam=max(foam,groupRange*groupWhitecaps(packet,wavePoint,dx,dy,v,chop.z,holes,windPatch,parcel,shear,windAxes));
          }else{
            float windward=smoothstep(-.28,.68,dot(outward,vec2(-.923,-.385)));
            vec2 foamUV=p*vec2(28.,35.)+vec2(-.30,-.11)*oceanTime;
            float froth=seaNoise(foamUV+2.*seaNoise(p*8.-oceanTime*.13));
            float fragments=smoothstep(.46,.76,froth);
            float push=.014+.025*(.5+.5*sin(oceanTime*1.9+dot(p,vec2(3.2,1.4))));
            float wash=exp(-pow((pileEdge-push)/.036,2.));
            foam=wash*fragments*windward*smoothstep(-.01,.018,swell.x)*.70;
            // Sparse trails follow the lee flow; there is no uniform white ring.
            vec2 lee=vec2(dot(pileDelta,vec2(.923,.385)),dot(pileDelta,vec2(-.385,.923)));
            float tail=smoothstep(.68,.78,lee.x)*(1.-smoothstep(.82,1.14,lee.x));
            tail*=exp(-pow((abs(lee.y)-.22)/.11,2.));
            foam=max(foam,tail*fragments*.13);
            if(range<12.)foam=max(foam,wakeFoam(p));
            foam*=(1.-smoothstep(9.,28.,range))*(1.-smoothstep(.02,.10,pixelSpan));
          }

          #endif
          color = mix(transmission,reflection,fresnel) + glint;
          vec3 foamLight=physicalWaveSpectrum?litFoam(face,sunVisible):vec3(.66,.75,.73)*mix(.62,1.,sunVisible);
          #ifdef BREAKER_BODY
          foamLight+=.55*(.5-.5*face.y)*(.066*skyDiffuse+.934*scatter);
          #endif
          color=mix(color,foamLight,clamp(foam,0.,1.));
          if (distanceHaze > 0.) {
            vec3 direction=normalize(vec3(-v.x,.01,-v.z));
            vec3 horizon=physicalWaveSpectrum?horizonLight(direction):skyRadiance(direction);
            color=mix(color,horizon,distanceHaze*(physicalWaveSpectrum?1.:.94));
          }
        }
        gl_FragColor = vec4(color,1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });

  const offshore=options.fullScale,spokes=480;
  const radii=[0];
  if(offshore){
    for(let i=1;i<=80;i++)radii.push(i*.4);
    for(let i=1;i<=156;i++){
      const u=(32/832)*((16000/16800)/(32/832))**(i/156);
      radii.push(800*u/(1-u));
    }
  }
  const geometry=new T.PlaneGeometry(2,2,offshore?spokes:192,offshore?radii.length-1:192);
  geometry.rotateX(-Math.PI/2);
  const positions=geometry.attributes.position,cells=new Float32Array(2*positions.count);
  if(offshore){
    for(let ring=0;ring<radii.length;ring++){
      const r=radii[ring],dr=(radii[Math.min(ring+1,radii.length-1)]-radii[Math.max(ring-1,0)])*.5;
      const chord=r===0?dr:2*r*Math.sin(Math.PI/spokes);
      for(let j=0;j<=spokes;j++){
        const i=ring*(spokes+1)+j,angle=j*2*Math.PI/spokes;
        positions.setXYZ(i,r*Math.cos(angle),0,-r*Math.sin(angle));
        cells[2*i]=dr;cells[2*i+1]=chord;
      }
    }
  }else{
    const spread=value=>3.8*value+700*value**9;
    const cellWidth=value=>.5*(spread(Math.min(1,value+1/96))-spread(Math.max(-1,value-1/96)));
    for(let i=0;i<positions.count;i++){
      const x=positions.getX(i),z=positions.getZ(i);
      cells[2*i]=cellWidth(x);cells[2*i+1]=cellWidth(z);
      positions.setXYZ(i,spread(x),0,spread(z));
    }
  }
  geometry.setAttribute('waveCell',new T.BufferAttribute(cells,2));
  const surface = new T.Mesh(geometry, material);
  surface.frustumCulled = false;
  surface.receiveShadow = true;
  surface.renderOrder = 3;
  return surface;
}

export async function createMarineEnvironment(scene, renderer, piles, options={}) {
  const skyAzimuth=options.fullScale&&options.weather==='clear'?2.92:0;
  const [{sky,indirectSky,lighting,skyDiffuse,skyIrradiance},windMap,segments]=await Promise.all([loadSky(options.weather,skyAzimuth),
    options.fullScale?new T.TextureLoader().loadAsync('./assets/offshore/wind-sea.png'):null,
    options.fullScale?new T.FileLoader().setResponseType('arraybuffer').loadAsync('./assets/offshore/wind-crest-segments.bin'):null]);
  if(windMap){
    windMap.flipY=false;
    windMap.wrapS=windMap.wrapT=T.RepeatWrapping;
    windMap.anisotropy=Math.min(8,renderer.capabilities.getMaxAnisotropy());
    for(const map of [options.windMoments,options.foamParcels]){
      map.wrapS=map.wrapT=T.RepeatWrapping;
      map.magFilter=T.LinearFilter;map.minFilter=T.LinearMipmapLinearFilter;
      map.anisotropy=windMap.anisotropy;
    }
  }
  sunDirection.fromArray(lighting.sunDirection).applyAxisAngle(new T.Vector3(0,1,0),skyAzimuth).normalize();
  sunRight.set(sunDirection.z,0,-sunDirection.x).normalize();
  sunUp.crossVectors(sunDirection,sunRight);
  const hdrTargets = renderer.extensions.has('EXT_color_buffer_float');
  if (hdrTargets) {
    const filter = new T.PMREMGenerator(renderer);
    scene.environment = filter.fromEquirectangular(indirectSky).texture;
    scene.environmentIntensity = lighting.radianceScale;
    scene.environmentRotation.y=skyAzimuth;
    filter.dispose();
  }
  const physicalSpectrum=options.waveBands??[{kx:0,ky:0,omega:0,amplitude:0,phase:0}];
  const peakOmega=options.fullScale?2*Math.PI/options.seaWeather.wavePeriodS:0;
  const peak=physicalSpectrum.reduce((best,b,i)=>Math.abs(b.omega-peakOmega)<Math.abs(physicalSpectrum[best].omega-peakOmega)?i:best,0);
  const waveDefines={WAVE_COUNT:physicalSpectrum.length,PEAK_BAND:peak,physicalWaveSpectrum:Boolean(options.fullScale),PILE_DIFFRACTION:options.pileDiffraction?1:0};
  const crestLimit=physicalSpectrum.reduce((sum,band)=>sum+1.16*band.amplitude,0)+(options.pileDiffraction?.crestBoundM??0);
  const windSpeed=options.fullScale?options.seaWeather.windSpeed10mMps*1.25**.11:0;
  const windStrength=Math.sqrt(windSpeed/5.5),peakWave=physicalSpectrum[peak],current=options.seaWeather?.currentMps??[0,0];
  const from=(options.fullScale?options.seaWeather.windFromDeg:0)*Math.PI/180;
  const windDirection=new T.Vector2(-Math.sin(from),Math.cos(from));
  const towardSun=new T.Vector2(sunDirection.x,sunDirection.z).normalize();
  const transmittedSine=Math.hypot(sunDirection.x,sunDirection.z)/1.333;
  const lightReach=new T.Vector2(1.8*transmittedSine/Math.sqrt(1-transmittedSine**2),.9/Math.max(.06,Math.hypot(peakWave.kx,peakWave.ky)));
  const sunSteps=physicalSpectrum.map(({kx,ky})=>{
    const k=kx*towardSun.x-ky*towardSun.y,a=k*lightReach.x,b=k*lightReach.y;
    return new T.Vector4(Math.cos(a)-1,Math.sin(a),Math.cos(b)-1,Math.sin(b));
  });
  const packetWeights=physicalSpectrum.map(({kx,ky,omega,amplitude})=>{
    const k=Math.hypot(kx,ky),along=kx*windDirection.x-ky*windDirection.y;
    const alignment=k>0?Math.max(0,along/k):0;
    const steepness=amplitude*k*(1-T.MathUtils.smoothstep(omega,1.6*peakOmega,2.7*peakOmega));
    const primary=alignment**4;
    const airProjection=kx*sunDirection.x-ky*sunDirection.z;
    const mu=Math.sqrt(1-transmittedSine**2);
    const focus=1.8*(1.-sunDirection.y/(1.333*mu))*(k*k+(airProjection/(1.333*mu))**2)*Math.exp(-.5*(.85*k)**2);
    return new T.Vector3(steepness*primary,steepness*(1-primary),amplitude*focus);
  });
  const rms=axis=>Math.SQRT1_2*Math.hypot(...packetWeights.map(w=>w[axis]))||1;
  const packetRms=new T.Vector3(rms('x'),rms('y'),1);
  const whitecapFraction=3.84e-6*(options.seaWeather?.windSpeed10mMps??0)**3.41;
  const film=windMap?foamFilmTexture(windMap):null,parcels=options.foamParcels??null;
  const foamCoverageTarget=windMap?bakeFoamCoverage(renderer,windMap,options.windMoments,parcels,windStrength,
    peakWave.amplitude*Math.hypot(peakWave.kx,peakWave.ky),
    peakWave.omega-peakWave.kx*current[0]-peakWave.ky*current[1],
    peakWave.kx*windDirection.x-peakWave.ky*windDirection.y,hdrTargets):null;
  const shortWaveVariance=physicalSpectrum.reduce((sum,b)=>b.omega>=Math.PI ? sum+.5*(1+.16**2)*b.amplitude**2 : sum,0);
  const shortVariance=new T.Vector2(.00316*windSpeed,.003+.00192*windSpeed);
  const orbitalFactors=physicalSpectrum.map(({kx,ky,amplitude,orbit,harmonicOrbit})=>{
    const x=kx*windDirection.x-ky*windDirection.y,y=-kx*windDirection.y-ky*windDirection.x;
    const sx=Math.SQRT1_2*amplitude*x,sy=Math.SQRT1_2*amplitude*y;
    shortVariance.x-=1.1024*sx*sx;shortVariance.y-=1.1024*sy*sy;
    return new T.Vector4(orbit,harmonicOrbit,sx,sy);
  });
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
  const uniforms = {
    skyDiffuse:{value:skyDiffuse},
    skyIrradiance:{value:skyIrradiance},
    lightReach:{value:lightReach},sunSteps:{value:sunSteps},
    skyMap: {value: sky},
    indirectSkyMap: {value: indirectSky},
    windSeaMap:{value:windMap},
    foamFilmMap:{value:film},
    foamParcelMap:{value:parcels},
    foamCoverageMap:{value:foamCoverageTarget?.texture??null},
    pileDiffractionMap:{value:pileDiffractionMap},...scatterUniforms,
    windMoments:{value:options.windMoments??null},
    windStrength:{value:windStrength},
    packetWeights:{value:packetWeights.map(w=>w.divide(packetRms))},
    breakingGroup:{value:new T.Vector2(-2*Math.log(T.MathUtils.clamp(9*whitecapFraction,1e-8,.8)),whitecapFraction)},
    windCrestHeight:{value:4*Math.sqrt(shortWaveVariance)},
    shoulderCos:{value:physicalSpectrum.map(b=>Math.cos(1.62*(b.kx*windDirection.x-b.ky*windDirection.y)))},
    windDirection:{value:windDirection},
    windRms:{value:new T.Vector2(Math.sqrt(Math.max(.0001,shortVariance.x)),Math.sqrt(Math.max(.0001,shortVariance.y)))},
    surfaceCurrent:{value:options.fullScale?new T.Vector2(options.seaWeather.currentMps[0],-options.seaWeather.currentMps[1]):new T.Vector2()},
    skyAzimuth:{value:skyAzimuth},
    marineExtinction:{value:0},
    skyRadianceScale: {value: lighting.radianceScale},
    sunDirection: {value: sunDirection},
    solarIrradiance: {value: new T.Vector3(...lighting.sunIrradiance)},
    oceanTime: {value: 0},
    physicalBands: {value: physicalSpectrum.map(b=>new T.Vector4(b.kx,-b.ky,b.omega,b.amplitude))},
    physicalPhases: {value: physicalSpectrum.map(b=>b.phase)},
    orbitalFactors:{value:orbitalFactors},
    turbidity: {value: .27},
    waterLevel: {value: 0},
    cameraWaterline: {value: 0},
    horizonHazeDistance: {value: options.fullScale ? 8000 : 620},
  };
  const type = hdrTargets ? T.HalfFloatType : T.UnsignedByteType;
  const reflectionOptions = {type, generateMipmaps: true, minFilter: T.LinearMipmapLinearFilter};
  const reflection = new T.WebGLRenderTarget(1, 1, reflectionOptions);
  const bowReflection = new T.WebGLRenderTarget(1, 1, reflectionOptions);
  const submerged = new T.WebGLRenderTarget(1, 1, {type, depthTexture: new T.DepthTexture(1,1)});
  const bowSubmerged = new T.WebGLRenderTarget(1, 1, {type, depthTexture: new T.DepthTexture(1,1)});
  const mirror = new T.PerspectiveCamera();
  const reflectClip = new T.Plane(new T.Vector3(0,1,0));
  const reflectPlanes = [reflectClip];
  const submergedClip = new T.Plane(new T.Vector3(0,-1,0));
  const submergedPlanes = [submergedClip];
  const mirrorAim = new T.Vector3();
  const dome = skyDome(uniforms);
  if(options.fullScale)dome.renderOrder=4;
  const sea = waterSurface(uniforms, reflection, submerged, piles, options, waveDefines);
  const seaUniforms = sea.material.uniforms;
  if(options.fullScale)sea.material.defines={...waveDefines,WATER_GRID_WIDTH:sea.geometry.parameters.widthSegments+1};
  const updateGrid=options.fullScale?cacheWaterGrid(renderer,sea):null;
  let spill,bowViewHeight;
  if(segments){
    const orbit=physicalSpectrum.reduce((sum,b)=>sum+b.amplitude*Math.hypot(b.kx,b.ky)*(b.orbit+b.harmonicOrbit),0);
    spill=crestSpill(new Uint16Array(segments),sea,waveDefines,(windWarpMargin+Math.hypot(2.3+orbit+(options.pileDiffraction?.orbitBoundM??0),1.+crestLimit)).toFixed(3));
    sea.add(spill);
  }
  const fill = new T.HemisphereLight(0xd9e8ff,0x24384c,hdrTargets ? 0 : 1.10);
  const energy = Math.max(...lighting.sunIrradiance);
  const sun = new T.DirectionalLight(new T.Color(...lighting.sunIrradiance.map(value => value/energy)),energy);
  sun.castShadow = true;
  const shadowResolution=options.fullScale&&options.quality==='optimized'?2048:shadowSize;
  sun.shadow.mapSize.set(shadowResolution, shadowResolution);
  sun.shadow.camera.near = .5;
  sun.shadow.camera.far = 70;
  sun.shadow.normalBias = .0003;
  sun.shadow.bias = -.000012;
  sun.shadow.radius = 2;
  sun.shadow.intensity = 1;
  scene.add(dome, sea, fill, sun, sun.target);
  scene.fog = new T.FogExp2(airColor, .003);
  const lightBasis=new T.Matrix4().makeBasis(sunRight,sunUp,sunDirection),toLight=lightBasis.clone().transpose();
  const siteBounds=new T.Box3(),shadowBounds=new T.Box3(),boatLight=new T.Vector3();
  if(options.fullScale){
    const hub=options.shadowSite.getObjectByName('rotor').getWorldPosition(new T.Vector3()).applyMatrix4(toLight);
    siteBounds.setFromObject(options.shadowSite).applyMatrix4(toLight);
    siteBounds.union(new T.Box3().setFromCenterAndSize(hub,new T.Vector3(240,240,240)));
  }

  function setView(camera) {
    const tide = uniforms.waterLevel.value;
    dome.position.copy(camera.position);
    sea.position.set(camera.position.x,tide,camera.position.z);
    const underwater = camera.position.y <= uniforms.cameraWaterline.value;
    if(spill)spill.visible=!underwater && camera.position.y-tide<128.;
    dome.visible = options.fullScale || !underwater;
    scene.background = underwater ? waterColor : airColor;
    scene.fog.color.copy(scene.background);
    scene.fog.density = underwater ? .115 + .53*uniforms.turbidity.value : .003;
  }

  return {
    uniforms:seaUniforms,waveDefines,
    setView,
    setWake(index, position, velocity) {
      seaUniforms.boatWakes.value[index].set(position.x,position.z,velocity.x,velocity.z);
    },
    setWakeTrail(now,history,current) {
      const u=seaUniforms,b=u.wakeBounds.value;
      b.set(Infinity,Infinity,-Infinity,-Infinity);
      u.wakeLength.value=1+history.length;
      [now,...history].forEach((sample,i)=>{
        const age=now.time-sample.time,points=u.wakeTrail.value[i],power=u.wakeDrive.value[i];
        sample.positions.forEach((p,j)=>{
          const rpm=sample.drive[j],wash=2.8*u.vesselScale.value*rpm*(1.-Math.exp(-age*.58));
          const x=p.x+current[0]*age-Math.cos(sample.heading)*wash;
          const z=p.z-current[1]*age+Math.sin(sample.heading)*wash;
          points.setComponent(2*j,x);points.setComponent(2*j+1,z);
          power.setComponent(j,Math.abs(rpm)*Math.exp(-age*.32));
          b.x=Math.min(b.x,x-3.5*u.vesselScale.value);b.y=Math.min(b.y,z-3.5*u.vesselScale.value);
          b.z=Math.max(b.z,x+3.5*u.vesselScale.value);b.w=Math.max(b.w,z+3.5*u.vesselScale.value);
        });
      });
    },
    lightSeabed(material) {
      material.onBeforeCompile = shader => {
        shader.uniforms.oceanTime = uniforms.oceanTime;
        shader.uniforms.waterLevel = uniforms.waterLevel;
        shader.uniforms.turbidity = uniforms.turbidity;
        shader.vertexShader = 'varying vec3 bedPoint;\n' + shader.vertexShader.replace(
          '#include <worldpos_vertex>',
          '#include <worldpos_vertex>\nbedPoint = (modelMatrix * vec4(transformed,1.)).xyz;',
        );
        shader.fragmentShader = `
          varying vec3 bedPoint;
          uniform float oceanTime;
          uniform float waterLevel;
          uniform float turbidity;
        ` + shader.fragmentShader.replace('#include <opaque_fragment>', /* glsl */ `
          float bedDepth = max(0., waterLevel-bedPoint.y);
          vec2 bedUV = bedPoint.xz*5.;
          float crestA = sin(bedUV.x+bedUV.y*.64+sin(bedUV.y*.9+oceanTime*.72)-oceanTime*.58);
          float crestB = sin(bedUV.y-bedUV.x*.67+sin(bedUV.x*.84-oceanTime*.61)+oceanTime*.47);
          float caustic = pow(max(0.,1.-abs(crestA+crestB)),6.);
          float sunlight = exp(-bedDepth*mix(.39,1.60,turbidity));
          outgoingLight *= mix(vec3(.37,.57,.81),vec3(.87,.96,1.),sunlight);
          outgoingLight += reflectedLight.directDiffuse*caustic*sunlight*.40;
          #include <opaque_fragment>
        `);
      };
    },
    resize(width, height, bowWidth = width, bowHeight = height) {
      bowViewHeight=bowHeight;
      const views = [[width, height, reflection, submerged], [bowWidth, bowHeight, bowReflection, bowSubmerged]];
      for (const [w, h, reflected, refracted] of views) {
        const longest = Math.max(w, h, 1);
        const reflectionMax = options.fullScale ? (options.quality==='reference' ? 2048 : 960) : 1280;
        const refractionMax = options.fullScale ? (options.quality==='reference' ? 1200 : 640) : 900;
        const reflectionScale = Math.min(.75, reflectionMax / longest);
        const refractionScale = Math.min(.60, refractionMax / longest);
        reflected.setSize(Math.max(1, Math.round(w * reflectionScale)), Math.max(1, Math.round(h * reflectionScale)));
        refracted.setSize(Math.max(1, Math.round(w * refractionScale)), Math.max(1, Math.round(h * refractionScale)));
      }
    },
    update(camera, focus, time, tide, turbidity, cameraWaterline=tide) {
      uniforms.oceanTime.value = time;
      uniforms.turbidity.value = turbidity;
      uniforms.waterLevel.value = tide;
      uniforms.cameraWaterline.value = cameraWaterline;
      setView(camera);
      if(options.fullScale){
        camera.getWorldDirection(mirrorAim);
        const lead=Math.min(48,Math.max(0,camera.position.y-tide)/Math.max(.25,-mirrorAim.y));
        sea.position.x+=lead*mirrorAim.x;sea.position.z+=lead*mirrorAim.z;
      }

      const lens=sun.shadow.camera;
      const distance=camera.position.distanceTo(focus);
      let extent=distance<4?1.6:distance<16?10:36,offset=34,far=70;
      sun.target.position.copy(focus);
      if(options.fullScale){
        boatLight.copy(focus).applyMatrix4(toLight);
        shadowBounds.set(boatLight,boatLight).expandByScalar(options.workRadiusM).union(siteBounds);
        const {min,max}=shadowBounds;
        extent=Math.ceil(.5*Math.max(max.x-min.x,max.y-min.y))+1;
        const bottom=Math.min(min.z,(tide-crestLimit-max.y*sunUp.y)/sunDirection.y);
        offset=Math.ceil((max.z-bottom)*.5)+1;far=2*offset;
        shadowBounds.getCenter(sun.target.position);
        sun.target.position.z=.5*(max.z+bottom);
        sun.target.position.applyMatrix4(lightBasis);
        sun.shadow.bias=-.000012*70/far;
      }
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
      if(updateGrid)updateGrid(camera);
      const tide = uniforms.waterLevel.value;
      if (camera.position.y <= uniforms.cameraWaterline.value) return;
      camera.getWorldDirection(mirrorAim);
      if(spill?.visible)spill.selectBlocks(camera,onboard?bowViewHeight:renderer.domElement.height);
      const captureSubmerged=options.quality!=='optimized'||camera.position.y-tide<14&&mirrorAim.y<0;
      seaUniforms.refractionEnabled.value=captureSubmerged?1:0;

      mirror.position.copy(camera.position);
      mirror.position.y = 2*tide-camera.position.y;
      mirror.up.set(0,1,0).applyQuaternion(camera.quaternion);
      mirror.up.y *= -1;
      camera.getWorldDirection(mirrorAim);
      mirrorAim.y *= -1;
      mirror.lookAt(mirrorAim.add(mirror.position));
      mirror.projectionMatrix.copy(camera.projectionMatrix);
      mirror.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
      mirror.updateMatrixWorld();
      seaUniforms.reflectionMatrix.value.multiplyMatrices(mirror.projectionMatrix,mirror.matrixWorldInverse);
      const reflected = onboard ? bowReflection : reflection;
      const refracted = onboard ? bowSubmerged : submerged;
      seaUniforms.reflectionMap.value = reflected.texture;
      seaUniforms.submergedColor.value = refracted.texture;
      seaUniforms.submergedDepth.value = refracted.depthTexture;
      seaUniforms.waterProjection.value.copy(camera.projectionMatrix);
      seaUniforms.inverseWaterProjection.value.copy(camera.projectionMatrixInverse);

      const target = renderer.getRenderTarget();
      const clipping = renderer.clippingPlanes;
      const shadowUpdate = renderer.shadowMap.autoUpdate;
      const layers = camera.layers.mask;
      const background = scene.background;
      const clearColor = renderer.getClearColor(new T.Color());
      const clearAlpha = renderer.getClearAlpha();
      reflectClip.constant = -tide + .004;
      submergedClip.constant = tide + crestLimit + .035;
      sea.visible = false;
      dome.visible = false;
      renderer.shadowMap.autoUpdate = false;
      try {
        scene.background = null;
        renderer.setClearColor(0x000000,0);
        renderer.clippingPlanes = reflectPlanes;
        renderer.setRenderTarget(reflected);
        renderer.render(scene,mirror);

        scene.background = background;
        renderer.setClearColor(clearColor,clearAlpha);
          camera.layers.disable(2);
        if(captureSubmerged){
          renderer.clippingPlanes = submergedPlanes;
          renderer.setRenderTarget(refracted);
          renderer.render(scene,camera);
        }
      } finally {
        camera.layers.mask = layers;
        renderer.setRenderTarget(target);
        renderer.clippingPlanes = clipping;
        renderer.shadowMap.autoUpdate = shadowUpdate;
        scene.background = background;
        renderer.setClearColor(clearColor,clearAlpha);
        dome.position.copy(camera.position);
        dome.visible = true;
        sea.visible = true;
      }
    },
  };
}
