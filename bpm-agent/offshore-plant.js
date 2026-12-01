import {applyJoints, armGeometry, bowOptics, createASV, equip, jointLimits, tools} from './vessel.js';
import {waveAt as sampleWaves,waveSpectrum} from './offshore-waves.js';
import {createPileDiffraction} from './pile-diffraction.js';
import {nantucketSpectrum} from './assets/offshore/ndbc-44020.js';
import * as T from './vendor/three/build/three.core.min.js';

export const stepSeconds = 1 / 120;
const vesselLengthM = 1;
const vesselScale = vesselLengthM / .18;
const lengthRatio = vesselLengthM / 5.7, timeRatio = Math.sqrt(lengthRatio);
const hullWaterline={centerXM:-.129869*lengthRatio,widthM:5.967021*lengthRatio,lengthM:5.321841*lengthRatio};
export const OFFSHORE_PROFILE = Object.freeze({
  maxRpm: 1800/timeRatio, maxThrustN: 1500*lengthRatio**3, propellerLeverM: .0717*vesselScale, massKg: 2300*lengthRatio**3,
  surgeDragLinear: 420*lengthRatio**2.5, surgeDragQuadratic: 380*lengthRatio**2,
  swayDragLinear: 900*lengthRatio**2.5, swayDragQuadratic: 550*lengthRatio**2,
  yawInertiaKgM2: 7200*lengthRatio**5, yawDragLinear: 1900*lengthRatio**4.5, yawDragQuadratic: 850*lengthRatio**5,
  rpmTimeConstantS: .7*timeRatio, rudderArmM: 2.1*lengthRatio,
});
const limitsRad = jointLimits.map(pair=>pair.map(deg=>deg*Math.PI/180));
const jointRateRadps = [.45, .35, .5];
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const wrap = x => Math.atan2(Math.sin(x), Math.cos(x));

function sceneFor(options,seed) {
  const radius = options.monopileRadiusM ?? 5;
  const ladderAngle = -Math.PI / 2;
  const standOffM=.25, rungRadius=radius+standOffM, fenderY=-(rungRadius+.85-.203);
  const rungSpacingM = .275, rungBaseM = -3.7, rungCount = Math.round((15-rungBaseM)/rungSpacingM)+1;
  let randomState=seed>>>0;
  const random=()=>{randomState=(randomState+0x6d2b79f5)>>>0;let x=Math.imul(randomState^randomState>>>15,randomState|1);x^=x+Math.imul(x^x>>>7,x|61);return ((x^x>>>14)>>>0)/4294967296;};
  const rungs = Array.from({length: rungCount}, (_, i) => {
    const zM = rungBaseM + i * rungSpacingM;
    return {id:`rung-${i + 1}`,positionM:[rungRadius*Math.cos(ladderAngle),rungRadius*Math.sin(ladderAngle),zM],
      normal:[Math.cos(ladderAngle),Math.sin(ladderAngle),0],widthM:.5,crossSectionM:.03,
      cleaningFaceWidthM:.03,radiusM:.03/Math.sqrt(2),cleaningGrid:Array(20).fill(0)};
  });
  const splashCoatingPatches = [
    {id:'splash-a',angleRad:ladderAngle+.45,zM:.9,widthM:.42,heightM:.3,appearance:'coating-loss'},
    {id:'splash-b',angleRad:ladderAngle+.8,zM:.75,widthM:.32,heightM:.26,appearance:'intact'},
  ].map(p=>({...p,positionM:[(radius+.015)*Math.cos(p.angleRad),(radius+.015)*Math.sin(p.angleRad),p.zM],
    normal:[Math.cos(p.angleRad),Math.sin(p.angleRad),0]}));
  const buoys = [0,1,2,3].map(i=>{
    const angle=-Math.PI/2+i*Math.PI/2,r=110;
    const chartPositionM=i===0?[(random()-.5)*4,-150+(random()-.5)*6]:[r*Math.cos(angle),r*Math.sin(angle)];
    const id=`buoy-${i+1}`;
    const working=i!==2&&!(options.failedBuoys??[]).includes(id)&&!(options.lamp==='off'&&i===0);
    return {id,chartPositionM,positionM:[...chartPositionM,0],mooringPhaseRad:random()*2*Math.PI,
      ...(i===0?{focalPlaneHeightM:2.6,lensDiameterM:.4}:{}),
      mastHeightM:2.2,bodyColor:i===0?'yellow':'orange',
      light:{color:i===0?'yellow':i===2?'red':'green',periodS:2.5,phaseS:i*.4+random(),flashFraction:.35,working}};
  });
  const fenderConditions=[0,1].map(()=>{const chance=random();return chance<.35?'normal':chance<.8?'scuffed':'deformed';});
  return {
    originM:[0,0,0],
    monopile:{id:'monopile',centerM:[0,0],radiusM:radius,seabedM:-30,waterlineM:0,topM:15,taperM:.035},
    fender:{id:'access-fender',members:[-1,1].map(sign=>({id:sign<0?'fender-port':'fender-starboard',
      positionM:[sign*.9,fenderY,2.8],
      normal:[0,-1,0],diameterM:.406,radiusM:.203,baseM:-3.7,topM:9.3,heightM:13,
      condition:fenderConditions[sign<0?0:1]}))},
    ladder:{id:'service-ladder',angleRad:ladderAngle,baseM:rungBaseM,topM:15,rungSpacingM,standOffM,widthM:.5,
      railRadiusM:.025,rungRadiusM:.03/Math.sqrt(2),rungs},
    splashCoatingPatches,buoys,randomizationSeed:seed,
    vesselGeometry:{lengthM:vesselLengthM,widthM:.1884*vesselScale,draftM:.025*vesselScale,
      armReachM:(armGeometry.upper+armGeometry.forearm+tools.brush.length)*vesselScale,
      armMountBodyM:[armGeometry.baseX*vesselScale,0,armGeometry.shoulderZ*vesselScale],
      cameraMountBodyM:[bowOptics.mount.x*vesselScale,-bowOptics.mount.z*vesselScale,bowOptics.mount.y*vesselScale],
      cameraDownRad:bowOptics.downRad,cameraFovDeg:bowOptics.fov,jointLimitsRad:limitsRad},
  };
}

