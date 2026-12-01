const $=selector=>document.querySelector(selector);
const local=['localhost','127.0.0.1','[::1]'].includes(location.hostname) && !location.pathname.startsWith('/bpm-agent/');
const runtime=local?null:JSON.parse($('#browser-runtime').textContent);
const keyName='bpm.deepseek.key';
let socket,plant,sample,runBrowser,provider=local?'gpt':'deepseek',busy=false,ready=false;
const localHistory=[];
let finalQuantity,lastRecord,appendCycle;
const status=s=>{$('#status').textContent=s;};
const labels={'joints.encoder_deg':'关节编码器 / °','tip.body_m':'船体坐标末端 / m','tip.world_m':'世界坐标末端 / m',
  'hull.surge_yaw_rate':'纵向速度、偏航角速度','vessel.world_xy_m':'船位 / m','feature.pixel':'图像坐标 / px',
  'joints.command_deg':'关节指令 / °','propellers.rpm':'推进器 / rpm'};
const display=(port,v)=>(labels[port] ?? port)+'  '+(v===null?'无数据':JSON.stringify(v));
function readLabel(field){
  const actuators=sample?.actuatorChannels??{'joints.command_deg':'jointsDeg','propellers.rpm':'rpm'};
  return Object.hasOwn(actuators,field)||Object.hasOwn(actuators,field.replace(/\.(?:[xyzw]|\d+)$/,''))?'设定回读 ':'实测 ';
}
const node=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text});
const log=$('#messages');
let follow=true,scrollFrame;
log.onscroll=()=>{follow=log.scrollHeight-log.scrollTop-log.clientHeight<70;};
function push(item) {
  log.append(item);
  if(follow && !scrollFrame)scrollFrame=requestAnimationFrame(()=>{
    if(follow)log.scrollTop=log.scrollHeight;
    scrollFrame=0;
  });
}
function message(author,text,kind='') {
  const box=node('div','');box.className='message '+kind;
  box.append(node('b',author),document.createTextNode(text));push(box);
}
function details(title,data,parent,kind='',sourceUrl) {
  const box=node('details','');box.className='operation '+kind;
  box.append(node('summary',title));
  box.ontoggle=async()=>{
    if(!box.open)return;
    box.ontoggle=null;
    const pre=node('pre',typeof data==='function'?data():typeof data==='string'?data:JSON.stringify(data,null,2));box.append(pre);
    if(sourceUrl)try {
      const source=await fetch(sourceUrl);
      if(!source.ok)throw new Error('读取源码失败 '+source.status);
      pre.append('\n\n'+await source.text());
    }catch(e){pre.append('\n'+e.message);}
  };
  if(parent) parent.append(box);else push(box);
}
function reportRows(parent,rows,label,render,latest=false) {
  const size=50;
  if(rows.length<=(latest?1:size)){rows.forEach((row,i)=>render(parent,row,i));return;}
  const select=node('select',''),page=node('div','');
  select.setAttribute('aria-label','选择'+label+'范围');
  if(latest)select.add(new Option('最近一次达标',String(rows.length-1)));
  for(let i=0;i<rows.length;i+=size)
    select.add(new Option(label+' '+(i+1)+'–'+Math.min(i+size,rows.length)+' / '+rows.length,String(i)));
  select.onchange=()=>{
    const start=Number(select.value);
    page.replaceChildren();
    for(let i=start;i<Math.min(start+size,rows.length);++i)render(page,rows[i],i);
  };
  parent.append(select,page);select.onchange();
}
function showReadings(parent,observations,report,time) {
  const render=(section,field)=>{
    if(observations[field]!==undefined)section.append(node('p',readLabel(field)+display(field,observations[field])+(time==null?'':' · 达标时刻 '+Number(time.toFixed(3))+' s')));
  };
  if(report.matching_fields){
    const title=Array.isArray(report.where)?'指定字段':'符合 '+report.where.op+' '+JSON.stringify(report.where.value)+' 的字段';
    parent.append(node('b',title+' · '+report.matching_fields.length));
    reportRows(parent,report.matching_fields,'匹配字段',render);
    const full=node('details','');full.append(node('summary','全部实测读数'));parent.append(full);parent=full;
  }
  reportRows(parent,Object.keys(observations),'实测字段',render);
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
function cycleLog() {
  const records=[],box=node('details',''),title=node('summary',''),slider=node('input',''),label=node('output','');
  box.className='operation';slider.type='range';slider.min=slider.max=1;slider.setAttribute('aria-label','选择控制周期');
  box.append(title,slider,label);push(box);
  let pending=0,shown=0;
  function refresh(){if(box.open && !pending)pending=requestAnimationFrame(show);}
  async function show(){
    if(!box.open){pending=0;return;}
    const e=records[slider.valueAsNumber-1];
    label.textContent='记录 '+e.index+' · '+Number(e.time).toFixed(1)+' s';
    try {
      if(!e.nodes)Object.assign(e,await fetch('/api/records/'+e.index).then(r=>{if(!r.ok)throw new Error('读取记录失败 '+r.status);return r.json();}));
      if(records[slider.valueAsNumber-1]===e){
        const pre=box.querySelector('pre')??box.appendChild(node('pre',''));
        pre.textContent=JSON.stringify({目标:e.target,指令:e.command,观测:e.observations,逐节点误差:e.nodes},null,2);
      }
    }catch(error){label.textContent=error.message;}
    pending=0;
    if(records[slider.valueAsNumber-1]!==e)refresh();
  }
  slider.oninput=slider.onchange=box.ontoggle=refresh;
  return e=>{
    records.push(e);
    if(records.length===shown+1)requestAnimationFrame(()=>{
      const follow=!shown || slider.valueAsNumber===shown;
      shown=records.length;slider.max=shown;
      title.textContent='执行记录 · '+shown+' 个周期';
      if(follow){slider.value=shown;refresh();}
    });
  };
}
function readSelectionLabel(read,fallback) {
  if(read==='all')return '全部实测字段';
  const fields=read.first_available??read.estimate_missing??read;
  const prefix=read.first_available||fallback==='first_available'?'首个可用读数 · ':read.estimate_missing||fallback==='model'?'缺测时估算 · ':'';
  return prefix+[].concat(fields).map(f=>f.label??f).join(' / ');
}
function eventView(e) {
  if(e.type!=='cycle')appendCycle=null;
  if(e.type==='call'){details('工具 · '+e.name,e.arguments,null,'tool');status('正在调用 '+e.name);return;}
  if(e.type==='result'){
    if(e.value?.error)message(e.name,e.value.error,'warning');
    else if(e.name==='revise')showRevision(e.value);
    return;
  }
  if(e.type==='plan'){
    const p=e.plan;
    if(p.status==='ready'){
      finalQuantity??=p.subgoals.findLast(s=>s.target)?.target.quantity;
      details('任务计划 · '+p.subgoals.length+' 个子目标',
        ()=>p.subgoals.map((s,i)=>(s.id??i+1)+'. '+(s.read||s.predict?[s.read&&'读取 '+readSelectionLabel(s.read,s.fallback),s.predict&&'计算 '+(s.predict.fields??s.predict.ports).join(' / ')].filter(Boolean).join(' · '):
          display(s.target.quantity,s.target.value)+'　容差 '+[].concat(s.reached_when.tolerance).join(' / ')+'　连续 '+(s.reached_when.hold_cycles??1)+' 次')).join('\n'));
    }
  }else if(e.type==='observation'||e.type==='cycle'){
    lastRecord=e;
    if(e.type==='observation'){
      details('起始观测 '+e.index+' · '+Number(e.time).toFixed(1)+' s',e.observations);
    }else{
      (appendCycle??=cycleLog())(e);
    }
  }else if(e.type==='revision'){showRevision(e);}
  else if(e.type==='replan'){details('重新规划',e.reason);}
  else if(e.type==='reply') {
    const r=e.result,box=node('div','');box.className='result '+(['blocked','error'].includes(r.status)?'blocked':'');
    box.append(node('strong',({completed:'任务已完成',observed:'当前观测',recalled:'会话记录',answered:'Agent 答复',computed:'模型计算结果',blocked:'任务受阻',error:'执行出错'})[r.status] ?? r.status));
    function appendReport(parent,report){
      if(report.turn!=null)parent.append(node('b','第 '+report.turn+' 轮'));
      if(report.reason && (report===r || report.reason!==r.reason))parent.append(node('p',report.reason));
      if(report.source && report.model)details('模型源码 · '+report.model,report.source,parent);
      if(report.known)details('假设输入',report.known,parent);
      if(report.messages)details('原始对话',report.messages,parent);
      reportRows(parent,report.milestones??[],'达标记录',(section,m,index)=>{
        const quantity=m.target?.quantity??m.criterion?.port??Object.keys(m.observations??{})[0]??finalQuantity;
        const evidence=m.observations?m:report===r && index+1===report.milestones.length?lastRecord:null;
        if(report!==r || report.milestones.length>1)section.append(node('b','第 '+(m.stage??index+1)+' 次达标'));
        if(m.target)section.append(node('p','目标 '+display(quantity,m.target.value)));
        showReadings(section,m.observations??{[quantity]:evidence?.observations[quantity]},m,evidence?.time);
      },report===r);
      if(report.time!=null)parent.append(node('b',Number(report.time).toFixed(2)+' s'));
      if(report.condition && 'matched' in report){
        const c=report.condition,source=turn=>turn==null?'':'第 '+turn+' 轮 ';
        const bound=report.bound?source(c.value.turn)+display(report.bound.field,report.bound.value):JSON.stringify(c.value);
        parent.append(node('p',(report.calculations?'模型条件 ':'实测条件 ')+source(c.turn)+c.field+' '+c.op+' '+bound+(report.matched?' 成立':c.on_false==='stop'?' 未成立，已停止执行':' 未成立，跳过本步')));
      }
      if(report.target)parent.append(node('p','目标 '+display(report.target.quantity,report.target.value)+(report.tolerance==null?'':'　容差 '+JSON.stringify(report.tolerance))));
      if('actual' in report){
        const field=report.target?.quantity??report.condition?.field;
        if(field)parent.append(node('p',(report.condition?.source==='model'?'模型计算 ':readLabel(field))+display(field,report.actual)));
      }
      showReadings(parent,report.observations??{},report);
      reportRows(parent,Object.entries(report.calculations??{}),'模型字段',(section,[p,v])=>section.append(node('p','模型计算 '+(v.reason?p+'　'+v.reason:v.absent?p+'　无（'+v.absent+' = false）':display(p,v.value)))));
      if(report.detail)appendReport(parent,report.detail);
      reportRows(parent,report.reports??[],'报告',appendReport);
    }
    appendReport(box,r);
    if(r.metrics)$('#usage').textContent=r.metrics.api_calls+' 次 API · '+(r.metrics.input_tokens+r.metrics.output_tokens)+' tokens · '+(r.metrics.wall_ms/1000).toFixed(1)+' s';
    details('查看判据和执行依据',r,box);push(box);
  }
}
function enable() {
  $('#send').disabled=busy || !ready || (provider==='deepseek' && !sessionStorage.getItem(keyName));
}
function showProvider() {
  const deepseek=$('#provider').value==='deepseek';
  $('#gpt-settings').hidden=deepseek;
  $('#deepseek-settings').hidden=!deepseek;
}
$('#provider').onchange=showProvider;
$('#settings').onclick=()=>{
  $('#provider').value=provider;
  showProvider();
  $('#connection').showModal();
};
document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>b.closest('dialog').close());
$('#connect').onclick=()=>{
  const selected=$('#provider').value;
  if(selected==='deepseek'){
    const input=$('#access'), key=input.value.trim();
    if(key)sessionStorage.setItem(keyName,key);
    if(!sessionStorage.getItem(keyName)){input.reportValidity();return;}
    input.value='';
  }
  provider=selected;
  $('#connection').close();enable();
  if(ready)status('就绪');
};
$('#catalog-open').onclick=async()=>{
  const box=$('#entries'),loading=node('p','正在读取模型目录…');
  box.replaceChildren(loading);$('#catalog').showModal();
  try {
    const models=local?await fetch('/api/models?summary=1').then(r=>r.json()):runtime.catalog;
    if(!loading.isConnected)return;
    loading.remove();
    for(const [name,v] of Object.entries(models??{}))details(name+' · '+v.output.join(' / '),
      v.description+'\n'+v.input.join(', ')+' → '+v.output.join(', ')+(v.source?'\n\n'+v.source:''),box,'',local && !v.source?'/api/models?name='+encodeURIComponent(name):null);
  }catch(e){loading.textContent=e.message;}
};
function openLocal(turn) {
  const session=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/session');
  function finish(state,keep){
    if(!keep){
      session.onclose=null;
      session.close();
      if(socket===session)socket=null;
    }
    busy=false;status(state);enable();
  }
  session.onopen=async()=>{
    sample=await plant({op:'observe'});
    session.send(JSON.stringify({sample,history:localHistory,compact_cycles:true,live_clock:true}));
  };
  session.onmessage=async({data})=>{
    const e=JSON.parse(data);
    if(e.type==='plant'){
      try{
        const value=await plant(e.request);
        if(e.request.op==='step')sample=value;
        session.send(JSON.stringify({value}));
      }catch(err){session.send(JSON.stringify({error:err.message}));}
    }else if(e.type==='ready'){
      if(e.live_clock)socket=session;
      session.send(JSON.stringify(turn));
    }else if(e.type==='history')localHistory.push(...e.messages);
    else if(e.type==='error'){message('任务服务',e.message,'warning');finish('执行受阻');}
    else{eventView(e);if(e.type==='reply')finish('就绪',socket===session);}
  };
  session.onclose=()=>finish('服务已断开');
}
$('#composer').onsubmit=async e=>{
  e.preventDefault();const instruction=$('#instruction').value.trim();if(!instruction || $('#send').disabled)return;
  busy=true;enable();status('正在规划');message('你',instruction,'user');$('#instruction').value='';
  finalQuantity=undefined;
  const key=provider==='deepseek'?sessionStorage.getItem(keyName):undefined;
  if(local){
    const turn={instruction,effort:$('#effort').value,provider,key};
    if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify(turn));
    else openLocal(turn);
    return;
  }
  try{
    runBrowser??=await import('./browser-session.js?v=12')
      .then(({browserSession})=>browserSession({runtime,plant:async request=>{
        const value=await plant(request);
        if(request.op==='observe'||request.op==='step')sample=value;
        return value;
      },onEvent:eventView}));
    sample=await plant({op:'observe'});
    await runBrowser(instruction,sample,key);
    status('就绪');
  }catch(err){message('在线任务',err.message,'warning');status('任务受阻');}
  finally{busy=false;enable();}
};
$('#instruction').onkeydown=e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter')$('#composer').requestSubmit();};
try {
  $('#gpt-option').hidden=!local;
  $('#provider-field').hidden=!local;
  await import('./offshore.js?v=11');
  await window.offshore.ready;
  plant=window.offshore.dispatch;
  ready=true;status(!local&&!sessionStorage.getItem(keyName)?'请填写 DeepSeek 密钥':'就绪');enable();
}catch(e){message('任务台',e.message,'warning');status('加载失败');}
