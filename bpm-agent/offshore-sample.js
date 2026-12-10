import {stepSeconds} from './dynamics.js';
import {armRestAnglesDeg,shaftAxis} from './vessel.js';
import {offshoreModel,planarState} from './offshore-control.js';

const degrees=180/Math.PI;
const channels={'propellers.rpm':'rpm','joints.command_deg':'jointsDeg'};
const descriptions={navigationPositionM:'GNSS east, north and elevation in metres',attitude:'IMU body-to-ENU quaternion XYZW',
  externalMonopilePositionM:'External observer GNSS estimate of the monopile center [east m, north m] for planning a standoff waypoint',
  externalMonopileErrorRadiusM:'Reported horizontal uncertainty radius of the external monopile center estimate (m)',
  monopileRadiusM:'Known monopile radius (m)',vesselFootprintM:'Vessel [length m, width m]',
  workSurfaceSizeM:'Known rectangular work-face [width m, height m]',
  tipPositionM:'Tool center in world [east m, north m, up m] from the simulated joint encoders and navigation pose',
  bodyVelocityMps:'Body surge, sway and heave velocity in metres per second',yawRate:'IMU yaw rate in radians per second',
  joints:'Three arm encoder readings in degrees',shaftRpm:'Tachometer readings, left and right',
  cameraTimeS:'Time of the current bow camera sample in seconds'};

export function offshoreObservation(plant,descriptors,optical=true,motion=plant.navigation()){
  const {state:s,scene,profile:p,inertia}=plant,g=scene.vesselGeometry;
  const [pileEast,pileNorth,externalMonopileErrorRadiusM]=plant.externalMonopileFix;
  const joints=s.armJointsRad.map(r=>r*degrees);
  const sample={platform:'vessel-arm',scenarioMode:'offshore',dt:p.controlTicks*stepSeconds,timeS:s.timeS,
    hullState:plant.hullSnapshot(),measurements:{'vessel.planar_state':planarState(s.positionM,motion)},
    sensors:{navigationPositionM:[...s.positionM],externalMonopilePositionM:[pileEast,pileNorth],externalMonopileErrorRadiusM,
      monopileRadiusM:scene.monopile.radiusM,vesselFootprintM:[g.lengthM,g.widthM],workSurfaceSizeM:scene.workSurfaceSizeM,tipPositionM:plant.tipPose(),
      attitude:motion.attitudeXYZW,bodyVelocityMps:motion.velocityBodyMps,
      yawRate:motion.angularVelocityBodyRadps[2],joints,shaftRpm:[...s.rpm],cameraTimeS:s.timeS},
    setpoints:{rpm:[...s.setpoints.rpm],jointsDeg:[...s.setpoints.jointsDeg]},
    actuatorChannels:channels,
    arm:{baseX:g.armMountBodyM[0],baseY:g.armMountBodyM[1],shoulderZ:g.armMountBodyM[2],upper:g.armUpperM,
      lower:g.armForearmM,toolLengthM:0,restAnglesDeg:armRestAnglesDeg,
      limits:g.jointLimitsRad.map(pair=>pair.map(r=>r*degrees)),rateDegS:p.jointRateDegS},
    drive:{speedScale:p.speedScale,maxRpm:p.maxRpm,maxThrust:p.maxThrustN,planarMaxThrust:p.maxThrustN*shaftAxis.x,
      lever:p.propellerLeverM,massKg:inertia[0],yawInertia:inertia[5],rpmTimeConstantS:p.rpmTimeConstantS,
      surgeDrag:p.surgeDragLinear,surgeDragQuadratic:p.surgeDragQuadratic,yawDrag:p.yawDragLinear,
      yawDragQuadratic:p.yawDragQuadratic},
    uncertainty:{},obstacles:[]};
  if(optical)sample.camera={model:'three.js offshore bow RGB',width:640,height:360,
    fovDeg:g.cameraFovDeg,mountBodyM:g.cameraMountBodyM,downRad:g.cameraDownRad};
  else delete sample.sensors.cameraTimeS;
  if(descriptors){
    sample.sensorChannels={...descriptions};
    if(!optical)delete sample.sensorChannels.cameraTimeS;
    sample.referenceSpaces={'vessel.world_xy_m':'world XY (m)','navigationPositionM':'world XYZ (m)',externalMonopilePositionM:'world XY (m)',
      'vessel.planar_state':'[east m, north m, horizontal speed m/s, yaw rate rad/s]',
      'feature.surface_world':'[east m, north m, up m, outward normal east, north, up]',
      'joints.command_deg':'arm joints (deg)','joints.encoder_deg':'arm joints (deg)','joints':'arm joints (deg)',
      'propellers.rpm':'propeller RPM','feature.pixel':'camera pixels'};
  }
  return sample;
}

export function offshoreControlStep(plant,request,optical,runWindow){
  const trace=[];
  let command={...request.command},start;
  function step(){
    const motion=request.traceRates?plant.navigation():undefined;
    if(command&&request.windowStart)start=offshoreObservation(plant,false,optical,motion);
    if(motion)trace.push({dt:stepSeconds,attitude:motion.attitudeXYZW,value:[motion.velocityBodyMps[0],motion.angularVelocityBodyRadps[2]]});
    plant.step(stepSeconds,command);
    command=undefined;
  }
  function measure(){
    const sample=offshoreObservation(plant,false,optical);
    sample.applied=Object.fromEntries(Object.keys(request.command).map(k=>[k,sample.setpoints[k]]));
    if(start)sample.windowStart=start;
    if(request.traceRates)sample.rateTrace=trace;
    return sample;
  }
  const ticks=plant.profile.controlTicks;
  if(runWindow)return runWindow(ticks,step,measure);
  for(let i=0;i<ticks;i++)step();
  return measure();
}

export function offshoreSession(plant,optical=true,runWindow){
  return request=>{
    if(request.op==='step')return offshoreControlStep(plant,request,optical,runWindow);
    if(request.op==='observe')return offshoreObservation(plant,true,optical);
    if(request.op==='offshore_model')return offshoreModel(plant,request);
    throw new Error(request.op==='image'?'This control-only session has no optical camera':'Unknown offshore operation '+request.op);
  };
}
