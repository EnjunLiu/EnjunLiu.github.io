export async function browserSession({runtime, plant, onEvent}) {
  const worker = new Worker(new URL('./runtime/models.mjs',import.meta.url),{type:'module'});
  function workerCall(op,input) {
    return new Promise((resolve,reject)=>{
      worker.onmessage = ({data})=>data.error ? reject(new Error(data.error)) : resolve(data.value);
      worker.onerror = event=>reject(new Error(event.message));
      worker.postMessage({op,input});
    });
  }
  let turn;
  const options = {
    onEvent,
    releaseModel:path=>worker.postMessage({op:'release',input:path}),
    async bridge(op,input,timeout=300000) {
      if (op === 'sources') return runtime.models;
      if (op === 'plant') return plant(input);
      if (op !== 'response') return workerCall(op,input);
      const deepseek=turn.model==='deepseek-flash',provider=deepseek?'DeepSeek':'OpenAI';
      const response = await fetch(deepseek?'https://api.deepseek.com/responses':'https://api.openai.com/v1/responses',{
        method:'POST',credentials:'omit',redirect:'error',
        headers:{Authorization:'Bearer '+turn.key,'Content-Type':'application/json'},body:JSON.stringify(input),
        signal:AbortSignal.timeout(timeout),
      });
      if (response.status === 401) throw new Error(provider+' API key 无效，请点「key」重新填写。');
      if (response.status === 402) throw new Error(provider+' 账户余额不足。');
      const data = await response.json();
      if (!response.ok) throw new Error(provider+' HTTP '+response.status+'：'+data.error.message);
      return data;
    },
  };
  const agent = import('./runtime/agent.mjs').then(({default:createAgent})=>createAgent(options));
  const [module] = await Promise.all([agent,workerCall('headers',runtime.headers)]);
  return async (selection,sample)=>{
    turn = selection;
    try {
      await module.ccall('browser_turn',null,['string','string','string','string'],[turn.instruction,JSON.stringify(sample),turn.model,turn.effort],{async:true});
    } finally { turn = undefined; }
  };
}
