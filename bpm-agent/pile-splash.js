import * as T from './vendor/three/build/three.module.min.js';
import {sprayReflectionGLSL} from './marine-render.js?v=2';

export function createPileSplash(scene,center,radius,seaUniforms,defines){
  const uniforms={...seaUniforms,
    pileCenter:{value:new T.Vector2(center[0],-center[1])},pileRadius:{value:radius},viewportHeight:{value:0}};
  const impact=`
    uniform float oceanTime,waterLevel,pileRadius;
    uniform vec2 pileCenter,surfaceCurrent;
    uniform vec4 orbitalFactors[WAVE_COUNT];
    uniform vec4 physicalBands[WAVE_COUNT];
    uniform float physicalPhases[WAVE_COUNT];
    #if PILE_DIFFRACTION
    uniform highp sampler2DArray pileDiffractionMap;
    #endif

    vec2 contact(vec2 radial,float t){
      vec2 p=pileCenter+pileRadius*radial;
      float height=0.,inward=-dot(surfaceCurrent,radial),rise=0.;
      for(int i=0;i<WAVE_COUNT;i++){
        vec4 b=physicalBands[i];
        float phase=dot(b.xy,p)-b.z*t+physicalPhases[i];
        float s=sin(phase),c=cos(phase);
        height+=b.w*s*(1.+.32*c);
        float speed=b.w*(b.z-dot(b.xy,surfaceCurrent))*s*dot(orbitalFactors[i].xy,vec2(1.,4.*c));
        inward-=dot(b.xy,radial)*speed;
        rise-=b.w*b.z*(c+.32*(1.-2.*s*s));
        #if PILE_DIFFRACTION
        vec2 enu=vec2(radial.x,-radial.y);
        float angle=atan(enu.y,enu.x);
        ivec3 dimensions=textureSize(pileDiffractionMap,0);
        vec2 uv=vec2(fract(angle/6.28318530718+1.)+.5/float(dimensions.x),
                     (float(dimensions.y)-.5)/float(dimensions.y));
        float diffractionPhase=physicalPhases[i]+dot(b.xy,pileCenter)-b.z*t;
        float layer=float(6*(i/4));
        vec2 scattered=vec2(textureLod(pileDiffractionMap,vec3(uv,layer),0.)[i%4],textureLod(pileDiffractionMap,vec3(uv,layer+1.),0.)[i%4]);
        float ss=sin(diffractionPhase),cc=cos(diffractionPhase);
        height+=b.w*(ss*scattered.x+cc*scattered.y);
        rise-=b.w*b.z*(cc*scattered.x-ss*scattered.y);
        #endif
      }
      float facing=smoothstep(-.10,.86,-dot(radial,normalize(physicalBands[PEAK_BAND].xy)));
      float strength=facing*smoothstep(.035,.39,inward+.45*rise);
      return vec2(waterLevel+height,strength);
    }
  `;
  const optics=`
    varying vec3 splashWorld;
    varying float coverage;
    ${sprayReflectionGLSL}`;
  const sheet=new T.Mesh(new T.PlaneGeometry(1,1,96,3),new T.ShaderMaterial({
    uniforms,defines,transparent:true,depthWrite:false,side:T.DoubleSide,forceSinglePass:true,
    vertexShader:`${impact}
      varying vec3 splashWorld;
      varying float coverage;
      void main(){
        float angle=uv.x*6.2831853;
        vec2 radial=vec2(cos(angle),sin(angle));
        vec2 hit=contact(radial,oceanTime);
        float plume=.5+.5*cos(7.*angle-.8*oceanTime+1.7*sin(4.*angle+.6*oceanTime));
        float strength=hit.y*smoothstep(.10,.91,plume);
        float rise=strength*(.15+.42*min(1.,2.*physicalBands[PEAK_BAND].w));
        float flare=.018+.20*strength*uv.y*uv.y;
        vec2 p=pileCenter+(pileRadius+flare)*radial;
        coverage=strength*(1.-smoothstep(.14,.95,uv.y));
        splashWorld=vec3(p.x,hit.x-.025+uv.y*rise,p.y);
        gl_Position=projectionMatrix*viewMatrix*vec4(splashWorld,1.);
      }`,
    fragmentShader:`${optics}
      void main(){
        vec3 n=normalize(cross(dFdx(splashWorld),dFdy(splashWorld)));
        gl_FragColor=sprayReflection(splashWorld,n,coverage);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`}));
  const seeds=[];
  for(let i=0;i<288;i++){
    const azimuth=Math.floor(i/3)*2.399963+(i%3)*.012;
    seeds.push(azimuth,((i*43)%97)/97,((i*71)%97)/97);
  }
  const geometry=new T.BufferGeometry();
  geometry.setAttribute('position',new T.Float32BufferAttribute(seeds,3));
  const drops=new T.Points(geometry,new T.ShaderMaterial({
    uniforms,defines,transparent:true,depthWrite:false,
    vertexShader:`${impact}
      uniform float viewportHeight;
      varying float coverage;
      varying vec3 splashWorld;
      void main(){
        vec2 radial=vec2(cos(position.x),sin(position.x));
        vec2 p=pileCenter+pileRadius*radial;
        vec4 dominant=physicalBands[PEAK_BAND];
        float phase=dot(dominant.xy,p)-dominant.z*oceanTime+physicalPhases[PEAK_BAND];
        float age=mod(1.82-.85*position.y-phase,6.2831853)/dominant.z;
        vec2 hit=contact(radial,oceanTime-age);
        float h=(.10+.12*position.y)*hit.y+(1.1+2.*position.z)*hit.y*age-4.9033*age*age;
        coverage=hit.y*smoothstep(0.,.035,h)*smoothstep(0.,.045,age);
        p+=radial*(.045+min(age,.75)*(.45+.72*position.y));
        splashWorld=vec3(p.x,hit.x+max(0.,h),p.y);
        vec4 eye=viewMatrix*vec4(splashWorld,1.);
        gl_Position=projectionMatrix*eye;
        gl_PointSize=max(1.,(.013+.027*position.y)*viewportHeight*.5*projectionMatrix[1][1]/max(.1,-eye.z));
      }`,
    fragmentShader:`${optics}
      void main(){
        vec2 p=2.*gl_PointCoord-1.;float r2=dot(p,p);
        vec3 n=normalize(vec3(p.x,-p.y,sqrt(max(0.,1.-r2)))*mat3(viewMatrix));
        gl_FragColor=sprayReflection(splashWorld,n,coverage*(1.-smoothstep(.12,.50,length(gl_PointCoord-.5))));
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`}));
  const viewport=new T.Vector4();
  drops.onBeforeRender=renderer=>{uniforms.viewportHeight.value=renderer.getCurrentViewport(viewport).w;};
  for(const object of [sheet,drops]){
    object.geometry.boundingSphere=new T.Sphere(new T.Vector3(center[0],0,-center[1]),radius+3);
    object.layers.set(2);object.renderOrder=3;scene.add(object);
  }
}
