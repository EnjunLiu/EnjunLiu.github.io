import {createOffshorePlant,stepSeconds,vesselScale} from './offshore-plant.js';
import {createASV} from './vessel.js';
import {offshoreSession} from './offshore-sample.js';

const el=id=>document.getElementById(id);
const query=new URLSearchParams(location.search);
const manual=query.has('manual'), bench=query.has('bench');
const live=!manual&&!bench;
const seed=Number(query.get('seed')??4100),startPositionM=[0,-Number(query.get('rangeM')??220)];
const waveSeed=Number(query.get('waveSeed')??query.get('seed')??(live?crypto.getRandomValues(new Uint32Array(1))[0]:seed))>>>0;
const externalMonopileFix=JSON.parse(query.get('externalMonopileFix')??'null');
const canvas=el('offshore-view'), bow=el('offshore-bow');
const followCamera=el('follow-camera');
const progress=el('scene-progress');
const defaultView=query.get('view')??'dual',defaultShot=query.get('shot')??(live?'free':'approach');
let view=defaultView,shot=defaultShot,pendingTicks=0,controlTick,world;
let observationImage;
let turnX=0,turnY=0,panX=0,panY=0,travel=0,pendingTravel=0;
const keys=new Set();
const plant=createOffshorePlant({seed,waveSeed,startPositionM,externalMonopileFix},createASV('offshore',vesselScale));
const deliver=offshoreSession(plant,true,live?runWindow:undefined);

function draw(mode=view,dragInset=false){world.draw(mode,shot,dragInset);}
function setView(mode){view=mode;document.body.dataset.view=view;}
function setShot(name){shot=name;followCamera.ariaPressed=String(name==='follow');keys.clear();turnX=turnY=panX=panY=travel=pendingTravel=0;}
followCamera.onclick=()=>{setShot(shot==='follow'?'free':'follow');draw();};
function advance(seconds){
  pendingTicks+=seconds/stepSeconds;
  const count=Math.floor(pendingTicks+1e-8);
  pendingTicks-=count;
  for(let i=0;i<count;i++){
    if(controlTick)controlTick();
    else plant.step(stepSeconds);
  }
}

function runWindow(ticks,step,measure){
  if(controlTick)throw new Error('A control window is already running');
  return new Promise((resolve,reject)=>{
    controlTick=()=>{
      try{
        step();
        if(--ticks)return;
        controlTick=null;
        resolve(measure());
      }catch(error){
        controlTick=null;
        reject(error);
      }
    };
  });
}

function startClock(){
  let previous=performance.now(),renderedTime=plant.state.timeS;
  function tick(){
    const now=performance.now(),dt=Math.min((now-previous)/1000,.1);
    previous=now;
    advance(dt);
    return dt;
  }
  let backgroundTimer;
  function scheduleBackground(){
    if(document.hidden)backgroundTimer=setInterval(tick,1000/60);
    else clearInterval(backgroundTimer);
  }
  document.addEventListener('visibilitychange',scheduleBackground);
  scheduleBackground();
  function render(){
    const moved=updateCamera(tick());
    if(renderedTime!==plant.state.timeS){draw(view,moved&&view==='dual');renderedTime=plant.state.timeS;}
    else if(moved&&view!=='bow')draw('external',view==='dual');
    requestAnimationFrame(render);
  }
  requestAnimationFrame(render);
}

function info(){
  const render=world.renderer.info.render, cameras={};
  for(const [key,camera] of Object.entries(world.cameras??{})){
    cameras[key]={position:camera.position.toArray(),quaternion:camera.quaternion.toArray(),fov:camera.getEffectiveFOV(),
      near:camera.near,far:camera.far,aspect:camera.aspect};
  }
  return {timeS:plant.state.timeS,positionM:plant.state.positionM,weather:'partly-cloudy',waveSeed,
    view,shot,cameras,backing:{external:[canvas.width,canvas.height],bow:[bow.width,bow.height]},
    calls:render.calls,triangles:render.triangles};
}

function resize(){
  const box=canvas.parentElement.getBoundingClientRect();
  const width=bench?1920:Math.max(640,Math.round(box.width)),height=bench?1080:Math.max(360,Math.round(box.height));
  if(canvas.width===width&&canvas.height===height)return;
  canvas.width=width;canvas.height=height;
  if(world)draw();
}

function dispatch(request){
  if(request.op==='reset'){
    plant.reset();
    pendingTicks=0;
    observationImage=undefined;
    setView(defaultView);setShot(defaultShot);
    world.resetCamera();
    draw();
    return;
  }
  if(request.op==='image')return observationImage??world.photo(shot);
  const result=deliver(request);
  if(request.op==='observe'&&world&&request.optical!==false){
    observationImage=world.photo(shot);
    result.camera.workFaceCornersPx=world.workFaceCorners();
  }
  if(request.op==='step')observationImage=undefined;
  if(bench && !manual && request.op==='step')draw();
  return result;
}

