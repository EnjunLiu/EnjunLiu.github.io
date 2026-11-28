const repository='EnjunLiu/personal-website';
const api='https://api.github.com/repos/'+repository;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

export async function eligibility() {
  const [list, trace]=await Promise.all([fetch('./regions.json').then(r=>r.json()),
    fetch('https://www.cloudflare.com/cdn-cgi/trace?bpm='+Date.now(),{cache:'no-store'}).then(r=>{
      if(!r.ok)throw new Error('无法核实本机所在地区。');
      return r.text();
    })]);
  const country=trace.match(/^loc=([A-Z]{2})$/m)?.[1];
  if(!country || !list.countries.includes(country) || list.territorial_exceptions.includes(country))
    throw new Error('当前网络地区未获在线调用确认，可查看真实实验回放。');
  return country;
}

export async function runRemote({token,instruction,seed,previous,region,onStatus}) {
  const request=async(path,init={})=>fetch(api+path,{...init,cache:'no-store',headers:{
    Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2022-11-28',
    ...(init.body?{'Content-Type':'application/json'}:{}),...init.headers}});
  const id=crypto.randomUUID();
  const inputs={mode:'live',task_id:id,instruction,seed:String(seed),previous:previous || '',country:region,attested_country:region};
  const sent=await request('/actions/workflows/bpm-live.yml/dispatches',{method:'POST',body:JSON.stringify({ref:'main',inputs})});
  if(!sent.ok)throw new Error('GitHub 未接受任务（HTTP '+sent.status+'）。请检查仓库和令牌权限。');
  onStatus('任务已提交，等待后台');
  const deadline=Date.now()+15*60*1000;
  while(Date.now()<deadline) {
    const result=await request('/contents/runs/'+id+'.json?ref=codex%2Fbpm-results',{headers:{Accept:'application/vnd.github.raw+json'}});
    if(result.ok) {
      return {...await result.json(),id};
    }
    if(result.status!==404)throw new Error('读取任务结果失败（HTTP '+result.status+'）。');
    const runs=await request('/actions/workflows/bpm-live.yml/runs?event=workflow_dispatch&per_page=20');
    if(!runs.ok)throw new Error('读取后台状态失败（HTTP '+runs.status+'）。');
    const job=(await runs.json()).workflow_runs.find(x=>x.display_title==='BPM '+id);
    if(job?.status==='completed' && job.conclusion!=='success')throw new Error('云端任务结束：'+job.conclusion+'。详情：'+job.html_url);
    if(job?.status==='in_progress')onStatus('后台正在执行任务');
    await delay(5000);
  }
  throw new Error('等待后台结果超时。任务编号 '+id);
}
