import * as T from './vendor/three/build/three.module.min.js';
import {createMarineEnvironment, wavesGLSL} from './marine-render.js';

const V = (...v) => new T.Vector3(...v);
const TAU = Math.PI * 2;
const standard = (color, roughness = .55, metalness = .05) => new T.MeshStandardMaterial({color, roughness, metalness});
const materials = {
  enamel: standard(0xdce0df, .49, 0),
  yellow: standard(0xcda240, .58, .12),
  steel: standard(0xa1a9aa, .39, .72),
  dark: standard(0x343b3d, .66, .25),
};
import {boardX, buildScenario, pileRadius, pileTopM} from './scenario.js';
// Known board plane in the simulation world. The marker's in-plane coordinates are observed.
const workPlaneX = boardX;


async function loadTurbineData() {
  const embedded=document.getElementById('turbine-data')?.textContent;
  if(embedded) return JSON.parse(embedded);
  const response=await fetch('./assets/nrel-5mw-blade.json');
  if(!response.ok) throw new Error('Cannot load the turbine geometry data.');
  return response.json();
}

async function loadSurfaceMaterials() {
  const embedded=JSON.parse(document.getElementById('texture-data')?.textContent || '{}');
  const loader=new T.TextureLoader();
  const names=['steel-color.jpg','steel-normal.jpg','steel-roughness.jpg','coating-normal.jpg','coating-roughness.jpg'];
  const maps=await Promise.all(names.map(name=>loader.loadAsync(embedded[name] || './assets/'+name)));
  maps.forEach((map,i)=>{
    map.colorSpace=i===0?T.SRGBColorSpace:T.NoColorSpace;
    map.wrapS=map.wrapT=T.RepeatWrapping;map.anisotropy=8;
  });
  materials.steel.map=maps[0];materials.steel.normalMap=maps[1];materials.steel.roughnessMap=maps[2];
  materials.steel.color.set(0xc6ccce);materials.steel.roughness=1;materials.steel.metalness=.82;
  materials.steel.normalScale.set(.24,.24);
  materials.steel.onBeforeCompile=shader=>{
    shader.fragmentShader=shader.fragmentShader.replace('#include <roughnessmap_fragment>',
      '#include <roughnessmap_fragment>\nroughnessFactor=.34+.44*roughnessFactor;');
  };
  maps[3].repeat.set(8,32);maps[4].repeat.set(8,32);
  materials.enamel.normalMap=maps[3];materials.enamel.roughnessMap=maps[4];materials.enamel.roughness=1;
  materials.enamel.normalScale.set(.025,.025);
  materials.enamel.onBeforeCompile=shader=>{
    shader.fragmentShader=shader.fragmentShader.replace('#include <roughnessmap_fragment>',
      '#include <roughnessmap_fragment>\nroughnessFactor=.43+.17*roughnessFactor;');
  };
  return {normal:maps[3],roughness:maps[4]};
}

function mesh(parent, geometry, material, x = 0, y = 0, z = 0) {
  const object = new T.Mesh(geometry, material);
  object.position.set(x,y,z);
  object.castShadow = object.receiveShadow = true;
  parent.add(object);
  return object;
}
const box = (p,w,h,d,m,x,y,z) => mesh(p,new T.BoxGeometry(w,h,d),m,x,y,z);
const cylinder = (p,rt,rb,h,m,x,y,z,n=64) => mesh(p,new T.CylinderGeometry(rt,rb,h,n),m,x,y,z);
function rod(parent, a, b, radius, material) {
  const start = V(...a), end = V(...b), delta = end.clone().sub(start);
  const part = cylinder(parent,radius,radius,delta.length(),material,...start.addScaledVector(delta,.5),12);
  part.quaternion.setFromUnitVectors(V(0,1,0),delta.normalize());
  return part;
}
function randomStream(seed) {
  return () => ((seed = (1664525 * seed + 1013904223) >>> 0) / 4294967296);
}
function texture(canvas, color = true) {
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = color ? T.SRGBColorSpace : T.NoColorSpace;
  map.anisotropy = 8;
  return map;
}

