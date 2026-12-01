import {createOffshorePlant,stepSeconds} from './offshore-plant.js?v=3';
import {createOffshoreWorld} from './offshore-world.js?v=10';
import {offshoreSession} from './offshore-sample.js?v=8';

const el=id=>document.getElementById(id);
const query=new URLSearchParams(location.search);
const manual=query.has('manual'), bench=query.has('bench');
const live=!manual&&!bench;
const options={seed:Number(query.get('seed')??4100),weather:query.get('weather')??'clear',
  sea:query.get('sea')??'directional',lamp:query.get('lamp')??'normal',tideM:Number(query.get('tideM')??0),quality:query.get('quality')??'optimized',
  startPositionM:[0,-Number(query.get('rangeM')??220)]};
const canvas=el('offshore-view'), bow=el('offshore-bow'), clock=el('clock');
const phase=el('phase');
let view=live?'dual':query.get('view')??'dual';
let shot=live?'orbit':query.get('shot')??'approach', pendingTicks=0, controlTick, world;
const plant=createOffshorePlant({seed:options.seed,sea:options.sea,lamp:options.lamp,tideM:options.tideM,startPositionM:options.startPositionM});
const deliver=offshoreSession(plant,true,live?runWindow:undefined);

function draw(mode=view){world.draw(mode,shot);}
function setView(mode){view=mode;document.body.dataset.view=view;}
function setShot(name){shot=name;}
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
  return new Promise(resolve=>{
    controlTick=()=>{
      step();
      if(--ticks===0){
        controlTick=null;
        resolve(measure());
      }
    };
  });
}

function startClock(){
  let previous=performance.now(), lastHud=previous, renderedTime=plant.state.timeS;
  setInterval(()=>{
    const now=performance.now();
    advance(Math.min((now-previous)/1000,.1));
    previous=now;
    if(now-lastHud>=200){dashboard();lastHud=now;}
  },1000/60);
  function render(){
    if(renderedTime!==plant.state.timeS){draw();renderedTime=plant.state.timeS;}
    requestAnimationFrame(render);
  }
  requestAnimationFrame(render);
}

function info(){
  const render=world.renderer.info.render, cameras={};
  for(const [key,camera] of Object.entries(world.cameras??{})){
    cameras[key]={position:camera.position.toArray(),quaternion:camera.quaternion.toArray(),fov:camera.fov,
      near:camera.near,far:camera.far,aspect:camera.aspect};
  }
  return {timeS:plant.state.timeS,positionM:plant.state.positionM,weather:options.weather,
    view,shot,cameras,backing:{external:[canvas.width,canvas.height],bow:[bow.width,bow.height]},
    calls:render.calls,triangles:render.triangles};
}

function dashboard(){
  const state=plant.state;
  if(clock){
    const time=Math.floor(state.timeS);
    clock.textContent=String(Math.floor(time/60)).padStart(2,'0')+':'+String(time%60).padStart(2,'0');
  }
  el('xy').textContent=state.positionM.slice(0,2).map(v=>v.toFixed(1)).join(' / ');
  el('velocity').textContent=state.velocityBodyMps[0].toFixed(2);
  const [x,y,z,w]=state.attitudeXYZW;
  const yaw=Math.atan2(2*(w*z+x*y),1-2*(y*y+z*z));
  el('bearing').textContent=((450-yaw*180/Math.PI)%360).toFixed(1);
}

function resize(){
  const box=canvas.parentElement.getBoundingClientRect();
  canvas.width=bench?1920:Math.max(640,Math.round(box.width));
  canvas.height=bench?1080:Math.max(360,Math.round(box.height));
  if(world)draw();
}

function dispatch(request){
  if(request.op==='image')return world.photo(shot).toDataURL();
  const result=deliver(request);
  if(bench && !manual && request.op==='step'){draw();dashboard();}
  return result;
}

function changeScene(){
  for(const key of ['weather','sea','lamp','tideM'])query.set(key,el(key).value);
  location.search=query.toString();
}
for(const field of ['weather','sea','lamp','tideM']){el(field).value=options[field];el(field).onchange=changeScene;}

function moveCamera(dx,dy,zoom,pan){
  if(!world)return;
  setShot('orbit');
  world.orbit(dx,dy,zoom,pan);
  if(!live)draw();
}
const pointers=new Map();
canvas.onpointerdown=e=>{
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId,{x:e.clientX,y:e.clientY,pan:e.button!==0});
};
canvas.onpointermove=e=>{
  const point=pointers.get(e.pointerId);
  if(!point)return;
  const dx=e.clientX-point.x, dy=e.clientY-point.y;
  const other=[...pointers.values()].find(p=>p!==point);
  if(other){
    const before=Math.max(1,Math.hypot(point.x-other.x,point.y-other.y));
    const after=Math.max(1,Math.hypot(e.clientX-other.x,e.clientY-other.y));
    moveCamera(dx/2,dy/2,1000*Math.log(before/after),true);
  }else moveCamera(dx,dy,0,point.pan||e.shiftKey);
  point.x=e.clientX;point.y=e.clientY;
};
canvas.onlostpointercapture=e=>pointers.delete(e.pointerId);
canvas.oncontextmenu=e=>e.preventDefault();
canvas.addEventListener('wheel',e=>{e.preventDefault();moveCamera(0,0,e.deltaY,false);},{passive:false});

async function init(){
  setView(view);resize();
  world=await createOffshoreWorld({canvas,bowCanvas:bow,plant,quality:options.quality,weather:options.weather});
  if(query.has('timeS'))advance(Number(query.get('timeS')));
  if(!bench)new ResizeObserver(resize).observe(canvas.parentElement);
  draw();
  await world.submitted();
  dashboard();
  if(phase)phase.textContent=live?'风场运行中':'风场就绪';
  if(live)startClock();
}
window.offshore={draw,advance,setShot,setView,stats:info,dispatch,get renderer(){return world.renderer;}};
window.offshore.ready=window.offshoreReady=init().catch(error=>{if(phase)phase.textContent='风场加载失败 · '+error.message;throw error;});
