import * as T from './vendor/three/build/three.module.min.js';
import {GLTFLoader} from './vendor/three/addons/loaders/GLTFLoader.js';
import {KTX2Loader} from './vendor/three/addons/loaders/KTX2Loader.js';

const base='./assets/offshore/';
const shaftFinish=new T.MeshStandardMaterial({color:0x909592,roughness:.53,metalness:.42});

function turbine(gltf){
  const object=gltf.scene, root=new T.Group();
  const tower=object.getObjectByName('tower'), pile=object.getObjectByName('monopile');
  const nacelle=object.getObjectByName('nacelle'), hub=object.getObjectByName('hub'), blade=object.getObjectByName('blade');
  const tilt=new T.Group(), rotor=new T.Group();rotor.name='rotor';
  tilt.position.set(11.35,150,0);tilt.rotation.z=T.MathUtils.degToRad(6);
  nacelle.position.y=147.193;root.add(tower,pile,nacelle,tilt);tilt.add(rotor);rotor.add(hub);
  const shaft=new T.Mesh(new T.CylinderGeometry(1.65,1.65,6.2,16),shaftFinish);
  shaft.position.x=-3.1;shaft.rotation.z=Math.PI/2;tilt.add(shaft);
  for(let i=0;i<3;i++){
    const arm=new T.Group(), leaf=blade.clone();arm.rotation.x=i*2*Math.PI/3;
    const angle=T.MathUtils.degToRad(-4);leaf.rotation.z=angle;
    leaf.position.set(-3*Math.sin(angle),3*Math.cos(angle),0);
    arm.add(leaf);rotor.add(arm);
  }
  root.traverse(o=>{if(o.isMesh)o.castShadow=o.receiveShadow=true;});
  return root;
}