function updateCamera(dt){
  const side=Number(keys.has('KeyD'))-Number(keys.has('KeyA'));
  const back=Number(keys.has('KeyS'))-Number(keys.has('KeyW'));
  const rise=Number(keys.has('Space'))-Number(keys.has('ControlLeft')||keys.has('ControlRight'));
  const travelRemaining=live&&Math.abs(pendingTravel)>=.05?Math.exp(-dt/.09):0;
  travel+=pendingTravel*(1-travelRemaining);
  pendingTravel*=travelRemaining;
  const pending=Math.max(Math.abs(turnX),Math.abs(turnY),Math.abs(panX),Math.abs(panY),Math.abs(travel));
  if(!pending&&!side&&!back&&!rise)return false;
  if(shot!=='free'){shot='free';followCamera.ariaPressed='false';}
  const remaining=live&&pending>=.05?Math.exp(-dt/.045):0,part=1-remaining;
  const pan=part/canvas.clientHeight,step=1.6*dt/Math.max(1,Math.hypot(side,back,rise));
  world.navigate(turnX*part,turnY*part,side*step-panX*pan,panY*pan,back*step+travel*.002*part,rise*step);
  turnX*=remaining;turnY*=remaining;panX*=remaining;panY*=remaining;travel*=remaining;
  return true;
}

function moveCamera(dx,dy,wheel,pan){
  if(!world)return;
  if(pan){panX+=dx;panY+=dy;}
  else{turnX+=dx;turnY+=dy;}
  pendingTravel+=wheel;
  if(!live){updateCamera(0);draw();}
}
canvas.onkeydown=e=>{
  if(!['KeyW','KeyA','KeyS','KeyD','Space','ControlLeft','ControlRight'].includes(e.code)||e.metaKey||e.altKey)return;
  e.preventDefault();
  keys.add(e.code);
  if(!live){updateCamera(.1);draw();}
};
canvas.onkeyup=e=>keys.delete(e.code);
canvas.onblur=()=>keys.clear();
window.addEventListener('blur',()=>keys.clear());
const pointers=new Map();
canvas.onpointerdown=e=>{
  canvas.focus({preventScroll:true});
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId,{x:e.clientX,y:e.clientY,pan:e.button!==0});
};
canvas.onpointermove=e=>{
  const point=pointers.get(e.pointerId);
  if(!point)return;
  const dx=e.clientX-point.x, dy=e.clientY-point.y;
  const other=pointers.size>1&&[...pointers.values()].find(p=>p!==point);
  if(other){
    const before=Math.max(1,Math.hypot(point.x-other.x,point.y-other.y));
    const after=Math.max(1,Math.hypot(e.clientX-other.x,e.clientY-other.y));
    moveCamera(dx/2,dy/2,1000*Math.log(before/after),true);
  }else moveCamera(dx,dy,0,point.pan||e.shiftKey);
  point.x=e.clientX;point.y=e.clientY;
};
canvas.onlostpointercapture=e=>pointers.delete(e.pointerId);
canvas.oncontextmenu=e=>e.preventDefault();
canvas.addEventListener('wheel',e=>{
  e.preventDefault();
  const unit=e.deltaMode===1?16:e.deltaMode===2?canvas.clientHeight:1;
  moveCamera(0,0,e.deltaY*unit*.25,false);
},{passive:false});

function setProgress(percent){
  progress.setAttribute('aria-valuenow',percent);
  progress.style.setProperty('--remaining',1-percent/100);
}

async function init(){
  setView(view);setShot(shot);resize();
  const viewport=canvas.parentElement;
  const {createOffshoreWorld}=await import('./offshore-world.js');
  let assetsReady=0;
  setProgress(16);
  const loading=createOffshoreWorld({canvas,bowCanvas:bow,plant,onAssetGroupReady:()=>setProgress(16+18*++assetsReady),quality:query.get('quality')??'optimized'});
  if(query.has('timeS'))advance(Number(query.get('timeS')));
  world=await loading;
  setProgress(72);
  await world.prepare();
  setProgress(90);
  draw();
  await world.submitted();
  if(!bench)new ResizeObserver(resize).observe(viewport);
  if(live)startClock();
  progress.parentElement.remove();
}
window.offshore={draw,advance,setShot,setView,stats:info,dispatch,workFaceErrors:alignment=>world.workFaceErrors(alignment),get renderer(){return world.renderer;}};
window.offshore.ready=window.offshoreReady=init();
