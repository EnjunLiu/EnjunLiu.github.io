import {applyJoints, armCgShift, armGeometry, armStowAnglesDeg, bowOptics, createASV, hullLengthM, hullWidthM, jointLimits, rollGmM, shaftAxis, shaftCenters, waterplaneRotation} from './vessel.js';
import {advanceFossen, angles, rotate, stepSeconds} from './dynamics.js';
import {waveAt as sampleWaves,waveSpectrum} from './offshore-waves.js';
import {createPileDiffraction} from './pile-diffraction.js';
import {nantucketSpectrum} from './assets/offshore/ndbc-44020.js';
import * as T from './vendor/three/build/three.core.min.js';

export {stepSeconds};
export const sprayStep=6*stepSeconds;
export const washStep=4*sprayStep;
export const wettingStep=2*sprayStep,wettingFrames=256;
const vesselLengthM = 27;
export const vesselScale = vesselLengthM / hullLengthM;
const lengthRatio = vesselLengthM / 5.7, timeRatio = Math.sqrt(lengthRatio);
export const OFFSHORE_PROFILE = Object.freeze({
  speedScale: 4.4,
  maxRpm: 1800/timeRatio, maxThrustN: 1500*lengthRatio**3, propellerLeverM: (shaftCenters[1].z-shaftCenters[0].z)*.5*vesselScale, massKg: 2300*lengthRatio**3,
  surgeDragLinear: 420*lengthRatio**2.5, surgeDragQuadratic: 380*lengthRatio**2,
  swayDragLinear: 1800*lengthRatio**2.5, swayDragQuadratic: 550*lengthRatio**2,
  yawInertiaKgM2: 7200*lengthRatio**5, yawDragLinear: 1900*lengthRatio**4.5, yawDragQuadratic: 850*lengthRatio**5,
  rpmTimeConstantS: .7*timeRatio, rudderArmM: 2.1*lengthRatio,
});
const limitsRad = jointLimits.map(pair=>pair.map(deg=>deg*Math.PI/180));
const degrees=180/Math.PI;
const jointRateRadps = [.45, .35, .5];
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function sceneFor(options,seed) {
  const modelScale = 4.5;
  const radius = options.monopileRadiusM ?? 5*modelScale;
  const ladderAngle = -Math.PI / 2;
  const standOffM=.25*modelScale, rungRadius=radius+standOffM, fenderY=-(rungRadius+(.85-.203)*modelScale);
  const topM=15*modelScale, rungSpacingM=.275*modelScale, rungBaseM=-3.7*modelScale, rungCount=Math.round((topM-rungBaseM)/rungSpacingM)+1;
  const widthM=.5*modelScale, crossSectionM=.03*modelScale, rungRadiusM=crossSectionM/Math.sqrt(2);
  let randomState=(seed>>>0)+10*0x6d2b79f5;
  const random=()=>{randomState=(randomState+0x6d2b79f5)>>>0;let x=Math.imul(randomState^randomState>>>15,randomState|1);x^=x+Math.imul(x^x>>>7,x|61);return ((x^x>>>14)>>>0)/4294967296;};
  const rungs = Array.from({length: rungCount}, (_, i) => {
    const zM = rungBaseM + i * rungSpacingM;
    return {id:`rung-${i + 1}`,positionM:[rungRadius*Math.cos(ladderAngle),rungRadius*Math.sin(ladderAngle),zM],
      normal:[Math.cos(ladderAngle),Math.sin(ladderAngle),0],widthM,crossSectionM,
      cleaningFaceWidthM:crossSectionM,radiusM:rungRadiusM,cleaningGrid:Array(20).fill(0)};
  });
  const splashCoatingPatches = [
    {id:'splash-a',angleRad:ladderAngle+.45,zM:.9*modelScale,widthM:.42*modelScale,heightM:.3*modelScale,appearance:'coating-loss'},
    {id:'splash-b',angleRad:ladderAngle+.8,zM:.75*modelScale,widthM:.32*modelScale,heightM:.26*modelScale,appearance:'intact'},
  ].map(p=>({...p,positionM:[(radius+.015*modelScale)*Math.cos(p.angleRad),(radius+.015*modelScale)*Math.sin(p.angleRad),p.zM],
    normal:[Math.cos(p.angleRad),Math.sin(p.angleRad),0]}));
  const fenderConditions=[0,1].map(()=>{const chance=random();return chance<.35?'normal':chance<.8?'scuffed':'deformed';});
  return {
    originM:[0,0,0],turbineScale:modelScale,workSurfaceSizeM:[.04595*vesselScale,.012*vesselScale],
    monopile:{id:'monopile',centerM:[0,0],radiusM:radius,seabedM:-30,waterlineM:0,topM,taperM:.035*modelScale},
    fender:{id:'access-fender',members:[-1,1].map(sign=>({id:sign<0?'fender-port':'fender-starboard',
      positionM:[sign*.9*modelScale,fenderY,2.8*modelScale],
      normal:[0,-1,0],diameterM:.406*modelScale,radiusM:.203*modelScale,baseM:rungBaseM,topM:9.3*modelScale,heightM:13*modelScale,
      condition:fenderConditions[sign<0?0:1]}))},
    ladder:{id:'service-ladder',angleRad:ladderAngle,baseM:rungBaseM,topM,rungSpacingM,standOffM,widthM,
      railRadiusM:.025*modelScale,rungRadiusM,rungs},
    splashCoatingPatches,randomizationSeed:seed,
    vesselGeometry:{lengthM:vesselLengthM,widthM:hullWidthM*vesselScale,draftM:.057754*vesselScale,
      armUpperM:armGeometry.upper*vesselScale,armForearmM:armGeometry.forearm*vesselScale,
      armReachM:(armGeometry.upper+armGeometry.forearm)*vesselScale,
      armMountBodyM:[armGeometry.baseX*vesselScale,0,armGeometry.shoulderZ*vesselScale],
      cameraMountBodyM:bowOptics.mount.map(v=>v*vesselScale),
      cameraDownRad:0,cameraFovDeg:bowOptics.fov,jointLimitsRad:limitsRad},
  };
}

