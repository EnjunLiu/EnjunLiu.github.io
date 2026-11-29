import {environment} from './agent-environment.mjs';

const $=selector=>document.querySelector(selector);
const local=['localhost','127.0.0.1','[::1]'].includes(location.hostname) && !location.pathname.startsWith('/bpm-agent/');
const url=new URL(location.href);
let mode=url.searchParams.get('mode') ?? (local?'live':'demo');
let seed=Number(url.searchParams.get('seed') ?? 4100);
let socket,plant,sample,lastTruth,records,catalog,runtime,runBrowser,taskClearance,busy=false,ready=false;
const keyName='bpm.deepseek.key';
async function unpack(value) {
  if(typeof value!=='string')return value;
  const bytes=Uint8Array.from(atob(value),c=>c.charCodeAt(0));
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).json();
}
const historyPoints=[];
const status=s=>{$('#status').textContent=s;};
const labels={'joints.encoder_deg':'关节编码器 / °','tip.body_m':'船体坐标末端 / m','tip.world_m':'世界坐标末端 / m',
  'hull.surge_yaw_rate':'纵向速度、偏航角速度','vessel.world_xy_m':'船位 / m','vessel.bow_world_xy':'船艏朝向 / 世界 XY','feature.pixel':'图像坐标 / px',
  'joints.command_deg':'关节指令 / °','propellers.rpm':'推进器 / rpm'};