// Paint wear follows gravity and panel seams. No large decorative rust spots.
function foundationPaint() {
  const canvas = document.createElement('canvas');
  canvas.width = 1024; canvas.height = 1024;
  const ctx = canvas.getContext('2d'), rand = randomStream(741);
  ctx.fillStyle = '#c8a44f'; ctx.fillRect(0,0,1024,1024);
  for (let i=0;i<1600;i++) {
    const x=rand()*1024, w=.3+rand()*2.2, y=rand()*1024;
    const fade=ctx.createLinearGradient(0,y,0,y+70+rand()*220);
    fade.addColorStop(0,`rgba(81,67,42,${.015+rand()*.065})`);
    fade.addColorStop(1,'rgba(81,67,42,0)');
    ctx.fillStyle=fade; ctx.fillRect(x,y,w,240);
  }
  const grain=ctx.getImageData(0,0,1024,1024);
  for(let i=0;i<grain.data.length;i+=4) {
    const n=(rand()-.5)*5;
    grain.data[i]+=n; grain.data[i+1]+=n; grain.data[i+2]+=n;
  }
  ctx.putImageData(grain,0,0);
  for (const y of [96,269,541,787]) {
    ctx.fillStyle='rgba(73,64,45,.12)'; ctx.fillRect(0,y,1024,1);
    for(let i=0;i<17;i++) {
      const x=rand()*1024, h=7+rand()*45;
      const stain=ctx.createLinearGradient(0,y,0,y+h);
      stain.addColorStop(0,'rgba(112,70,34,.22)'); stain.addColorStop(1,'rgba(112,70,34,0)');
      ctx.fillStyle=stain; ctx.fillRect(x,y,.5+rand()*2,h);
    }
  }
  const map=texture(canvas);
  map.wrapS=T.RepeatWrapping;
  return map;
}

function wetCoating(waterLevel,coating) {
  const map=foundationPaint();
  const material=new T.MeshStandardMaterial({map,roughness:1,metalness:0,normalMap:coating.normal,
    normalScale:new T.Vector2(.035,.035),roughnessMap:coating.roughness});
  material.onBeforeCompile = shader => {
    shader.uniforms.pileWaterLevel=waterLevel;
    shader.uniforms.oceanTime=waterLevel.time;
    shader.vertexShader='varying vec3 pileWorldPoint;\n'+shader.vertexShader.replace(
      '#include <worldpos_vertex>',
      '#include <worldpos_vertex>\npileWorldPoint=(modelMatrix*vec4(transformed,1.)).xyz;');
    shader.fragmentShader='varying vec3 pileWorldPoint;\nuniform float pileWaterLevel;\n'+wavesGLSL+shader.fragmentShader;
    shader.fragmentShader=shader.fragmentShader.replace('#include <map_fragment>',`#include <map_fragment>
      float localWave=swellWaves(waveDomain(pileWorldPoint.xz),vec2(0.),vec2(0.)).x;
      float heightAboveWater=pileWorldPoint.y-pileWaterLevel-localWave;
      float edge=.005*sin(pileWorldPoint.x*31.+pileWorldPoint.z*17.)+.003*sin(pileWorldPoint.z*73.);
      float wet=1.-smoothstep(.012+edge,.065+edge,heightAboveWater);
      float growth=1.-smoothstep(-.14,.018,heightAboveWater);
      diffuseColor.rgb*=mix(vec3(1.),vec3(.46,.51,.40),wet);
      diffuseColor.rgb=mix(diffuseColor.rgb,diffuseColor.rgb*vec3(.58,.73,.65),growth*.65);`);
    shader.fragmentShader=shader.fragmentShader.replace('#include <roughnessmap_fragment>',
      '#include <roughnessmap_fragment>\nroughnessFactor=mix(.55+.20*roughnessFactor,.23,wet);');
  };
  return material;
}

