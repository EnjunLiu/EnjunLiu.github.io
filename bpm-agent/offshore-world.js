import * as T from './vendor/three/build/three.module.min.js';
import {mergeGeometries} from './vendor/three/addons/utils/BufferGeometryUtils.js';
import {createMarineEnvironment} from './marine-render.js';
import {loadOffshoreAssets} from './offshore-assets.js';
import {createPileSplash} from './pile-splash.js';

const mapPoint = p => new T.Vector3(p[0], p[2], -p[1]);
const mat = (color, roughness=.62, metalness=.08) => new T.MeshStandardMaterial({color,roughness,metalness});
const steel = mat(0x7e8585,.48,.72), rubber = mat(0x292d2c,.9);
const v = (...p) => new T.Vector3(...p);

function add(parent, geometry, material, position=[0,0,0]) {
  const mesh = new T.Mesh(geometry,material);
  mesh.position.set(...position); mesh.castShadow=mesh.receiveShadow=true; parent.add(mesh); return mesh;
}
function rod(parent,a,b,r,material,segments=12) {
  const start=v(...a),end=v(...b),delta=end.clone().sub(start);
  const mesh=add(parent,new T.CylinderGeometry(r,r,delta.length(),segments),material,start.clone().addScaledVector(delta,.5).toArray());
  mesh.quaternion.setFromUnitVectors(v(0,1,0),delta.normalize()); return mesh;
}
function landing(parent, radius, waterline, detail, fenderFinish) {
  const ladder=detail.ladder||{},center=detail.monopile.centerM,staticRoot=new T.Group();parent.add(staticRoot);
  const access=new T.Group();access.position.set(center[0],-waterline,-center[1]);access.rotation.y=ladder.angleRad||0;staticRoot.add(access);
  const radial=radius+ladder.standOffM,width=ladder.widthM||.5,rail=ladder.railRadiusM||.025,low=ladder.baseM||.4,high=ladder.topM||15;
  for(const z of [-width/2,width/2]){
    rod(access,[radial,low,z],[radial,high,z],rail,steel);
    for(let h=low+ladder.rungSpacingM/2;h<high;h+=8*ladder.rungSpacingM)
      add(access,new T.BoxGeometry(ladder.standOffM+.08,.08,.055),steel,[(radius+radial)/2-.04,h,z]);
  }
  const rungs=(ladder.rungs||[]).map(rung=>{
    const p=mapPoint(rung.positionM),normal=mapPoint(rung.normal).normalize(),tangent=v(normal.z,0,-normal.x);
    const orientation=new T.Quaternion().setFromUnitVectors(v(1,0,0),tangent);
    orientation.multiply(new T.Quaternion().setFromAxisAngle(v(1,0,0),Math.PI/4));
    const bar=add(staticRoot,new T.BoxGeometry(rung.widthM,rung.crossSectionM,rung.crossSectionM),steel,p.toArray());
    bar.quaternion.copy(orientation);
    return {rung,p,tangent,normal};
  });
  const algae=mat(0x596443,.95,.01),activeRungs=rungs.filter(({rung})=>rung.positionM[2]<=2);
  const grime=new T.InstancedMesh(new T.BoxGeometry(1,1,1),algae,activeRungs.reduce((n,{rung})=>n+rung.cleaningGrid.length,0));
  grime.castShadow=true;grime.receiveShadow=true;parent.add(grime);
  const cells=[];
  for(const {rung,p,tangent,normal} of activeRungs)for(let i=0;i<rung.cleaningGrid.length;i++){
    const length=rung.widthM/rung.cleaningGrid.length;
    const center=p.clone().addScaledVector(tangent,(i+.5)*length-rung.widthM/2).addScaledVector(normal,rung.radiusM+.001);
    const basis=new T.Matrix4().makeBasis(tangent,v(0,1,0),normal),quaternion=new T.Quaternion().setFromRotationMatrix(basis);
    cells.push({rung,i,center,quaternion,length,last:-1});
  }
  for(const member of detail.fender.members){
    const [x,y]=member.positionM,r=member.diameterM/2,base=member.baseM,top=member.topM;
    const material=fenderFinish.clone();
    material.color.setScalar(member.condition==='deformed'?.62:member.condition==='scuffed'?.87:1);
    material.metalness=1;
    const bend=member.condition==='deformed'?.12:0;
    const normal=mapPoint(member.normal).setY(0).normalize(),mid=(base+top)/2;
    const points=[[x,base,-y],[x+bend*normal.x,mid,-y+bend*normal.z],[x,top,-y]];
    for(let i=0;i<2;i++){
      const pipe=rod(staticRoot,points[i],points[i+1],r,material,20).geometry;
      const {position,uv}=pipe.attributes;
      for(let j=0;j<uv.count;j++){
        const heightFraction=(i+.5+position.getY(j)/pipe.parameters.height)*.5;
        uv.setXY(j,(8.5+1007*heightFraction)/1024,(1280.5+127*uv.getX(j))/2048);
      }
    }
    const wall=Math.sqrt(radius*radius-x*x);
    for(const h of [-2.2,1.15,4.4,8.45]){
      add(staticRoot,new T.BoxGeometry(.42,.52,.045),steel,[x,h,wall]);
      rod(staticRoot,[x,h-.12,wall],[x,h+.16,-y],.085,steel);
      for(const side of [-1,1])for(const z of [-.16,.16])
        add(staticRoot,new T.SphereGeometry(.036,6,4),steel,[x+side*.145,h+z,wall+.023]);
    }
    if(member.condition==='scuffed'){
      const center=mapPoint([x,y,2.1]).addScaledVector(normal,r+.002);
      const orientation=new T.Quaternion().setFromUnitVectors(v(0,0,1),normal);
      const scar=mat(0xb4b0a4,.92,.02);
      for(const [offset,angle] of [[-.05,-.22],[0,.14],[.055,-.12]]){
        const mark=add(staticRoot,new T.BoxGeometry(.13,.012,.003),scar,center.clone().add(v(0,offset,0)).toArray());
        mark.quaternion.copy(orientation).multiply(new T.Quaternion().setFromAxisAngle(v(0,0,1),angle));
      }
    }
  }
  const yellow=mat(0xdca52c,.53,0),platformY=5.1,platformZ=radius+.75;
  for(let i=-4;i<=4;i++)rod(staticRoot,[i*.2,platformY+.065,platformZ-.62],[i*.2,platformY+.065,platformZ+.62],.018,steel,8);
  for(const z of [platformZ-.62,platformZ+.62])rod(staticRoot,[-.9,platformY+.065,z],[.9,platformY+.065,z],.025,steel,8);
  for(const x of [-.82,.82])rod(staticRoot,[x,platformY+.065,platformZ-.62],[x,platformY+.065,platformZ+.62],.018,steel,8);
  for(const x of [-.85,0,.85])rod(staticRoot,[x,platformY+.08,platformZ-.63],[x,platformY+.95,platformZ-.63],.035,yellow,10);
  for(const z of [platformZ-.63,platformZ+.63])rod(staticRoot,[-.85,platformY+.92,z],[.85,platformY+.92,z],.035,yellow,10);
  for(const x of [-.85,.85])rod(staticRoot,[x,platformY+.92,platformZ-.63],[x,platformY+.92,platformZ+.63],.035,yellow,10);
  for(const x of [-.68,.68])rod(staticRoot,[x,platformY-.05,radius-.02],[x*.78,platformY-.85,platformZ-.35],.09,steel,12);
  const upperY=12.7,upperZ=radius+.62;
  for(let i=-3;i<=3;i++)rod(staticRoot,[i*.2,upperY+.055,upperZ-.48],[i*.2,upperY+.055,upperZ+.48],.016,steel,8);
  for(const z of [upperZ-.48,upperZ+.48])rod(staticRoot,[-.72,upperY+.055,z],[.72,upperY+.055,z],.022,steel,8);
  for(const x of [-.68,.68]){
    rod(staticRoot,[x,upperY+.05,upperZ-.48],[x,upperY+.82,upperZ-.48],.03,yellow,8);
    rod(staticRoot,[x,upperY+.82,upperZ-.48],[x,upperY+.82,upperZ+.48],.03,yellow,8);
    rod(staticRoot,[x,upperY+.82,upperZ+.48],[x,upperY+.05,upperZ+.48],.03,yellow,8);
  }
  const serviceDeckY=waterline+15,deckInner=radius-.04,deckOuter=radius+1.8,deckThickness=.12;
  const openingHalf=Math.asin(.31/deckInner),platform=new T.Group();
  platform.position.set(center[0],0,-center[1]);platform.rotation.y=ladder.angleRad||0;staticRoot.add(platform);
  const mid=(deckInner+deckOuter)/2,step=(2*Math.PI-2*openingHalf)/72;
  const panel=new T.BoxGeometry(1,deckThickness,deckOuter-deckInner);
  const corners=panel.attributes.position;
  for(let i=0;i<corners.count;i++)corners.setX(i,corners.getX(i)*(2*(mid+corners.getZ(i))*Math.tan(step/2)-.008));
  for(let i=0;i<72;i++){
    const a=openingHalf+(i+.5)*step;
    const deck=add(platform,panel,steel,
      [mid*Math.cos(a),serviceDeckY-deckThickness/2,mid*Math.sin(a)]);
    deck.rotation.y=Math.PI/2-a;
  }
  for(let i=0;i<72;i+=4){
    const a=openingHalf+(Math.PI*2-2*openingHalf)*(i+2)/72,c=Math.cos(a),s=Math.sin(a);
    rod(platform,[deckInner*c,serviceDeckY-deckThickness-.08,deckInner*s],[deckOuter*c,serviceDeckY-deckThickness-.08,deckOuter*s],.055,steel,8);
    rod(platform,[deckInner*c,serviceDeckY-.90,deckInner*s],[(deckOuter-.05)*c,serviceDeckY-.27,(deckOuter-.05)*s],.075,steel,8);
  }
  for(let i=0;i<=72;i++){
    const a=openingHalf+(Math.PI*2-2*openingHalf)*i/72,c=Math.cos(a),s=Math.sin(a),p=[deckOuter*c,serviceDeckY,deckOuter*s];
    if(i%2===0)rod(platform,[p[0],p[1],p[2]],[p[0],p[1]+1.1,p[2]],.032,yellow,8);
    if(i<72){
      const next=openingHalf+(Math.PI*2-2*openingHalf)*(i+1)/72,n=[deckOuter*Math.cos(next),deckOuter*Math.sin(next)];
      rod(platform,[p[0],p[1]+1.1,p[2]],[n[0],serviceDeckY+1.1,n[1]],.028,yellow,8);
      rod(platform,[p[0],p[1]+.55,p[2]],[n[0],serviceDeckY+.55,n[1]],.022,steel,8);
      const toe=add(platform,new T.BoxGeometry(deckOuter*(next-a)-.008,.15,.035),yellow,
        [(p[0]+n[0])/2,serviceDeckY+.075,(p[2]+n[1])/2]);
      toe.rotation.y=Math.PI/2-(a+next)/2;
      const beam=add(platform,new T.BoxGeometry(2*deckOuter*Math.sin((next-a)/2),.32,.12),steel,
        [toe.position.x,serviceDeckY-.16,toe.position.z]);
      beam.rotation.y=toe.rotation.y;
    }
  }
  for(const a of [openingHalf,-openingHalf]){
    const c=Math.cos(a),s=Math.sin(a),side=Math.sign(a),hinge=[deckOuter*c,serviceDeckY,deckOuter*s],end=[deckOuter*c-.75*s*side,serviceDeckY,deckOuter*s+.75*c*side];
    rod(platform,[hinge[0],serviceDeckY,hinge[2]],[hinge[0],serviceDeckY+1.1,hinge[2]],.035,yellow,8);
    rod(platform,[hinge[0],serviceDeckY+1.1,hinge[2]],[end[0],serviceDeckY+1.1,end[2]],.03,yellow,8);
    rod(platform,[hinge[0],serviceDeckY+.55,hinge[2]],[end[0],serviceDeckY+.55,end[2]],.022,steel,8);
    rod(platform,[end[0],serviceDeckY+.55,end[2]],[end[0],serviceDeckY+1.1,end[2]],.03,yellow,8);
  }
  staticRoot.updateMatrixWorld(true);
  const batches=new Map();
  staticRoot.traverse(mesh=>{
    if(!mesh.isMesh)return;
    if(!batches.has(mesh.material))batches.set(mesh.material,[]);
    batches.get(mesh.material).push(mesh.geometry.clone().applyMatrix4(mesh.matrixWorld));
  });
  const structure=new T.Scene();parent.add(structure);
  for(const [material,geometries] of batches){const merged=mergeGeometries(geometries),mesh=new T.Mesh(merged,material);mesh.castShadow=mesh.receiveShadow=true;structure.add(mesh);for(const geometry of geometries)geometry.dispose();}
  parent.remove(staticRoot);
  return {rungs,cells,grime,structure};
}

