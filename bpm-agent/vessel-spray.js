import * as T from './vendor/three/build/three.module.min.js';
import {hullPoint,shaftAxis,shaftCenters} from './vessel.js';
import {sprayStep,washStep} from './offshore-plant.js';
import {sprayReflectionGLSL} from './marine-render.js?v=2';

const count=40,stations=2*count;
const smooth=T.MathUtils.smoothstep;

export function createPropellerWash(renderer,plant,sea){
  const history=plant.washPoses,count=2*history.length,scale=plant.boat.root.scale.x;
  const birth=new T.InstancedBufferAttribute(new Float32Array(count*4),4);
  const jet=new T.InstancedBufferAttribute(new Float32Array(count*2),2);
  const quads=new T.InstancedBufferGeometry().copy(new T.PlaneGeometry(2,2));
  quads.setAttribute('birth',birth);quads.setAttribute('jet',jet);quads.instanceCount=count;
  const target=new T.WebGLRenderTarget(256,256,{depthBuffer:false,generateMipmaps:true,minFilter:T.LinearMipmapLinearFilter});
  sea.washMap.value=target.texture;
  const time={value:0},area=sea.washArea.value;
  const material=new T.ShaderMaterial({
    uniforms:{time,washArea:sea.washArea},transparent:true,blending:T.AdditiveBlending,depthTest:false,depthWrite:false,
    vertexShader:`
      attribute vec4 birth;attribute vec2 jet;
      uniform float time;uniform vec4 washArea;
      varying vec2 radius,amount;
      void main(){
        float age=time-birth.z;
        if(birth.w==0.||age<0.){gl_Position=vec4(2.,2.,0.,1.);return;}
        float width=.24+.18*sqrt(age)+.033*age;
        vec2 spread=vec2(width+.33+.075*age,width),along=normalize(jet),side=vec2(-along.y,along.x);
        radius=3.4*position.xy;
        vec2 center=birth.xy+3.8*(1.-exp(-age/1.45))*jet;
        vec2 p=center+along*radius.x*spread.x+side*radius.y*spread.y;
        gl_Position=vec4(2.*(p-washArea.xy)*washArea.zw-1.,0.,1.);
        float mass=${washStep.toFixed(3)}*birth.w*birth.w*smoothstep(0.,.24,age)*(1.-smoothstep(20.,25.,age))/(spread.x*spread.y);
        amount=mass*vec2(1.55*exp(-age/8.),.68*exp(-age/13.));
      }`,
    fragmentShader:`
      varying vec2 radius,amount;
      void main(){
        float r2=dot(radius,radius);
        gl_FragColor=vec4(amount*exp(-r2*vec2(.5,.31))*(1.-smoothstep(8.,11.5,r2)),0.,1.);
      }`
  });
  const mesh=new T.Mesh(quads,material),scene=new T.Scene(),camera=new T.Camera();
  mesh.frustumCulled=false;scene.add(mesh);scene.background=new T.Color(0);
  const pos=new T.Vector3(),axis=new T.Vector3(),current=sea.surfaceCurrent.value;
  let lastTick=-1;
  function update(seconds){
    if(time.value===seconds)return;
    time.value=seconds;
    const tick=Math.floor(seconds/washStep+1e-7);
    if(tick<lastTick){lastTick=-1;birth.array.fill(0);}
    if(tick!==lastTick){
      for(let t=Math.max(lastTick+1,tick-history.length+1);t<=tick;t++){
        const row=t%history.length,pose=history[row],at=t*washStep;
        axis.copy(shaftAxis).applyQuaternion(pose.rotation);
        for(let side=0;side<2;side++){
          const i=2*row+side,rpm=pose.rpm[side]/plant.profile.maxRpm;
          if(Math.abs(rpm)<.035){birth.setW(i,0);continue;}
          pos.copy(shaftCenters[side]).multiplyScalar(scale).applyQuaternion(pose.rotation).add(pose.position);
          const water=plant.waveAt(pos.x,-pos.z,at),depth=water.elevationM-pos.y;
          const load=Math.abs(rpm)*Math.sqrt(smooth(depth,-.25,.19))*Math.exp(-.32*Math.max(0,depth-.3));
          birth.setXYZW(i,pos.x-water.orbitalOffsetM[0]-at*current.x,pos.z+water.orbitalOffsetM[1]-at*current.y,at,load);
          jet.setXY(i,-rpm*axis.x,-rpm*axis.z);
        }
      }
      lastTick=tick;
      let x0=Infinity,z0=Infinity,x1=-Infinity,z1=-Infinity;
      for(let i=0;i<count;i++)if(birth.getW(i)>0){
        const x=birth.getX(i),z=birth.getY(i);
        x0=Math.min(x0,x);x1=Math.max(x1,x);z0=Math.min(z0,z);z1=Math.max(z1,z);
      }
      if(x0===Infinity){area.z=0;return;}
      area.set(Math.floor(x0)-16,Math.floor(z0)-16,1/(Math.ceil(x1)-Math.floor(x0)+32),1/(Math.ceil(z1)-Math.floor(z0)+32));
      birth.needsUpdate=jet.needsUpdate=true;
    }
    if(area.z===0)return;
    const previous=renderer.getRenderTarget();
    renderer.setRenderTarget(target);renderer.render(scene,camera);renderer.setRenderTarget(previous);
  }
  return {update,dispose(){target.dispose();quads.dispose();material.dispose();}};
}