// Derived from OpenFAST's Apache-2.0 NREL 5 MW station table and DU/NACA coordinates.
// Modification: resampled smooth sections, scaled 0.15, and a closed cosmetic tip.
function bladeGeometry(data) {
  const around=96,spans=114,positions=[],indices=[],uvs=[],stations=data.stations;
  const scale=data.scale,length=stations.at(-1).span;
  const shapes=data.profiles.map(profile=>{
    let nose=0;
    profile.points.forEach((p,i)=>{if(p[0]<profile.points[nose][0])nose=i;});
    const upper=profile.points.slice(0,nose+1).reverse(),lower=profile.points.slice(nose);
    const ordinate=(branch,u)=>{
      for(let i=1;i<branch.length;i++)if(u<=branch[i][0]){
        const a=branch[i-1],b=branch[i],w=(u-a[0])/Math.max(1e-8,b[0]-a[0]);
        return T.MathUtils.lerp(a[1],b[1],w);
      }
      return branch.at(-1)[1];
    };
    return Array.from({length:around},(_,j)=>{
      const angle=j/around*TAU,u=(1+Math.cos(angle))*.5;
      return [ordinate(j<=around/2?upper:lower,u),-(u-profile.reference[0])];
    });
  });
  for(let s=0;s<=spans;s++){
    const span=length*s/spans;
    let index=1;while(index<stations.length-1&&span>stations[index].span)index++;
    const a=stations[index-1],b=stations[index],w=(span-a.span)/(b.span-a.span);
    const blend=w*w*(3-2*w),chord=T.MathUtils.lerp(a.chord,b.chord,w);
    const twist=T.MathUtils.lerp(a.twist,b.twist,w)*Math.PI/180;
    const curve=T.MathUtils.lerp(a.curve,b.curve,w),sweep=T.MathUtils.lerp(a.sweep,b.sweep,w);
    // AeroDyn's final station has a blunt analysis chord. Round only its last 0.45 m.
    const tip=1-T.MathUtils.smoothstep(span,length-.45,length);
    for(let j=0;j<around;j++){
      const pa=shapes[a.profile][j],pb=shapes[b.profile][j];
      const x=T.MathUtils.lerp(pa[0],pb[0],blend)*chord*tip;
      const z=T.MathUtils.lerp(pa[1],pb[1],blend)*chord*tip;
      positions.push(scale*(x*Math.cos(twist)+z*Math.sin(twist)+curve),scale*(1.5+span),scale*(-x*Math.sin(twist)+z*Math.cos(twist)+sweep));
      uvs.push(j/around,s/spans);
    }
  }
  for(let s=0;s<spans;s++)for(let j=0;j<around;j++){
    const a=s*around+j,b=a+around,c=s*around+(j+1)%around,d=c+around;
    indices.push(a,b,c,b,d,c);
  }
  const geometry=new T.BufferGeometry();
  geometry.setAttribute('position',new T.Float32BufferAttribute(positions,3));
  geometry.setAttribute('uv',new T.Float32BufferAttribute(uvs,2));
  geometry.setIndex(indices);geometry.computeVertexNormals();return geometry;
}

function nacelleGeometry() {
  const profiles=[[-1.25,0,0],[-1.245,.24,.25],[-1.20,.29,.30],[-1.11,.31,.32],[.24,.31,.32],[.38,.25,.27],[.42,.18,.20],[.43,0,0]];
  const around=48, positions=[],indices=[],uvs=[];
  for(const [x,ry,rz] of profiles) for(let j=0;j<around;j++) {
    const corner=Math.floor(j/12),angle=(j%12)/11*Math.PI/2+corner*Math.PI/2;
    const sy=corner<2?1:-1,sz=(corner===0||corner===3)?1:-1;
    const radius=Math.min(.065,ry,rz);
    positions.push(x,sy*(ry-radius)+Math.sin(angle)*radius,sz*(rz-radius)+Math.cos(angle)*radius);
    uvs.push(j/around,(x+1.25)/1.68);
  }
  for(let i=0;i<profiles.length-1;i++) for(let j=0;j<around;j++) {
    const a=i*around+j,b=a+around,c=i*around+(j+1)%around,d=c+around;
    indices.push(a,b,c,b,d,c);
  }
  const g=new T.BufferGeometry(); g.setAttribute('position',new T.Float32BufferAttribute(positions,3));
  g.setAttribute('uv',new T.Float32BufferAttribute(uvs,2));
  g.setIndex(indices);g.computeVertexNormals(); return g;
}

