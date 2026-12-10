import {angles,rotate,stepSeconds} from './dynamics.js';

const clamp=(x,limit)=>Math.max(-limit,Math.min(limit,x));
const dot=(a,b)=>a[0]*b[0]+a[1]*b[1];

export function planarState(position,motion){
  const [east,north]=rotate(motion.attitudeXYZW,...motion.velocityBodyMps);
  return [position[0],position[1],Math.hypot(east,north),motion.angularVelocityBodyRadps[2]];
}

function trackRates(plant,state,target){
  const {maxRpm,rpmTimeConstantS,speedScale}=plant.profile;
  const motion=plant.navigation(state);
  const u=motion.velocityBodyMps[0], r=motion.angularVelocityBodyRadps[2];
  // With instantaneous thrust and inactive bounds the rate errors obey first-order decay.
  const next=[u+stepSeconds*.85*speedScale*(target[0]-u),r+stepSeconds*speedScale*(target[1]-r)];
  const zero=plant.hullRates(state,[0,0]);
  const left=plant.hullRates(state,[maxRpm,0]), right=plant.hullRates(state,[0,maxRpm]);
  const weights=[1,16];
  const a=left.map((v,i)=>(v-zero[i])*weights[i]);
  const b=right.map((v,i)=>(v-zero[i])*weights[i]);
  const demand=next.map((v,i)=>(v-zero[i])*weights[i]);
  const determinant=a[0]*b[1]-a[1]*b[0];
  if(Math.abs(determinant)<1e-12)throw new Error('Insufficient independent thrust and yaw authority');
  const unconstrained=[(demand[0]*b[1]-demand[1]*b[0])/determinant,(a[0]*demand[1]-a[1]*demand[0])/determinant];
  let thrust=unconstrained;
  if(unconstrained.some(v=>Math.abs(v)>1)){
    // Minimize the rate error over the four edges of the feasible thrust box.
    const candidates=[];
    for(const bound of [-1,1]){
      candidates.push([bound,clamp(dot(b,demand.map((v,i)=>v-bound*a[i]))/dot(b,b),1)]);
      candidates.push([clamp(dot(a,demand.map((v,i)=>v-bound*b[i]))/dot(a,a),1),bound]);
    }
    const cost=([l,h])=>(a[0]*l+b[0]*h-demand[0])**2+(a[1]*l+b[1]*h-demand[1])**2;
    thrust=candidates.reduce((best,pair)=>cost(pair)<cost(best)?pair:best);
  }
  const response=-Math.expm1(-.55/(speedScale*rpmTimeConstantS));
  return thrust.map((force,i)=>{
    const desired=maxRpm*Math.sign(force)*Math.sqrt(Math.abs(force));
    return clamp(state.rpm[i]+(desired-state.rpm[i])/response,maxRpm);
  });
}

function approachRates(plant,state,target){
  const motion=plant.navigation(state), yaw=angles(motion.attitudeXYZW)[2];
  const dx=target[0]-state.positionM[0],dy=target[1]-state.positionM[1];
  const distance=Math.hypot(dx,dy);
  const {speedScale,rpmTimeConstantS}=plant.profile;
  const arrivalSpeed=target[2],brakingDeceleration=.5*speedScale**2,brakingLag=brakingDeceleration*rpmTimeConstantS;
  const brakingDistance=arrivalSpeed>0?8:20;
  const cruise=Math.min(4.55*speedScale,Math.sqrt((arrivalSpeed+brakingLag)**2+2*brakingDeceleration*Math.max(0,distance-brakingDistance))-brakingLag);
  const approach=.08*distance+(arrivalSpeed===0?.12*Math.max(0,distance-3):0);
  const speed=Math.max(cruise,arrivalSpeed,speedScale*Math.min(1.15,approach));
  const scale=distance>0?speed/distance:0;
  const steeringScale=Math.min(1,speed/(.75*speedScale));
  const desired=[dx*scale,dy*scale];
  const relative=desired.map((v,i)=>v-steeringScale*plant.weather.currentMps[i]);
  const c=Math.cos(yaw),s=Math.sin(yaw);
  const along=c*relative[0]+s*relative[1], lateral=c*relative[1]-s*relative[0];
  const correction=Math.atan2((along<0?-1:1)*lateral,Math.abs(along)+.08*speedScale);
  const surge=dot(desired,[c,s])*Math.cos(correction)**3;
  const yawRate=speedScale*steeringScale*clamp(.35*correction,.12);
  return [surge,yawRate];
}

export function offshoreModel(plant,{model,operation,state,input}){
  if(operation==='forward'){
    const hull=plant.predictHull(state,input,plant.profile.controlTicks), motion=plant.navigation(hull);
    if(model==='hull')return [motion.velocityBodyMps[0],motion.angularVelocityBodyRadps[2]];
    if(model==='stop')return planarState(hull.positionM,motion);
  }
  if(operation==='solve'){
    if(model==='hull')return trackRates(plant,state,input);
    if(model==='stop')return trackRates(plant,state,approachRates(plant,state,input));
  }
  throw new Error('Unknown offshore model operation');
}
