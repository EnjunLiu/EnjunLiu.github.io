import * as T from './vendor/three/build/three.module.min.js';
import {mergeGeometries,mergeVertices} from './vendor/three/addons/utils/BufferGeometryUtils.js';
import {createMarineEnvironment,loadMarineAssets,marineLayerHeight,effectiveEarthRadius} from './marine-render.js?v=2';
import {loadOffshoreAssets} from './offshore-assets.js?v=2';
import {createPileSplash} from './pile-splash.js';
import {createVesselSpray,createPropellerWash} from './vessel-spray.js';
import {mountAssembly} from './vessel.js';
import {createVesselWetting} from './vessel-wetting.js';

T.ShaderChunk.tonemapping_pars_fragment=T.ShaderChunk.tonemapping_pars_fragment.replace(
  'vec3 CustomToneMapping( vec3 color ) { return color; }',`vec3 CustomToneMapping(vec3 radiance){
    const vec3 luma=vec3(.2126,.7152,.0722);
    vec3 color=NeutralToneMapping(radiance);
    float blue=max(0.,color.b-max(color.r,color.g));
    float cyan=max(0.,min(color.g,color.b)-color.r);
    vec2 shadowShift=vec2(max(-.5*color.r,.16*(cyan-blue)),-.10*cyan);
    vec2 redBlue=mix(shadowShift,vec2(.22*cyan,-.23*blue),smoothstep(.20,.54,dot(color,luma)));
    return color+vec3(redBlue.x,-dot(redBlue,luma.rb)/luma.g,redBlue.y);
  }`);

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
function batchRigid(root,meshes){
  root.updateWorldMatrix(true,true);
  const local=root.matrixWorld.clone().invert(),transform=new T.Matrix4(),batches=new Map();
  for(const mesh of meshes){
    if(!batches.has(mesh.material))batches.set(mesh.material,[]);
    batches.get(mesh.material).push(mesh);
  }
  for(const [material,parts] of batches){
    if(parts.length===1)continue;
    const geometries=parts.map(({geometry,matrixWorld})=>{
      const copy=geometry.index?geometry.clone():mergeVertices(geometry,1e-7);
      return copy.applyMatrix4(transform.multiplyMatrices(local,matrixWorld));
    });
    const merged=add(root,mergeGeometries(geometries),material);
    merged.castShadow=parts[0].castShadow;merged.receiveShadow=parts[0].receiveShadow;
    for(const mesh of parts){mesh.removeFromParent();mesh.geometry.dispose();}
  }
}
function coloredGeometry(mesh,transform){
  const g=mesh.geometry.clone().applyMatrix4(transform),tint=mesh.material.color,base=g.attributes.color;
  const colors=new Float32Array(3*g.attributes.position.count);
  for(let j=0;j<colors.length/3;j++){
    colors[3*j]=tint.r*(base?base.getX(j):1);colors[3*j+1]=tint.g*(base?base.getY(j):1);colors[3*j+2]=tint.b*(base?base.getZ(j):1);
  }
  g.deleteAttribute('uv');return g.setAttribute('color',new T.BufferAttribute(colors,3));
}
const gratePitch=.04146,crossPitch=.1016;

function grating(width,depth,taper=0){
  const fine=[],medium=[],rim=[],box=new T.BoxGeometry(1,1,1);
  const inner=(width-taper*depth)/2,outer=(width+taper*depth)/2;
  function strip(x,z,dx,dz,w,h,y){
    return box.clone().scale(w,h,Math.hypot(dx,dz)).rotateY(Math.atan2(dx,dz)).translate(x+dx/2,y,z+dz/2);
  }
  function transverse(half,z,segments){
    const side=.008/Math.SQRT2,k=Math.PI/(2*gratePitch),bar=new T.BoxGeometry(side,side,2*half,1,1,segments),{position,normal}=bar.attributes;
    for(let i=0;i<position.count;i++){
      const x=position.getX(i),y=position.getY(i),along=position.getZ(i),a=along*k+Math.PI/4;
      const c=Math.cos(a),s=Math.sin(a),nx=normal.getX(i),ny=normal.getY(i);
      position.setXYZ(i,along,s*x+c*y-.004,z-(c*x-s*y));
      const axial=normal.getZ(i)-k*(ny*x-nx*y),n=Math.hypot(nx,ny,axial);
      normal.setXYZ(i,axial/n,(s*nx+c*ny)/n,-(c*nx-s*ny)/n);
    }
    return bar;
  }
  const end=depth/2;
  for(let i=-Math.floor(2*outer/gratePitch);i<=Math.floor(2*outer/gratePitch);i++){
    const x=i*gratePitch/2,wire=i%2!==0,w=wire?.007:.005;
    const start=taper?Math.max(-end,(Math.abs(x)+w/2-width/2)/taper):-end;
    if(Math.abs(x)+w/2>=outer)continue;
    if(wire){
      for(const [bars,sides] of [[fine,12],[medium,6]]){
        bars.push(new T.CylinderGeometry(.0035,.0035,end-start,sides,1,true).rotateX(Math.PI/2).translate(x,-.010,(end+start)/2));
      }
    }else{
      const bar=strip(x,start,0,end-start,.005,.030,-.015);bar.name='bearing';fine.push(bar);
      medium.push(strip(x,start,0,end-start,.005,.029,-.0155));
    }
  }
  for(let z=-end+crossPitch/2;z<end;z+=crossPitch){
    const half=width/2+taper*z;
    fine.push(transverse(half,z,Math.ceil(2*half/(gratePitch/5))));
    medium.push(strip(-half,z,2*half,0,.007,.007,-.004));
  }
  for(const sign of [-1,1])rim.push(strip(sign*inner,-end,sign*(outer-inner),depth,.005,.03,-.015));
  rim.push(strip(-inner,-end,2*inner,0,.005,.03,-.015),strip(-outer,end,2*outer,0,.005,.03,-.015));
  const proxy=new T.BoxGeometry(1,.03,depth+.005).translate(0,-.015,0),{position,normal}=proxy.attributes;
  const bounds=[];
  for(let i=0;i<position.count;i++){
    const z=position.getZ(i),side=normal.getX(i);
    position.setX(i,position.getX(i)*(width+2*taper*z+.005));
    if(side)normal.setXYZ(i,side/Math.hypot(1,taper),0,-taper/Math.hypot(1,taper));
    bounds.push(width/2,end,taper);
  }
  proxy.setAttribute('grateBounds',new T.Float32BufferAttribute(bounds,3));
  const midGrid=mergeGeometries(medium.concat(rim)),close=fine.concat(rim);
  for(const [i,shape] of close.entries()){
    const part=new Float32Array(shape.attributes.position.count).fill((i+1)*(shape.name==='bearing'?1:-1));
    shape.setAttribute('steelPart',new T.BufferAttribute(part,1));
  }
  return [mergeGeometries(close),midGrid,proxy];
}

function bentPipe(points,r,bend,sides,steps){
  const path=new T.CurvePath();
  let last=points[0];
  for(let i=1;i<points.length-1;i++){
    const p=points[i],a=p.clone().sub(points[i-1]).normalize(),b=points[i+1].clone().sub(p).normalize();
    const half=Math.acos(a.dot(b))*.5,trim=bend*Math.tan(half),k=(4/3)*bend*Math.tan(half*.5);
    const start=p.clone().addScaledVector(a,-trim),end=p.clone().addScaledVector(b,trim);
    path.add(new T.LineCurve3(last,start));
    path.add(new T.CubicBezierCurve3(start,start.clone().addScaledVector(a,k),end.clone().addScaledVector(b,-k),end));
    last=end;
  }
  path.add(new T.LineCurve3(last,points.at(-1)));
  return new T.TubeGeometry(path,steps,r,sides,false);
}

function platformRail(outer,inner,step,opening,paint,metal){
  const R=outer-.044,post=.02415,top=.03015,knee=.01685,arc=2*step;
  function section(end,level){
    const yellow=[],steel=[],sides=[32,16,8][level],lengthwise=[12,4,2][level];
    const place=(g,a,y=0)=>g.translate(R,y,0).rotateY(-a);
    function strip(r,h,thick,y){
      const len=r*arc,g=new T.BoxGeometry(len,h,thick,lengthwise);
      const {position,normal}=g.attributes;
      for(let i=0;i<position.count;i++){
        const a=position.getX(i)/r+step,c=Math.cos(a),s=Math.sin(a),rho=r-position.getZ(i);
        const x=normal.getX(i),z=normal.getZ(i);
        position.setXYZ(i,rho*c,position.getY(i)+y,rho*s);
        normal.setXYZ(i,-x*s-z*c,normal.getY(i),x*c-z*s);
      }
      return g;
    }
    const elbow=.085,begin=end===1?elbow/R:0,finish=arc-(end===2?elbow/R:0);
    for(const [r,h] of [[top,1.1],[knee,.55]]){
      yellow.push(new T.TorusGeometry(R,r,sides,lengthwise,finish-begin).rotateX(Math.PI/2).rotateY(-begin).translate(0,h,0));
      if(end){
        const a=end===1?begin:finish,sign=end===1?-1:1;
        const n=v(Math.cos(a),0,Math.sin(a)),t=v(-n.z,0,n.x).multiplyScalar(sign);
        const corner=n.clone().multiplyScalar(R).addScaledVector(t,elbow);corner.y=h;
        const far=corner.clone().addScaledVector(n,-.73);
        const path=[corner.clone().addScaledVector(t,-elbow-.0001),corner,far];
        if(r===top)path.push(far.clone().setY(.55));
        yellow.push(bentPipe(path,r,elbow,sides,[36,18,9][level]));
        if(r===top)yellow.push(new T.SphereGeometry(top,sides,sides/2).translate(far.x,.55,far.z));
      }
    }
    yellow.push(strip(outer+.019,.15,.032,.075));
    steel.push(strip(outer,.32,.12,-.16),strip(inner,.13,.12,-.095));
    for(const a of end===2?[0,arc-elbow/R]:[begin]){
      const foot=.012;
      const upright=new T.CylinderGeometry(post,post,1,sides,1,true),p=upright.attributes.position;
      for(let i=0;i<p.count;i++){
        const d=Math.hypot(R+p.getX(i),p.getZ(i))-R;
        p.setY(i,p.getY(i)>0?1.1-Math.sqrt(top*top-d*d)+.0005:foot);
      }
      yellow.push(place(upright,a),place(new T.BoxGeometry(.082,foot,.16),a,foot*.5));
      if(level<2){
        for(const z of [-.055,.055]){
          steel.push(place(new T.CylinderGeometry(.012,.012,.0025,sides,1,false).translate(0,.01325,z),a));
          steel.push(place(new T.CylinderGeometry(.0104,.0104,.0075,6).rotateY(.23).translate(0,.01825,z),a));
        }
      }
      if(level===2)continue;
      const count=level===0?96:24;
      for(const joint of ['base','top',...(a===0&&end!==1?[-1,1]:[])]){
        const radius=typeof joint==='number'?knee:post,leg=joint==='base'?.0045:.004;
        const fillet=new T.CylinderGeometry(1,1,1,count,4,true),{position,normal}=fillet.attributes;
        for(let j=0;j<=4;j++)for(let i=0;i<=count;i++){
          const u=j/4,theta=2*Math.PI*i/count,c=Math.cos(theta),s=Math.sin(theta);
          const ripple=level===0?.00034*Math.sin(40*theta+1.6*Math.sin(3*theta))*Math.sin(Math.PI*u):0;
          const out=radius+leg*(1-Math.cos(u*Math.PI/2))+ripple;
          const along=leg*(1-Math.sin(u*Math.PI/2))+ripple-.00024;
          const x=out*c,z=out*s,k=j*(count+1)+i;
          if(joint==='top')position.setXYZ(k,x,1.1-Math.sqrt(top*top-(Math.hypot(R+x,z)-R)**2)-along,z);
          else if(joint==='base')position.setXYZ(k,x,foot+along,-z);
          else position.setXYZ(k,x,.55+joint*z,joint*(Math.sqrt(post*post-x*x)+along));
        }
        fillet.computeVertexNormals();
        for(let j=0;j<=4;j++){
          const first=j*(count+1),n=v().fromBufferAttribute(normal,first).add(v().fromBufferAttribute(normal,first+count)).normalize();
          normal.setXYZ(first,n.x,n.y,n.z);normal.setXYZ(first+count,n.x,n.y,n.z);
        }
        yellow.push(place(fillet,a));
      }
    }
    return [mergeGeometries(yellow),mergeGeometries(steel)];
  }
  const spans=Array.from({length:3},(_,end)=>Array.from({length:3},(_,level)=>section(end,level)));
  const group=new T.Group();group.name='platform-rail';
  for(const [i,material] of [paint,metal].entries()){
    const shapes=spans.flat().map(parts=>parts[i]);
    const mesh=new T.BatchedMesh(36,shapes.reduce((n,g)=>n+g.attributes.position.count,0),shapes.reduce((n,g)=>n+g.index.count,0),material);
    for(const g of shapes)mesh.addGeometry(g);
    for(let j=0;j<36;j++){
      const end=j===0?1:j===35?2:0;
      mesh.setMatrixAt(mesh.addInstance(end*3+2),new T.Matrix4().makeRotationY(-opening-j*arc));
    }
    mesh.castShadow=mesh.receiveShadow=true;mesh.sortObjects=false;group.add(mesh);
  }
  return group;
}

