import * as T from './vendor/three/build/three.core.min.js';

const rad=Math.PI/180;
const cad=(x,y,z)=>new T.Vector3(x*.001,z*.001,-y*.001);
const planeHeight=38.067428;
const nominalRollGmM=.0694,lowerCgM=.005;
export const rollGmM=nominalRollGmM+lowerCgM;
export const waterplaneRotation=new T.Quaternion().setFromUnitVectors(new T.Vector3(.09482,1,-.05094*nominalRollGmM/rollGmM).normalize(),new T.Vector3(0,1,0));
export function hullPoint(x,y,z){return cad(x,y,z-planeHeight).applyQuaternion(waterplaneRotation);}
export const hullLengthM=.25005, hullWidthM=.186, shallowestPropTipDepthM=.01622;
const shaftX=-118.2,shaftY=65.55,shaftTilt=10*rad,shaftZ=26.92041595+(shaftX+72.5741801)*Math.tan(shaftTilt);
export const shaftCenters=[hullPoint(shaftX,shaftY,shaftZ),hullPoint(shaftX,-shaftY,shaftZ)];
export const shaftAxis=new T.Vector3(Math.cos(shaftTilt),Math.sin(shaftTilt),0).applyQuaternion(waterplaneRotation);
const shoulderAngle=Math.atan2(203.6598633-142.8,66.3029251);
export const armRestAnglesDeg=[-90,shoulderAngle/rad,(Math.atan2(152-203.6598633,140-66.3029251)-shoulderAngle)/rad];
export const jointLimits=[[-45,90],[-30,5],[-30,15]];
export const armStowAnglesDeg=[90,0,-15];
export const armGeometry={baseX:-.035,shoulderZ:(142.8-planeHeight)*.001,upper:.09,forearm:.09};
export const bowOptics={mount:[.0777,0,(90.95-planeHeight)*.001],fov:69};
export const coatCells=18;

const shoulderPivot=cad(0,0,142.8-110.65),elbowPivot=cad(0,-66.3029251,203.6598633-142.8);
const assemblyMassG=1017.35,baseMassG=31.64,upperMassG=41.86,forearmMassG=17.46;
const forearmMoment=cad(.186,-30.667,-21.487).multiplyScalar(forearmMassG);
const upperMoment=cad(.632,-45.465,41.558).multiplyScalar(upperMassG).addScaledVector(elbowPivot,forearmMassG);
const baseMoment=cad(.704,4.269,24.296).multiplyScalar(baseMassG).addScaledVector(shoulderPivot,upperMassG+forearmMassG);
const restArmMoment=baseMoment.clone().add(upperMoment).add(forearmMoment);

export function armCgShift(arm,shift){
  return shift.copy(forearmMoment).applyQuaternion(arm.elbow.quaternion).add(upperMoment)
    .applyQuaternion(arm.shoulder.quaternion).add(baseMoment).applyQuaternion(arm.yaw.quaternion)
    .sub(restArmMoment).multiplyScalar(1/assemblyMassG).applyQuaternion(waterplaneRotation);
}

function joint(parent,position){
  const node=new T.Group();node.position.copy(position);parent.add(node);return node;
}
export function createASV(id,serviceScale){
  const root=new T.Group();root.name='ASV / '+id;
  const body=joint(root,hullPoint(0,0,0));body.quaternion.copy(waterplaneRotation);
  const yaw=joint(body,cad(-35,0,110.65)),shoulder=joint(yaw,shoulderPivot);
  const elbow=joint(shoulder,elbowPivot);
  const tip=joint(elbow,cad(0,66.3029251-140,152-203.6598633));
  const props=[shaftY,-shaftY].map(y=>{
    const shaft=joint(body,cad(shaftX,y,shaftZ));shaft.rotation.z=shaftTilt;
    return joint(shaft,new T.Vector3());
  });
  const eye=joint(body,cad(77.7,0,90.95));
  return {root,body,props,arm:{yaw,shoulder,elbow,tip},eye,serviceScale};
}
export function applyJoints(arm,joints){
  arm.yaw.rotation.y=joints[0];
  arm.shoulder.rotation.x=-joints[1];
  arm.elbow.rotation.x=-joints[2];
}
export function mountAssembly(boat,model,coat){
  const targets={body:boat.body,port:boat.props[0],starboard:boat.props[1],...boat.arm};
  for(const group of [...model.children])targets[group.name].add(group);
  const materials=new Set();
  boat.root.traverse(mesh=>{
    if(mesh.isMesh){mesh.receiveShadow=true;materials.add(mesh.material);}
  });
  for(const paint of materials){
    if(!paint.name.startsWith('print-'))continue;
    paint.onBeforeCompile=shader=>{
      Object.assign(shader.uniforms,{wetField:coat.field,wetPhase:coat.phase,submergedCoat:coat.underwater,deckImage:coat.image,deckMatrix:coat.matrix,deckPlane:coat.plane,deckPixels:coat.pixels});
      shader.vertexShader='attribute vec3 coatCoord;varying vec3 coatCell;\n'+shader.vertexShader.replace('#include <begin_vertex>','#include <begin_vertex>\ncoatCell=coatCoord;');
      shader.fragmentShader='uniform sampler2D wetField,deckImage;uniform mat4 deckMatrix;uniform vec4 deckPlane;uniform float wetPhase,deckPixels,submergedCoat;varying vec3 coatCell;\n'+shader.fragmentShader
        .replace('#include <roughnessmap_fragment>',`#include <roughnessmap_fragment>
          vec2 size=vec2(textureSize(wetField,0));
          vec2 uv=(vec2(coatCell.x+${coatCells}.*floor(coatCell.y),coatCell.z)+.5)/size;
          vec4 film=mix(texture2D(wetField,uv),texture2D(wetField,uv+vec2(${coatCells}./size.x,0.)),fract(coatCell.y));
          vec2 wet=mix(film.ba,film.rg,wetPhase);
          diffuseColor.rgb*=1.-.16*wet.y;roughnessFactor=mix(roughnessFactor,.32,wet.y);`)
        .replace('#include <lights_physical_fragment>',`#include <lights_physical_fragment>
          material.clearcoat=(1.-max(submergedCoat,portWetness(marineRay)))*mix(material.clearcoat,1.,wet.x);
          material.clearcoatRoughness=mix(.36,.085,wet.x)+geometryRoughness;`)
        .replace('#include <lights_fragment_maps>',`#include <lights_fragment_maps>
          #ifdef USE_ENVMAP
          vec3 world=marineRay+cameraPosition;
          if(deckPixels>0.&&dot(nonPerturbedNormal*mat3(viewMatrix),deckPlane.xyz)>.97&&abs(dot(vec4(world,1.),deckPlane))<.055){
            vec4 p=deckMatrix*vec4(world,1.);
            vec4 reflected=textureLod(deckImage,.5+.5*p.xy/p.w,log2(max(1.,deckPixels*material.clearcoatRoughness*material.clearcoatRoughness)));
            clearcoatRadiance=clearcoatRadiance*(1.-reflected.a)+reflected.rgb;
          }
          #endif`);
    };
  }
  return materials;
}