function accessPlatform(station) {
  const grid=document.createElement('canvas');grid.width=grid.height=512;
  const ctx=grid.getContext('2d');ctx.fillStyle='#000';ctx.fillRect(0,0,512,512);
  ctx.fillStyle='#fff';
  for(let i=0;i<512;i+=8){ctx.fillRect(i,0,2,512);ctx.fillRect(0,i,512,1);}
  const alpha=texture(grid,false);alpha.wrapS=alpha.wrapT=T.RepeatWrapping;alpha.repeat.set(4,4);
  const grating=materials.steel.clone();grating.alphaMap=alpha;grating.alphaTest=.22;grating.side=T.DoubleSide;
  grating.onBeforeCompile=materials.steel.onBeforeCompile;
  const deck=mesh(station,new T.RingGeometry(.455,.86,128),grating,0,1.145,0);deck.rotation.x=-Math.PI/2;
  for(const r of [.465,.85]){
    const rim=mesh(station,new T.TorusGeometry(r,.007,8,128),materials.steel,0,1.142,0);rim.rotation.x=Math.PI/2;
  }
  for(let i=0;i<24;i++){
    const a=i/24*TAU,x=.845*Math.cos(a),z=.845*Math.sin(a);
    if(Math.abs(a-Math.PI/2)<.08)continue;
    rod(station,[x,1.145,z],[x,1.31,z],.0034,materials.yellow);
    if(i%2===0)rod(station,[.66*Math.cos(a),.88,.66*Math.sin(a)],[x,1.13,z],.009,materials.steel);
  }
  for(const y of [1.22,1.31]){
    const points=Array.from({length:101},(_,i)=>{
      const a=Math.PI/2+.09+(TAU-.18)*i/100;return V(.845*Math.cos(a),y,.845*Math.sin(a));
    });
    mesh(station,new T.TubeGeometry(new T.CatmullRomCurve3(points),100,.0034,8,false),materials.yellow);
  }
  // 0.60 m ladder width / 0.30 m rung pitch in the 0.15 visual scale.
  for(const x of [-.045,.045])rod(station,[x,-.12,.716],[x,1.31,.716],.004,materials.steel);
  for(let y=-.11;y<1.15;y+=.045)rod(station,[-.045,y,.719],[.045,y,.719],.003,materials.steel);
  for(const x of [-.125,.125]){
    rod(station,[x,-.11,.71],[x,.76,.71],.012,materials.dark);
    for(const y of [.05,.42,.72])rod(station,[x,y,.66],[x,y,.71],.007,materials.steel);
  }
  const door=standard(0xc2c9c8,.56,0);
  box(station,.13,.285,.008,door,0,1.318,.453);
  box(station,.009,.026,.009,materials.steel,.042,1.30,.461);
}