function shadeLanding(renderer,structure,sunDirection,coating){
  const bounds=new T.Box3().setFromObject(structure),{center,radius}=bounds.getBoundingSphere(new T.Sphere());
  const camera=new T.OrthographicCamera();
  camera.position.copy(center).addScaledVector(sunDirection,radius+1);camera.lookAt(center);camera.updateMatrixWorld();
  const {min,max}=bounds.applyMatrix4(camera.matrixWorldInverse);
  Object.assign(camera,{left:min.x,right:max.x,bottom:min.y,top:max.y,near:-max.z,far:-min.z});camera.updateProjectionMatrix();
  const texelsPerMeter=80,width=Math.ceil((max.x-min.x)*texelsPerMeter),height=Math.ceil((max.y-min.y)*texelsPerMeter);
  const depth=new T.DepthTexture(width,height);
  depth.compareFunction=T.LessEqualCompare;depth.minFilter=depth.magFilter=T.LinearFilter;
  const target=new T.WebGLRenderTarget(width,height,{format:T.RedFormat,depthTexture:depth,magFilter:T.NearestFilter,minFilter:T.NearestFilter});
  structure.overrideMaterial=new T.MeshDepthMaterial({side:T.DoubleSide});
  renderer.setRenderTarget(target);renderer.render(structure,camera);renderer.setRenderTarget(null);
  structure.overrideMaterial.dispose();structure.overrideMaterial=null;
  const paint=coating.onBeforeCompile;
  coating.onBeforeCompile=shader=>{
    paint(shader);
    shader.uniforms.landingProjection={value:new T.Matrix4().multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse)};
    shader.uniforms.landingDepth={value:depth};
    shader.uniforms.landingBlocker={value:target.texture};
    shader.uniforms.sunDiscScale={value:(camera.far-camera.near)*Math.tan(T.MathUtils.degToRad(.266))*texelsPerMeter};
    shader.vertexShader='uniform mat4 landingProjection;varying vec3 landingClip;\n'+shader.vertexShader.replace(
      '#include <project_vertex>','#include <project_vertex>\nlandingClip=(landingProjection*modelMatrix*vec4(transformed,1.)).xyz;');
    shader.fragmentShader=`uniform highp sampler2DShadow landingDepth;uniform sampler2D landingBlocker;
      uniform float sunDiscScale;varying vec3 landingClip;
      float landingSun(){
        if(any(greaterThanEqual(abs(landingClip),vec3(1.))))return 1.;
        vec3 p=landingClip*.5+.5;
        float gap=p.z+texture2D(landingBlocker,p.xy).r-1.;
        vec2 r=max(.85,.55*gap*sunDiscScale)/vec2(textureSize(landingDepth,0));
        return .2*(texture(landingDepth,p)+texture(landingDepth,p+vec3(r,0.))+texture(landingDepth,p-vec3(r,0.))
          +texture(landingDepth,p+vec3(r.x,-r.y,0.))+texture(landingDepth,p+vec3(-r.x,r.y,0.)));
      }\n`+shader.fragmentShader.replace('#include <lights_fragment_begin>',T.ShaderChunk.lights_fragment_begin.replace(
        /getShadow\( directionalShadowMap[^)]*\)/,'min($&,dot(geometryNormal,directLight.direction)>0.?landingSun():1.)'));
  };
  return target;
}