export function createOffshorePlant(options={},boat=createASV('offshore')) {
  const seed=options.seed??1,waveSeed=options.waveSeed??seed;
  const profile={...OFFSHORE_PROFILE,...options.profile};
  const {speedScale}=profile,forceScale=speedScale**2;
  profile.controlTicks=Math.max(1,Math.round(12/speedScale));
  profile.jointRateDegS=jointRateRadps.map(rate=>rate*speedScale*degrees);
  profile.maxThrustN*=forceScale;
  profile.rpmTimeConstantS/=speedScale;
  profile.surgeDragLinear*=speedScale;
  profile.swayDragLinear*=speedScale;
  profile.yawDragLinear*=speedScale;
  const scene=sceneFor(options,seed);
  const [pileEast,pileNorth]=scene.monopile.centerM;
  const externalMonopileFix=options.externalMonopileFix??[pileEast+6,pileNorth-8,15];
  let diffraction;
  const weather={tideM:0,tideAmplitudeM:.45,tidePeriodS:44714,tidePhaseRad:0,currentMps:[.12,.08],
    name:'directional',waveHeightM:1.57,wavePeriodS:5.56,waveFromDeg:140,windSpeed10mMps:11.03,windFromDeg:165,
    spectrum:nantucketSpectrum,waterDepthM:scene.monopile.waterlineM-scene.monopile.seabedM};
  const waveBands=waveSpectrum(weather,waveSeed);
  function pileDiffraction(){
    return diffraction??=createPileDiffraction(waveBands,scene.monopile.radiusM,scene.monopile.centerM,weather.currentMps);
  }
  function waveAt(x,y,t=state.timeS){return sampleWaves(x,y,t,weather,waveSeed,waveBands,null,pileDiffraction());}
  const mass=profile.massKg, {lengthM,widthM}=scene.vesselGeometry;
  scene.vesselGeometry.massKg=mass;
  const inertia=[1.1*mass,2.5*mass,2*mass,1.2*mass*(.4*widthM)**2,1.8*mass*(.25*lengthM)**2,2.7*profile.yawInertiaKgM2];
  const flotationX=-.129869*lengthRatio, heaveStiffness=1025*9.81*31.3769*lengthRatio**2*forceScale;
  const rollStiffness=mass*9.81*rollGmM*vesselScale*forceScale;
  const pitchStiffness=heaveStiffness*(5.321841*lengthRatio)**2/12;
  const linearDrag=[profile.surgeDragLinear,profile.swayDragLinear,.6*Math.sqrt(inertia[2]*heaveStiffness),
    2*Math.sqrt(inertia[3]*rollStiffness),.8*Math.sqrt(inertia[4]*pitchStiffness),profile.yawDragLinear];
  const quadraticDrag=[profile.surgeDragQuadratic,profile.swayDragQuadratic,0,0,0,profile.yawDragQuadratic];
  const thrustAxis=[shaftAxis.x,-shaftAxis.z,shaftAxis.y];
  const thrustMoments=shaftCenters.map(center=>center.clone().multiplyScalar(vesselScale).cross(shaftAxis));
  const shaftZ=(shaftCenters[0].y+shaftCenters[1].y)*.5*vesselScale;
  const start=options.startPositionM??[0,-220],heading=Math.PI/2,armJointsRad=armStowAnglesDeg.map(d=>d/degrees);
  const initialState={timeS:0,positionM:[start[0],start[1],start[2]??0],headingRad:heading,
    attitudeXYZW:[0,0,Math.sin(heading/2),Math.cos(heading/2)],velocityBodyMps:[0,0,0],angularVelocityBodyRadps:[0,0,0],
    rollRad:0,pitchRad:0,rpm:[0,0],rudderRad:0,armJointsRad:[...armJointsRad],
    setpoints:{rpm:[0,0],rudderRad:0,armJointsRad,jointsDeg:[...armStowAnglesDeg]},tipPositionM:[]};
  const state={};
  const root=boat.root;
  root.scale.setScalar(vesselScale);
  const sprayPoses=boat.serviceScale?new Array(40):null;
  const washPoses=sprayPoses&&new Array(128);
  const wetParts=[boat.body,boat.arm.yaw,boat.arm.shoulder,boat.arm.elbow];
  const wetMatrices=sprayPoses&&new Float32Array(wettingFrames*wetParts.length*16);
  function recordSprayPose(tick){
    const q=root.quaternion,[u,v,w]=state.velocityBodyMps,[roll,pitch,yaw]=state.angularVelocityBodyRadps;
    const pose=sprayPoses[tick%sprayPoses.length]={position:root.position.clone(),rotation:q.clone(),
      velocity:new T.Vector3(u,w,-v).applyQuaternion(q),angular:new T.Vector3(roll,yaw,-pitch).applyQuaternion(q)};
    if(tick%4===0)washPoses[tick/4%washPoses.length]={position:pose.position,rotation:pose.rotation,rpm:[...state.rpm]};
    if(tick%2===0){
      boat.arm.elbow.updateWorldMatrix(true,false);
      const row=tick/2%wettingFrames;
      wetParts.forEach((part,i)=>part.matrixWorld.toArray(wetMatrices,16*(row*wetParts.length+i)));
    }
  }
  const [portPropeller,starboardPropeller]=boat.props;
  const obstacles=[scene.monopile,...scene.fender.members.map(m=>({centerM:m.positionM,radiusM:m.radiusM}))];
  const tip=new T.Vector3(),armShift=new T.Vector3(),armMoment=new T.Vector3(),down=new T.Vector3();
  const inverseTrim=waterplaneRotation.clone().invert(),navigationFrame=new T.Quaternion(),navigationVector=new T.Vector3();
  function navigation(hull=state){
    const [x,y,z,w]=hull.attitudeXYZW;
    const q=navigationFrame.set(x,z,-y,w).multiply(waterplaneRotation);
    const body=v=>{
      const p=navigationVector.set(v[0],v[2],-v[1]).applyQuaternion(inverseTrim);
      return [p.x,-p.z,p.y];
    };
    return {attitudeXYZW:[q.x,-q.z,q.y,q.w],velocityBodyMps:body(hull.velocityBodyMps),angularVelocityBodyRadps:body(hull.angularVelocityBodyRadps)};
  }

  function updateVisual() {
    root.position.set(state.positionM[0],state.positionM[2],-state.positionM[1]);
    root.quaternion.set(state.attitudeXYZW[0],state.attitudeXYZW[2],-state.attitudeXYZW[1],state.attitudeXYZW[3]);
    boat.arm.tip.getWorldPosition(tip);
    state.tipPositionM=[tip.x,-tip.z,tip.y];
  }

  function updateArm(){
    applyJoints(boat.arm,state.armJointsRad);
    armCgShift(boat.arm,armShift);
  }

  function advanceHull(hull,dt,shift) {
    const velocity=[...hull.velocityBodyMps,...hull.angularVelocityBodyRadps];
    const [qx,qy,qz,qw]=hull.attitudeXYZW,inverse=[-qx,-qy,-qz,qw];
    const currentBody=rotate(inverse,...weather.currentMps,0);
    const [upX,upY,upZ]=rotate(inverse,0,0,1);
    armMoment.crossVectors(shift,down.set(-upX,-upZ,upY)).multiplyScalar(mass*9.81*vesselScale*forceScale);
    const heaveForce=-heaveStiffness*(hull.positionM[2]+flotationX*upX);
    const rollMoment=-rollStiffness*upY, pitchMoment=pitchStiffness*upX-flotationX*heaveForce;
    const [left,right]=hull.rpm.map(n=>profile.maxThrustN*n*Math.abs(n)/profile.maxRpm**2);
    const total=left+right,[fx,fy,fz]=thrustAxis,[port,starboard]=thrustMoments;
    const rudderY=total*fx*Math.sin(hull.rudderRad);
    const wrench=[
      fx*total+heaveForce*upX,fy*total+rudderY+heaveForce*upY,fz*total+heaveForce*upZ,
      rollMoment*upZ+armMoment.x+left*port.x+right*starboard.x-shaftZ*rudderY,
      pitchMoment*upZ-armMoment.z-left*port.z-right*starboard.z,
      -rollMoment*upX-pitchMoment*upY+armMoment.y+left*port.y+right*starboard.y-profile.rudderArmM*rudderY,
    ];
    const motion=advanceFossen(hull.positionM,hull.attitudeXYZW,velocity,dt,inertia,linearDrag,quadraticDrag,wrench,currentBody);
    hull.positionM=motion.position;hull.attitudeXYZW=motion.attitude;
    hull.velocityBodyMps=motion.velocity.slice(0,3);hull.angularVelocityBodyRadps=motion.velocity.slice(3);
    [hull.rollRad,hull.pitchRad,hull.headingRad]=angles(motion.attitude);
  }

  function resolveContacts(hull) {
    const c=Math.cos(hull.headingRad),s=Math.sin(hull.headingRad);
    for(let pass=0;pass<3;pass++){
      let contact=false;
      for(const obstacle of obstacles){
        const dx=hull.positionM[0]-obstacle.centerM[0],dy=hull.positionM[1]-obstacle.centerM[1];
        const centerX=c*dx+s*dy-.002525*vesselScale,y=c*dy-s*dx;
        const longitudinal=Math.abs(centerX)-scene.vesselGeometry.lengthM/2;
        const lateral=Math.abs(y)-scene.vesselGeometry.widthM/2;
        const u=Math.max(0,longitudinal),v=Math.max(0,lateral),outside=Math.hypot(u,v);
        const clearance=outside+Math.min(0,Math.max(longitudinal,lateral))-obstacle.radiusM;
        if(clearance>=0)continue;
        contact=true;
        const nx=(centerX<0?-1:1)*(outside?u/outside:Number(longitudinal>=lateral));
        const ny=(y<0?-1:1)*(outside?v/outside:Number(lateral>longitudinal));
        const normalX=c*nx-s*ny,normalY=s*nx+c*ny;
        hull.positionM[0]-=normalX*clearance;hull.positionM[1]-=normalY*clearance;
        const velocity=rotate(hull.attitudeXYZW,...hull.velocityBodyMps);
        const normalVelocity=velocity[0]*normalX+velocity[1]*normalY;
        if(normalVelocity<0){velocity[0]-=normalVelocity*normalX;velocity[1]-=normalVelocity*normalY;
          const [qx,qy,qz,qw]=hull.attitudeXYZW;
          hull.velocityBodyMps=rotate([-qx,-qy,-qz,qw],...velocity);}
      }
      if(!contact)break;
    }
  }

  function stepHull(hull,dt,rpm,rudder,shift) {
    const alpha=1-Math.exp(-dt/profile.rpmTimeConstantS);
    for(let i=0;i<2;i++)hull.rpm[i]+=alpha*(rpm[i]-hull.rpm[i]);
    hull.rudderRad+=clamp(rudder-hull.rudderRad,-.08,.08);
    advanceHull(hull,dt,shift);
    resolveContacts(hull);
  }

  function hullSnapshot() {
    return {positionM:[...state.positionM],attitudeXYZW:[...state.attitudeXYZW],velocityBodyMps:[...state.velocityBodyMps],
      angularVelocityBodyRadps:[...state.angularVelocityBodyRadps],rpm:[...state.rpm],rudderRad:state.rudderRad,
      rudderSetpoint:state.setpoints.rudderRad,armShift:armShift.toArray()};
  }

  function predictHull(snapshot,rpm,ticks) {
    const hull={...snapshot,rpm:[...snapshot.rpm]};
    const target=rpm.map(value=>clamp(value,-profile.maxRpm,profile.maxRpm));
    const shift=new T.Vector3(...snapshot.armShift);
    for(let i=0;i<ticks;i++)stepHull(hull,stepSeconds,target,snapshot.rudderSetpoint,shift);
    return hull;
  }

  function hullRates(snapshot,rpm) {
    const hull={...snapshot,rpm};
    advanceHull(hull,stepSeconds,new T.Vector3(...snapshot.armShift));
    const motion=navigation(hull);
    return [motion.velocityBodyMps[0],motion.angularVelocityBodyRadps[2]];
  }

  function step(dt,command={}) {
    if(Math.abs(dt-stepSeconds)>1e-9)throw new RangeError('Offshore plant uses fixed 1/120 s steps');
    if(command.rpm)state.setpoints.rpm=command.rpm.map(r=>clamp(r,-profile.maxRpm,profile.maxRpm));
    if(command.rudderRad!==undefined)state.setpoints.rudderRad=command.rudderRad;
    if(command.jointsDeg){
      state.setpoints.jointsDeg=command.jointsDeg.map((d,i)=>clamp(d,...jointLimits[i]));
      state.setpoints.armJointsRad=state.setpoints.jointsDeg.map(d=>d/degrees);
    }else if(command.armJointsRad){
      state.setpoints.armJointsRad=command.armJointsRad.map((r,i)=>clamp(r,...limitsRad[i]));
      state.setpoints.jointsDeg=state.setpoints.armJointsRad.map(r=>r*degrees);
    }
    if(state.armJointsRad.some((angle,i)=>angle!==state.setpoints.armJointsRad[i])){
      for(let i=0;i<3;i++)state.armJointsRad[i]+=clamp(state.setpoints.armJointsRad[i]-state.armJointsRad[i],-jointRateRadps[i]*dt*speedScale,jointRateRadps[i]*dt*speedScale);
      updateArm();
    }
    stepHull(state,dt,state.setpoints.rpm,state.setpoints.rudderRad,armShift);
    if(state.rpm[0])portPropeller.rotation.x+=dt*state.rpm[0]*Math.PI/30;
    if(state.rpm[1])starboardPropeller.rotation.x-=dt*state.rpm[1]*Math.PI/30;
    state.timeS+=dt;
    updateVisual();
    const stepIndex=Math.round(state.timeS/stepSeconds);
    if(sprayPoses&&stepIndex%6===0)recordSprayPose(stepIndex/6);
    return state;
  }

  function advance(command,durationS=.1) {
    for(let i=0,n=Math.round(durationS/stepSeconds);i<n;i++)step(stepSeconds,i===0?command:undefined);
    return state;
  }

  function sensors() {
    const wave=waveAt(state.positionM[0],state.positionM[1]);
    const motion=navigation(),[rollRad,pitchRad,headingRad]=angles(motion.attitudeXYZW);
    return {timeS:state.timeS,positionM:[...state.positionM],...motion,rollRad,pitchRad,headingRad,rpm:[...state.rpm],rudderRad:state.rudderRad,
      armJointsRad:[...state.armJointsRad],tipPositionM:[...state.tipPositionM],
      waveElevationM:wave.waveM,tideLevelM:wave.tideM,waterLevelM:wave.elevationM,waveNormal:[...wave.normal],
      vessel:{lengthM:scene.vesselGeometry.lengthM,widthM:scene.vesselGeometry.widthM,draftM:scene.vesselGeometry.draftM},
      camera:{mountBodyM:[...scene.vesselGeometry.cameraMountBodyM],downRad:scene.vesselGeometry.cameraDownRad,fovDeg:scene.vesselGeometry.cameraFovDeg}};
  }

  function isReachable(target) {
    const shoulder=boat.arm.shoulder.getWorldPosition(tip);
    const distance=Math.hypot(target[0]-shoulder.x,target[1]+shoulder.z,target[2]-shoulder.y);
    const {armUpperM:l1,armForearmM:l2}=scene.vesselGeometry;
    return distance<=l1+l2&&distance>=Math.abs(l1-l2);
  }

  function reset(){
    Object.assign(state,structuredClone(initialState));
    portPropeller.rotation.x=starboardPropeller.rotation.x=0;
    updateArm();
    updateVisual();
    if(sprayPoses)recordSprayPose(0);
  }
  reset();
  return {scene,state,weather,profile,inertia,boat,externalMonopileFix,sprayPoses,washPoses,wetParts,wetMatrices,step,advance,reset,navigation,sensors,observe:sensors,
    hullSnapshot,predictHull,hullRates,isReachable,waveSeed,waveBands,waveAt,get pileDiffraction(){return pileDiffraction();},tipPose:()=>[...state.tipPositionM]};
}
