import {OFFSHORE_PROFILE,stepSeconds} from './offshore-plant.js?v=3';
import {tools} from './vessel.js';

const degrees=180/Math.PI;
const channels={'propellers.rpm':'rpm','joints.command_deg':'jointsDeg','brush.enabled':'brushOn'};
const descriptions={navigationPositionM:'GNSS east, north and elevation in metres',attitude:'IMU body-to-ENU quaternion XYZW',
  bodyVelocityMps:'Body surge, sway and heave velocity in metres per second',yawRate:'IMU yaw rate in radians per second',
  joints:'Three arm encoder readings in degrees',shaftRpm:'Tachometer readings, left and right',
  brushRunning:'Brush motor running feedback',cameraTimeS:'Time of the current bow camera sample in seconds'};

export function offshoreObservation(plant,descriptors,optical=true){
  const {state:s,scene}=plant,p=plant.profile??OFFSHORE_PROFILE,g=scene.vesselGeometry;
  const joints=s.armJointsRad.map(r=>r*degrees);
  const sample={platform:'vessel-arm',scenarioMode:'offshore',dt:.1,timeS:s.timeS,
    sensors:{navigationPositionM:[...s.positionM],attitude:[...s.attitudeXYZW],bodyVelocityMps:[...s.velocityBodyMps],
      yawRate:s.angularVelocityBodyRadps[2],joints,shaftRpm:[...s.rpm],brushRunning:s.brushOn,cameraTimeS:s.timeS},
    setpoints:{rpm:[...s.setpoints.rpm],jointsDeg:s.setpoints.armJointsRad.map(r=>r*degrees),brushOn:Number(s.brushOn)},
    actuatorChannels:channels,quantityLimits:{'brush.enabled':[0,1]},
    arm:{baseX:g.armMountBodyM[0],baseY:g.armMountBodyM[1],shoulderZ:g.armMountBodyM[2],upper:g.armUpperM,
      lower:g.armForearmM+tools[s.tool].length*g.armScale,toolLengthM:tools[s.tool].length*g.armScale,
      limits:(g.jointLimitsRad??[[-Math.PI,Math.PI],[-1.2,1.1],[-2.2,2.2]]).map(pair=>pair.map(r=>r*degrees))},
    drive:{maxRpm:p.maxRpm,maxThrust:p.maxThrustN,lever:p.propellerLeverM,massKg:p.massKg,yawInertia:p.yawInertiaKgM2,
      surgeDrag:p.surgeDragLinear,surgeDragQuadratic:p.surgeDragQuadratic,yawDrag:p.yawDragLinear,
      yawDragQuadratic:p.yawDragQuadratic},
    uncertainty:{},obstacles:[]};
  if(optical)sample.camera={model:'three.js offshore bow RGB',width:640,height:360,
    fovDeg:g.cameraFovDeg,mountBodyM:g.cameraMountBodyM,downRad:g.cameraDownRad};
  else delete sample.sensors.cameraTimeS;
  if(descriptors){
    sample.sensorChannels={...descriptions};
    if(!optical)delete sample.sensorChannels.cameraTimeS;
    sample.referenceSpaces={'vessel.world_xy_m':'world XY (m)','navigationPositionM':'world XYZ (m)',
      'joints.command_deg':'arm joints (deg)','joints.encoder_deg':'arm joints (deg)','joints':'arm joints (deg)',
      'propellers.rpm':'propeller RPM','feature.pixel':'camera pixels','brush.enabled':'brush motor (0 off, 1 on)'};
  }
  return sample;
}

export function offshoreControlStep(plant,request,optical,runWindow){
  const command={...request.command}, trace=[];
  let start;
  if('jointsDeg' in command){command.armJointsRad=command.jointsDeg.map(d=>d/degrees);delete command.jointsDeg;}
  if('brushOn' in command){command.brushOn=Boolean(command.brushOn);command.tool='brush';}
  function step(){
    const s=plant.state;
    if(request.windowStart && !start)start=offshoreObservation(plant,false,optical);
    if(request.traceRates)trace.push({dt:stepSeconds,attitude:[...s.attitudeXYZW],value:[s.velocityBodyMps[0],s.angularVelocityBodyRadps[2]]});
    plant.step(stepSeconds,command);
  }
  function measure(){
    const sample=offshoreObservation(plant,false,optical);
    if(request.command.jointsDeg)sample.setpoints.jointsDeg=[...request.command.jointsDeg];
    sample.applied=Object.fromEntries(Object.keys(request.command).map(k=>[k,sample.setpoints[k]]));
    if(start)sample.windowStart=start;
    if(request.traceRates)sample.rateTrace=trace;
    return sample;
  }
  if(runWindow)return runWindow(12,step,measure);
  for(let i=0;i<12;i++)step();
  return measure();
}

export function offshoreSession(plant,optical=true,runWindow){
  return request=>{
    if(request.op==='step')return offshoreControlStep(plant,request,optical,runWindow);
    if(request.op==='observe')return offshoreObservation(plant,true,optical);
    if(request.op==='replay'){
      const positions=[];
      for(const command of request.commands){
        offshoreControlStep(plant,{command},optical);
        if(request.track)positions.push([...plant.state.positionM]);
      }
      if(request.track)return {positions,sample:offshoreObservation(plant,true,optical)};
      return;
    }
    throw new Error(request.op==='image'?'This control-only session has no optical camera':'Unknown offshore operation '+request.op);
  };
}