function turbinesForReference(parent,nearAsset,farAsset,quality){
  const lat0=56+12.790/60,lon0=-(2+9.915/60),cos=Math.cos(lat0*Math.PI/180);
  const sites=[
    [18.580,15.153],[16.536,18.785],[18.489,14.668],[15.487,17.828],[17.845,14.153],[14.978,17.394],
    [17.267,13.665],[12.603,15.198],[16.755,13.248],[12.129,14.751],[16.231,12.822],[11.632,14.330],
    [19.921,17.623],[14.988,18.873],[19.521,17.097],[13.181,17.095],[17.341,14.989],[12.715,16.640],
    [16.365,14.109],[12.270,16.197],[15.822,13.695],[11.379,15.279],[14.964,12.817],[10.435,14.405],
    [18.293,17.155],[9.572,13.520],[17.882,16.725],[14.806,19.943],[16.984,15.858],[14.322,19.488],
    [15.017,14.076],[13.865,19.043],[18.666,18.572],[13.397,18.588],[18.135,18.127],[12.932,18.134],
    [16.321,16.376],[12.466,17.677],[15.848,15.946],[11.997,17.214],[13.894,14.179],[20.015,16.490],
    [13.417,13.744],[19.484,15.474],[12.421,12.828],[9.915,12.790],[16.122,17.324],[11.513,16.740],
    [15.658,16.874],[11.027,16.263],[14.720,16.029],[10.555,15.808],[11.251,12.829],[10.079,15.324],
  ];
  const positions=[];
  for(const [westMinutes,northMinutes] of sites){
    const lon=-2-westMinutes/60,lat=56+northMinutes/60;
    const east=(lon-lon0)*111320*cos,north=(lat-lat0)*111320;
    if(Math.hypot(east,north)>5)positions.push(v(east,0,-north));
  }
  const highDetail=(camera,height,p)=>167*height/(2*camera.position.distanceTo(p)*Math.tan(camera.fov*Math.PI/360))>=80;
  if(quality==='reference'){
    const turbines=positions.map(position=>[nearAsset,farAsset].map(asset=>{
      const group=asset.clone(true);group.position.copy(position);group.scale.setScalar(167/240);
      group.traverse(o=>o.layers.set(2));parent.add(group);
      return {group,rotor:group.getObjectByName('rotor')};
    }));
    return {update(camera,height,time){turbines.forEach((levels,i)=>{
      const active=highDetail(camera,height,positions[i])?0:1;
      levels.forEach(({group,rotor},j)=>{group.visible=j===active;rotor.rotation.x=.16*time;});
    });}};
  }
  const frustum=new T.Frustum(),bounds=new T.Sphere(v(0,0,0),167),matrix=new T.Matrix4();
  const placement=new T.Matrix4().makeScale(167/240,167/240,167/240);
  function makeInstances(asset){
    asset.updateMatrixWorld(true);
    const meshes=[];
    asset.traverse(child=>{
      if(!child.isMesh)return;
      const instances=new T.InstancedMesh(child.geometry,child.material,positions.length);instances.layers.set(2);instances.castShadow=false;instances.receiveShadow=false;
      instances.frustumCulled=false;parent.add(instances);meshes.push({instances,child});
    });
    return meshes;
  }
  const levels=[makeInstances(nearAsset),makeInstances(farAsset)];
  return {update(camera,height,time){
    camera.updateMatrixWorld();
    frustum.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse));
    for(const asset of [nearAsset,farAsset])asset.getObjectByName('rotor').rotation.x=.16*time;
    nearAsset.updateMatrixWorld(true);farAsset.updateMatrixWorld(true);
    const counts=[0,0];
    for(const position of positions){
      bounds.center.copy(position);bounds.center.y+=150*167/240;
      if(!frustum.intersectsSphere(bounds))continue;
      const level=highDetail(camera,height,position)?0:1,index=counts[level]++;
      placement.setPosition(position);
      for(const {instances,child} of levels[level]){
        instances.setMatrixAt(index,matrix.multiplyMatrices(placement,child.matrixWorld));
      }
    }
    levels.forEach((meshes,level)=>meshes.forEach(({instances})=>{
      instances.count=counts[level];instances.instanceMatrix.needsUpdate=true;
    }));
  }};
}