function turbine(scene, waterLevel,data,coating) {
  const station=new T.Group(); scene.add(station);
  cylinder(station,pileRadius,pileRadius,3.2,wetCoating(waterLevel,coating),0,pileTopM-1.6,0,128);
  for(const y of [-1.4,-.63,.22,.76]) {
    const weld=mesh(station,new T.TorusGeometry(.6805,.0018,6,128),materials.yellow,0,y,0);
    weld.rotation.x=Math.PI/2;
  }
  cylinder(station,.60,.70,.07,materials.yellow,0,1.095,0,128);
  cylinder(station,.45,.60,.09,materials.enamel,0,1.175,0,128);
  const bottom=1.22,top=13.14;
  cylinder(station,.29025,.45,top-bottom,materials.enamel,0,(top+bottom)/2,0,128);
  for(const y of [1.25,3.90,7.25,10.55,13.12]) {
    const r=T.MathUtils.lerp(.45,.29025,(y-bottom)/(top-bottom));
    const seam=mesh(station,new T.TorusGeometry(r+.0007,.0014,6,128),materials.enamel,0,y,0);
    seam.rotation.x=Math.PI/2;
  }
  for(let i=0;i<48;i++) {
    const a=i/48*TAU;
    cylinder(station,.0045,.0045,.006,materials.steel,.515*Math.cos(a),1.137,.515*Math.sin(a),6);
  }
  accessPlatform(station);
  cylinder(station,.315,.315,.09,materials.steel,0,13.15,0,96);
  const housing=new T.Group();housing.position.set(0,13.5,0);station.add(housing);
  mesh(housing,nacelleGeometry(),materials.enamel);
  const shaftCowl=cylinder(housing,.19,.22,.18,materials.enamel,.49,0,0,64);
  shaftCowl.rotation.z=-Math.PI/2+5*Math.PI/180;
  const panel=standard(0x9fa8aa,.64,.12);
  for(const side of [-1,1]){
    box(housing,.55,.17,.004,panel,-.85,-.04,side*.322);
    for(let i=0;i<12;i++)box(housing,.018,.135,.006,materials.dark,-1.10+i*.045,-.04,side*.325);
    rod(housing,[-1.12,.20,side*.322],[.22,.20,side*.322],.0012,materials.steel);
    for(const x of [-1.10,-.7,-.3,.15])cylinder(housing,.003,.003,.003,materials.steel,x,.316,side*.22,6);
  }
  box(housing,.40,.008,.35,materials.enamel,-.60,.316,0);
  for(const z of [-.23,.23]){
    rod(housing,[-.93,.32,z],[-.93,.46,z],.003,materials.steel);
    rod(housing,[-.21,.32,z],[-.21,.46,z],.003,materials.steel);
    rod(housing,[-.93,.46,z],[-.21,.46,z],.003,materials.steel);
  }
  rod(housing,[-1.03,.32,0],[-1.03,.60,0],.005,materials.steel);
  rod(housing,[-1.13,.59,0],[-.93,.59,0],.003,materials.steel);
  for(const z of [-.07,.07])mesh(housing,new T.SphereGeometry(.014,12,8),materials.dark,-1.03,.60,z);
  const shaft=new T.Group();shaft.position.set(.75285,13.5,0);shaft.rotation.z=5*Math.PI/180;station.add(shaft);
  const rotor=new T.Group();shaft.add(rotor);
  const hubProfile=[[.0,-.27],[.32,-.25],[.39,-.10],[.34,.18],[.22,.38],[.06,.49],[0,.50]].map(([r,y])=>new T.Vector2(r,y));
  const hub=mesh(rotor,new T.LatheGeometry(hubProfile,64),materials.enamel);
  hub.rotation.z=-Math.PI/2;
  const blade=bladeGeometry(data);
  for(let i=0;i<3;i++) {
    const arm=new T.Group();arm.rotation.x=i*TAU/3;arm.rotation.z=-2.5*Math.PI/180;rotor.add(arm);
    cylinder(arm,.267,.267,.025,materials.steel,0,.255,0,64);
    mesh(arm,blade,materials.enamel);
  }
  return {station,rotor};
}