function landing(parent,detail,assets) {
  const scale=detail.turbineScale,radius=detail.monopile.radiusM/scale,waterline=detail.monopile.waterlineM,fenderFinish=assets.near.getObjectByName('tower').material;
  const ladder=detail.ladder,center=detail.monopile.centerM,staticRoot=new T.Scene();parent.add(staticRoot);
  const access=new T.Group();access.position.set(center[0],-waterline,-center[1]);access.rotation.y=ladder.angleRad||0;staticRoot.add(access);
  const standOff=ladder.standOffM/scale,spacing=ladder.rungSpacingM/scale;
  const radial=radius+standOff,width=ladder.widthM/scale,rail=ladder.railRadiusM/scale,low=ladder.baseM/scale,high=ladder.topM/scale;
  for(const z of [-width/2,width/2]){
    rod(access,[radial,low,z],[radial,high,z],rail,steel);
    for(let h=low+spacing/2;h<high;h+=8*spacing)
      add(access,new T.BoxGeometry(standOff+.08,.08,.055),steel,[(radius+radial)/2-.04,h,z]);
  }
  const rungs=(ladder.rungs||[]).map(rung=>{
    const p=mapPoint(rung.positionM),normal=mapPoint(rung.normal).normalize(),tangent=v(normal.z,0,-normal.x);
    const orientation=new T.Quaternion().setFromUnitVectors(v(1,0,0),tangent);
    orientation.multiply(new T.Quaternion().setFromAxisAngle(v(1,0,0),Math.PI/4));
    const bar=add(staticRoot,new T.BoxGeometry(rung.widthM/scale,rung.crossSectionM/scale,rung.crossSectionM/scale),steel,p.clone().divideScalar(scale).toArray());
    bar.quaternion.copy(orientation);
    return {rung,p,tangent,normal};
  });
  const algae=mat(0x596443,.95,.01),activeRungs=rungs.filter(({rung})=>rung.positionM[2]<=2*scale);
  const skin=new T.PlaneGeometry(1,1,1,2),profile=skin.attributes.position;
  for(let j=0;j<profile.count;j++)profile.setZ(j,-Math.abs(profile.getY(j)));
  skin.computeVertexNormals();
  algae.onBeforeCompile=shader=>{
    shader.uniforms.shells={value:assets.barnacles};
    shader.vertexShader='varying vec2 growthUv;\n'+shader.vertexShader.replace('#include <begin_vertex>',`#include <begin_vertex>
      vec3 p=(instanceMatrix*vec4(transformed,1.)).xyz;
      growthUv=4.*vec2(dot(p,normalize(instanceMatrix[0].xyz)),p.y);`);
    shader.fragmentShader='varying vec2 growthUv;uniform sampler2D shells;\n'+shader.fragmentShader.replace(
      '#include <color_fragment>',`#include <color_fragment>
      vec3 growth=texture2D(shells,growthUv).rgb;
      diffuseColor.rgb=diffuseColor.rgb*(1.-.75*growth.r)+(growth.r-growth.g)*vec3(.028,.047,.013)+growth.g*vec3(.22,.17,.09);`);
  };
  const grime=new T.InstancedMesh(skin,algae,activeRungs.reduce((n,{rung})=>n+rung.cleaningGrid.length,0));
  grime.castShadow=true;grime.receiveShadow=true;parent.add(grime);
  const cells=[];
  for(const {rung,p,tangent,normal} of activeRungs)for(let i=0;i<rung.cleaningGrid.length;i++){
    const length=rung.widthM/rung.cleaningGrid.length;
    const center=p.clone().addScaledVector(tangent,(i+.5)*length-rung.widthM/2).addScaledVector(normal,rung.radiusM+.001);
    const basis=new T.Matrix4().makeBasis(tangent,v(0,1,0),normal),quaternion=new T.Quaternion().setFromRotationMatrix(basis);
    cells.push({rung,i,center,quaternion,length,last:-1});
  }
  for(const member of detail.fender.members){
    const [x,y]=member.positionM.map(v=>v/scale),r=member.radiusM/scale,base=member.baseM/scale,top=member.topM/scale;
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
  const yellow=mat(0xe4af34,.39,0),platformY=5.1,platformZ=radius+.75;
  steel.normalMap=assets.vesselFinish;
  steel.onBeforeCompile=shader=>{
    shader.vertexShader='varying vec3 hardwarePoint;varying vec3 hardwareNormal;\n'+shader.vertexShader.replace(
      '#include <begin_vertex>','#include <begin_vertex>\nhardwarePoint=position;hardwareNormal=normal;');
    shader.fragmentShader='varying vec3 hardwarePoint;varying vec3 hardwareNormal;\n'+shader.fragmentShader
      .replace('#include <roughnessmap_fragment>',`vec3 axis=abs(hardwareNormal);
        vec2 grainUv=(axis.y>max(axis.x,axis.z)?hardwarePoint.xz:axis.x>axis.z?hardwarePoint.zy:hardwarePoint.xy)/1.4;
        vec4 grain=texture2D(normalMap,grainUv);
        diffuseColor.rgb*=.75+.55*grain.a;
        float roughnessFactor=clamp(roughness+.70*(grain.g-.28),.14,1.);`)
      .replace('#include <normal_fragment_maps>',`vec2 scratch=.50*(2.*grain.rb-1.);
        normal=normalize(getTangentFrame(-vViewPosition,normal,grainUv)*vec3(scratch,sqrt(max(0.,1.-dot(scratch,scratch)))));`);
  };
  const doorFinish=mat(0xcbd0ce,.34,0);
  doorFinish.envMap=assets.doorLight;
  for(const finish of [yellow,doorFinish]){
    finish.normalMap=assets.platformTopcoat;
    finish.onBeforeCompile=shader=>{
      shader.uniforms.handledDoor={value:finish===doorFinish?1:0};
      shader.uniforms.coatWear={value:assets.vesselFinish};
      shader.uniforms.doorOcclusion={value:assets.doorOcclusion};
      const attr='varying vec3 paintPoint,paintFace;\n';
      shader.vertexShader=attr+shader.vertexShader.replace('#include <project_vertex>',`#include <project_vertex>
        #ifdef USE_BATCHING
          paintPoint=(batchingMatrix*vec4(position,1.)).xyz;paintFace=mat3(batchingMatrix)*normal;
        #else
          paintPoint=position;paintFace=normal;
        #endif`);
      shader.fragmentShader=attr+'uniform sampler2D coatWear,doorOcclusion;uniform float handledDoor;\n'+shader.fragmentShader
        .replace('#include <roughnessmap_fragment>',`vec3 p=paintPoint,n=normalize(paintFace),w=n*n;w*=w;w/=dot(w,vec3(1.));
          vec2 uv=vec2(.82*p.x+.57*p.z,p.y+.31*p.z);
          vec4 wear=texture2D(coatWear,uv/1.12);
          float roughnessFactor=roughness+.23*(wear.g-.28);
          diffuseColor.rgb*=.94+.13*wear.a;
          float skyAccess=1.;
          if(handledDoor>.5){
            if(n.z>.95&&abs(p.z-.093)<.002)
              skyAccess=1.-.82*texture2D(doorOcclusion,vec2(p.x/1.16+.5,(p.y+.05)/2.40)).r;
            vec2 hand=(p.xy-vec2(.318,1.04))/vec2(.12,.084);
            float touch=exp(-dot(hand,hand))*(.69+.4*wear.a);
            float run=exp(-abs(p.x-.369+.0019*sin(17.*p.y))/.008)*(1.-smoothstep(.85,1.,p.y))*smoothstep(.48,.84,p.y);
            roughnessFactor+=.05*run-.095*touch;diffuseColor.rgb*=1.-.057*run-.032*touch;
          }
          vec3 slope=vec3(0.);
          float span=max(length(dFdx(p)),length(dFdy(p)));
          if(span<.036){
            vec4 x=texture2D(normalMap,p.zy/.128),y=texture2D(normalMap,p.xz/.128+.37),z=texture2D(normalMap,p.xy/.128+.71);
            vec2 sx=.46*(x.rg-.5),sy=.46*(y.rg-.5),sz=.46*(z.rg-.5);
            slope=w.x*vec3(0.,sx.y,sx.x)+w.y*vec3(sy.x,0.,sy.y)+w.z*vec3(sz.x,sz.y,0.);
            float variance=.045*dot(w,vec3(x.b,y.b,z.b))-dot(slope,slope);
            roughnessFactor+=.075*(dot(w,vec3(x.a,y.a,z.a))-.5)+.8*max(0.,variance);
          }else roughnessFactor+=.0032;`)
        .replace('#include <aomap_fragment>',`#include <aomap_fragment>\n          reflectedLight.indirectDiffuse*=skyAccess;reflectedLight.indirectSpecular*=mix(skyAccess,1.,.22);`)
        .replace('#include <normal_fragment_maps>',`vec3 qx=dFdx(-vViewPosition),qy=dFdy(-vViewPosition);
          vec3 bx=cross(qy,normal),by=cross(normal,qx);float det=dot(qx,bx);
          vec2 dh=vec2(dot(slope,dFdx(p)),dot(slope,dFdy(p)));
          normal=normalize(abs(det)*normal-sign(det)*(dh.x*bx+dh.y*by));`);
    };
  }
  for(const x of [-.85,.85])for(const z of [platformZ-.63,platformZ+.63])
    rod(staticRoot,[x,platformY+.05,z],[x,platformY+.92,z],.035,yellow,10);
  rod(staticRoot,[-.85,platformY+.92,platformZ+.63],[.85,platformY+.92,platformZ+.63],.035,yellow,10);
  for(const x of [-.85,.85])rod(staticRoot,[x,platformY+.92,platformZ-.63],[x,platformY+.92,platformZ+.63],.035,yellow,10);
  for(const x of [-.68,.68])rod(staticRoot,[x,platformY-.05,radius-.02],[x*.78,platformY-.85,platformZ-.35],.09,steel,12);
  const upperY=12.7,upperZ=radius+.62;
  for(const x of [-.68,.68]){
    rod(staticRoot,[x,upperY+.05,upperZ-.48],[x,upperY+.82,upperZ-.48],.03,yellow,8);
    rod(staticRoot,[x,upperY+.82,upperZ-.48],[x,upperY+.82,upperZ+.48],.03,yellow,8);
    rod(staticRoot,[x,upperY+.82,upperZ+.48],[x,upperY+.05,upperZ+.48],.03,yellow,8);
  }
  const serviceDeckY=waterline+15,deckInner=radius-.04,deckOuter=radius+1.8;
  const openingHalf=Math.asin(.31/deckInner),platform=new T.Group();
  platform.position.set(center[0],0,-center[1]);platform.rotation.y=ladder.angleRad||0;staticRoot.add(platform);
  const mid=(deckInner+deckOuter)/2,step=(2*Math.PI-2*openingHalf)/72;
  const steps=[],ring=[],grateFinish=mat(0xb4b9b9,.46,.83),filtered=grateFinish.clone();
  const detailed=grateFinish.clone();
  detailed.onBeforeCompile=shader=>{
    shader.uniforms.zincGrain={value:assets.grateZinc};
    const axes='varying vec3 gratePoint,grateX,grateZ;varying float grateBar,grateScale;varying vec2 zincOffset;\n';
    shader.vertexShader=axes+'attribute float steelPart;\n'+shader.vertexShader.replace('#include <project_vertex>',`#include <project_vertex>
      vec3 dx=mat3(modelViewMatrix)*batchingMatrix[0].xyz;
      grateScale=length(dx);grateX=dx/grateScale;grateZ=normalize(mat3(modelViewMatrix)*batchingMatrix[2].xyz);
      gratePoint=position;grateBar=steelPart;
      zincOffset=fract((abs(steelPart)+.75488*getIndirectIndex(gl_DrawID))*vec2(.61803,.41421));`);
    shader.fragmentShader=axes+'uniform mat4 projectionMatrix;uniform sampler2D zincGrain;\n'+shader.fragmentShader.replace('#include <normal_fragment_maps>',`#include <normal_fragment_maps>
      gl_FragDepth=gl_FragCoord.z;
      vec3 steelPoint=gratePoint,up=normalize(cross(grateZ,grateX));
      if(grateBar>.5&&steelPoint.y>-.0028){
        float phase=mod(steelPoint.z+.00635,.0127)-.00635;
        vec2 radii=vec2(.0036,.0028),offset=vec2(phase,steelPoint.y)/radii;
        float inside=1.-dot(offset,offset);
        if(inside>0.){
          vec3 eye=isOrthographic?vec3(0.,0.,1.):normalize(vViewPosition);
          vec3 ray=-vec3(dot(eye,grateX),dot(eye,up),dot(eye,grateZ));
          vec2 delta=ray.zy/radii;float a=dot(delta,delta),b=dot(offset,delta);
          if(a<.000001)discard;
          float travel=(sqrt(b*b+a*inside)-b)/a;
          steelPoint+=travel*ray;
          float center=round(gratePoint.x/.04146)*.04146;
          if(abs(steelPoint.x-center)>.0025||steelPoint.y>.000001)discard;
          vec2 n=-normalize((offset+travel*delta)/radii);normal=n.x*grateZ+n.y*up;
          vec4 deltaClip=projectionMatrix*vec4(-travel*grateScale*eye,0.);
          float clipW=1./gl_FragCoord.w;
          gl_FragDepth=.5+.5*((2.*gl_FragCoord.z-1.)*clipW+deltaClip.z)/(clipW+deltaClip.w);
        }
      }
      vec3 n=vec3(dot(normal,grateX),dot(normal,up),dot(normal,grateZ)),weights=n*n;
      vec3 gx=texture2D(zincGrain,steelPoint.zy/vec2(.10,.05)+zincOffset).rgb;
      vec3 gy=texture2D(zincGrain,steelPoint.xz/vec2(.10,.05)+zincOffset).rgb;
      vec3 gz=texture2D(zincGrain,steelPoint.xy/vec2(.10,.05)+zincOffset).rgb;
      float grain=dot(weights,vec3(gx.r,gy.r,gz.r));
      roughnessFactor=clamp(roughnessFactor+.30*(grain-.5),.27,.65);
      diffuseColor.rgb*=.91+.18*grain;
      vec3 tilt=weights.x*vec3(0.,gx.b-.5,gx.g-.5)+weights.y*vec3(gy.g-.5,0.,gy.b-.5)+weights.z*vec3(gz.g-.5,gz.b-.5,0.);
      normal=normalize(normal-.17*(grateX*tilt.x+up*tilt.y+grateZ*tilt.z));`);
  };

  filtered.transparent=true;filtered.depthWrite=false;
  filtered.onBeforeCompile=shader=>{
    const axes='varying vec3 gratePoint,grateLimits,grateX,grateZ;\n';
    shader.vertexShader=axes+'attribute vec3 grateBounds;\n'+shader.vertexShader.replace('#include <project_vertex>',"#include <project_vertex>\n"+`
      gratePoint=position;grateLimits=grateBounds;
      grateX=normalize(mat3(modelViewMatrix)*batchingMatrix[0].xyz);
      grateZ=normalize(mat3(modelViewMatrix)*batchingMatrix[2].xyz);`);
    shader.fragmentShader=axes+`
      vec4 inset(vec2 p){
        float halfWidth=grateLimits.x+grateLimits.z*p.y;
        return vec4(halfWidth-p.x,halfWidth+p.x,grateLimits.y-p.y,grateLimits.y+p.y);
      }
      float integralStripe(float x,float fill){return floor(x)*fill+min(fract(x),fill);}
      float stripe(float x,float center,float width,float footprint){
        float a=x-center+.5*width,h=.5*footprint;
        return clamp((integralStripe(a+h,width)-integralStripe(a-h,width))/footprint,0.,1.);
      }\n`+shader.fragmentShader.replace('#include <normal_fragment_maps>',`#include <normal_fragment_maps>
      vec3 eye=isOrthographic?vec3(0.,0.,1.):normalize(vViewPosition),up=normalize(cross(grateZ,grateX));
      float top=1.,solid=1.,roundBar=0.,across=0.,coverage=1.,unresolved=0.;
      vec3 sideNormal=normal,wireNormal=normal,crossNormal=normal;
      if(abs(dot(normal,up))>.5){
        float elevation=dot(eye,up);
        vec2 slope=vec2(dot(eye,grateX),dot(eye,grateZ))/(elevation<0.?min(elevation,-.0001):max(elevation,.0001));
        vec2 pitch=vec2(.04146,.1016),atTop=gratePoint.xz-gratePoint.y*slope,atBottom=atTop-.03*slope;
        vec4 edges=min(inset(atTop),inset(atBottom));
        float margin=min(min(edges.x,edges.y),min(edges.z,edges.w))-.0025;
        float rim=clamp(.5-margin/max(.00001,fwidth(margin)),0.,1.);
        vec2 uv=(atTop+vec2(0.,grateLimits.y-.0508))/pitch,foot=max(sqrt(dFdx(uv)*dFdx(uv)+dFdy(uv)*dFdy(uv)),vec2(.0001));
        unresolved=smoothstep(.32,.55,foot.x);
        float bearing=min(1.,(.005+.029*abs(slope.x))/pitch.x),center=.015*slope.x/pitch.x;
        solid=stripe(uv.x,center,bearing,foot.x);
        top=stripe(uv.x,(elevation>0.?.001:.030)*slope.x/pitch.x,.005/pitch.x,foot.x);
        float wire=.5+.010*slope.x/pitch.x,w=.0035*length(vec2(1.,slope.x))/pitch.x;
        float left=max(center+.5*bearing,wire-w),right=min(center+1.-.5*bearing,wire+w);
        roundBar=stripe(uv.x,.5*(left+right),max(0.,right-left),foot.x);
        float crossBar=stripe(uv.y,.004*slope.y/pitch.y,min(1.,.0072*length(vec2(1.,slope.y))/pitch.y),foot.y);
        float along=clamp(solid+roundBar,0.,1.);
        across=(1.-along)*crossBar;coverage=along+across;
        float border=(1.-coverage)*rim;
        coverage+=border;
        if(coverage<.001)discard;
        top=min(top,solid)+border;solid+=border;
        vec3 dirY=up*elevation;
        sideNormal=dot(eye,grateX)<0.?-grateX:grateX;
        wireNormal=normalize(grateX*dot(eye,grateX)+dirY);
        crossNormal=normalize(grateZ*dot(eye,grateZ)+dirY);
        diffuseColor.a=coverage;
      }`);
    const lighting=`
      void gatherGrate(vec3 normal,float area,PhysicalMaterial material,inout ReflectedLight sum,inout float weight){
        if(area<=0.)return;
        ReflectedLight reflectedLight=ReflectedLight(vec3(0.),vec3(0.),vec3(0.),vec3(0.));
        #include <lights_fragment_begin>
        #include <lights_fragment_maps>
        #include <lights_fragment_end>
        vec3 direct=reflectedLight.directDiffuse+reflectedLight.directSpecular;
        vec3 indirect=reflectedLight.indirectDiffuse+reflectedLight.indirectSpecular;
        float w=area/(1.+dot(direct+indirect,vec3(.2126,.7152,.0722)));
        sum.directSpecular+=w*direct;sum.indirectSpecular+=w*indirect;weight+=w;
      }
    `;
    shader.fragmentShader=shader.fragmentShader.replace('#include <lights_fragment_maps>','').replace('#include <lights_fragment_end>','')
      .replace('#include <lights_fragment_begin>',`
        float weight=0.,resolved=1.-unresolved;
        vec3 mean=top*normal+(solid-top)*sideNormal+roundBar*wireNormal+across*crossNormal;
        vec3 averageNormal=normalize(mean);
        vec3 normals[5]=vec3[5](averageNormal,normal,sideNormal,wireNormal,crossNormal);
        float areas[5]=float[5](unresolved*coverage,resolved*top,resolved*(solid-top),resolved*roundBar,resolved*across);
        float meanRoughness=min(1.,material.roughness+.35*(1.-length(mean)/coverage));
        float wireRoughness=sqrt(material.roughness*material.roughness+.10);
        PhysicalMaterial finish=material;
        for(int i=unresolved==0.?1:0;i<(resolved==0.?1:5);i++){
          finish.roughness=i==0?meanRoughness:(i<3?material.roughness:wireRoughness);
          gatherGrate(normals[i],areas[i],finish,reflectedLight,weight);
        }
        reflectedLight.directSpecular/=weight;reflectedLight.indirectSpecular/=weight;
        normal=averageNormal;`)
      .replace('void main() {',lighting+'void main() {');
  };

  for(const [y,z,half,reach] of [[platformY+.08,platformZ,.85,.63],[upperY+.07,upperZ,.68,.48]]){
    const gap=width/2+.09,span=half-gap,front=radial+.63;
    steps.push([grating(span,2*reach),[-1,1].map(sign=>new T.Matrix4().makeTranslation(sign*(gap+span/2),y-platformY,z-platformZ))]);
    const end=z+reach;
    steps.push([grating(2*gap,end-front),[new T.Matrix4().makeTranslation(0,y-platformY,(front+end)/2-platformZ)]]);
    for(const x of [-half,half]){
      add(staticRoot,new T.BoxGeometry(.05,.11,2*reach),steel,[x,y-.085,z]);
      rod(staticRoot,[x,y-.12,end],[x,y-.64,radius],.043,steel,8);
    }
    for(const edge of [z-reach,end])add(staticRoot,new T.BoxGeometry(2*half,.10,.045),steel,[0,y-.08,edge]);
  }
  for(let i=0;i<72;i++){
    const a=openingHalf+(i+.5)*step;
    ring.push(new T.Matrix4().makeRotationY(Math.PI/2-a).setPosition(mid*Math.cos(a),0,mid*Math.sin(a)));
  }
  for(let i=2;i<72;i+=4){
    const a=openingHalf+step*i,c=Math.cos(a),s=Math.sin(a);
    const joist=add(platform,new T.BoxGeometry(.085,.17,deckOuter-deckInner),steel,[mid*c,serviceDeckY-.115,mid*s]);
    joist.rotation.y=Math.PI/2-a;
    const foot=add(platform,new T.BoxGeometry(.30,.36,.08),steel,[deckInner*c,serviceDeckY-.90,deckInner*s]);
    foot.rotation.y=joist.rotation.y;
    rod(platform,[deckInner*c,serviceDeckY-.90,deckInner*s],[(deckOuter-.10)*c,serviceDeckY-.18,(deckOuter-.10)*s],.075,steel,10);
  }
  const door=new T.Group(),angle=-.51;
  door.name='tower-door';door.position.set(radius*Math.cos(angle),serviceDeckY,radius*Math.sin(angle));door.rotation.y=Math.PI/2-angle;
  for(const [w,h,base,z,depth,material] of [[1.12,2.22,.045,-.12,.166,doorFinish],[1.014,2.115,.098,.047,.009,rubber],[.993,2.094,.108,.058,.032,doorFinish]]){
    const shape=new T.Shape(),x=w/2,r=.14;
    shape.moveTo(-x+r,0);shape.lineTo(x-r,0);shape.quadraticCurveTo(x,0,x,r);
    shape.lineTo(x,h-r);shape.quadraticCurveTo(x,h,x-r,h);shape.lineTo(-x+r,h);shape.quadraticCurveTo(-x,h,-x,h-r);
    shape.lineTo(-x,r);shape.quadraticCurveTo(-x,0,-x+r,0);
    if(z===.058){
      const cut=new T.Path(),lo=1.72-.1332-base,hi=1.72+.1332-base;
      cut.moveTo(-.181,lo);cut.lineTo(.181,lo);cut.lineTo(.181,hi);cut.lineTo(-.181,hi);cut.closePath();shape.holes.push(cut);
    }
    const face=new T.ExtrudeGeometry(shape,{depth,curveSegments:5,bevelSize:.003,bevelThickness:.003,bevelSegments:1});
    add(door,mergeVertices(face),material,[0,base,z]);
  }
  add(door,new T.BoxGeometry(1.08,.045,.21),steel,[0,.073,.08]);
  const drip=add(door,new T.BoxGeometry(1.19,.018,.18),doorFinish,[0,2.31,.016]);drip.rotation.x=.14;
  const fittings=new T.Group(),lowFittings=new T.Group();
  fittings.name='door-fittings';lowFittings.name='door-fittings-low';
  const stainless=mat(0xc4c4bf,.30,.96);
  stainless.envMap=assets.doorLight;
  function face(shape,depth,bevel=.0007){
    return mergeVertices(new T.ExtrudeGeometry(shape,{depth,curveSegments:6,bevelEnabled:bevel>0,bevelSegments:2,bevelThickness:bevel,bevelSize:bevel}),1e-7);
  }
  function plate(w,h,r,depth){
    const p=new T.Shape(),x=w/2,y=h/2;
    p.moveTo(r-x,-y);p.lineTo(x-r,-y);p.quadraticCurveTo(x,-y,x,r-y);p.lineTo(x,y-r);p.quadraticCurveTo(x,y,x-r,y);
    p.lineTo(r-x,y);p.quadraticCurveTo(-x,y,-x,y-r);p.lineTo(-x,r-y);p.quadraticCurveTo(-x,-y,r-x,-y);
    return face(p,depth);
  }
  const ventY=1.72,pitch=.0333,openingW=.36,openingH=8*pitch;
  const border=new T.Shape(),hole=new T.Path();
  const rect=(path,w,h)=>{path.moveTo(-w/2,-h/2);path.lineTo(w/2,-h/2);path.lineTo(w/2,h/2);path.lineTo(-w/2,h/2);path.closePath();};
  rect(border,openingW+.042,openingH+.042);rect(hole,openingW,openingH);border.holes.push(hole);
  add(door,face(border,.003,.0007),doorFinish,[0,ventY,.0933]);
  const alloy=mat(0x898d8c,.43,.48),slatSection=new T.Shape();
  alloy.envMap=assets.doorLight;
  const outline=[[-.001,0],[-.001,-.0095],[.0005,-.0095],[.0005,-.001],[.020,.0131],[.020,.0170],
    [.022,.0170],[.022,-.0045],[.0205,-.0045],[.0205,.0115]];
  for(const [i,[z,y]] of outline.entries())slatSection[i?'lineTo':'moveTo'](z,y);
  slatSection.closePath();
  const blade=face(slatSection,openingW,.00025).rotateY(Math.PI/2);
  for(let i=0;i<8;i++)add(door,blade.clone(),alloy,[-openingW/2,ventY-openingH/2+(i+.39)*pitch,.095]);
  const wire=new T.DataTexture(new Uint8Array(64*64*4),64,64);wire.wrapS=wire.wrapT=T.RepeatWrapping;
  for(let j=0;j<64;j++)for(let i=0;i<64;i++){
    const t=Math.min(Math.abs(i-31.5),Math.abs(j-31.5))/4.0,k=4*(64*j+i);
    const shade=t<1?Math.round(25+50*Math.sqrt(1-t*t)):5;
    wire.image.data.set([shade,shade,shade,255],k);
  }
  wire.magFilter=T.LinearFilter;wire.minFilter=T.LinearMipmapLinearFilter;wire.generateMipmaps=true;wire.anisotropy=4;wire.needsUpdate=true;
  const meshMat=mat(0x909493,.8,.18);meshMat.map=wire;
  const screen=new T.PlaneGeometry(openingW+.004,openingH+.004);
  const uv=screen.attributes.uv;for(let i=0;i<uv.count;i++)uv.setXY(i,uv.getX(i)*openingW/.00263,uv.getY(i)*openingH/.00263);
  add(door,screen,meshMat,[0,ventY,.064]);
  const screwShape=new T.Shape();screwShape.absarc(0,0,.0038,0,2*Math.PI);
  const socket=new T.Path();
  for(let i=0;i<=12;i++){const a=i*Math.PI/6,r=i%2?.00125:.00185;socket[i?'lineTo':'moveTo'](r*Math.cos(a),r*Math.sin(a));}
  screwShape.holes.push(socket);
  const screw=face(screwShape,.0006,.00020);
  const recess=new T.CircleGeometry(.00365,20);
  function bolt(x,y,z){
    add(fittings,recess.clone(),rubber,[x,y,z+.00085]);
    add(fittings,screw.clone(),stainless,[x,y,z+.00090]);
  }
  const tread=add(door,plate(1.073,.177,.012,.008),stainless,[0,.096,.08]);tread.rotation.x=-Math.PI/2;
  const clevis=new T.Shape();
  clevis.moveTo(-.031,-.058);clevis.lineTo(-.026,-.058);clevis.lineTo(-.026,-.020);
  clevis.quadraticCurveTo(-.026,-.013,-.020,-.010);clevis.lineTo(-.003,-.005);
  clevis.lineTo(-.005,.001);clevis.lineTo(-.022,-.005);clevis.quadraticCurveTo(-.031,-.008,-.031,-.020);clevis.closePath();
  const ear=face(clevis,.031,.0008).rotateX(Math.PI/2);
  function knuckle(h){
    return new T.LatheGeometry([[0,0],[.0122,0],[.013,.0008],[.013,h-.0008],[.0122,h],[0,h]]
      .map(p=>new T.Vector2(p[0],p[1]-h/2)),32);
  }
  for(const y of [.38,1.12,1.91]){
    const axis=-.512,z=.110;
    add(fittings,plate(.050,.142,.006,.005),stainless,[-.539,y,.048]);
    add(fittings,plate(.080,.090,.007,.004),stainless,[-.455,y,.093]);
    for(const side of [-1,1]){
      add(fittings,ear.clone(),stainless,[axis,y+side*.049+.0155,z]);
      bolt(-.554,y+side*.048,.053);
      bolt(-.432,y+side*.027,.097);
      rod(fittings,[axis,y+side*.024-.001,z],[axis,y+side*.024+.001,z],.0118,rubber,24);
    }
    const leaf=new T.Shape();
    leaf.moveTo(-.500,.093);leaf.lineTo(-.481,.093);leaf.lineTo(-.481,.097);leaf.lineTo(-.499,.097);
    leaf.quadraticCurveTo(-.502,.097,-.504,.101);leaf.lineTo(-.508,.110);leaf.lineTo(-.513,.108);
    leaf.lineTo(-.507,.098);leaf.quadraticCurveTo(-.504,.093,-.500,.093);
    add(fittings,face(leaf,.043,.0006).rotateX(Math.PI/2),stainless,[0,y+.0215,0]);
    for(const cy of [-.0485,0,.0485])add(fittings,knuckle(cy===0?.046:.047),stainless,[axis,y+cy,z]);
    const cap=new T.LatheGeometry([[0,0],[.010,0],[.010,.0014],[.009,.0022],[.004,.0027],[0,.0027]].map(p=>new T.Vector2(...p)),32);
    add(fittings,cap,stainless,[axis,y+.072,z]);
  }
  add(fittings,plate(.060,.199,.012,.003),rubber,[.370,1.006,.091]);
  add(fittings,plate(.057,.196,.011,.004),stainless,[.370,1.006,.095]);
  for(const y of [.929,1.083])bolt(.370,y,.099);
  const rose=new T.LatheGeometry([[0,0],[.023,0],[.023,.003],[.019,.007],[.015,.008]].map(p=>new T.Vector2(...p)),40);
  add(fittings,rose.rotateX(Math.PI/2),stainless,[.370,1.041,.099]);
  const lever=[v(.370,1.041,.104),v(.370,1.041,.167),v(.225,1.041,.167),v(.225,1.041,.140)];
  add(fittings,bentPipe(lever,.0105,.020,32,42),stainless);
  add(fittings,new T.SphereGeometry(.0105,24,12),stainless,lever.at(-1).toArray());
  const barrel=new T.Shape();barrel.absarc(0,0,.0076,-Math.PI/3,Math.PI*4/3);
  barrel.lineTo(-.0038,-.015);barrel.lineTo(.0038,-.015);barrel.closePath();
  const slot=new T.Path();slot.moveTo(-.0012,.0045);slot.lineTo(.0008,.0045);slot.lineTo(.0003,.0013);slot.lineTo(.0015,0);
  slot.lineTo(.0008,-.0045);slot.lineTo(-.0012,-.0045);slot.lineTo(-.0007,-.001);slot.lineTo(-.0019,0);slot.closePath();
  barrel.holes.push(slot);
  add(fittings,plate(.018,.027,.005,.0015),rubber,[.370,.967,.099]);
  add(fittings,face(barrel,.003,.00025),stainless,[.370,.972,.1025]);
  for(const y of [.38,1.12,1.91]){
    add(lowFittings,new T.BoxGeometry(.121,.084,.009),stainless,[-.494,y,.092]);
    rod(lowFittings,[-.512,y-.071,.110],[-.512,y+.071,.110],.013,stainless,8);
  }
  add(lowFittings,new T.BoxGeometry(.060,.199,.007),stainless,[.370,1.006,.095]);
  add(lowFittings,bentPipe(lever,.0105,.020,8,12),stainless);
  for(const g of [door,fittings,lowFittings])batchRigid(g,g.getObjectsByProperty('isMesh',true));
  door.add(fittings,lowFittings);lowFittings.visible=false;
  door.updateWorldMatrix(true,true);
  const inverse=door.matrixWorld.clone().invert(),matrix=new T.Matrix4();
  const distantParts=[...door.children.filter(m=>m.isMesh),...lowFittings.children];
  const flatBlade=face(slatSection,openingW,0).rotateY(Math.PI/2);
  const louvres=mergeGeometries(Array.from({length:8},(_,i)=>flatBlade.clone().translate(-openingW/2,ventY-openingH/2+(i+.39)*pitch,.095)));
  const facade=distantParts.map(m=>{
    const geom=m.material===alloy?coloredGeometry({geometry:louvres,material:alloy},matrix.identity()):coloredGeometry(m,matrix.multiplyMatrices(inverse,m.matrixWorld));
    const c=geom.attributes.color;
    const finish=new Float32Array(c.count*2),dark=m.material===meshMat?.061:1;
    for(let i=0;i<c.count;i++){
      finish[2*i]=m.material.roughness;finish[2*i+1]=m.material.metalness;
      if(dark<1)c.setXYZ(i,c.getX(i)*dark,c.getY(i)*dark,c.getZ(i)*dark);
    }
    return geom.setAttribute('surfaceFinish',new T.BufferAttribute(finish,2));
  });
  const farMaterial=new T.MeshStandardMaterial({vertexColors:true,envMap:assets.doorLight});
  farMaterial.onBeforeCompile=shader=>{
    shader.vertexShader='attribute vec2 surfaceFinish;varying vec2 doorFinish;\n'+shader.vertexShader.replace('#include <begin_vertex>','#include <begin_vertex>\ndoorFinish=surfaceFinish;');
    shader.fragmentShader='varying vec2 doorFinish;\n'+shader.fragmentShader.replace('#include <roughnessmap_fragment>','float roughnessFactor=doorFinish.x;')
      .replace('#include <metalnessmap_fragment>','float metalnessFactor=doorFinish.y;');
  };
  const farDoor=new T.Mesh(mergeGeometries(facade),farMaterial),nearDoor=new T.Group();
  nearDoor.name='door-near';farDoor.name='door-far';farDoor.castShadow=farDoor.receiveShadow=true;farDoor.visible=false;
  nearDoor.add(...door.children.slice());door.add(nearDoor,farDoor);
  batchRigid(staticRoot,staticRoot.getObjectsByProperty('isMesh',true));
  platform.add(door);
  const railRing=platformRail(deckOuter,deckInner,step,openingHalf,yellow,steel);
  railRing.position.y=serviceDeckY;platform.add(railRing);
  const walkway=[[grating(2*mid*Math.tan(step/2)-.008,deckOuter-deckInner,Math.tan(step/2)),ring]];
  for(const [panels,base,yaw] of [[steps,[0,platformY,platformZ],0],[walkway,[center[0],serviceDeckY,-center[1]],platform.rotation.y]]){
    const deck=new T.Group();deck.name='platform-grating';deck.position.set(...base);deck.rotation.y=yaw;staticRoot.add(deck);
    for(let level=0;level<3;level++){
      const mesh=new T.BatchedMesh(panels.reduce((n,p)=>n+p[1].length,0),
        panels.reduce((n,[g])=>n+g[level].attributes.position.count,0),panels.reduce((n,[g])=>n+g[level].index.count,0),[detailed,grateFinish,filtered][level]);
      for(const [shapes,poses] of panels){
        const id=mesh.addGeometry(shapes[level]);
        for(const pose of poses)mesh.setMatrixAt(mesh.addInstance(id),pose);
      }
      mesh.sortObjects=level===2;mesh.castShadow=level<2;mesh.receiveShadow=true;mesh.visible=level===1;deck.add(mesh);
    }
  }

  staticRoot.scale.setScalar(scale);
  return {cells,grime,structure:staticRoot};
}

function shadeLanding(renderer,structure,sunDirection,coating){
  const bounds=new T.Box3().setFromObject(structure),{center,radius}=bounds.getBoundingSphere(new T.Sphere());
  const camera=new T.OrthographicCamera();
  camera.layers.enable(3);
  camera.position.copy(center).addScaledVector(sunDirection,radius+1);camera.lookAt(center);camera.updateMatrixWorld();
  const {min,max}=bounds.applyMatrix4(camera.matrixWorldInverse);
  Object.assign(camera,{left:min.x,right:max.x,bottom:min.y,top:max.y,near:-max.z,far:-min.z});camera.updateProjectionMatrix();
  const texelsPerMeter=80/structure.scale.x,width=Math.ceil((max.x-min.x)*texelsPerMeter),height=Math.ceil((max.y-min.y)*texelsPerMeter);
  const depth=new T.DepthTexture(width,height);
  depth.compareFunction=T.LessEqualCompare;depth.minFilter=depth.magFilter=T.LinearFilter;
  const target=new T.WebGLRenderTarget(width,height,{format:T.RedFormat,depthTexture:depth,magFilter:T.NearestFilter,minFilter:T.NearestFilter});
  structure.overrideMaterial=new T.MeshDepthMaterial({side:T.DoubleSide});
  renderer.setRenderTarget(target);renderer.render(structure,camera);renderer.setRenderTarget(null);
  structure.overrideMaterial.dispose();structure.overrideMaterial=null;
  const paint=coating.onBeforeCompile,programKey=coating.customProgramCacheKey()+'/landing-shadow';
  coating.customProgramCacheKey=()=>programKey;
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
      }\n`+shader.fragmentShader.replace(/getShadow\( directionalShadowMap[^)]*\)/,'min($&,dot(geometryNormal,directLight.direction)>0.?landingSun():1.)');
  };
  return target;
}

function buryPile(asset,bottom){
  const pile=asset.getObjectByName('monopile'),{x:radius,y:top}=pile.geometry.boundingBox.max;
  const g=new T.CylinderGeometry(radius,radius,top-bottom,250,1,false,Math.PI/2);
  g.translate(0,(top+bottom)/2,0);
  const {position,uv,normal}=g.attributes;
  for(let i=0;i<position.count;i++){
    const angle=Math.atan2(position.getZ(i),position.getX(i))/(2*Math.PI);
    uv.setXY(i,normal.getY(i)===0?1-uv.getX(i):T.MathUtils.euclideanModulo(angle,1),(top-position.getY(i))/17);
  }
  g.computeBoundingBox();g.computeBoundingSphere();pile.geometry=g;
}

function orientTurbine(model,weather,scale,response){
  const speed=weather.windSpeed10mMps*(15*scale)**.11;
  const curve=[[3,2.426,5],[5,.377,5],[7,0,5],[8,0,5.682],[9,0,6.391],[10,0,7.102],
    [10.5,0,7.460],[10.7,0,7.560],[11,1.170,7.560],[13,6.052,7.560],[15,9.189,7.560],
    [17,11.824,7.560],[19,14.200,7.560],[21,16.421,7.560],[23,18.526,7.560],[25,20.553,7.560]];
  let rpm=0,pitch=90;
  if(speed>=3&&speed<=25){
    const i=curve.findIndex(([wind],j)=>j>0&&wind>=speed);
    const [u,p,r]=curve[i-1],[v,q,s]=curve[i],f=(speed-u)/(v-u);
    rpm=(r+f*(s-r))/scale;pitch=p+f*(q-p);
  }
  model.getObjectByName('yaw').rotation.y=T.MathUtils.degToRad(90-weather.windFromDeg);
  for(const blade of model.getObjectsByProperty('name','blade'))blade.rotation.y=-T.MathUtils.degToRad(pitch);
  const [winds,phases,modes]=response,row=1+phases*modes;
  let lo=speed<3?0:speed>25?winds-2:2;
  while(lo<winds-2&&speed*100>response[3+(lo+1)*row])lo++;
  const a=3+lo*row,b=a+row,blend=T.MathUtils.clamp((speed*100-response[a])/(response[b]-response[a]),0,1);
  const cycle=new Float32Array(phases*modes);
  for(let i=0;i<cycle.length;i++)cycle[i]=T.MathUtils.lerp(response[a+1+i],response[b+1+i],blend)/32767;
  return {angularSpeed:-rpm*Math.PI/30,bend(weights,angle){
    const t=T.MathUtils.euclideanModulo(-angle*phases/(2*Math.PI),phases),i=Math.floor(t),j=(i+1)%phases;
    for(let k=0;k<modes;k++)weights[k]=T.MathUtils.lerp(cycle[i*modes+k],cycle[j*modes+k],t-i);
  }};
}

export async function createOffshoreWorld({canvas,bowCanvas,plant,onAssetGroupReady,quality='reference'}){
  const scene=new T.Scene(),renderer=new T.WebGLRenderer({canvas,antialias:true,powerPreference:'high-performance'});
  renderer.setPixelRatio(1);
  renderer.outputColorSpace=T.SRGBColorSpace;renderer.toneMapping=T.CustomToneMapping;
  renderer.shadowMap.enabled=true; renderer.shadowMap.type=T.PCFSoftShadowMap;
  const source=plant.scene,modelScale=source.turbineScale,center=source.monopile.centerM,origin=mapPoint([center[0],center[1],source.monopile.waterlineM]);
  const groupReady=assets=>{onAssetGroupReady?.();return assets;};
  const [assets,marineAssets]=await Promise.all([loadOffshoreAssets(renderer,plant).then(groupReady),loadMarineAssets().then(groupReady)]);
  const modelRadius=source.monopile.radiusM/modelScale;
  const main=assets.near; main.position.copy(origin); scene.add(main);
  main.getObjectByName('monopile').scale.set(modelRadius/5,1,modelRadius/5);
  const rotor=main.getObjectByName('rotor');
  const bottom=source.monopile.seabedM-.35*source.monopile.radiusM-.2;
  main.scale.setScalar(modelScale);
  const {angularSpeed,bend}=orientTurbine(main,plant.weather,modelScale,assets.bladeResponse);
  const blades=main.getObjectsByProperty('name','blade'),fineBlade=blades[0].geometry,coarseBlade=assets.coarseBlade;
  buryPile(main,bottom/modelScale);
  for(const part of main.children)if(part.name!=='monopile')part.traverse(object=>object.layers.set(3));
  main.getObjectByName('monopile').material=assets.landingCoating;
  const landingParts=landing(scene,source,assets);
  const structure=landingParts.structure;
  structure.traverse(part=>{
    part.updateMatrix();part.matrixAutoUpdate=false;
  });
  const grimeMatrix=new T.Matrix4(),grimeScale=new T.Vector3();
  const boat=plant.boat; scene.add(boat.root);
  const [workWidth,workHeight]=source.workSurfaceSizeM.map(size=>size/modelScale);
  const workNormal=v(-Math.SQRT1_2,0,Math.SQRT1_2);
  const workBack=Math.sqrt(modelRadius**2-(workWidth/2)**2)-.01,workFront=modelRadius+.04;
  const workPoint=add(main,new T.BoxGeometry(workWidth,workHeight,workFront-workBack),steel,
    workNormal.clone().multiplyScalar((workBack+workFront)/2).setY(13.3/modelScale).toArray());
  workPoint.name='work-point';
  workPoint.quaternion.setFromUnitVectors(v(0,0,1),workNormal);
  const workFace=add(workPoint,new T.PlaneGeometry(workWidth,workHeight),mat(0xe21d24),[0,0,(workFront-workBack)/2+.001]);
  workFace.castShadow=false;
  const coat={pose:0,field:{value:null},phase:{value:0},underwater:{value:0},image:{value:null},matrix:{value:new T.Matrix4()},plane:{value:new T.Vector4()},pixels:{value:0},frame:boat.body};
  const vesselMaterials=mountAssembly(boat,assets.asv,coat);
  const vesselBounds=new T.Box3(),boatMeshes=[],viewFrustum=new T.Frustum(),viewProjection=new T.Matrix4();
  boat.root.traverse(o=>{
    if(!o.isMesh)return;
    o.layers.enable(5);o.frustumCulled=false;boatMeshes.push(o);
    o.userData.worldBox=new T.Box3();
  });
  const viewport=new T.Vector4(),detailPosition=v(),varyDetail=quality!=='reference';
  const grates=structure.getObjectsByProperty('name','platform-grating').map(deck=>{
    const sheet=deck.children[2],matrix=new T.Matrix4();
    const panels=Array.from({length:sheet.instanceCount},(_,i)=>{
      const bounds=sheet.getBoundingSphereAt(sheet.getGeometryIdAt(i),new T.Sphere());
      sheet.getMatrixAt(i,matrix);
      const {center,radius}=bounds.applyMatrix4(matrix);
      return {center,radius,across:v().setFromMatrixColumn(matrix,0).normalize()};
    });
    sheet.computeBoundingBox();
    return {deck,panels,bounds:sheet.boundingBox,levels:new Int8Array(panels.length).fill(-1)};
  });
  const grateView=new T.Matrix4(),grateInverse=new T.Matrix4(),grateEye=v(),grateBounds=new T.Box3();
  function landingFixtures(){
    const rail=structure.getObjectByName('platform-rail'),mesh=rail.children[0],matrix=new T.Matrix4();
    const spans=Array.from({length:mesh.instanceCount},(_,i)=>{
      const base=(i===0?1:i===35?2:0)*3;
      const sphere=mesh.getBoundingSphereAt(base,new T.Sphere());
      mesh.getMatrixAt(i,matrix);sphere.applyMatrix4(matrix);
      return {base,sphere};
    });
    const door=structure.getObjectByName('tower-door');
    const bounds=o=>new T.Box3().setFromObject(o).applyMatrix4(matrix.copy(o.matrixWorld).invert()).expandByScalar(.015);
    return {rail,spans,door,railBounds:bounds(rail),doorBounds:bounds(door),near:door.getObjectByName('door-near'),
      far:door.getObjectByName('door-far'),fine:door.getObjectByName('door-fittings'),coarse:door.getObjectByName('door-fittings-low')};
  }
  const fixtures=landingFixtures();
  function selectFixtures(camera,focal,depthOnly,clip){
    const keepCasters=renderer.shadowMap.enabled&&renderer.shadowMap.needsUpdate;
    function visible(object,bounds){
      if(keepCasters)return true;
      const box=grateBounds.copy(bounds).applyMatrix4(object.matrixWorld);
      if(clip){
        const n=clip.normal,{min,max}=box;
        if(clip.distanceToPoint(detailPosition.set(n.x>=0?max.x:min.x,n.y>=0?max.y:min.y,n.z>=0?max.z:min.z))<0)return false;
      }
      const dx=Math.max(Math.abs(box.min.x-camera.position.x),Math.abs(box.max.x-camera.position.x));
      const dz=Math.max(Math.abs(box.min.z-camera.position.z),Math.abs(box.max.z-camera.position.z));
      box.min.y-=(dx*dx+dz*dz)/(2*effectiveEarthRadius);
      return viewFrustum.intersectsBox(box);
    }
    const {rail,spans,door,railBounds,doorBounds,near,far,fine,coarse}=fixtures;
    if(!structure.visible||!rail.children[0].layers.test(camera.layers))return;
    rail.visible=visible(rail,railBounds);door.visible=visible(door,doorBounds);
    if(door.visible){
      const z=detailPosition.set(0,1.1,.1).applyMatrix4(door.matrixWorld).applyMatrix4(camera.matrixWorldInverse).z;
      const mpp=(camera.isOrthographicCamera?1:Math.max(camera.near,-z-1.2))/focal;
      near.visible=mpp<.019;far.visible=!near.visible;
      fine.visible=!depthOnly&&mpp<.007;coarse.visible=!fine.visible;
    }
    if(!rail.visible)return;
    const e=grateView.multiplyMatrices(camera.matrixWorldInverse,rail.matrixWorld).elements,scale=rail.matrixWorld.getMaxScaleOnAxis();
    for(let i=0;i<spans.length;i++){
      const {base,sphere:{center:p,radius}}=spans[i];
      const depth=camera.isOrthographicCamera?1:Math.max(camera.near,-(e[2]*p.x+e[6]*p.y+e[10]*p.z+e[14])-radius*scale);
      const mpp=depth/(scale*focal);
      const id=base+(!depthOnly&&mpp<.0025?0:mpp<.015?1:2);
      if(rail.children[0].getGeometryIdAt(i)!==id)for(const mesh of rail.children)mesh.setGeometryIdAt(i,id);
    }
  }
  function selectGrates(camera,focal,depthOnly,clip){
    for(const {deck,panels,bounds,levels} of grates){
      const meshes=deck.children;
      if(!structure.visible||!meshes[0].layers.test(camera.layers))continue;
      deck.visible=true;
      if(clip&&(!renderer.shadowMap.enabled||!renderer.shadowMap.needsUpdate)){
        const {min,max}=grateBounds.copy(bounds).applyMatrix4(deck.matrixWorld),n=clip.normal;
        deck.visible=clip.distanceToPoint(detailPosition.set(n.x>=0?max.x:min.x,n.y>=0?max.y:min.y,n.z>=0?max.z:min.z))>=0;
        if(!deck.visible)continue;
      }
      const e=grateView.multiplyMatrices(camera.matrixWorldInverse,deck.matrixWorld).elements,scale=deck.matrixWorld.getMaxScaleOnAxis();
      const ortho=camera.isOrthographicCamera;
      if(!ortho)grateEye.setFromMatrixPosition(grateInverse.copy(grateView).invert());
      let fine=false,medium=false,filtered=false;
      for(let i=0;i<panels.length;i++){
        const {center:p,radius,across}=panels[i];
        const depth=ortho?1:Math.max(camera.near,-(e[2]*p.x+e[6]*p.y+e[10]*p.z+e[14])-radius*scale);
        const metersPerPixel=depth/(focal*scale);
        let level=depthOnly?1:metersPerPixel<.0035?0:metersPerPixel<.0075?1:2;
        if(!depthOnly&&level===1&&metersPerPixel>.005){
          const x=ortho?e[2]:grateEye.x-p.x,y=ortho?e[6]:grateEye.y-p.y,z=ortho?e[10]:grateEye.z-p.z;
          if((metersPerPixel-.005)*Math.abs(y)>.03*Math.abs(x*across.x+z*across.z))level=2;
        }
        fine||=level===0;medium||=level===1;filtered||=level===2;
        if(level!==levels[i]){
          for(let j=0;j<3;j++)meshes[j].setVisibleAt(i,j===level);
          levels[i]=level;
        }
      }
      meshes[0].visible=fine;meshes[1].visible=medium;meshes[2].visible=filtered;
    }
  }
  const turbineMeshes=main.getObjectsByProperty('isMesh',true);
  for(const mesh of turbineMeshes){
    if(!mesh.geometry.boundingSphere)mesh.geometry.computeBoundingSphere();
    mesh.boundingSphere=mesh.geometry.boundingSphere.clone();
  }
  if(varyDetail)scene.matrixWorldAutoUpdate=false;
  scene.onBeforeRender=(r,s,camera)=>{
    const clip=r.clippingPlanes[0],depthOnly=s.overrideMaterial?.isMeshDepthMaterial;
    viewFrustum.setFromProjectionMatrix(viewProjection.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse));
    const focalPixels=.5*r.getCurrentViewport(viewport).w*camera.projectionMatrix.elements[5];
    selectFixtures(camera,focalPixels,depthOnly,clip);
    selectGrates(camera,focalPixels,depthOnly,clip);
    if(varyDetail&&blades[0].layers.test(camera.layers)){
      const pixels=focalPixels*Math.hypot(1,1/camera.projectionMatrix.elements[0],1/camera.projectionMatrix.elements[5]);
      for(const blade of blades){
        const sphere=fineBlade.boundingSphere;
        const z=detailPosition.copy(sphere.center).applyMatrix4(blade.matrixWorld).applyMatrix4(camera.matrixWorldInverse).z;
        const halfPixel=.5*(camera.isOrthographicCamera?1:-z-sphere.radius*modelScale)/modelScale;
        blade.geometry=.27*pixels<halfPixel?coarseBlade:.04*pixels<halfPixel?assets.midBlade:fineBlade;
      }
    }
    for(const mesh of turbineMeshes){
      const sphere=mesh.boundingSphere.copy(mesh.geometry.boundingSphere),scale=mesh.matrixWorld.getMaxScaleOnAxis();
      detailPosition.copy(sphere.center).applyMatrix4(mesh.matrixWorld);
      const range=Math.hypot(detailPosition.x-camera.position.x,detailPosition.z-camera.position.z)+sphere.radius*scale;
      sphere.radius+=range*range/(2*effectiveEarthRadius*scale);
    }
    if(!depthOnly){
      vesselBounds.getCenter(detailPosition);
      const x=detailPosition.x-camera.position.x,z=detailPosition.z-camera.position.z;
      const rx=vesselBounds.max.x-detailPosition.x,rz=vesselBounds.max.z-detailPosition.z;
      const drop=(x*x+z*z)/(2*effectiveEarthRadius);
      const margin=(Math.abs(x)*rx+Math.abs(z)*rz+.5*(rx*rx+rz*rz))/effectiveEarthRadius;
      for(const p of viewFrustum.planes)p.constant+=margin*Math.abs(p.normal.y)-drop*p.normal.y;
    }
    boat.root.visible=viewFrustum.intersectsBox(vesselBounds);
    if(!boat.root.visible)return;
    for(const m of boatMeshes){
      const b=m.userData.worldBox;
      m.visible=viewFrustum.intersectsBox(b)&&(!varyDetail||!clip||clip.distanceToPoint(detailPosition.set(
        clip.normal.x>=0?b.max.x:b.min.x,clip.normal.y>=0?b.max.y:b.min.y,clip.normal.z>=0?b.max.z:b.min.z))>=0);
    }
  };
  for(const defect of source.splashCoatingPatches){
    if(defect.appearance==='intact')continue;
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
  }
  const submergedSites=[[origin,source.monopile.radiusM+2],[boat.root.position,source.vesselGeometry.lengthM]];
  const hullSpray=new T.Group();hullSpray.name='pontoon-spray';hullSpray.visible=false;scene.add(hullSpray);
  const externalCamera=new T.PerspectiveCamera(48,1,.1,20000),bowCamera=new T.PerspectiveCamera(69,640/360,.04,20000);
  const framing=source.vesselGeometry.lengthM/5;
  const initialAim=v(0,framing,0).add(boat.root.position);
  const freePosition=v(-11,4.8,6).multiplyScalar(framing).applyQuaternion(boat.root.quaternion).add(boat.root.position);
  const movement=v(),bowDirection=v();
  externalCamera.rotation.order='YXZ';
  externalCamera.position.copy(freePosition);
  externalCamera.lookAt(initialAim);
  const initialPosition=freePosition.clone(),initialRotation=externalCamera.quaternion.clone();
  for(const camera of [externalCamera,bowCamera])for(const layer of [1,2,3])camera.layers.enable(layer);
  const cameras={external:externalCamera,bow:bowCamera};
  const sea=createMarineEnvironment(scene,renderer,[[origin.x,origin.z]],{
    camera:externalCamera,seaWeather:plant.weather,waveBands:plant.waveBands,pileDiffraction:plant.pileDiffraction,
    seed:plant.waveSeed,depthM:source.monopile.waterlineM-source.monopile.seabedM,
    windMoments:assets.windMoments,pileRadiusM:source.monopile.radiusM,pileTopM:source.monopile.topM,
    vesselScale:source.vesselGeometry.lengthM/5.7,vesselMaterials,vesselBounds,coat,shadowSite:main,landing:structure,submergedSites,
    movingObjects:[boat.root,hullSpray],
    workRadiusM:source.vesselGeometry.lengthM+source.vesselGeometry.armReachM,quality
  },marineAssets);
  const landingShadow=renderer.shadowMap.enabled?shadeLanding(renderer,landingParts.structure,sea.uniforms.sunDirection.value,assets.landingCoating):null;
  const stem=new T.Vector3(),wakeVelocity=new T.Vector3();
  createPileSplash(scene,center,source.monopile.radiusM,sea.uniforms,sea.waveDefines);
  const hullContact=plant.sprayPoses&&createVesselSpray(hullSpray,plant,sea.uniforms,assets.asv.userData.hullSections);
  const propellerWash=createPropellerWash(renderer,plant,sea.uniforms);
  const wetting=createVesselWetting(renderer,plant,sea,coat);
  bowCanvas.width=640; bowCanvas.height=360;
  const bowContext=bowCanvas.getContext('2d');
  const faceTarget=new T.WebGLRenderTarget(bowCanvas.width,bowCanvas.height);
  let facePixels;
  const insetTexture=new T.FramebufferTexture(bowCanvas.width,bowCanvas.height);
  insetTexture.minFilter=insetTexture.magFilter=T.LinearFilter;
  const insetScene=new T.Scene(),insetCamera=new T.Camera(),insetViewport=new T.Vector4(),insetShape=new T.Vector3();
  const insetQuad=new T.Mesh(new T.PlaneGeometry(2,2),new T.ShaderMaterial({
    uniforms:{bowImage:{value:insetTexture},shape:{value:insetShape}},depthTest:false,depthWrite:false,
    vertexShader:'varying vec2 st;void main(){st=uv;gl_Position=vec4(position.xy,0.,1.);}',
    fragmentShader:`uniform sampler2D bowImage;uniform vec3 shape;varying vec2 st;
      void main(){
        vec2 edge=max((abs(st-.5)-.5)*shape.xy+shape.z,vec2(0.));
        if(dot(edge,edge)>shape.z*shape.z)discard;
        gl_FragColor=texture2D(bowImage,st);
      }`
  }));
  insetQuad.frustumCulled=false;insetScene.add(insetQuad);
  let insetActive=false,bowCanvasTime,bowPNG;
  const rings=new Map(),shell=main.getObjectByName('tower').geometry.attributes.position;
  for(let i=0;i<shell.count;i++){
    const y=shell.getY(i)*modelScale;rings.set(y,Math.max(rings.get(y)??0,modelScale*Math.hypot(shell.getX(i),shell.getZ(i))));
  }
  const profile=[...rings].sort((a,b)=>a[0]-b[0]);
  const sunlight=sea.uniforms.sunDirection.value,rotorShadow=rotor.getWorldPosition(v());
  rotorShadow.addScaledVector(sunlight,(plant.weather.tideM-rotorShadow.y)/sunlight.y);
  const grateRadius=modelRadius+.88,grateTarget=main.localToWorld(v(.726*grateRadius,15,-.688*grateRadius));
  const entryDoor=landingParts.structure.getObjectByName('tower-door');
  const railAim=main.localToWorld(v(.54444*(modelRadius+1.8),16.077,.83880*(modelRadius+1.8)));
  const workCenter=workFace.getWorldPosition(v());
  function workFaceErrors({work_face,tip_m}){
    const target=workCenter.clone().addScaledVector(workFace.getWorldDirection(v()),work_face.standoff_m);
    return {center_m:[workCenter.x,-workCenter.z,workCenter.y],target_m:[target.x,-target.z,target.y],
      center_error_m:workCenter.distanceTo(mapPoint(work_face.estimate)),tip_error_m:target.distanceTo(mapPoint(tip_m))};
  }
  const presets={
    follow:{position:v(),target:v(),fov:48},
    handrail:{position:railAim.clone().addScaledVector(v(.487,.109,.245),modelScale),target:railAim,fov:24},
    towerdoor:{position:entryDoor.localToWorld(v(.55,1.31,2.00)),target:entryDoor.localToWorld(v(0,1.11,.07)),fov:61},
    grating:{position:grateTarget.clone().addScaledVector(v(.103,.841,-.530),modelScale),target:grateTarget,fov:19.30},
    gratingtele:{position:grateTarget.clone().addScaledVector(v(36.13,33.71,-7.63),modelScale),target:grateTarget,fov:2.864},
    approach:{position:v(),target:origin.clone().add(v(0,60,0)),fov:70},
    service:{position:origin.clone().add(v(44,10.5,62)),target:origin.clone().add(v(-18,5.6,13)),fov:38},
    field:{position:origin.clone().add(v(61.742,15.593,11.874)),target:origin.clone().add(v(2.383,6.066,20.620)),fov:38},
    opensea:{position:origin.clone().add(v(5400,12,3900)),target:origin.clone().add(v(5810,9,3980)),fov:31},
    wavepass:{position:v(),target:origin.clone().add(v(-22,2.5,10)),fov:52},
    site:{position:origin.clone().add(v(-1750,700,1900)),target:origin.clone().add(v(0,480,0)),fov:38},
    cloudshadow:{position:origin.clone().add(v(330,1050,480)),target:origin.clone().add(v(-3900,100,-1530)),fov:48},
    cloudtower:{position:origin.clone().add(v(-1200,600,-850)),target:origin.clone().add(v(0,580,0)),fov:40},
    bladepass:{position:rotor.parent.localToWorld(v(24,5,-139)),target:rotor.parent.localToWorld(v(0,-19,-75)),fov:49},
    bladeshadow:{position:rotorShadow.clone().add(v(62,58,68)),target:rotorShadow,fov:48},
    rotor:{position:main.localToWorld(v(85,153,417)),target:main.localToWorld(v(0,135,0)),fov:41},
    nacelle:{position:main.localToWorld(v(27,158,15)),target:main.localToWorld(v(5,149.5,0)),fov:48},
    ladder:{position:main.localToWorld(v(-7,4,13)),target:main.localToWorld(v(0,2.5,5)),fov:48},
    platform:{position:main.localToWorld(v(6.36,17.57,5.38)),target:main.localToWorld(v(2.55,16.05,4.48)),fov:48},
    underdeck:{position:main.localToWorld(v(5.22,11.59,7.20)),target:main.localToWorld(v(3.40,15,4.90)),fov:48},
    backlight:{position:v(),target:origin.clone().add(v(0,5.3,0)),fov:56},
    wake:{position:v(),target:boat.root.position,fov:48},
    vessel:{position:v(),target:v(),fov:48},
    deck:{position:v(),target:v(),fov:47},
    windward:{position:v(),target:v(),fov:48},
  };
  let presetTarget=null;
  let renderWidth=0,renderHeight=0;
  function syncSize(){
    if(renderWidth===canvas.width&&renderHeight===canvas.height)return;
    renderWidth=canvas.width;renderHeight=canvas.height;renderer.setSize(renderWidth,renderHeight,false);sea.resize(renderWidth,renderHeight,640,360);
  }
  const optics={turbidity:.08,exposure:1.6,fog:0xadb9c4,visibility:110000};
  const density=Math.log(20)/optics.visibility;
  renderer.toneMappingExposure=optics.exposure;
  function updateSea(camera,time){
    const surface=plant.waveAt(camera.position.x,-camera.position.z,time);
    sea.sampleOpenSea(camera.position,time,surface);
    if(camera===externalCamera && camera.position.y<surface.elevationM+.3){
      camera.position.y=surface.elevationM+.3;
      if(presetTarget)camera.lookAt(presetTarget);
    }
    sea.update(camera,boat.root.position,time,surface.tideM,optics.turbidity,surface.elevationM,surface.normal);
    const height=Math.max(.000001,(camera.position.y-surface.tideM)/marineLayerHeight);
    sea.uniforms.marineExtinction.value.set(density,density*(-Math.expm1(-height)/height));
    if(camera.position.y>surface.elevationM){scene.fog.color.set(optics.fog);scene.fog.density=density;}
    else scene.fog.color.set(0x204550);
    if(varyDetail)scene.updateMatrixWorld();
  }
  const shadowParts=[...boat.props,boat.arm.yaw,boat.arm.shoulder,boat.arm.elbow].map(part=>[part,new T.Matrix4()]);
  const shadowAttitude=new T.Quaternion(),boundsPosition=v();
  function poseObjects(time){
    let shadowChanged=vesselBounds.isEmpty();
    rotor.rotation.x=angularSpeed*time;
    for(const blade of blades)bend(blade.morphTargetInfluences,rotor.rotation.x+blade.parent.rotation.x);
    assets.updateWetline(time);
    if(!shadowAttitude.equals(boat.root.quaternion)){shadowChanged=true;shadowAttitude.copy(boat.root.quaternion);}
    for(const [part,previous] of shadowParts){
      part.updateMatrix();
      if(!previous.equals(part.matrix)){shadowChanged=true;previous.copy(part.matrix);}
    }
    if(shadowChanged||!boundsPosition.equals(boat.root.position)){
      coat.pose++;
      boundsPosition.copy(boat.root.position);boat.root.updateMatrixWorld(true);vesselBounds.makeEmpty();
      for(const m of boatMeshes){
        const local=m.geometry.boundingBox;
        vesselBounds.union(m.userData.worldBox.copy(local).applyMatrix4(m.matrixWorld));
      }
    }
    const {cells,grime}=landingParts;
    if(cells.some(cell=>cell.last!==cell.rung.cleaningGrid[cell.i])){
      let visible=0;
      for(const cell of cells){
        cell.last=cell.rung.cleaningGrid[cell.i];
        if(cell.last===1)continue;
        grimeScale.set(cell.length*(1-cell.last),cell.rung.cleaningFaceWidthM,cell.rung.cleaningFaceWidthM);
        grimeMatrix.compose(cell.center,cell.quaternion,grimeScale);
        grime.setMatrixAt(visible++,grimeMatrix);
      }
      grime.count=visible;grime.instanceMatrix.needsUpdate=true;
    }
    return shadowChanged;
  }
  const siteRadius=300*modelScale,maxAirNear=32,tipHorizon=Math.sqrt(2*effectiveEarthRadius*siteRadius);
  const horizonRange=y=>tipHorizon+Math.sqrt(2*effectiveEarthRadius*Math.max(0,y-plant.weather.tideM));
  function setCameras(shot){
    if(shot==='free'||shot==='orbit'){
      externalCamera.position.copy(freePosition);
      presetTarget=null;
    }else{
      const pose=presets[shot]||presets.approach;
      if(pose===presets.follow){
        const {x,z}=boat.root.position;
        const wide=T.MathUtils.smootherstep(Math.hypot(x-origin.x,z-origin.z),44,180);
        pose.position.set(x-18-38*wide,origin.y+47-14*wide,z-16+58*wide);
        pose.target.copy(boat.root.position).lerp(origin,.1);
        pose.target.y=origin.y+7;
        pose.target.lerp(workCenter,.84*(1-wide));
        pose.fov=28+20*wide;
      }
      if(pose===presets.wavepass){
        const t=plant.state.timeS;
        pose.position.set(82+24*Math.sin(.09*t),plant.weather.tideM+2.1+1.6*Math.cos(.14*t),83+15*Math.cos(.09*t)).add(origin);
      }
      if(pose===presets.approach)pose.position.set(-18,18,70).add(boat.root.position);
      if(pose===presets.wake)pose.position.set(-13,6.5,4).multiplyScalar(framing).applyQuaternion(boat.root.quaternion).add(boat.root.position);
      if(pose===presets.vessel){
        pose.position.set(-7.4,4.05,5.8).multiplyScalar(framing).applyQuaternion(boat.root.quaternion).add(boat.root.position);
        pose.target.set(.25,.7,0).multiplyScalar(framing).applyQuaternion(boat.root.quaternion).add(boat.root.position);
      }
      if(pose===presets.deck){
        pose.position.set(-3.85,3.15,3.25).multiplyScalar(framing).applyQuaternion(boat.root.quaternion).add(boat.root.position);
        pose.target.set(.15,1.27,.15).multiplyScalar(framing).applyQuaternion(boat.root.quaternion).add(boat.root.position);
      }
      if(pose===presets.windward){
        const a=plant.weather.waveFromDeg*Math.PI/180;
        pose.position.set(7.3*Math.sin(a),2.8,-7.3*Math.cos(a)).multiplyScalar(framing).add(boat.root.position);
        pose.target.copy(boat.root.position);pose.target.y+=.9*framing;
      }
      if(pose===presets.backlight){
        const azimuth=.63+.55*Math.sin(plant.state.timeS*.055);
        pose.position.set(-24*Math.cos(azimuth),3.6,-24*Math.sin(azimuth)).add(origin);
      }
      presetTarget=pose.target;
      freePosition.copy(pose.position);
      externalCamera.position.copy(pose.position);externalCamera.lookAt(pose.target);externalCamera.fov=pose.fov;
    }
    externalCamera.aspect=canvas.width/canvas.height;
    const eyeHeight=externalCamera.position.y;
    let clearance=(eyeHeight-Math.max(coat.maxSeaHeight,vesselBounds.max.y)-maxAirNear)*.25;
    if(clearance>0)clearance=Math.min(clearance,externalCamera.position.distanceTo(origin)-siteRadius);
    const slope=Math.tan(T.MathUtils.degToRad(externalCamera.getEffectiveFOV()*.5));
    externalCamera.near=T.MathUtils.clamp(clearance/Math.hypot(1,slope,slope*externalCamera.aspect),.1,maxAirNear);
    externalCamera.far=horizonRange(eyeHeight);
    externalCamera.updateProjectionMatrix();
    const attitude=boat.eye.getWorldQuaternion(bowCamera.quaternion),eye=bowCamera.position.setFromMatrixPosition(boat.eye.matrixWorld);
    bowDirection.set(1,0,0).applyQuaternion(attitude).add(eye);
    bowCamera.up.set(0,1,0).applyQuaternion(attitude);bowCamera.lookAt(bowDirection);
    bowCamera.far=horizonRange(eye.y);bowCamera.fov=source.vesselGeometry.cameraFovDeg;bowCamera.aspect=640/360;
    bowCamera.updateProjectionMatrix();bowCamera.updateMatrixWorld();
  }
  function placeInset(){
    const main=canvas.getBoundingClientRect(),slot=bowCanvas.getBoundingClientRect();
    const sx=canvas.width/main.width,sy=canvas.height/main.height;
    insetViewport.set((slot.left-main.left+bowCanvas.clientLeft)*sx,
      (main.bottom-slot.top-bowCanvas.clientTop-bowCanvas.clientHeight)*sy,bowCanvas.clientWidth*sx,bowCanvas.clientHeight*sy).round();
    const radius=parseFloat(getComputedStyle(bowCanvas).borderTopLeftRadius);
    insetShape.set(insetViewport.z,insetViewport.w,Math.max(0,radius-bowCanvas.clientLeft)*sx);
    bowContext.clearRect(0,0,bowCanvas.width,bowCanvas.height);
  }
  function drawBow(time,dragInset){
    updateSea(bowCamera,time);
    sea.captureWater(renderer,bowCamera,true);renderer.setRenderTarget(null);renderer.setViewport(0,0,640,360);renderer.setScissor(0,0,640,360);renderer.setScissorTest(true);renderer.render(scene,bowCamera);renderer.setScissorTest(false);
    if(dragInset)renderer.copyFramebufferToTexture(insetTexture);
    else {
      bowContext.drawImage(canvas,0,canvas.height-360,640,360,0,0,640,360);
      bowPNG=undefined;
    }
    bowCanvasTime=dragInset?undefined:time;
  }
  function drawExternal(time){
    renderer.setRenderTarget(null);renderer.setViewport(0,0,canvas.width,canvas.height);
    updateSea(externalCamera,time);
    sea.captureWater(renderer,externalCamera,false);renderer.render(scene,externalCamera);
  }
  function draw(view='dual',shot='approach',dragInset=false){
    syncSize();
    const time=plant.state.timeS||0;
    const shadowChanged=poseObjects(time);setCameras(shot);
    propellerWash.update(time);
    hullContact?.update(time);
    wetting.update(time);
    sea.shadowBoat(shadowChanged||!varyDetail);
    renderer.shadowMap.autoUpdate=false;renderer.shadowMap.needsUpdate=true;
    const [u,v,w]=plant.state.velocityBodyMps;
    wakeVelocity.set(u,w,-v).applyQuaternion(boat.root.quaternion);
    const [east,north]=plant.weather.currentMps;
    wakeVelocity.x-=east;wakeVelocity.z+=north;
    const surge=wakeVelocity.dot(stem.set(1,0,0).applyQuaternion(boat.root.quaternion));
    const lead=source.vesselGeometry.lengthM*(surge>=0?.47:-.53);
    for(let j=0;j<2;j++){
      stem.set(lead,0,(1-2*j)*plant.profile.propellerLeverM).applyQuaternion(boat.root.quaternion).add(boat.root.position);
      sea.setWake(j,stem,wakeVelocity);
    }
    if(dragInset&&!insetActive)placeInset();
    if(view==='bow'||view==='dual'||(dragInset&&!insetActive))drawBow(time,dragInset);
    if(view==='external'||view==='dual')drawExternal(time);
    if(dragInset){
      const clear=renderer.autoClear,reset=renderer.info.autoReset;
      renderer.autoClear=renderer.info.autoReset=false;
      renderer.setViewport(insetViewport);renderer.render(insetScene,insetCamera);
      renderer.setViewport(0,0,canvas.width,canvas.height);
      renderer.autoClear=clear;renderer.info.autoReset=reset;
    }
    insetActive=dragInset;
  }
  const gl=renderer.getContext();
  function prepare(){
    renderer.compile(scene,externalCamera);
    renderer.compile(insetScene,insetCamera);
    const empty=new T.Scene(),originalPlanes=renderer.clippingPlanes,linearTarget=new T.WebGLRenderTarget(1,1);
    renderer.setRenderTarget(linearTarget);
    renderer.clippingPlanes=[new T.Plane()];
    renderer.render(empty,externalCamera);
    const reflectedObjects=new T.Group();
    scene.traverse(object=>{if(object.isMesh&&!object.material.isShaderMaterial)reflectedObjects.children.push(object);});
    const reflectionsReady=renderer.compileAsync(reflectedObjects,externalCamera,scene);
    renderer.clippingPlanes=originalPlanes;
    renderer.render(empty,externalCamera);
    renderer.setRenderTarget(null);linearTarget.dispose();
    return reflectionsReady;
  }
  async function submitted(){
    const fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
    gl.flush();
    while(gl.clientWaitSync(fence,0,0)===gl.TIMEOUT_EXPIRED)await new Promise(requestAnimationFrame);
    gl.deleteSync(fence);
  }
  function photo(shot){
    if(bowCanvasTime!==plant.state.timeS)draw('bow',shot);
    return bowPNG??=bowCanvas.toDataURL();
  }
  function redComponent(camera){
    const {width,height}=faceTarget;
    facePixels??=new Uint8Array(4*width*height);
    renderer.setRenderTarget(faceTarget);
    renderer.render(scene,camera);
    renderer.readRenderTargetPixels(faceTarget,0,0,width,height,facePixels);
    renderer.setRenderTarget(null);
    let redCount=0,first=width*height,last=-1;
    for(let y=0;y<height;y++){
      let p=4*(height-1-y)*width;
      for(let i=y*width,end=i+width;i<end;i++,p+=4){
        const r=facePixels[p];
        const red=r>16&&r>2*facePixels[p+1]&&r>1.5*facePixels[p+2];
        facePixels[4*i+3]=Number(red);
        if(red){redCount++;first=Math.min(first,i);last=i;}
      }
    }
    if(!redCount)return null;
    const queue=new Int32Array(redCount);
    let end=0,bestStart=0,bestLength=0;
    function visit(pixel){
      const flag=4*pixel+3;
      if(facePixels[flag]){facePixels[flag]=0;queue[end++]=pixel;}
    }
    for(let start=first;start<=last;start++){
      if(!facePixels[4*start+3])continue;
      const begin=end;
      queue[end++]=start;facePixels[4*start+3]=0;
      for(let i=begin;i<end;i++){
        const p=queue[i],x=p%width;
        visit(p-width);visit(p+width);
        if(x)visit(p-1);
        if(x+1<width)visit(p+1);
      }
      if(end-begin>bestLength){bestStart=begin;bestLength=end-begin;}
    }
    return queue.subarray(bestStart,bestStart+bestLength);
  }
  function workFaceCorners(){
    const {width,height}=faceTarget,coarse=redComponent(bowCamera);
    if(!coarse)return null;
    let xmin=width,xmax=-1,ymin=height,ymax=-1;
    for(const i of coarse){
      const x=i%width,y=Math.floor(i/width);
      xmin=Math.min(xmin,x);xmax=Math.max(xmax,x);ymin=Math.min(ymin,y);ymax=Math.max(ymax,y);
    }
    if(xmax-xmin<7||ymax-ymin<4)return null;
    const zoom=Math.max(1,Math.min(width/(xmax-xmin+5),height/(ymax-ymin+5)));
    const w=width/zoom,h=height/zoom;
    const ox=T.MathUtils.clamp((xmin+xmax+1-w)/2,0,width-w),oy=T.MathUtils.clamp((ymin+ymax+1-h)/2,0,height-h);
    const camera=bowCamera.clone();
    camera.setViewOffset(width,height,ox,oy,w,h);
    const face=redComponent(camera);
    if(!face)return null;
    const top=new Int16Array(width).fill(height),bottom=new Int16Array(width).fill(-1);
    const mid=(height/2-oy)*zoom,focal=height/2*zoom/Math.tan(T.MathUtils.degToRad(bowCamera.fov/2));
    const up=v(0,1,0).applyQuaternion(bowCamera.quaternion.clone().invert());
    const vx=focal*up.x-(width/2-ox)*zoom*up.z,vy=-focal*up.y-mid*up.z;
    let left=Infinity,right=-Infinity;
    let x0=width,x1=-1,y0=height,y1=-1;
    for(const i of face){
      const x=i%width,y=Math.floor(i/width);
      top[x]=Math.min(top[x],y);bottom[x]=Math.max(bottom[x],y);
      const upright=((x+.5)*(vy+mid*up.z)+vx*(mid-y-.5))/(vy+(y+.5)*up.z);
      left=Math.min(left,upright);right=Math.max(right,upright);
      x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);
    }
    if(x1-x0<8*zoom||y1-y0<5*zoom)return null;
    function fit(values,lo,hi,offset){
      let n=0,x=0,y=0,xx=0,xy=0;
      const inset=(hi-lo)*.24;
      for(let i=Math.ceil(lo+inset);i<=hi-inset;i++){
        const a=i+.5,b=values[i]+offset;
        n++;x+=a;y+=b;xx+=a*a;xy+=a*b;
      }
      const slope=(n*xy-x*y)/(n*xx-x*x);
      return [slope,(y-slope*x)/n];
    }
    const upper=fit(top,x0,x1,0),lower=fit(bottom,x0,x1,1);
    function edge(x){
      const slope=(vx+x*up.z)/(vy+mid*up.z);
      return [slope,x-mid*slope];
    }
    const near=edge(left-.5),far=edge(right+.5);
    function corner([m,b],[s,c]){
      const x=(s*b+c)/(1-s*m);
      return [ox+x/zoom,oy+(m*x+b)/zoom];
    }
    return [...corner(upper,near),...corner(upper,far),...corner(lower,far),...corner(lower,near)];
  }
  function constrainCamera(){
    const y=freePosition.y-origin.y,dx=freePosition.x-origin.x,dz=freePosition.z-origin.z,r=Math.hypot(dx,dz);
    if(y<=profile.at(-1)[0]&&r<=Math.max(source.monopile.radiusM,profile[0][1])+.2){
      let radius=source.monopile.radiusM;
      if(y>profile[0][0]){
        const i=profile.findIndex(([h])=>h>=y),[h0,r0]=profile[i-1],[h1,r1]=profile[i];
        radius=T.MathUtils.lerp(r0,r1,(y-h0)/(h1-h0));
      }
      if(r<radius+.2){
        const angle=Math.atan2(dx,dz);
        freePosition.x=origin.x+(radius+.2)*Math.sin(angle);
        freePosition.z=origin.z+(radius+.2)*Math.cos(angle);
      }
    }
    freePosition.y=Math.max(freePosition.y,plant.weather.tideM);
  }
  function navigate(turnX,turnY,right,up,back,rise){
    if(presetTarget)freePosition.copy(externalCamera.position);
    const radians=T.MathUtils.degToRad(2.5*externalCamera.fov)/canvas.clientHeight;
    const rotation=externalCamera.rotation;
    rotation.y-=turnX*radians;
    rotation.x=T.MathUtils.clamp(rotation.x-turnY*radians,-Math.PI/2+.01,Math.PI/2-.01);
    const speed=T.MathUtils.clamp(.5*(freePosition.y-plant.weather.tideM),4,180);
    movement.set(right,up,back).applyQuaternion(externalCamera.quaternion).multiplyScalar(speed);
    movement.y+=rise*speed;
    const steps=Math.ceil(movement.length()/2);
    for(let i=0;i<steps;i++){
      freePosition.addScaledVector(movement,1/steps);
      constrainCamera();
    }
  }
  function resetCamera(){
    freePosition.copy(initialPosition);
    externalCamera.quaternion.copy(initialRotation);
    externalCamera.fov=48;
    bowCanvasTime=bowPNG=undefined;
    coat.pose++;
  }
  return {renderer,cameras,prepare,draw,photo,workFaceCorners,workFaceErrors,submitted,navigate,resetCamera,dispose(){faceTarget.dispose();insetTexture.dispose();insetQuad.material.dispose();insetQuad.geometry.dispose();propellerWash.dispose();hullContact?.dispose();wetting.dispose();landingShadow?.dispose();sea.dispose();renderer.dispose();}};
}
