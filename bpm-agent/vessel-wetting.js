import * as T from './vendor/three/build/three.module.min.js';
import {coatCells} from './vessel.js';
import {wettingFrames,wettingStep} from './offshore-plant.js';
import {wavesGLSL} from './marine-render.js?v=2';

export function createVesselWetting(renderer,plant,sea,coat){
  const {wetParts:parts,weather}=plant,n=coatCells,frames=wettingFrames;
  const boxes=parts.map(()=>new T.Box3()),meshes=parts.map(()=>[]),point=new T.Vector3();
  plant.boat.root.updateWorldMatrix(true,true);
  plant.boat.root.traverse(mesh=>{
    if(!mesh.isMesh||!mesh.material.name.startsWith('print-'))return;
    let owner=mesh;while(!parts.includes(owner))owner=owner.parent;
    const i=parts.indexOf(owner),local=owner.matrixWorld.clone().invert().multiply(mesh.matrixWorld);
    boxes[i].union(mesh.geometry.boundingBox.clone().applyMatrix4(local));
    meshes[i].push({mesh,local});
  });
  const sizes=boxes.map(box=>box.getSize(new T.Vector3()));
  const deckY=.0742,b=boxes[0];
  coat.rim=[[b.min.x,b.min.z],[b.max.x,b.min.z],[b.max.x,b.max.z],[b.min.x,b.max.z]].map(([x,z])=>new T.Vector3(x,deckY,z));
  meshes.forEach((list,i)=>{
    for(const {mesh,local} of list){
      const positions=mesh.geometry.attributes.position,coords=new T.BufferAttribute(new Float32Array(3*positions.count),3);
      for(let j=0;j<positions.count;j++){
        point.fromBufferAttribute(positions,j).applyMatrix4(local).sub(boxes[i].min).divide(sizes[i]).multiplyScalar(n-1);
        coords.setXYZ(j,point.x,point.y,point.z+i*n);
      }
      mesh.geometry.setAttribute('coatCoord',coords);
    }
  });
  const poses=new T.DataTexture(plant.wetMatrices,4,parts.length*frames,T.RGBAFormat,T.FloatType);
  const history=new T.WebGLRenderTarget(n*n,parts.length*frames,{format:T.RedIntegerFormat,type:T.UnsignedIntType,
    minFilter:T.NearestFilter,magFilter:T.NearestFilter,depthBuffer:false});
  history.scissorTest=true;
  const volumes=[0,1].map(()=>new T.WebGLRenderTarget(n*n,n*parts.length,{depthBuffer:false}));
  const newest={value:0},span={value:0},previous={value:volumes[1].texture};
  const settings={glslVersion:T.GLSL3,depthTest:false,depthWrite:false,vertexShader:'void main(){gl_Position=vec4(position.xy,0.,1.);}'};
  const height=new T.ShaderMaterial({...settings,defines:sea.waveDefines,uniforms:{...sea.uniforms,poses:{value:poses},newest,
    partMin:{value:boxes.map(b=>b.min)},partSize:{value:sizes},tide:{value:new T.Vector4(weather.tideM,weather.tideAmplitudeM,2*Math.PI/weather.tidePeriodS,weather.tidePhaseRad)}},
    fragmentShader:`${wavesGLSL.replace('uniform float oceanTime;','float oceanTime;')}
      uniform sampler2D poses;
      uniform vec3 partMin[${parts.length}],partSize[${parts.length}];uniform vec4 tide;uniform int newest;
      layout(location=0) out highp uint column;
      void main(){
        ivec2 ij=ivec2(gl_FragCoord.xy);int owner=ij.y%${parts.length},row=ij.y/${parts.length};
        oceanTime=float(newest-(newest-row)%${frames})*${wettingStep};
        mat4 pose=mat4(texelFetch(poses,ivec2(0,ij.y),0),texelFetch(poses,ivec2(1,ij.y),0),texelFetch(poses,ivec2(2,ij.y),0),texelFetch(poses,ivec2(3,ij.y),0));
        vec3 size=partSize[owner],uvw=vec3(float(ij.x%${n})/${n-1}.,.5,float(ij.x/${n})/${n-1}.);
        vec3 mid=(pose*vec4(partMin[owner]+uvw*size,1.)).xyz,up=pose[1].xyz*size.y;
        vec2 orbit;vec3 lost;float relief;
        vec3 wave=swellWaves(mid.xz,vec2(0.),vec2(0.),orbit,lost,relief);
        float depth=tide.x+tide.y*sin(tide.z*oceanTime+tide.w)+wave.x-mid.y;
        column=packHalf2x16(vec2(depth,dot(wave.yz,up.xz)-up.y));
      }`});
  const film=new T.ShaderMaterial({...settings,uniforms:{newest,span,previous,history:{value:history.texture}},
    fragmentShader:`uniform int newest,span;uniform highp usampler2D history;uniform sampler2D previous;out vec4 film;
      float contact(int tick,ivec2 cell,float layer){
        vec2 line=unpackHalf2x16(texelFetch(history,ivec2(cell.x,tick%${frames}*${parts.length}+cell.y),0).r);
        return floor(255.*smoothstep(-.018,.035,line.x+layer*line.y)+.5);
      }
      void main(){
        ivec2 ij=ivec2(gl_FragCoord.xy),cell=ivec2(ij.x%${n}+${n}*(ij.y%${n}),ij.y/${n});
        float layer=float(ij.x/${n})/${n-1}.-.5;const vec2 drain=vec2(10.,1.);
        vec2 old=newest<span||span==${frames}?vec2(0.):max(vec2(0.),floor(255.*texelFetch(previous,ij,0).rg+.5)-drain*(float(span)-1.));
        for(int j=1;j<span;j++){
          old=max(old,contact(newest-j,cell,layer)-drain*float(j-1));
          if(old.y>=256.-float(j)&&old.x>=255.-10.*float(j))break;
        }
        film=vec4(max(old-drain,vec2(contact(newest,cell,layer))),old)/255.;
      }`});
  const scene=new T.Scene(),camera=new T.Camera(),quad=new T.Mesh(new T.PlaneGeometry(2,2),height);
  quad.frustumCulled=false;scene.add(quad);
  let last=-1,front=0,lastWetDeck=-frames;
  return {update(time){
    const tick=Math.floor(time/wettingStep+1e-7);
    if(tick<last){last=-1;lastWetDeck=-frames;}
    coat.phase.value=T.MathUtils.clamp((time-tick*wettingStep)/wettingStep,0,1);
    if(tick===last)return;
    const first=Math.max(last+1,tick-frames+1),target=renderer.getRenderTarget();
    const m=plant.wetMatrices;
    for(let j=tick;j>=first;j--){
      const k=16*parts.length*(j%frames);
      const y=m[k+13]+deckY*m[k+5]+Math.min(b.min.x*m[k+1],b.max.x*m[k+1])+Math.min(b.min.z*m[k+9],b.max.z*m[k+9]);
      if(y<=coat.maxSeaHeight){lastWetDeck=j;break;}
    }
    coat.wetDeck=tick-lastWetDeck<frames;
    poses.needsUpdate=true;newest.value=tick;span.value=tick-first+1;quad.material=height;
    for(let i=first;i<=tick;){
      const row=i%frames,count=Math.min(tick-i+1,frames-row);
      history.scissor.set(0,row*parts.length,n*n,count*parts.length);
      renderer.setRenderTarget(history);renderer.render(scene,camera);i+=count;
    }
    previous.value=volumes[front].texture;front=1-front;quad.material=film;
    renderer.setRenderTarget(volumes[front]);renderer.render(scene,camera);renderer.setRenderTarget(target);
    coat.field.value=volumes[front].texture;last=tick;
  },dispose(){
    poses.dispose();history.dispose();for(const v of volumes)v.dispose();
    height.dispose();film.dispose();quad.geometry.dispose();
  }};
}
