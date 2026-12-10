const $=selector=>document.querySelector(selector);
const local=['localhost','127.0.0.1','[::1]'].includes(location.hostname) && !location.pathname.startsWith('/bpm-agent/');
const runtime=local?null:JSON.parse($('#browser-runtime').textContent);
const model=$('#model'),effort=$('#effort'),keyButton=$('#key-settings'),connection=$('#connection');
const composer=$('#composer'),input=$('#instruction'),commandMenu=$('#slash-commands');
const instructionSize=$('#instruction-size');
new ResizeObserver(([entry])=>{
  instructionSize.style.height=entry.borderBoxSize[0].blockSize+'px';
}).observe(input,{box:'border-box'});
const commands={
  '/sensors':{label:'读取传感器读数',run:readSensors},
  '/clear':{label:'清除对话历史',idle:true},
  '/reset':{label:'重置场景',idle:true,run:()=>plant({op:'reset'})},
};
let socket,runBrowser,keyName,busy=false,failed=false;
let execution,appendCycle;
const stageNames=new Map();
const status=(s='')=>{$('#status').textContent=failed?'风场加载失败':s;};
const node=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text});
const tokens=new Intl.NumberFormat('zh-CN');
const usd=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:6});
const log=$('#messages');
let follow=true,scrollFrame;
log.onscroll=()=>{follow=log.scrollHeight-log.scrollTop-log.clientHeight<70;};
function push(item,parent=log) {
  parent.append(item);
  if(follow && !scrollFrame)scrollFrame=requestAnimationFrame(()=>{
    if(follow)log.scrollTop=log.scrollHeight;
    scrollFrame=0;
  });
}
function message(author,text,kind='') {
  const box=node('div','');box.className='message '+kind;
  if(author)box.append(node('b',author));
  box.append(document.createTextNode(text));push(box);
}
function clearConversation() {
  log.replaceChildren();
  execution=appendCycle=null;
  follow=true;
  status();
}
function executionLog() {
  if(!execution){
    execution=node('details','');execution.className='execution';
    execution.open=true;
    execution.append(node('summary','执行记录'));push(execution);
  }
  return execution;
}
function details(title,data,parent,kind='') {
  const box=node('details','');box.className='operation '+kind;
  box.append(node('summary',title));
  box.ontoggle=()=>{
    if(!box.open)return;
    box.ontoggle=null;
    box.append(node('pre',typeof data==='string'?data:JSON.stringify(data,null,2)));
  };
  if(parent)parent.append(box);else push(box,executionLog());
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
async function readJSON(path) {
  const response=await fetch(path);
  if(!response.ok)throw new Error('HTTP '+response.status);
  return response.json();
}
let modelCatalog;
const bpmFields={
  desired:'目标输出',desired_input:'反解输入',local_prediction:'正向回代',round_trip_error:'回代误差',
  actual_input:'实际输入',predicted_actual:'按实际输入预测',observed:'观测输出',
  prediction_error:'预测误差',execution_error:'执行误差',
};
function cycleValues(fields) {
  const list=node('dl','');list.className='sensor-readings';
  for(const [label,value] of fields)if(value!=null){
    const text=JSON.stringify(value,(_,v)=>typeof v==='number'?Number(v.toPrecision(6)):v).replaceAll(',',', ');
    list.append(node('dt',label),node('dd',text));
  }
  return list;
}
function cycleLog(subgoal) {
  const box=node(local?'details':'div','');box.className='operation';
  const title=local?node('summary',''):box, countLabel=node('span',''), chain=node('small','');
  chain.className='bpm-chain';title.append(countLabel,chain);
  if(local)box.append(title);
  push(box,executionLog());
  let count=0,index;
  if(local)box.ontoggle=async()=>{
    title.nextElementSibling?.remove();
    if(!box.open)return;
    const body=node('div','读取记录…');box.append(body);
    try{
      const path='/api/records/'+index;
      const [row,models]=await Promise.all([readJSON(path),modelCatalog??=readJSON('/api/models?summary')]);
      if(!body.isConnected)return;
      const raw=node('a','原始记录 '+row.index);raw.href=path;raw.target='_blank';raw.rel='noopener';
      body.replaceChildren(raw,cycleValues([[row.target.quantity,row.target.value],['执行器指令',row.command]]));
      for(const entry of row.nodes){
        const ports=models[entry.model],model=node('details','');model.className='bpm-model';
        model.append(node('summary',entry.model),node('small','正向 · '+ports.input.join(' / ')+' → '+ports.output.join(' / ')));
        model.ontoggle=()=>{
          if(!model.open)return;
          model.ontoggle=null;
          model.append(cycleValues(Object.entries(bpmFields).map(([field,label])=>[label,entry[field]])));
        };
        body.append(model);
      }
    }catch(error){body.textContent='读取记录失败 · '+error.message;}
  };
  return {subgoal,update(e){
    index=e.index;
    countLabel.textContent=(subgoal==null?'':'子目标 '+subgoal+' · ')+(++count)+' 个周期 · 最新记录 '+index+' · '+Number(e.time).toFixed(1)+' s';
    if(local && count===1)readJSON('/api/records/'+index).then(row=>{
      if(row.nodes.length)chain.textContent='反解 · '+row.nodes.map(entry=>entry.model).join(' → ');
    }).catch(error=>{chain.textContent='读取模型路径失败 · '+error.message;});
  }};
}
function stageName(stage,next,plan) {
  const target=stage.target;
  if(target.quantity==='tip.world_m')return target.hold_bow?'稳艏并对准末端':'机械臂末端定位';
  if(target.quantity==='vessel.planar_state'){
    if(plan.predict_after)return '驶向观测位';
    if(next?.target.hold_bow)return '驶向作业位并制动';
    return target.value[2]===0?'驶向目标并停车':'驶向目标航点';
  }
  return '执行子目标 '+stage.id+' · '+target.quantity;
}
function eventView(e) {
  if(e.type!=='cycle')appendCycle=null;
  if(e.type==='call'){
    if(e.arguments)details('工具 · '+e.name,e.arguments,null,'tool');
    status(e.name==='approach_and_observe'?'正在规划观测航线':'正在调用 '+e.name);return;
  }
  if(e.type==='result'){showRevision(e.value);return;}
  if(e.type==='plan'){
    const stages=e.plan.subgoals;
    for(const [i,stage] of stages.entries())stageNames.set(stage.id,stageName(stage,stages[i+1],e.plan));
    details('任务计划 · '+stages.length+' 个子目标',e.plan);
  }else if(e.type==='prediction'){
    const label=e.fields.includes('feature.surface_world')?'船艏相机定位作业面':'计算预测量';
    status(label);details(label+' · 仿真 '+e.time.toFixed(1)+' s',e);
  }else if(e.type==='observation'){
    status('正在规划');
  }else if(e.type==='cycle'){
    if(!appendCycle || appendCycle.subgoal!==e.subgoal_id){
      appendCycle=cycleLog(e.subgoal_id);
      status(stageNames.get(e.subgoal_id));
    }
    appendCycle.update(e);
  }else if(e.type==='revision'){showRevision(e);}
  else if(e.type==='replan'){status('正在重新规划');details('重新规划',e.reason);}
  else if(e.type==='reply'){
    if(e.result.status==='cleared'){clearConversation();return;}
    const r=e.result,box=node('div','');box.className='result '+(r.status==='completed'?'':'blocked');
    const alignment=r.status==='completed' && r.milestones?.at(-1)?.alignment;
    box.append(node('strong',alignment?'末端跟踪达标':({completed:'任务已完成',blocked:'任务受阻',error:'执行出错'})[r.status] ?? r.status));
    if(alignment){
      const {error_m,peak_error_m,tolerance_m,held_samples}=alignment;
      const outcome=node('div',''),reading=node('div','');
      outcome.className='alignment';
      reading.append(node('span','末端跟踪误差'),node('b',error_m.toFixed(3)+' m'));
      outcome.append(reading,node('small',`连续 ${held_samples} 次采样达标 · 最大误差 ${peak_error_m.toFixed(3)} m · 执行容差 ${tolerance_m} m`));
      if(alignment.work_face){
        const ref=window.offshore.workFaceErrors(alignment);
        r.simulation_reference=ref;
        const values=node('dl','');values.className='reference-errors';
        values.append(node('dt','板心定位误差'),node('dd',ref.center_error_m.toFixed(3)+' m'),
          node('dt','末端距红板作业目标'),node('dd',ref.tip_error_m.toFixed(3)+' m'));
        outcome.append(node('h3',`仿真红板真值 · 板心向外 ${alignment.work_face.standoff_m} m`),values);
      }
      box.append(outcome);
    }
    if(r.reason)box.append(node('p',r.reason));
    if(r.metrics){
      const {input_tokens,output_tokens,cached_input_tokens,api_calls,wall_ms,estimated_cost_usd,estimated_cost_min_usd}=r.metrics;
      const usage=node('div','');usage.className='usage';
      const cost=estimated_cost_usd==null?(api_calls?'暂不可用':usd.format(0)):
        estimated_cost_min_usd<estimated_cost_usd?usd.formatRange(estimated_cost_min_usd,estimated_cost_usd):usd.format(estimated_cost_usd);
      usage.append(node('span',tokens.format(input_tokens+output_tokens)+' Token'),node('span','预估费用 '+cost));
      box.append(usage,node('small',`输入 ${tokens.format(input_tokens)} · 输出 ${tokens.format(output_tokens)}`+
        (cached_input_tokens?` · 缓存命中 ${tokens.format(cached_input_tokens)}`:'')+
        ` · ${api_calls} 次 API · ${(wall_ms/1000).toFixed(1)} s`));
    }
    details('任务回执',r,box);push(box);
  }
}
async function readSensors() {
  const {timeS,sensors,sensorChannels}=await plant({op:'observe',optical:false});
  const labels={
    navigationPositionM:'GNSS 东 / 北 / 高 (m)',attitude:'IMU 四元数 (x, y, z, w)',
    externalMonopilePositionM:'外部观测 · 桩基中心东 / 北估计 (m)',externalMonopileErrorRadiusM:'外部观测 · 水平误差半径 (m)',
    monopileRadiusM:'桩基半径 (m)',vesselFootprintM:'船体长 / 宽 (m)',
    workSurfaceSizeM:'作业面宽 / 高 (m)',tipPositionM:'末端执行器东 / 北 / 高 (m)',
    bodyVelocityMps:'纵 / 横 / 垂向速度 (m/s)',yawRate:'艏摇角速度 (rad/s)',
    joints:'回转 / 肩 / 肘关节 (°)',shaftRpm:'左 / 右桨轴 (rpm)',
    cameraTimeS:'船艏相机采样时间 (s)',
  };
  const list=node('dl','');list.className='sensor-readings';
  for(const [field,value] of Object.entries(sensors)){
    const values=Array.isArray(value)?value:[value];
    const reading=typeof value==='boolean'?(value?'运行':'停止'):
      values.map(v=>v===null?'缺测':Number(v.toPrecision(6))).join(' / ');
    list.append(node('dt',labels[field]??sensorChannels[field]),node('dd',reading));
  }
  const box=node('div','');box.className='result';
  box.append(node('strong','传感器读数 · 仿真 '+timeS.toFixed(2)+' s'),list);push(box);
}
function enable() {
  const text=input.value.trim();
  for(const option of commandMenu.children)option.disabled=busy && commands[option.value].idle===true;
  $('#send').disabled=!text || failed || (busy && commands[commandMenu.firstElementChild?.value ?? text]?.idle) ||
    (!text.startsWith('/') && (busy || (!keyButton.hidden && !sessionStorage.getItem(keyName))));
}
function showModel() {
  const deepseek=model.value==='deepseek-flash',provider=deepseek?'DeepSeek':'OpenAI';
  effort.hidden=deepseek;
  keyButton.hidden=local && !deepseek;
  keyName='bpm.'+provider.toLowerCase()+'.key';
  $('#connection-title').textContent=provider+' API key';
  enable();
}
model.onchange=()=>{
  showModel();
  if(!busy)status();
  if(!keyButton.hidden && !sessionStorage.getItem(keyName))connection.showModal();
};
keyButton.onclick=()=>connection.showModal();
$('#close-key').onclick=()=>connection.close();
connection.onclose=()=>$('#access').value='';
$('#credentials').onsubmit=()=>{
  sessionStorage.setItem(keyName,$('#access').value.trim());
  enable();
  if(!busy)status();
};
function finishTurn(state='') {
  if(execution)execution.open=false;
  busy=false;status(state);enable();
}
function openLocal(turn,sim) {
  const session=socket=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/session');
  function finish(state,keep){
    if(socket!==session)return;
    if(!keep){
      session.onclose=null;
      session.close();
      socket=null;
    }
    finishTurn(state);
  }
  session.onopen=()=>{
    const sample=sim.dispatch({op:'observe'});
    session.send(JSON.stringify({sample,compact_cycles:true,live_clock:true}));
  };
  session.onmessage=async({data})=>{
    if(socket!==session)return;
    const e=JSON.parse(data);
    if(e.type==='plant'){
      try{
        session.send(JSON.stringify({value:await plant(e.request)}));
      }catch(err){session.send(JSON.stringify({error:err.message}));}
    }else if(e.type==='ready'){
      session.send(JSON.stringify(turn));
    }else if(e.type==='error'){message('任务服务',e.message,'warning');finish('执行受阻');}
    else{eventView(e);if(e.type==='reply')finish('',true);}
  };
  session.onclose=()=>finish('服务已断开');
}
composer.onsubmit=async e=>{
  e.preventDefault();if($('#send').disabled)return;
  const instruction=e.submitter?.value || commandMenu.firstElementChild?.value || input.value.trim();
  const clearing=instruction==='/clear';
  input.value='';commandMenu.replaceChildren();
  instructionSize.style.height=input.getBoundingClientRect().height+'px';
  if(clearing){
    input.focus();
    if(!socket && !runBrowser){clearConversation();enable();return;}
  }else message('',instruction,'user');
  if(instruction.startsWith('/') && !clearing){
    enable();input.focus();
    if(commands[instruction])await commands[instruction].run();
    else message('命令','未知命令。输入 / 查看可用命令。','warning');
    return;
  }
  execution=appendCycle=null;
  stageNames.clear();
  busy=true;enable();if(!clearing)status('正在规划');
  const turn={instruction,model:model.value,effort:effort.value,key:keyButton.hidden?undefined:sessionStorage.getItem(keyName)};
  try{
    const shrink=Promise.allSettled(instructionSize.getAnimations().map(animation=>animation.finished));
    const [sim]=await Promise.all([simulation,shrink]);
    if(local){
      turn.timeout_ms=900000;
      if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify(turn));
      else openLocal(turn,sim);
      return;
    }
    runBrowser??=await import('./browser-session.js?v=15')
      .then(({browserSession})=>browserSession({runtime,plant,onEvent:eventView}));
    await runBrowser(turn,sim.dispatch({op:'observe'}));
    finishTurn();
  }catch(err){message(local?'任务服务':'在线任务',err.message,'warning');finishTurn('任务受阻');}
};
input.oninput=()=>{
  const text=input.value.trim();
  commandMenu.replaceChildren();
  if(text.startsWith('/'))for(const [name,command] of Object.entries(commands)){
    if(!name.startsWith(text))continue;
    const option=node('button','');option.type='submit';option.value=name;
    option.append(node('strong',name),node('span',command.label));commandMenu.append(option);
  }
  enable();
};
composer.onkeydown=e=>{
  if(e.isComposing)return;
  if(e.key==='Escape' && commandMenu.firstElementChild){
    e.preventDefault();commandMenu.replaceChildren();input.focus();return;
  }
  if(e.target===input && e.key==='ArrowDown' && commandMenu.firstElementChild){
    e.preventDefault();commandMenu.firstElementChild.focus();return;
  }
  if(e.target===input && e.key==='Enter' && (e.ctrlKey||e.metaKey||(!e.shiftKey && input.value.trimStart().startsWith('/')))){
    e.preventDefault();
    if(!$('#send').disabled)composer.requestSubmit();
  }
};
const simulation=import('./offshore.js?v=25').then(()=>window.offshore);
async function plant(request){
  const sim=await simulation;
  if(request.op!=='observe')await sim.ready;
  const value=sim.dispatch(request);
  if(request.op==='image'){
    const frame=node('details','');frame.className='operation camera-frame';
    const image=new Image();image.loading='lazy';image.alt='本次视觉请求使用的船艏图像';image.src=value;
    frame.append(node('summary','查看船艏取帧'),image);push(frame,executionLog());
  }
  return value;
}
if(!local)model.value='deepseek-flash';
showModel();
status(!local&&!sessionStorage.getItem(keyName)?'请填写 DeepSeek API key':'');
try {
  const sim=await simulation;
  await sim.ready;
}catch(e){
  $('#page-loading')?.remove();
  failed=true;enable();status('风场加载失败');
  message('任务台',e.message,'warning');
}