export async function createOffshoreWorld({canvas,bowCanvas,plant,quality='reference',weather='clear'}){
  const scene=new T.Scene(),renderer=new T.WebGLRenderer({canvas,antialias:true,powerPreference:'high-performance'});
  renderer.setPixelRatio(1);
  renderer.outputColorSpace=T.SRGBColorSpace; renderer.toneMapping=T.AgXToneMapping; renderer.toneMappingExposure=1.05;
  renderer.shadowMap.enabled=true; renderer.shadowMap.type=T.PCFSoftShadowMap;
  const source=plant.scene,center=source.monopile.centerM,origin=mapPoint([center[0],center[1],source.monopile.waterlineM]);
  const seabed=add(scene,new T.PlaneGeometry(1600,1600),mat(0x45514d,.98),[origin.x,source.monopile.seabedM,origin.z]); seabed.rotation.x=-Math.PI/2; seabed.receiveShadow=true;
  const assets=await loadOffshoreAssets(renderer,plant);
  for(const tower of [assets.near,assets.far])tower.getObjectByName('monopile').scale.set(source.monopile.radiusM/5,1,source.monopile.radiusM/5);
  const main=assets.near; main.position.copy(origin); scene.add(main);
  const rotor=main.getObjectByName('rotor');
  const remote=turbinesForReference(scene,assets.near,assets.far,quality);
  main.getObjectByName('monopile').material=assets.landingCoating;
  const landingParts=landing(scene,source.monopile.radiusM,source.monopile.waterlineM,source,main.getObjectByName('tower').material);
  const grimeMatrix=new T.Matrix4(),grimeScale=new T.Vector3();
  const boat=plant.boat; scene.add(boat.root);
  const buoyModels=[];
  for(const buoy of source.buoys||[]){
    const p=mapPoint(buoy.positionM),b=new T.Group();b.position.copy(p);scene.add(b);
    const mast=buoy.mastHeightM,lightColor=buoy.light.color==='red'?0xe23f38:buoy.light.color==='yellow'?0xffdf56:0x55c27a;
    const body=mat(buoy.bodyColor==='yellow'?0xffc928:0xf07c28,.38,.05),yellow=mat(0xffd329,.42,.05);
    if(buoy.id==='buoy-1'){
      const profile=[[0,-.710],[.20,-.710],[.30,-.66],[.49,-.58],[.70,-.39],[.84,-.15],[.875,0],[.84,.18],[.75,.39],[.63,.545],[0,.545]].map(([r,y])=>new T.Vector2(r,y));
      add(b,new T.LatheGeometry(profile,48),body);
      add(b,new T.CylinderGeometry(.43,.43,.08,32),yellow,[0,.57,0]);
      add(b,new T.CylinderGeometry(.31,.35,.59,24),body,[0,.84,0]);
      add(b,new T.CylinderGeometry(.35,.29,.855,24),body,[0,1.5625,0]);
      add(b,new T.CylinderGeometry(.48,.48,.08,32),yellow,[0,1.99,0]);
      const markY=3.003;
      add(b,new T.CylinderGeometry(.075,.09,1.013,12),steel,[0,2.4965,0]);
      const lensY=buoy.focalPlaneHeightM,lens=add(b,new T.CylinderGeometry(.20,.20,.24,24),new T.MeshBasicMaterial({color:lightColor}),[0,lensY,0]);
      const side=.578,bar=.087;
      rod(b,[-side/2,markY-side/2,0],[side/2,markY+side/2,0],bar/2,yellow,10);
      rod(b,[-side/2,markY+side/2,0],[side/2,markY-side/2,0],bar/2,yellow,10);
      const lamp=new T.PointLight(lightColor,0,18,2);lamp.position.copy(lens.position);b.add(lamp);buoyModels.push({buoy,group:b,lamp,lens,lightColor});
      continue;
    }
    const radius=.82,bodyHeight=.9;
    add(b,new T.CylinderGeometry(radius*.82,radius,bodyHeight,24),body,[0,bodyHeight/2,0]);
    const waterline=add(b,new T.TorusGeometry(radius*.9,.035,8,32),mat(0xf5e6ad,.28,.18),[0,.08,0]);waterline.rotation.x=Math.PI/2;
    const poleHeight=mast-bodyHeight-.55;
    add(b,new T.CylinderGeometry(.075,.09,poleHeight,12),steel,[0,bodyHeight+poleHeight/2,0]);
    add(b,new T.CylinderGeometry(.16,.16,.22,16),steel,[0,mast-.48,0]);
    const lensY=mast-.25,lens=add(b,new T.SphereGeometry(.14,16,12),new T.MeshBasicMaterial({color:lightColor}),[0,lensY,0]);
    const markY=mast-.03;
    for(const axis of [0,Math.PI/2])for(const sign of [-1,1]){
      const a=v(-.36,markY-.18*sign,0),c=v(.36,markY+.18*sign,0);a.applyAxisAngle(v(0,1,0),axis);c.applyAxisAngle(v(0,1,0),axis);
      rod(b,a.toArray(),c.toArray(),.055,yellow,8);
    }
    const lamp=new T.PointLight(lightColor,0,18,2);lamp.position.copy(lens.position);b.add(lamp);buoyModels.push({buoy,group:b,lamp,lens,lightColor});
  }
  const visibleDamage=source.splashCoatingPatches.filter(patch=>patch.appearance!=='intact');
  const defects=visibleDamage.map(defect=>{
    const p=mapPoint(defect.positionM),normal=mapPoint(defect.normal).normalize(),patch=new T.Group();patch.position.copy(p).addScaledVector(normal,.008);patch.quaternion.setFromUnitVectors(v(0,0,1),normal);scene.add(patch);
    const width=defect.widthM,height=defect.heightM,mask=document.createElement('canvas');mask.width=mask.height=128;
    const ctx=mask.getContext('2d');ctx.fillStyle='#fff';ctx.beginPath();
    for(let i=0;i<96;i++){
      const a=i*Math.PI/48,w=.82+.12*Math.sin(3*a+.35)+.08*Math.cos(7*a)+.055*Math.sin(23*a+1);
      const x=62+54*w*Math.cos(a),y=59+44*w*Math.sin(a)+9*Math.cos(a);
      if(i)ctx.lineTo(x,y);else ctx.moveTo(x,y);
    }
    ctx.closePath();ctx.fill();
    for(const [x,y,length] of [[48,83,29],[58,88,14],[79,84,20]]){
      ctx.beginPath();ctx.moveTo(x-1.8,y);ctx.lineTo(x+.8,y+length);ctx.lineTo(x+2,y);ctx.fill();
    }
    ctx.globalCompositeOperation='destination-out';for(let i=0;i<18;i++){const x=18+(i*37%92),y=16+(i*61%96),r=2+i%5;ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);ctx.fill();}
    const alpha=new T.CanvasTexture(mask);alpha.colorSpace=T.NoColorSpace;
    const coating=new T.MeshStandardMaterial({map:assets.textures.color,normalMap:assets.textures.normal,roughnessMap:assets.textures.roughness,alphaMap:alpha,transparent:true,side:T.DoubleSide,roughness:.9,metalness:0,normalScale:new T.Vector2(.2,.2),depthWrite:false});
    const decal=add(patch,new T.PlaneGeometry(width,height),coating);decal.renderOrder=2;
    return patch;
  });
  const sea=await createMarineEnvironment(scene,renderer,[[origin.x,origin.z]],{weather,seaWeather:plant.weather,waveBands:plant.waveBands,pileDiffraction:plant.pileDiffraction,windMoments:assets.windMoments,foamParcels:assets.foamParcels,fullScale:true,pileRadiusM:source.monopile.radiusM,vesselScale:source.vesselGeometry.lengthM/5.7,shadowSite:main,workRadiusM:source.vesselGeometry.lengthM+source.vesselGeometry.armReachM,quality});
  const landingShadow=shadeLanding(renderer,landingParts.structure,sea.uniforms.sunDirection.value,assets.landingCoating);
  const stem=new T.Vector3(),throughWater=new T.Vector3();
  createPileSplash(scene,center,source.monopile.radiusM,sea.uniforms,sea.waveDefines);
  bowCanvas.width=640; bowCanvas.height=360;
  const bowContext=bowCanvas.getContext('2d');
  const externalCamera=new T.PerspectiveCamera(47,1,.1,20000),bowCamera=new T.PerspectiveCamera(69,640/360,.04,20000);
  externalCamera.layers.enable(2);bowCamera.layers.enable(2);
  const cameras={external:externalCamera,bow:bowCamera};
  const orbitTarget=origin.clone().add(v(0,Math.max(5,plant.weather.tideM+3),0));
  const orbitPose=new T.Spherical(530,Math.PI/2-.19,Math.PI/2+.32);
  let weatherName=weather;
  let renderWidth=0,renderHeight=0;
  function syncSize(){
    if(renderWidth===canvas.width&&renderHeight===canvas.height)return;
    renderWidth=canvas.width;renderHeight=canvas.height;renderer.setSize(renderWidth,renderHeight,false);sea.resize(renderWidth,renderHeight,640,360);
  }
  function updateWeather(){
    const presets={clear:{turbidity:.16,exposure:1.08,fog:0xadb9c4,density:.00028},overcast:{turbidity:.43,exposure:.82,fog:0xb2b9bb,density:.00065},backlight:{turbidity:.25,exposure:1.02,fog:0xc1b6ac,density:.00038}};
    const w=typeof weatherName==='string'?presets[weatherName]:null;
    renderer.toneMappingExposure=w?.exposure??1.0;
    return w||{turbidity:.25,exposure:1,fog:0x879da7,density:.00015};
  }
  function updateSea(camera,time){
    const w=updateWeather(),surface=plant.waveAt(camera.position.x,-camera.position.z,time);
    sea.update(camera,boat.root.position,time,surface.tideM,w.turbidity,surface.elevationM);
    sea.uniforms.marineExtinction.value=w.density;
    if(camera.position.y>surface.elevationM){scene.fog.color.set(w.fog);scene.fog.density=w.density;}
    else scene.fog.color.set(0x204550);
    const depth=surface.elevationM-source.monopile.seabedM;
    seabed.visible=camera.position.y>surface.elevationM
      ? quality==='reference'||2*depth*(.23+.97*w.turbidity)<8
      : (camera.position.y-source.monopile.seabedM)*scene.fog.density<2.65;
  }
  function poseObjects(time){
    const state=plant.state,p=state.positionM;
    boat.root.position.copy(mapPoint(p));
    const [qx,qy,qz,qw]=state.attitudeXYZW; boat.root.quaternion.set(qx,qz,-qy,qw);
    rotor.rotation.x=.16*time;
    assets.updateWetline(time);
    boat.root.updateMatrixWorld(true);
    for(const patch of defects)patch.visible=true;
    const {cells,grime}=landingParts;
    if(cells.some(cell=>cell.last!==cell.rung.cleaningGrid[cell.i])){
      let visible=0;
      for(const cell of cells){
        cell.last=cell.rung.cleaningGrid[cell.i];
        if(cell.last===1)continue;
        grimeScale.set(cell.length*(1-cell.last),cell.rung.cleaningFaceWidthM,.002);
        grimeMatrix.compose(cell.center,cell.quaternion,grimeScale);
        grime.setMatrixAt(visible++,grimeMatrix);
      }
      grime.count=visible;grime.instanceMatrix.needsUpdate=true;
    }
    for(const item of buoyModels){item.group.position.copy(mapPoint(item.buoy.positionM));const lit=plant.lightState(item.buoy.id,time);item.lamp.intensity=lit?1.4:0;item.lens.material.color.set(lit?item.lightColor:0x202729);}
  }
  function setCameras(shot){
    if(shot==='orbit'){
      externalCamera.position.setFromSpherical(orbitPose).add(orbitTarget);
      externalCamera.lookAt(orbitTarget);externalCamera.fov=48;
    }else{
      const azimuth=.63+.55*Math.sin(plant.state.timeS*.055);
      const presets={
        approach:{position:boat.root.position.clone().add(v(-18,18,70)),target:origin.clone().add(v(0,60,0)),fov:70},
        service:{position:origin.clone().add(v(44,10.5,62)),target:origin.clone().add(v(-18,5.6,13)),fov:38},
        field:{position:origin.clone().add(v(61.742,15.593,11.874)),target:origin.clone().add(v(2.383,6.066,20.620)),fov:38},
        site:{position:origin.clone().add(v(-7200,2100,5300)),target:origin.clone().add(v(0,80,0)),fov:52},
        ladder:{position:origin.clone().add(v(-7,4,13)),target:origin.clone().add(v(0,2.5,5)),fov:48},
        backlight:{position:origin.clone().add(v(-24*Math.cos(azimuth),3.6,-24*Math.sin(azimuth))),target:origin.clone().add(v(0,5.3,0)),fov:56},
        wake:{position:v(-13,6.5,4).applyQuaternion(boat.root.quaternion).add(boat.root.position),target:boat.root.position,fov:48},
      };
      const pose=presets[shot]||presets.approach;
      externalCamera.position.copy(pose.position);externalCamera.lookAt(pose.target);externalCamera.fov=pose.fov;
    }
    externalCamera.aspect=canvas.width/canvas.height;externalCamera.updateProjectionMatrix();
    const geometry=source.vesselGeometry,mount=geometry.cameraMountBodyM;
    const eye=mapPoint(mount).applyQuaternion(boat.root.quaternion).add(boat.root.position);
    const down=geometry.cameraDownRad,direction=v(Math.cos(down),-Math.sin(down),0).applyQuaternion(boat.root.quaternion);
    bowCamera.position.copy(eye);bowCamera.up.set(0,1,0).applyQuaternion(boat.root.quaternion);bowCamera.fov=geometry.cameraFovDeg;bowCamera.aspect=640/360;bowCamera.lookAt(eye.clone().add(direction.multiplyScalar(30)));bowCamera.updateProjectionMatrix();bowCamera.updateMatrixWorld();
  }
  function drawBow(time){
    syncSize();
    updateSea(bowCamera,time);
    remote.update(bowCamera,360,time);sea.captureWater(renderer,bowCamera,true);renderer.setRenderTarget(null);renderer.setViewport(0,0,640,360);renderer.setScissor(0,0,640,360);renderer.setScissorTest(true);renderer.render(scene,bowCamera);renderer.setScissorTest(false);
    bowContext.drawImage(canvas,0,canvas.height-360,640,360,0,0,640,360);
  }
  function drawExternal(time){
    syncSize();
    renderer.setRenderTarget(null);renderer.setViewport(0,0,canvas.width,canvas.height);
    updateSea(externalCamera,time);
    remote.update(externalCamera,canvas.height,time);sea.captureWater(renderer,externalCamera,false);renderer.render(scene,externalCamera);
  }
  function draw(view='dual',shot='approach'){
    const time=plant.state.timeS||0;poseObjects(time);setCameras(shot);
    renderer.shadowMap.autoUpdate=false;renderer.shadowMap.needsUpdate=true;
    const {positionM,velocityBodyMps,headingRad}=plant.state;
    const [wx,wy]=plant.waveAt(positionM[0],positionM[1],time).velocityMps;
    const c=Math.cos(headingRad),s=Math.sin(headingRad),[u,v]=velocityBodyMps;
    throughWater.set(c*u-s*v-wx,0,wy-s*u-c*v);
    const lead=source.vesselGeometry.lengthM*(throughWater.x*c-throughWater.z*s>=0?.47:-.53);
    for(let j=0;j<2;j++){
      stem.set(lead,0,(1-2*j)*plant.profile.propellerLeverM).applyQuaternion(boat.root.quaternion).add(boat.root.position);
      sea.setWake(j,stem,throughWater);
    }
    sea.setWakeTrail(plant.propellerSample(),plant.wakeHistory,plant.weather.currentMps);
    if(view==='bow'||view==='dual')drawBow(time);
    if(view==='external'||view==='dual')drawExternal(time);
  }
  const gl=renderer.getContext();
  async function submitted(){
    const fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
    gl.flush();
    while(gl.clientWaitSync(fence,0,0)===gl.TIMEOUT_EXPIRED)await new Promise(requestAnimationFrame);
    gl.deleteSync(fence);
  }
  function photo(shot){
    draw('bow',shot);
    const still=document.createElement('canvas');
    still.width=bowCanvas.width;still.height=bowCanvas.height;
    still.getContext('2d').drawImage(bowCanvas,0,0);
    return still;
  }
  function orbit(dx,dy,zoom,pan){
    if(pan){
      const scale=2*orbitPose.radius*Math.tan(Math.PI*externalCamera.fov/360)/canvas.clientHeight;
      const right=v(Math.cos(orbitPose.theta),0,-Math.sin(orbitPose.theta));
      const up=new T.Vector3().setFromSpherical(orbitPose).normalize().cross(right);
      orbitTarget.addScaledVector(right,-dx*scale).addScaledVector(up,dy*scale);
      orbitTarget.y=Math.max(orbitTarget.y,origin.y+plant.weather.tideM+3);
    }else{
      const radians=2*Math.PI/canvas.clientHeight;
      orbitPose.theta-=dx*radians;
      orbitPose.phi=T.MathUtils.clamp(orbitPose.phi-dy*radians,.01,Math.PI/2-.02);
    }
    orbitPose.radius=T.MathUtils.clamp(orbitPose.radius*Math.exp(zoom*.001),1,12000);
  }
  return {renderer,cameras,draw,photo,submitted,orbit,dispose(){landingShadow.dispose();renderer.dispose();}};
}