const display=(port,v)=>(labels[port] ?? port)+'  '+(Array.isArray(v)?v.map(x=>typeof x==='number'?+x.toFixed(4):x).join(' / '):JSON.stringify(v));
const node=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text});
function push(item) {
  const log=$('#messages'),follow=log.scrollHeight-log.scrollTop-log.clientHeight<70;
  $('#empty')?.remove();log.append(item);
  if(follow)log.scrollTop=log.scrollHeight;
}
function message(author,text,kind='') {
  const box=node('div','');box.className='message '+kind;
  box.append(node('b',author),document.createTextNode(text));push(box);
}
function details(title,data,parent,kind='') {
  const box=node('details','');box.className='operation '+kind;
  box.append(node('summary',title),node('pre',typeof data==='string'?data:JSON.stringify(data,null,2)));
  if(parent) parent.append(box);else push(box);
}
function showRevision(value) {
  const trial=value.type==='revision';
  const waiting=value.status==='awaiting_comparable_execution';
  const step=waiting?'反解候选等待试执行':trial?'反解试执行':'正向模型修正';
  const decision=waiting?'':value.status==='accepted'?'通过':'未通过';
  const error=trial?'跟踪误差':'正向回放误差';
  const change=[value.before,value.after].map(n=>Number(n.toPrecision(4))).join(' → ');
  details(step+decision+' · '+value.model+(waiting?'':' · '+change),
    error+'　'+change+(value.replay_samples==null?'':'\n回放样本　'+value.replay_samples)+(value.index==null?'':'\n执行记录　'+value.index));
}
function eventView(e) {
  if(e.type==='call'){details('工具 · '+e.name,e.arguments,null,'tool');status('正在调用 '+e.name);return;}
  if(e.type==='result'){
    if(e.value?.error)message(e.name,e.value.error,'warning');
    else if(e.name==='revise')showRevision(e.value);
    return;
  }
  if(e.type==='plan'){
    const p=e.plan;
    if(p.status==='ready')details('任务计划 · '+p.subgoals.length+' 个子目标',
      p.subgoals.map((s,i)=>(i+1)+'. '+display(s.target.port,s.target.value)+'　容差 '+s.reached_when.tolerance.join(' / ')+'　连续 '+s.reached_when.hold_cycles+' 次').join('\n'));
  }else if(e.type==='cycle'){
    details('执行 '+Number(e.time).toFixed(1)+' s · '+(labels[e.target.port]??e.target.port),
      {目标:e.target,指令:e.command,观测:e.observations,逐节点误差:e.nodes});
    $('#cycles').textContent=String(Number($('#cycles').textContent)+1);
  }else if(e.type==='revision'){showRevision(e);}
  else if(e.type==='replan'){details('重新规划',e.reason);}
  else if(e.type==='reply') {
    const r=e.result,box=node('div','');box.className='result '+(r.status==='blocked'||taskClearance<0?'blocked':'');
    box.append(node('strong',({completed:taskClearance<0?'Agent 报告完成':'任务已完成',answered:'任务答复',observed:'当前观测',computed:'模型计算结果',blocked:'任务受阻'})[r.status] ?? r.status));
    if(r.reason)box.append(node('p',r.reason));
    if(r.complete_when)box.append(node('p',display(r.complete_when.port,r.observations[r.complete_when.port])));
    if(r.status==='observed')for(const [p,v] of Object.entries(r.observations))box.append(node('p',display(p,v)));
    if(r.status==='computed')for(const [p,v] of Object.entries(r.calculations))box.append(node('p',display(p,v.value)));
    if(r.metrics)$('#usage').textContent=(mode==='demo'?'原记录 ':'')+r.metrics.api_calls+' 次 API · 输入 '+r.metrics.input_tokens+' / 输出 '+r.metrics.output_tokens+' token · '+(r.metrics.wall_ms/1000).toFixed(1)+' s';
    box.append(node('p','独立仿真观测 · 本次船体最小净空 '+(1000*taskClearance).toFixed(1)+' mm'+(taskClearance<0?' · 发生接触':'')));
    details('查看判据和执行依据',r,box);push(box);
  }
}
function enable() {
  $('#send').disabled=busy || !ready || (!local && !sessionStorage.getItem(keyName));
  $('#play').disabled=busy || !ready;
  $('#record').disabled=busy;
}
function changeMode(next) {
  const link=new URL(location.href);link.searchParams.set('mode',next);link.searchParams.set('seed',seed);location.href=link;
}
$('#live').onclick=()=>{if(mode!=='live')changeMode('live');};
$('#demo').onclick=()=>{if(mode!=='demo')changeMode('demo');};
$('#reset').onclick=()=>location.reload();
$('#settings').onclick=()=>$('#connection').showModal();
document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>b.closest('dialog').close());
$('#connect').onclick=()=>{
  if(!local) {
    const key=$('#access').value.trim();
    if(key)sessionStorage.setItem(keyName,key);
    if(!sessionStorage.getItem(keyName)){$('#access').reportValidity();return;}
    $('#access').value='';
  }
  $('#connection').close();enable();if(ready)status('就绪');
};
$('#forget-key').onclick=()=>{
  sessionStorage.removeItem(keyName);$('#access').value='';
  $('#connection').close();enable();status('请填写 DeepSeek 密钥');
};
$('#catalog-open').onclick=async()=>{
  const box=$('#entries');box.replaceChildren();
  try {
    const models=local && mode==='live'?await fetch('/api/models').then(r=>r.json()):catalog;
    for(const [name,v] of Object.entries(models??{}))details(name+' · '+v.output.join(' / '),
      v.description+'\n'+v.input.join(', ')+' → '+v.output.join(', ')+(v.source?'\n\n'+v.source:''),box);
    $('#catalog').showModal();
  }catch(e){message('模型目录',e.message,'warning');}
};
function drawMap() {
  if(!lastTruth)return;
  const canvas=$('#scene'),ctx=canvas.getContext('2d');
  const dpr=Math.min(devicePixelRatio,2);
  canvas.width=Math.max(1,Math.round(canvas.clientWidth*dpr));canvas.height=Math.max(1,Math.round(canvas.clientHeight*dpr));
  const w=canvas.width/dpr,h=canvas.height/dpr;
  ctx.scale(dpr,dpr);
  const scale=Math.min(w/2.4,h/1.6);
  const point=p=>[w*.52+(p[0]-.57)*scale,h*.5-p[1]*scale];
  ctx.fillStyle='#183638';ctx.fillRect(0,0,w,h);
  ctx.strokeStyle='#315052';ctx.lineWidth=1;
  for(let i=-20;i<22;i++){const [x,y]=point([i/5,i/5]);ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,h);ctx.moveTo(0,y);ctx.lineTo(w,y);ctx.stroke();}
  const [px,py]=point(lastTruth.pileCenterM);
  ctx.fillStyle='#334f4b';ctx.strokeStyle='#82988a';ctx.beginPath();ctx.arc(px,py,.68*scale,0,2*Math.PI);ctx.fill();ctx.stroke();
  ctx.strokeStyle='#9ed5bc';ctx.lineWidth=2;ctx.beginPath();
  historyPoints.forEach((p,i)=>{const [x,y]=point(p);if(i)ctx.lineTo(x,y);else ctx.moveTo(x,y);});ctx.stroke();
  const [x,y]=point(lastTruth.vesselPositionM),[qx,qy,qz,qw]=lastTruth.vesselAttitudeXYZW;
  ctx.save();ctx.translate(x,y);ctx.rotate(-Math.atan2(2*(qw*qz+qx*qy),1-2*(qy*qy+qz*qz)));
  ctx.scale(scale,scale);ctx.fillStyle='#e9e9d6';ctx.beginPath();
  ctx.moveTo(.13,0);ctx.lineTo(.055,.059);ctx.lineTo(-.12,.059);ctx.lineTo(-.12,-.059);ctx.lineTo(.055,-.059);ctx.closePath();ctx.fill();
  ctx.fillStyle='#637f70';ctx.fillRect(-.066,-.038,.10,.076);ctx.restore();
  const [tx,ty]=point(lastTruth.tipPositionM);ctx.fillStyle='#f5c674';ctx.beginPath();ctx.arc(tx,ty,3.5,0,2*Math.PI);ctx.fill();
  ctx.fillStyle='#d3ded6';ctx.font='12px monospace';ctx.fillText('XY / m',12,h-12);
}
let mapView=url.searchParams.get('view')==='map',redraw;
$('#view-switch').onclick=()=>{url.searchParams.set('mode',mode);url.searchParams.set('view',mapView?'3d':'map');location.href=url;};
async function update(s) {
  sample=s;lastTruth=await plant({op:'evaluate'});
  historyPoints.push(lastTruth.vesselPositionM);
  $('#xy').textContent=s.sensors.navigationPositionM.slice(0,2).map(x=>x.toFixed(3)).join(' / ');
  $('#speed').textContent=s.sensors.bodyVelocityMps[0].toFixed(3);$('#clock').textContent=s.timeS.toFixed(1)+' s';
  if(mapView)drawMap();
}
async function scene(scenario) {
  let camera;
  const onClearance=gap=>{taskClearance=Math.min(taskClearance,gap);};
  if(!mapView && document.createElement('canvas').getContext('webgl2')) {
    const [{sceneCamera},{attachObserver}]=await Promise.all([import('./world.js'),import('./observer.js')]);
    camera=(layout,boat,w,h)=>sceneCamera(layout,boat,w,h,attachObserver);
  } else mapView=true;
  plant=await environment(camera,onClearance);
  let s;
  try {s=await plant({op:'reset',scenario,...(!camera && mode==='live'?{bowSensor:'rgb'}:{})});}
  catch(e){
    if(!camera)throw e;
    mapView=true;plant=await environment(undefined,onClearance);s=await plant({op:'reset',scenario,bowSensor:'rgb'});
    message('视图','三维渲染未就绪，已显示同一仿真的俯视轨迹。');
  }
  $('#view-label').textContent=mapView?'俯视轨迹':'三维视场';
  if(mapView){$('#home-view').onclick=drawMap;$('#bow').textContent='三维视图中可查看船艏画面。';redraw??=new ResizeObserver(drawMap);redraw.observe($('#scene'));}
  $('#seed').textContent='Seed '+scenario.seed;await update(s);
}
async function agentPlant(request) {
  if(request.op!=='image'){
    const value=await plant(request);await update(value);return value;
  }
  const frame=await plant(request),canvas=document.createElement('canvas');
  canvas.width=frame.width;canvas.height=frame.height;
  const pixels=Uint8ClampedArray.from(atob(frame.rgba),c=>c.charCodeAt(0));
  canvas.getContext('2d').putImageData(new ImageData(pixels,frame.width,frame.height),0,0);
  return canvas.toDataURL('image/png');
}
function openLocal() {
  socket=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/session');
  socket.onopen=()=>socket.send(JSON.stringify({sample}));
  socket.onmessage=async({data})=>{
    const e=JSON.parse(data);
    if(e.type==='plant'){
      try{socket.send(JSON.stringify({value:await agentPlant(e.request)}));}
      catch(err){socket.send(JSON.stringify({error:err.message}));}
    }else if(e.type==='ready'){ready=true;status('就绪');enable();}
    else if(e.type==='error'){message('任务服务',e.message,'warning');busy=false;enable();}
    else{eventView(e);if(e.type==='reply'){busy=false;status('就绪');enable();}}
  };
  socket.onclose=()=>{ready=false;enable();status('服务已断开');};
}
async function replay(events,pace) {
  for(const e of events){
    if(e.type==='cycle'){
      await update(await plant({op:'step',command:e.command}));
      if(pace)await new Promise(r=>setTimeout(r,Math.min(120,pace)));
    }
    eventView(e);
  }
}
function beginTask() {
  taskClearance=Math.min(lastTruth.hullClearanceM,lastTruth.wallClearanceM??Infinity);
  busy=true;enable();
}
$('#composer').onsubmit=async e=>{
  e.preventDefault();const instruction=$('#instruction').value.trim();if(!instruction || $('#send').disabled)return;
  beginTask();status('正在规划');message('你',instruction,'user');$('#instruction').value='';
  if(local){socket.send(JSON.stringify({instruction,model:$('#model').value,effort:$('#effort').value}));return;}
  try {
    if(!runBrowser){
      status('正在加载浏览器 Agent');
      const {browserSession}=await import('./remote.js');
      runBrowser=await browserSession({runtime:await unpack(runtime),plant:agentPlant,onEvent:eventView});
    }
    await runBrowser(instruction,sample,sessionStorage.getItem(keyName));status('就绪');
  }catch(err){message('在线任务',err.message,'warning');status('任务受阻');}
  finally{busy=false;enable();}
};
$('#instruction').onkeydown=e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter')$('#composer').requestSubmit();};
$('#record').onchange=()=>{url.searchParams.set('mode','demo');url.searchParams.set('record',$('#record').value);location.href=url;};
$('#play').onclick=async()=>{
  beginTask();const recording=records[Number($('#record').value)];
  message('已记录指令',recording.instruction,'user');status('回放中');
  try{await replay(await unpack(recording.events),85);status('回放结束');$('#play').textContent='重新播放';$('#play').onclick=()=>location.reload();}
  catch(e){message('回放',e.message,'warning');status('回放受阻');}
  finally{busy=false;enable();}
};
try {
  const embedded=$('#record-data');
  const data=embedded?JSON.parse(embedded.textContent):mode==='demo'?await fetch('./demo-records.json').then(r=>r.json()):{};
  records=data.records;catalog=data.catalog;runtime=data.runtime;
  $('#site-home').hidden=local;
  if(!local)$('#settings').textContent='DeepSeek 密钥';
  $('#local-settings').hidden=!local;$('#remote-settings').hidden=local;
  const demo=mode==='demo';
  $('#demo').setAttribute('aria-pressed',String(demo));$('#live').setAttribute('aria-pressed',String(!demo));
  $('#composer').hidden=demo;$('#demo-controls').hidden=!demo;
  if(demo){
    records.forEach((r,i)=>$('#record').append(new Option(r.title,String(i))));
    $('#record').value=String(Math.min(records.length-1,Math.max(0,Number(url.searchParams.get('record')??0))));
    await scene(records[Number($('#record').value)].scenario);
    $('#empty h3').textContent='重现一次真实执行';$('#empty p').textContent='选择实验记录，按原顺序查看观测和动作。';
    ready=true;status('回放就绪');enable();
  }else{
    await scene({mode:'legacy',seed,measureTip:true});
    if(local)openLocal();
    else {ready=true;status(sessionStorage.getItem(keyName)?'就绪':'请填写 DeepSeek 密钥');enable();}
  }
}catch(e){message('任务台',e.message,'warning');status('加载失败');}