function workPatch(station, layout) {
  const center=V(.703,.075,-.061), width=.138,height=.115;
  const panel=box(station,.021,height,width,materials.steel,.691,.075,-.061);
  for(const y of [-1,1]) for(const z of [-1,1]) {
    const bolt=cylinder(station,.0028,.0028,.002,materials.steel,.703,.075+y*.048,-.061+z*.059,6);
    bolt.rotation.z=Math.PI/2;
  }
  const canvas=document.createElement('canvas');canvas.width=canvas.height=256;
  const ctx=canvas.getContext('2d'),rand=randomStream(46),image=ctx.createImageData(256,256);
  for(let y=0;y<256;y++) for(let x=0;x<256;x++) {
    const i=(y*256+x)*4,n=rand(),f=.5+.22*Math.sin(x*.059+Math.sin(y*.043))+.17*Math.sin(y*.081+x*.032);
    image.data[i]=62+f*30+n*12;image.data[i+1]=59+f*25+n*10;image.data[i+2]=38+f*18+n*7;
    image.data[i+3]=Math.min(230,120+f*110+n*25);
  }
  ctx.putImageData(image,0,0);
  const dirtMap=texture(canvas),dirtMat=new T.MeshStandardMaterial({map:dirtMap,transparent:true,roughness:.93,metalness:0,depthWrite:false});
  const dirt=mesh(station,new T.PlaneGeometry(width,height),dirtMat,...center);
  dirt.rotation.y=Math.PI/2;dirt.castShadow=false;
  for (const {local,color} of layout.workMarks) {
    const disk=mesh(station,new T.CircleGeometry(.012,64),
      standard(color, .68, 0),local[0],local[2],-local[1]);
    disk.rotation.y=Math.PI/2;
    disk.castShadow=false;
  }
  const doses=new Float32Array(40*32);let progress=0;
  const target={id:'brush',
    point:station.localToWorld(V(workPlaneX,layout.markerLocal[2],-layout.markerLocal[1])),normal:V(Math.cos(layout.panelYaw),0,-Math.sin(layout.panelYaw)),accepts:['brush'],piece:panel,grime:[dirt],
    cleanAt(point,radius=.014,amount=.25) {
      point=station.worldToLocal(point.clone());
      if(Math.abs(point.x-center.x)>.025 || radius<=0 || amount<=0) return;
      const u=(center.z-point.z)/width+.5,v=.5-(point.y-center.y)/height;
      if(u<-.15||u>1.15||v<-.15||v>1.15)return;
      ctx.save();ctx.globalCompositeOperation='destination-out';ctx.globalAlpha=Math.min(1,amount);
      ctx.translate(u*256,v*256);ctx.scale(radius/width*256,radius/height*256);
      const fade=ctx.createRadialGradient(0,0,.25,0,0,1);fade.addColorStop(0,'rgba(0,0,0,1)');fade.addColorStop(1,'rgba(0,0,0,0)');
      ctx.fillStyle=fade;ctx.beginPath();ctx.arc(0,0,1,0,TAU);ctx.fill();ctx.restore();dirtMap.needsUpdate=true;
      let total=0;
      for(let iy=0;iy<32;iy++) for(let ix=0;ix<40;ix++) {
        const i=iy*40+ix,r=Math.hypot(((ix+.5)/40-u)*width,((iy+.5)/32-v)*height)/radius;
        if(r<1)doses[i]=Math.min(1,doses[i]+amount*(1-r)*.8);
        total+=doses[i];
      }
      progress=total/doses.length;
    },
    progress:()=>progress,
    reset() {ctx.putImageData(image,0,0);dirtMap.needsUpdate=true;doses.fill(0);progress=0;},
  };
  return target;
}

export function createSceneRenderer(canvas) {
  const renderer = new T.WebGLRenderer({canvas, antialias: true, powerPreference: 'high-performance'});
  renderer.outputColorSpace = T.SRGBColorSpace;
  renderer.toneMapping = T.AgXToneMapping;
  renderer.toneMappingExposure = 1.15;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  return renderer;
}