export async function loadOffshoreAssets(renderer,plant){
  const ktx=new KTX2Loader().setTranscoderPath('./vendor/three/addons/libs/basis/').detectSupport(renderer);
  const gltf=new GLTFLoader().setKTX2Loader(ktx);
  const [near,far,color,normal,roughness,finish,finishRough,barnacles,windMoments,landingOcclusion,foamParcels]=await Promise.all([
    gltf.loadAsync(base+'iea15-near.glb'),gltf.loadAsync(base+'iea15-far.glb'),
    ...['Diffuse','nor_gl','Rough','tp-paint','tp-roughness','barnacles','wind-slope-moments','landing-occlusion','foam-parcels'].map(name=>ktx.loadAsync(base+name+'.ktx2')),
  ]);
  ktx.dispose();
  color.colorSpace=finish.colorSpace=T.SRGBColorSpace;
  for(const map of [color,normal,roughness]){map.wrapS=map.wrapT=T.RepeatWrapping;map.anisotropy=4;}
  for(const map of [finish,finishRough]){map.wrapS=T.RepeatWrapping;map.repeat.x=-1;map.anisotropy=8;}
  barnacles.wrapS=barnacles.wrapT=T.RepeatWrapping;barnacles.anisotropy=8;
  const tower=turbine(near),sectors=64,wetline=new Float32Array(sectors+1),filmline=new Float32Array(sectors+1);
  const coating=new T.MeshStandardMaterial({map:finish,roughnessMap:finishRough,normalMap:finishRough});
  landingOcclusion.wrapS=T.RepeatWrapping;
  landingOcclusion.repeat.y=17/45;
  const landingCoating=coating.clone();
  landingCoating.aoMap=landingOcclusion;
  coating.onBeforeCompile=landingCoating.onBeforeCompile=s=>{
    s.uniforms.waterlineM={value:wetline};
    s.uniforms.filmlineM={value:filmline};
    s.uniforms.barnacleDetail={value:barnacles};
    s.vertexShader='varying float steelHeight;\n'+s.vertexShader.replace('#include <begin_vertex>','#include <begin_vertex>\nsteelHeight=position.y;');
    s.fragmentShader=`varying float steelHeight;uniform float waterlineM[${sectors+1}];uniform float filmlineM[${sectors+1}];uniform sampler2D barnacleDetail;\n`+s.fragmentShader
      .replace('#include <map_fragment>',`
        float angle=fract(-vMapUv.x)*6.283185;
        #include <map_fragment>
        vec4 finishSample=texture2D(roughnessMap,vRoughnessMapUv);
        float growth=finishSample.a;
        vec2 detailUv=vMapUv*vec2(124.,68.);
        detailUv.x+=.21*detailUv.y+.9*growth;
        vec3 detail=texture2D(barnacleDetail,detailUv).rgb;
        diffuseColor.rgb=diffuseColor.rgb*(1.-growth*detail.r)
          +growth*((detail.r-detail.g)*vec3(.045,.070,.024)+detail.g*vec3(.32,.24,.13));
        float ring=fract(-vMapUv.x)*${sectors}.;
        float water=mix(waterlineM[int(ring)],waterlineM[int(ring)+1],fract(ring));
        float filmTop=mix(filmlineM[int(ring)],filmlineM[int(ring)+1],fract(ring));
        float wet=1.-smoothstep(water,water+.065,steelHeight);
        float drainage=.5+.28*sin(27.*angle+2.*sin(9.*angle))+.22*sin(63.*angle);
        filmTop=mix(water,filmTop,.48+.52*drainage);
        float film=1.-smoothstep(filmTop-.13,filmTop+.09,steelHeight);
        diffuseColor.rgb*=mix(mix(1.,.74,film),.52,wet);`)
      .replace('#include <roughnessmap_fragment>',`float roughnessFactor=mix(mix(finishSample.g,.41,film),.23,wet);
        roughnessFactor=mix(roughnessFactor,mix(.80,.34,wet),growth*mix(.55,1.,detail.b));`)
      .replace('#include <normal_fragment_maps>',`vec2 slope=2.*finishSample.rb-1.;
        normal=normalize(tbn*vec3(slope,sqrt(max(0.,1.-dot(slope,slope)))));`);
  };
  tower.getObjectByName('monopile').material=coating;
  const {waveBands,weather,pileDiffraction:{data,angles,radii,center,radius}}=plant;
  const stride=waveBands.length*4,weights=new Float64Array(sectors*stride),phase=new Float64Array(stride);
  for(let i=0;i<sectors;i++){
    const angle=-i*2*Math.PI/sectors,x=radius*Math.cos(angle),y=radius*Math.sin(angle);
    const col=((sectors-i)%sectors)*angles/sectors,j=Math.floor(col),f=col-j;
    waveBands.forEach(({kx,ky,amplitude,phase:p},b)=>{
      const origin=kx*center[0]+ky*center[1]+p,a=origin+kx*x+ky*y;
      const row=((2*b+1)*radii-1)*angles;
      const left=4*(row+j),right=4*(row+(j+1)%angles);
      const re=(1-f)*data[left]+f*data[right],im=(1-f)*data[left+1]+f*data[right+1];
      weights.set([amplitude*(Math.sin(a)+Math.sin(origin)*re+Math.cos(origin)*im),
        amplitude*(-Math.cos(a)-Math.cos(origin)*re+Math.sin(origin)*im),
        .16*amplitude*Math.sin(2*a),-.16*amplitude*Math.cos(2*a)],i*stride+4*b);
    });
  }
  function elevations(time,values){
    const tide=weather.tideM+weather.tideAmplitudeM*Math.sin(2*Math.PI/weather.tidePeriodS*time+weather.tidePhaseRad);
    for(let b=0;b<waveBands.length;b++){
      const a=waveBands[b].omega*time,s=Math.sin(a),c=Math.cos(a),j=4*b;
      phase[j]=c;phase[j+1]=s;phase[j+2]=1-2*s*s;phase[j+3]=2*s*c;
    }
    for(let i=0;i<sectors;i++){
      let h=tide;
      for(let j=0;j<stride;j++)h+=weights[i*stride+j]*phase[j];
      values[i]=h;
    }
  }
  const history=Array.from({length:9},()=>new Float64Array(sectors));
  let lastTime,filmStep;
  function updateWetline(time){
    if(lastTime===time)return;
    elevations(time,wetline);
    const step=Math.floor(time*2);
    if(step!==filmStep){
      filmline.fill(-Infinity);
      for(let j=0;j<9;j++){
        const past=history[(step-j+9)%9];
        if(j===0||step!==filmStep+1)elevations((step-j)*.5,past);
        for(let i=0;i<sectors;i++)filmline[i]=Math.max(filmline[i],past[i]-.0125*j);
      }
      filmStep=step;
    }
    wetline[sectors]=wetline[0];filmline[sectors]=filmline[0];lastTime=time;
  }
  return {near:tower,far:turbine(far),landingCoating,updateWetline,windMoments,foamParcels,textures:{color,normal,roughness}};
}