function hullSections(profiles,scale){
  const sections=[];
  for(const profile of profiles){
    const rings=profile.map(ring=>ring.map(p=>hullPoint(...p).multiplyScalar(scale)));
    const rim=rings[3],start=sections.length;
    for(let i=0;i<count;i++){
      const spacing=rim[i].distanceTo(rim[(i+1)%count]);
      sections.push({points:rings.map(r=>r[i]),spacing});
    }
    for(let i=0;i<count;i++){
      const delta=sections[start+(i+1)%count].points[3].clone().sub(sections[start+(i+count-1)%count].points[3]);
      sections[start+i].outward=new T.Vector3(-delta.z,0,delta.x).normalize();
    }
  }
  return sections;
}

export function createVesselSpray(group,plant,sea,profiles){
  const history=plant.sprayPoses,rows=history.length,sections=hullSections(profiles,plant.boat.root.scale.x);
  const data=new Float32Array(rows*stations*16),source=new T.DataTexture(data,4*stations,rows,T.RGBAFormat,T.FloatType);
  const wind=plant.weather.windFromDeg*Math.PI/180,speed=plant.weather.windSpeed10mMps;
  const uniforms={...sea,source:{value:source},latest:{value:0},focalPixels:{value:1},
    sprayWind:{value:new T.Vector2(-Math.sin(wind),Math.cos(wind)).multiplyScalar(.76*speed)}};
  const launch=`
    uniform sampler2D source;
    uniform float oceanTime,focalPixels;
    uniform int latest;
    uniform vec2 sprayWind;
    const float dt=${sprayStep.toFixed(6)},g=9.80665;
    vec4 field(int station,int tick,int channel){
      return texelFetch(source,ivec2(4*station+channel,max(tick,0)%${rows}),0);
    }
    float random1(float k){return fract(sin(k*12.9898+78.233)*43758.54);}
    varying vec3 sprayWorld;
    varying float strength;
    float aboveWater(vec4 plane){
      float height=dot(plane.xyz,vec3(sprayWorld.xz,1.))+(oceanTime-float(latest)*dt)*plane.w;
      return smoothstep(-.035,.025,sprayWorld.y-height);
    }
    #include <common>
    #include <clipping_planes_pars_vertex>`;
  const project=`
    vec4 worldPosition=vec4(sprayWorld,1.),mvPosition=viewMatrix*worldPosition;
    gl_Position=projectionMatrix*mvPosition;
    #include <clipping_planes_vertex>`;
  const optics=`
    varying vec3 sprayWorld;
    varying float strength;
    #include <clipping_planes_pars_fragment>
    ${sprayReflectionGLSL}`;
  const output=`
    #include <tonemapping_fragment>
    #include <colorspace_fragment>`;
  const settings={uniforms,clipping:true,transparent:true,depthWrite:false};
  const lags=12,grid=new T.InstancedBufferGeometry().copy(new T.PlaneGeometry(1,1,3,lags));
  const activeSections=new Uint8Array(stations),sectionIds=new T.InstancedBufferAttribute(new Float32Array(stations),1).setUsage(T.DynamicDrawUsage);
  grid.setAttribute('sectionId',sectionIds);
  const sheet=new T.Mesh(grid,new T.ShaderMaterial({...settings,side:T.DoubleSide,forceSinglePass:true,
    vertexShader:`${launch}
      attribute float sectionId;
      void main(){
        int station=int(sectionId),next=station/${count}*${count}+(station+1)%${count},lag=int((1.-uv.y)*${lags}.+.5),tick=latest-max(0,lag-1);
        float f=uv.x;
        vec4 birth=mix(field(station,tick,0),field(next,tick,0),f),jet=mix(field(station,tick,1),field(next,tick,1),f);
        float age=max(0.,oceanTime-float(tick)*dt);
        if(lag==0){birth.xyz+=(birth.xyz-mix(field(station,tick-1,0),field(next,tick-1,0),f).xyz)*min(1.,age/dt);age=0.;}
        float u=(float(station%${count})+f)*${sections[0].spacing},ruffle=.66*sin(10.4*u+2.2*float(tick)*dt+1.7*sin(2.2*u))+.34*sin(21.2*u-.85*float(tick)*dt);
        vec2 outwards=mix(field(station,tick,2),field(next,tick,2),f).xy;
        sprayWorld=birth.xyz+age*jet.xyz;
        sprayWorld.y+=-.055+age*(.24*ruffle*jet.y-.5*g*age);
        sprayWorld.xz+=outwards*(.012+age*age*(1.3+1.0*ruffle))+.14*sprayWind*age*age;
        float life=.067+.042*max(0.,jet.y)+.051*ruffle;
        strength=max(0.,birth.w)*(1.-smoothstep(life,2.1*life,age))*step(0.,float(tick));
        strength*=aboveWater(mix(field(station,latest,3),field(next,latest,3),f));
        ${project}
      }`,
    fragmentShader:`${optics}
      void main(){
        #include <clipping_planes_fragment>
        if(strength<.009)discard;
        vec3 face=normalize(cross(dFdx(sprayWorld),dFdy(sprayWorld)));
        gl_FragColor=sprayReflection(sprayWorld,face,strength);
        ${output}
      }`}));
  const dropData=new T.Float32BufferAttribute(new Float32Array(3*stations*rows*8),3).setUsage(T.DynamicDrawUsage);
  const dropsGeometry=new T.BufferGeometry();dropsGeometry.setAttribute('position',dropData);
  const drops=new T.Points(dropsGeometry,new T.ShaderMaterial({...settings,
    vertexShader:`${launch}
      void main(){
        int s=int(position.x),tick=int(position.y);float seed=position.z+19.31*float(s)+.71*float(tick%859);
        float a=random1(seed),b=random1(seed+1.7),c=random1(seed+4.3),d=random1(seed+5.9);
        vec4 birth=field(s,tick,0),jet=field(s,tick,1);vec2 n=field(s,tick,2).xy;
        float age=oceanTime-(float(tick)+b)*dt,detach=.043+.13*c,fly=max(0.,age-detach);
        float diameter=.0026*exp(2.05*a),tau=.15+1000.*diameter/(.85*(3.+length(sprayWind)));
        vec3 velocity=jet.xyz;velocity.y*=.82+.36*d;
        sprayWorld=birth.xyz+velocity*detach;
        sprayWorld.xz+=vec2(-n.y,n.x)*(b-.5)*.29+n*(.012+.19*c*detach);
        sprayWorld.y+=-.03-.5*g*detach*detach;
        velocity.y-=g*detach;velocity.xz+=n*(.12+.86*d)*birth.w+vec2(-n.y,n.x)*(.82*c-.41);
        vec3 terminal=vec3(sprayWind.x,-g*tau,sprayWind.y);
        sprayWorld+=terminal*fly+(velocity-terminal)*tau*(1.-exp(-fly/tau));
        ${project}
        float pixels=diameter*focalPixels/max(.04,-mvPosition.z);
        gl_PointSize=max(1.2,pixels);
        strength=birth.w*aboveWater(field(s,latest,3))*smoothstep(0.,.028,fly)*min(1.,pixels*pixels/1.44);
      }`,
    fragmentShader:`${optics}
      void main(){
        #include <clipping_planes_fragment>
        vec2 p=2.*gl_PointCoord-1.;float r2=dot(p,p),alpha=strength*(1.-smoothstep(.52,1.,r2));if(alpha<.004)discard;
        vec3 n=normalize(vec3(p.x,-p.y,sqrt(max(0.,1.-r2)))*mat3(viewMatrix));
        gl_FragColor=sprayReflection(sprayWorld,n,alpha);
        ${output}
      }`}));
  const bounds=new T.Box3(),sphere=new T.Sphere(),viewport=new T.Vector4();
  for(const object of [sheet,drops]){
    object.geometry.boundingBox=bounds;object.geometry.boundingSphere=sphere;
    object.layers.set(1);object.renderOrder=3;group.add(object);
  }
  drops.onBeforeRender=(r,s,c)=>{uniforms.focalPixels.value=.5*r.getCurrentViewport(viewport).w*c.projectionMatrix.elements[5];};
  const inverse=new T.Quaternion(),normal=new T.Vector3(),n=new T.Vector3(),ref=new T.Vector3(),hit=new T.Vector3(),out=new T.Vector3(),vel=new T.Vector3();
  const strength=new Float32Array(rows),current=plant.weather.currentMps,scale=.001*plant.boat.root.scale.x;
  const bayPoint=new T.Vector3(),bodyOrigin=plant.boat.body.position.clone().multiplyScalar(plant.boat.root.scale.x),inverseTrim=plant.boat.body.quaternion.clone().invert();
  function sample(tick){
    const row=tick%rows,pose=history[row];strength[row]=0;inverse.copy(pose.rotation).invert();
    for(const [i,{points,outward}] of sections.entries()){
      ref.copy(points[3]).applyQuaternion(pose.rotation).add(pose.position);
      const wave=plant.waveAt(ref.x,-ref.z,tick*sprayStep),[nx,ny,nz]=wave.normal,[wx,wy,wz]=wave.velocityMps;
      normal.set(nx,nz,-ny);n.copy(normal).applyQuaternion(inverse);
      const plane=(ref.y-wave.elevationM)*nz-n.dot(points[3]);
      let j=1;while(j<points.length-1&&n.dot(points[j])+plane<0)j++;
      const low=points[j-1],high=points[j],a=n.dot(low)+plane,b=n.dot(high)+plane,f=-a/(b-a);
      hit.lerpVectors(low,high,T.MathUtils.clamp(f,0,1));
      bayPoint.copy(hit).addScaledVector(outward,.18).sub(bodyOrigin).applyQuaternion(inverseTrim);
      const bx=Math.abs(bayPoint.x)-71*scale,bz=Math.abs(bayPoint.z)-37.63*scale;
      const bridge=Math.hypot(Math.max(0,bx),Math.max(0,bz))+Math.min(0,Math.max(bx,bz))-12*scale;
      const sheltered=(1-smooth(bridge,-.04,.10))*smooth(bayPoint.y,18.2*scale-.08,18.2*scale+.06);
      hit.applyQuaternion(pose.rotation);
      vel.crossVectors(pose.angular,hit).add(pose.velocity).divideScalar(plant.profile.speedScale);hit.add(pose.position);
      out.copy(outward).applyQuaternion(pose.rotation);out.y=0;out.normalize();
      const into=(vel.x-wx)*out.x+(vel.z+wy)*out.z,rise=wz-vel.y-((vel.x-current[0])*nx-(vel.z+current[1])*ny)/nz;
      const jet=Math.max(0,rise+1.38*Math.max(0,into)),wet=smooth(-n.dot(points[0])-plane,-.025,.17)*smooth(n.dot(points.at(-1))+plane,-.05,.12);
      const energy=wet*(1-sheltered)*smooth(into,.14,.92)*smooth(jet,.52,2.35);
      const flowX=wx-vel.x+into*out.x,flowZ=-wy-vel.z+into*out.z;
      const spread=.17+.46*Math.max(0,((high.x-low.x)*outward.x+(high.z-low.z)*outward.z)/(high.y-low.y));
      const k=16*(row*stations+i);
      data.set([hit.x,hit.y,hit.z,energy,vel.x+.48*flowX+out.x*spread*Math.max(0,into),vel.y+jet,vel.z+.48*flowZ+out.z*spread*Math.max(0,into),0,
        out.x,out.z,0,0,-nx/nz,ny/nz,wave.elevationM+(nx*ref.x-ny*ref.z)/nz,wz+(nx*current[0]+ny*current[1])/nz],k);
      strength[row]=Math.max(strength[row],energy);
    }
  }
  let last=-1;
  function update(time){
    const tick=Math.floor(time/sprayStep+1e-7);
    if(tick<last){last=-1;strength.fill(0);}
    if(tick===last)return;
    for(let i=Math.max(last+1,tick-rows+1);i<=tick;i++)sample(i);
    last=uniforms.latest.value=tick;
    const active=Math.max(...strength)>.009;
    if(!active){group.visible=false;return;}
    bounds.makeEmpty();activeSections.fill(0);
    let number=0;
    for(let t=Math.max(0,tick-rows+1);t<=tick;t++){
      const age=(tick-t)*sprayStep,row=t%rows;if(strength[row]<.009)continue;
      for(let i=0;i<stations;i++){
        const k=16*(row*stations+i),e=data[k+3];if(e<.009)continue;
        hit.fromArray(data,k);
        const strip=tick-t<lags,airborne=age<.35+.24*Math.max(0,data[k+5]);
        if(strip)activeSections[i]=1;
        if(airborne){
          const amount=Math.ceil(8*e);
          for(let j=0;j<amount;j++)dropData.setXYZ(number++,i,t,j);
        }
        if(strip||airborne){
          const h=age+sprayStep,jet=Math.max(0,data[k+5]),pad=.26+h*(1.3+.62*h);
          const x=data[k+4]*h,z=data[k+6]*h;
          const wind=uniforms.sprayWind.value,drift=h-.30*(1-Math.exp(-h/.30));
          bounds.expandByPoint(vel.set(hit.x+Math.min(0,x)+Math.min(0,wind.x*drift)-pad,hit.y-.5*9.81*h*h-.12,hit.z+Math.min(0,z)+Math.min(0,wind.y*drift)-pad));
          bounds.expandByPoint(vel.set(hit.x+Math.max(0,x)+Math.max(0,wind.x*drift)+pad,hit.y+.12+Math.min(1.25*jet*h,(1.25*jet)**2/(2*9.81)),hit.z+Math.max(0,z)+Math.max(0,wind.y*drift)+pad));
        }
      }
    }
    source.needsUpdate=true;
    let strips=0;
    for(let i=0;i<stations;i++)if(activeSections[i]||activeSections[i-i%count+(i+1)%count])sectionIds.setX(strips++,i);
    sheet.visible=strips>0;drops.visible=number>0;group.visible=sheet.visible||drops.visible;
    if(sheet.visible){grid.instanceCount=strips;sectionIds.addUpdateRange(0,strips);sectionIds.needsUpdate=true;}
    if(drops.visible){dropsGeometry.setDrawRange(0,number);dropData.addUpdateRange(0,3*number);dropData.needsUpdate=true;}
    if(group.visible)bounds.getBoundingSphere(sphere);
  }
  return {update,dispose(){
    source.dispose();
    for(const part of [sheet,drops]){part.geometry.dispose();part.material.dispose();}
  }};
}