export async function createWorld(scene,renderer,layout=buildScenario()) {
  if (layout.pool) {
    scene.background = new T.Color(0xdce4e5);
    scene.add(new T.HemisphereLight(0xf3ffff, 0x9daba8, 2.2));
    const lamp = new T.DirectionalLight(0xfff5dc, 2.4);
    lamp.position.set(3, 5, 2);
    scene.add(lamp);
    box(scene, 12, .08, 12, standard(0xb0b9b9), 0, -.45, 0);
    box(scene, 3, .06, 3, standard(0x81c8cb), 0, -.36, 0);
    for (const wall of layout.obstacles.slice(1)) {
      box(scene, wall.width, .46, wall.depth, standard(0xe5e9df), wall.x, -.14, -wall.y);
    }
    const water = new T.MeshPhongMaterial({color:0x64b4c3, transparent:true, opacity:.52, depthWrite:false});
    const surface = mesh(scene, new T.PlaneGeometry(3,3), water);
    surface.rotation.x = -Math.PI/2;
    const station = new T.Group();
    scene.add(station);
    station.position.set(layout.center[0], 0, -layout.center[1]);
    station.rotation.y = layout.panelYaw;
    cylinder(station, pileRadius, pileRadius, pileTopM+.35, materials.yellow, 0, (pileTopM-.35)/2, 0, 96);
    return {targets:[workPatch(station,layout)], resize(){}, setView(){}, setWake(){}, captureWater(){}, update(){}};
  }
  const [cx,cy]=layout.center, turbineCenters=[[cx,-cy]];
  const [data,coating]=await Promise.all([loadTurbineData(),loadSurfaceMaterials()]);
  const marine=await createMarineEnvironment(scene,renderer,turbineCenters);
  const waterLevel={value:0,time:{value:0}},structure=turbine(scene,waterLevel,data,coating);
  structure.station.position.set(cx,0,-cy);
  const panelMount=new T.Group(); structure.station.add(panelMount);
  panelMount.rotation.y=layout.panelYaw;
  const targets=[workPatch(panelMount,layout)];
  const bedMaterial=standard(0x6e7567,.97,0);marine.lightSeabed(bedMaterial);
  const bed=mesh(scene,new T.PlaneGeometry(160,160),bedMaterial,0,-2.12,0);
  bed.rotation.x=-Math.PI/2;bed.castShadow=false;
  return {
    targets,
    resize:marine.resize,setView:marine.setView,setWake:marine.setWake,captureWater:marine.captureWater,
    update(camera,focus,time,tide,turbidity) {
      waterLevel.value=tide;waterLevel.time.value=time;marine.update(camera,focus,time,tide,turbidity);
      structure.rotor.rotation.x=.24+time*.095;
    },
  };
}

export async function sceneCamera(layout, boat, width, height, attachView) {
  const scene = new T.Scene();
  const canvas = document.createElement('canvas');
  const renderer = createSceneRenderer(canvas);
  renderer.setSize(width, height, false);
  const world = await createWorld(scene, renderer, layout);
  scene.add(boat.root);
  world.resize(width, height, width, height);
  const readout = document.createElement('canvas');
  readout.width = width;
  readout.height = height;
  const context = readout.getContext('2d', {willReadFrequently:true});
  const wake = new T.Vector3();
  function draw(camera, time, onboard, viewWidth, viewHeight) {
    renderer.setViewport(0, 0, viewWidth, viewHeight);
    const [u,v,w] = boat.state.velocity;
    world.setWake(0, boat.root.position, wake.set(u,w,-v).applyQuaternion(boat.root.quaternion));
    world.update(camera, boat.root.position, time, 0, .22);
    world.captureWater(renderer, camera, onboard);
    renderer.render(scene, camera);
  }
  const updateView = attachView?.({
    boat, readout, canvas, draw,
    resize(w, h) {
      renderer.setSize(Math.max(width, w), Math.max(height, h), false);
      world.resize(w, h, width, height);
    },
  });
  let timer, latestTime, nextPreview = 0;
  function present(camera, time) {
    const start = performance.now();
    draw(camera, time, true, width, height);
    context.drawImage(canvas, 0, canvas.height - height, width, height, 0, 0, width, height);
    updateView?.(time);
    const end = performance.now();
    nextPreview = end + Math.max(33, 3 * (end - start));
  }
  function capture(camera, time) {
    clearTimeout(timer);
    timer = undefined;
    present(camera, time);
    return context.getImageData(0, 0, width, height);
  }
  capture.preview = (camera, time) => {
    latestTime = time;
    if (timer === undefined) timer = setTimeout(() => {
      timer = undefined;
      present(camera, latestTime);
    }, Math.max(0, nextPreview - performance.now()));
  };
  return capture;
}