function quaternion(roll,pitch,yaw) {
  const cr=Math.cos(roll/2),sr=Math.sin(roll/2),cp=Math.cos(pitch/2),sp=Math.sin(pitch/2),cy=Math.cos(yaw/2),sy=Math.sin(yaw/2);
  return [sr*cp*cy-cr*sp*sy,cr*sp*cy+sr*cp*sy,cr*cp*sy-sr*sp*cy,cr*cp*cy+sr*sp*sy];
}

function rotate2(x,y,angle) {
  const c=Math.cos(angle),s=Math.sin(angle);
  return [c*x-s*y,s*x+c*y];
}

function rotate3(q,[x,y,z]) {
  const [a,b,c,d]=q,tx=2*(b*z-c*y),ty=2*(c*x-a*z),tz=2*(a*y-b*x);
  return [x+d*tx+b*tz-c*ty,y+d*ty+c*tx-a*tz,z+d*tz+a*ty-b*tx];
}

function tipPose(state,scene) {
  const [yaw,shoulder,elbow]=state.armJointsRad,[baseX,baseY,baseZ]=scene.vesselGeometry.armMountBodyM;
  const [l1,l2]=armLengths(state,scene),reach=l1*Math.cos(shoulder)+l2*Math.cos(shoulder+elbow);
  const [x,y,z]=rotate3(state.attitudeXYZW,[baseX+reach*Math.cos(yaw),baseY+reach*Math.sin(yaw),baseZ+l1*Math.sin(shoulder)+l2*Math.sin(shoulder+elbow)]);
  return [state.positionM[0]+x,state.positionM[1]+y,state.positionM[2]+z];
}

function threeToENU(point) { return [point.x,-point.z,point.y]; }
function dot3(a,b) { return a[0]*b[0]+a[1]*b[1]+a[2]*b[2]; }
function sub3(a,b) { return [a[0]-b[0],a[1]-b[1],a[2]-b[2]]; }

function armLengths(state,scene) {
  const scale=scene.vesselGeometry.armScale;
  return [.09*scale,.095*scale+tools[state.tool].length*scale];
}

export function createOffshorePlant(options={}) {
  const seed=options.seed??1,sea=options.sea;
  const profile={...OFFSHORE_PROFILE,...options.profile},scene=sceneFor(options,seed);
  const weather={tideM:options.tideM??0,tideAmplitudeM:options.tideAmplitudeM??.45,
    tidePeriodS:options.tidePeriodS??44714,tidePhaseRad:options.tidePhaseRad??0,currentMps:options.currentMps??[0,0],
    ...(sea==='stress'?{name:'stress',waveHeightM:3,wavePeriodS:3.85,waveFromDeg:246,windSpeed10mMps:13,windFromDeg:246}:
      sea==='directional'?{name:'directional',waveHeightM:1.57,wavePeriodS:5.56,waveFromDeg:140,windSpeed10mMps:11.03,windFromDeg:165,
        spectrum:nantucketSpectrum,waterDepthM:scene.monopile.waterlineM-scene.monopile.seabedM}:
      sea==='moderate'?{name:'moderate',waveHeightM:1.54,wavePeriodS:5.26,waveFromDeg:319,windSpeed10mMps:7.78,windFromDeg:322}:
      sea==='swell'?{name:'swell',waveHeightM:.67,wavePeriodS:3.85,waveFromDeg:246,windSpeed10mMps:4.98,windFromDeg:304}:
        {name:'calm',waveHeightM:.33,wavePeriodS:7.69,waveFromDeg:142,windSpeed10mMps:1.99,windFromDeg:47}),...options.weather};
  const waveBands=waveSpectrum(weather,seed);
  const pileDiffraction=createPileDiffraction(waveBands,scene.monopile.radiusM,scene.monopile.centerM,weather.currentMps);
  function waveAt(x,y,t=state.timeS){return sampleWaves(x,y,t,weather,seed,waveBands,null,pileDiffraction);}
  const footprint={...hullWaterline,centerYM:0,headingRad:0};
  function hullWaveAt(x,y,t,heading){footprint.headingRad=heading;return sampleWaves(x,y,t,weather,seed,waveBands,footprint,pileDiffraction);}
  scene.vesselGeometry.massKg=profile.massKg;
  for(const buoy of scene.buoys)updateBuoyPose(buoy,0);
  const start=options.startPositionM??[0,-220],heading=Math.PI/2;
  const initialWaves=hullWaveAt(start[0],start[1],0,heading);
  const state={timeS:0,positionM:[start[0],start[1],start[2]??initialWaves.elevationM],headingRad:heading,
    attitudeXYZW:quaternion(0,0,heading),velocityBodyMps:[0,0,0],angularVelocityBodyRadps:[0,0,0],
    rollRad:0,pitchRad:0,waterLevelM:initialWaves.elevationM,rpm:[0,0],rudderRad:0,armJointsRad:[0,-.2,.4],tool:'brush',brushOn:false,
    setpoints:{rpm:[0,0],rudderRad:0,armJointsRad:[0,-.2,.4]},tipPositionM:[]};
  function updateBuoyPose(buoy,timeS){
    const phase=2*Math.PI*timeS/(weather.wavePeriodS*8)+buoy.mooringPhaseRad;
    const offset=[weather.currentMps[0]*4+.35*Math.sin(phase),weather.currentMps[1]*4+.35*Math.cos(phase*.83)];
    const orbit=waveAt(...buoy.chartPositionM,timeS).orbitalOffsetM;
    offset[0]+=orbit[0];offset[1]+=orbit[1];
    const scale=Math.min(1,1.2/Math.hypot(...offset));
    buoy.positionM[0]=buoy.chartPositionM[0]+offset[0]*scale;
    buoy.positionM[1]=buoy.chartPositionM[1]+offset[1]*scale;
    buoy.positionM[2]=waveAt(buoy.positionM[0],buoy.positionM[1],timeS).elevationM;
  }
  const boat=createASV('offshore'),root=boat.root;
  root.scale.setScalar(vesselScale);
  const armScale=vesselScale;
  scene.vesselGeometry.armScale=armScale;
  scene.vesselGeometry.armUpperM=armGeometry.upper*armScale;
  scene.vesselGeometry.armForearmM=armGeometry.forearm*armScale;
  equip(boat.arm,'brush');
  const wakeHistory=[];
  function propellerSample(){
    return {time:state.timeS,positions:boat.props.map(prop=>prop.getWorldPosition(new T.Vector3())),
      heading:state.headingRad,drive:state.rpm.map(rpm=>rpm/profile.maxRpm)};
  }

  function updateVisual() {
    state.attitudeXYZW=quaternion(state.rollRad,state.pitchRad,state.headingRad);
    root.position.set(state.positionM[0],state.positionM[2],-state.positionM[1]);
    root.quaternion.set(state.attitudeXYZW[0],state.attitudeXYZW[2],-state.attitudeXYZW[1],state.attitudeXYZW[3]);
    state.tipPositionM=tipPose(state,scene);
  }

  function step(dt,command={}) {
    if(Math.abs(dt-stepSeconds)>1e-9)throw new RangeError('Offshore plant uses fixed 1/120 s steps');
    const [u,v,w]=state.velocityBodyMps,[p,q,r]=state.angularVelocityBodyRadps,[x,y]=state.positionM;
    const waves=hullWaveAt(x,y,state.timeS,state.headingRad);
    if(command.rpm)state.setpoints.rpm=command.rpm;
    if(command.rudderRad!==undefined)state.setpoints.rudderRad=command.rudderRad;
    if(command.armJointsRad)state.setpoints.armJointsRad=command.armJointsRad;
    const alpha=1-Math.exp(-dt/profile.rpmTimeConstantS);
    for(let i=0;i<2;i++)state.rpm[i]+=alpha*(clamp(state.setpoints.rpm[i],-profile.maxRpm,profile.maxRpm)-state.rpm[i]);
    state.rudderRad+=clamp(state.setpoints.rudderRad-state.rudderRad,-.08,.08);
    for(let i=0;i<3;i++)state.armJointsRad[i]+=clamp(clamp(state.setpoints.armJointsRad[i],...limitsRad[i])-state.armJointsRad[i],-jointRateRadps[i]*dt,jointRateRadps[i]*dt);
    if(command.tool&&command.tool!==state.tool){state.tool=command.tool;equip(boat.arm,command.tool);}
    if(command.brushOn!==undefined)state.brushOn=command.brushOn;
    boat.arm.joints=state.armJointsRad.map(a=>a*180/Math.PI);applyJoints(boat.arm);
    const thrust=state.rpm.map(n=>profile.maxThrustN*n*Math.abs(n)/(profile.maxRpm*profile.maxRpm));
    const fluid=rotate2(waves.velocityMps[0],waves.velocityMps[1],-state.headingRad),ru=u-fluid[0],rv=v-fluid[1];
    const fx=thrust[0]+thrust[1]-profile.surgeDragLinear*ru-profile.surgeDragQuadratic*ru*Math.abs(ru);
    const rudderForceY=(thrust[0]+thrust[1])*Math.sin(state.rudderRad);
    const fy=rudderForceY-profile.swayDragLinear*rv-profile.swayDragQuadratic*rv*Math.abs(rv);
    const mz=(thrust[1]-thrust[0])*profile.propellerLeverM-rudderForceY*profile.rudderArmM-
      profile.yawDragLinear*r-profile.yawDragQuadratic*r*Math.abs(r);
    state.velocityBodyMps[0]+=fx/profile.massKg*dt;
    state.velocityBodyMps[1]+=fy/(profile.massKg*1.25)*dt;
    state.velocityBodyMps[2]+=clamp((waves.elevationM-state.positionM[2])*1.4/lengthRatio-w*1.1/timeRatio,-1,1)*dt;
    const forward=[Math.cos(state.headingRad),Math.sin(state.headingRad)],left=[-forward[1],forward[0]];
    const pitchGoal=-Math.atan2(-waves.normal[0]*forward[0]-waves.normal[1]*forward[1],waves.normal[2]);
    const rollGoal=Math.atan2(-waves.normal[0]*left[0]-waves.normal[1]*left[1],waves.normal[2]);
    state.angularVelocityBodyRadps[0]+=(2.2*(rollGoal-state.rollRad)/lengthRatio-1.7*p/timeRatio)*dt;
    state.angularVelocityBodyRadps[1]+=(2.2*(pitchGoal-state.pitchRad)/lengthRatio-1.7*q/timeRatio)*dt;
    state.angularVelocityBodyRadps[2]+=mz/profile.yawInertiaKgM2*dt;
    const [wx,wy]=rotate2(state.velocityBodyMps[0],state.velocityBodyMps[1],state.headingRad);
    state.positionM[0]+=wx*dt;state.positionM[1]+=wy*dt;state.positionM[2]+=state.velocityBodyMps[2]*dt;
    state.rollRad+=state.angularVelocityBodyRadps[0]*dt;state.pitchRad+=state.angularVelocityBodyRadps[1]*dt;
    state.headingRad=wrap(state.headingRad+state.angularVelocityBodyRadps[2]*dt);state.timeS+=dt;
    for(const buoy of scene.buoys)updateBuoyPose(buoy,state.timeS);
    for(const buoy of scene.buoys)buoy.light.on=lightState(buoy.id);
    state.attitudeXYZW=quaternion(state.rollRad,state.pitchRad,state.headingRad);
    if(state.brushOn&&state.tool==='brush'){
      boat.arm.spinning.rotation.x+=dt*45;
      updateVisual();root.updateMatrixWorld(true);
      const mount=boat.arm.mount,axis=threeToENU(mount.localToWorld(new T.Vector3(1,0,0)).sub(mount.localToWorld(new T.Vector3())).normalize());
      const bristles=boat.arm.spinning.children.filter(x=>x.geometry?.type==='CylinderGeometry'&&x.geometry.parameters.radiusTop<.01).map(mesh=>{
        const half=mesh.geometry.parameters.height/2;
        return {a:threeToENU(mesh.localToWorld(new T.Vector3(0,-half,0))),
          b:threeToENU(mesh.localToWorld(new T.Vector3(0,half,0))),radius:mesh.geometry.parameters.radiusTop*vesselScale};
      });
      const bristleZ=bristles.flatMap(x=>[x.a[2],x.b[2]]),brushRadius=Math.max(...bristles.map(x=>x.radius));
      const brushMinZ=Math.min(...bristleZ)-brushRadius,brushMaxZ=Math.max(...bristleZ)+brushRadius;
      for(const rung of scene.ladder.rungs){
        if(brushMaxZ<rung.positionM[2]-rung.cleaningFaceWidthM/2||brushMinZ>rung.positionM[2]+rung.cleaningFaceWidthM/2)continue;
        const normal=rung.normal,align=dot3(axis,normal.map(x=>-x));
        if(align<=.8||Math.hypot(u,v)>=.2)continue;
        const tangent=[-normal[1],normal[0],0],surface=rung.positionM.map((x,i)=>x+normal[i]*rung.radiusM);
        const cells=new Set();
        for(const {a,b,radius} of bristles){
          const da=dot3(sub3(a,surface),normal),db=dot3(sub3(b,surface),normal);
          if(Math.min(da,db)>radius||Math.max(da,db)<-radius)continue;
          if(Math.min(a[2],b[2])>rung.positionM[2]+rung.cleaningFaceWidthM/2+radius||
             Math.max(a[2],b[2])<rung.positionM[2]-rung.cleaningFaceWidthM/2-radius)continue;
          const lo=Math.min(dot3(sub3(a,rung.positionM),tangent),dot3(sub3(b,rung.positionM),tangent))-radius;
          const hi=Math.max(dot3(sub3(a,rung.positionM),tangent),dot3(sub3(b,rung.positionM),tangent))+radius;
          for(let i=0;i<rung.cleaningGrid.length;i++){
            const cell=(i+.5)/rung.cleaningGrid.length*rung.widthM-rung.widthM/2,half=rung.widthM/rung.cleaningGrid.length/2;
            if(hi>=cell-half&&lo<=cell+half)cells.add(i);
          }
        }
        if(!cells.size)continue;
        for(const i of cells)rung.cleaningGrid[i]=clamp(rung.cleaningGrid[i]+dt*.45,0,1);
      }
    }
    for(let pass=0;pass<3;pass++){
      const obstacles=[scene.monopile,...scene.fender.members.map(member=>({centerM:member.positionM,radiusM:member.radiusM}))];
      for(const obstacle of obstacles){
        const dx=state.positionM[0]-obstacle.centerM[0],dy=state.positionM[1]-obstacle.centerM[1];
        const [x,y]=rotate2(dx,dy,-state.headingRad),centerX=x-.005*vesselScale;
        const longitudinal=Math.abs(centerX)-scene.vesselGeometry.lengthM/2;
        const lateral=Math.abs(y)-scene.vesselGeometry.widthM/2;
        const u=Math.max(0,longitudinal),v=Math.max(0,lateral),outside=Math.hypot(u,v);
        const clearance=outside+Math.min(0,Math.max(longitudinal,lateral))-obstacle.radiusM;
        if(clearance>=0)continue;
        const nx=outside?u/outside:Number(longitudinal>=lateral);
        const ny=outside?v/outside:Number(lateral>longitudinal);
        const normal=rotate2((centerX<0?-1:1)*nx,(y<0?-1:1)*ny,state.headingRad);
        state.positionM[0]+=normal[0]*-clearance;state.positionM[1]+=normal[1]*-clearance;
        const velocity=rotate2(state.velocityBodyMps[0],state.velocityBodyMps[1],state.headingRad);
        const normalVelocity=velocity[0]*normal[0]+velocity[1]*normal[1];
        if(normalVelocity<0){velocity[0]-=normalVelocity*normal[0];velocity[1]-=normalVelocity*normal[1];
          const bodyVelocity=rotate2(velocity[0],velocity[1],-state.headingRad);
          state.velocityBodyMps[0]=bodyVelocity[0];state.velocityBodyMps[1]=bodyVelocity[1];}
      }
    }
    state.waterLevelM=waves.elevationM;
    updateVisual();
    if(Math.round(state.timeS/stepSeconds)%60===0){
      wakeHistory.unshift(propellerSample());
      if(wakeHistory.length>12)wakeHistory.pop();
    }
    return state;
  }

  function advance(command,durationS=.1) {
    for(let i=0,n=Math.round(durationS/stepSeconds);i<n;i++)step(stepSeconds,command);
    return state;
  }

  function lightState(id,timeS=state.timeS) {
    const buoy=scene.buoys.find(x=>x.id===id);
    if(!buoy)throw new Error(`Unknown buoy: ${id}`);
    const {working,phaseS,periodS,flashFraction}=buoy.light;
    return working&&((timeS+phaseS)%periodS)<periodS*flashFraction;
  }

  function sensors() {
    const wave=waveAt(state.positionM[0],state.positionM[1]);
    return {timeS:state.timeS,positionM:[...state.positionM],attitudeXYZW:[...state.attitudeXYZW],headingRad:state.headingRad,
      velocityBodyMps:[...state.velocityBodyMps],angularVelocityBodyRadps:[...state.angularVelocityBodyRadps],
      rollRad:state.rollRad,pitchRad:state.pitchRad,rpm:[...state.rpm],rudderRad:state.rudderRad,
      armJointsRad:[...state.armJointsRad],tool:state.tool,brushOn:state.brushOn,tipPositionM:[...state.tipPositionM],
      waveElevationM:wave.waveM,tideLevelM:wave.tideM,waterLevelM:wave.elevationM,waveNormal:[...wave.normal],
      vessel:{lengthM:scene.vesselGeometry.lengthM,widthM:scene.vesselGeometry.widthM,draftM:scene.vesselGeometry.draftM},
      camera:{mountBodyM:[...scene.vesselGeometry.cameraMountBodyM],downRad:scene.vesselGeometry.cameraDownRad,fovDeg:scene.vesselGeometry.cameraFovDeg}};
  }

  function isReachable(target) {
    const [qx,qy,qz,qw]=state.attitudeXYZW;
    const [dx,dy,dz]=rotate3([-qx,-qy,-qz,qw],target.map((v,i)=>v-state.positionM[i]));
    const [bx,by,bz]=scene.vesselGeometry.armMountBodyM,[l1,l2]=armLengths(state,scene);
    const distance=Math.hypot(dx-bx,dy-by,dz-bz);
    return distance<=l1+l2&&distance>=Math.abs(l1-l2);
  }

  for(const buoy of scene.buoys)buoy.light.on=lightState(buoy.id,0);
  updateVisual();
  wakeHistory.push(propellerSample());
  return {scene,state,weather,profile,boat,wakeHistory,propellerSample,step,advance,lightState,sensors,observe:sensors,
    isReachable,waveBands,waveAt,pileDiffraction,tipPose:()=>[...state.tipPositionM]};
}
