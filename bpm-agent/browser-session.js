export async function browserSession({runtime, plant, onEvent}) {
  const worker = new Worker(new URL('./runtime/models.mjs',import.meta.url),{type:'module'});
  function workerCall(op,input) {
    return new Promise((resolve,reject)=>{
      worker.onmessage = ({data})=>data.error ? reject(new Error(data.error)) : resolve(data.value);
      worker.onerror = event=>reject(new Error(event.message));
      worker.postMessage({op,input});
    });
  }
  let key;
  const options = {
    onEvent,
    releaseModel:path=>worker.postMessage({op:'release',input:path}),
    async bridge(op,input) {
      if (op === 'sources') return runtime.models;
      if (op === 'plant') return plant(input);
      if (op !== 'response') return workerCall(op,input);
      const response = await fetch('https://api.deepseek.com/responses',{
        method:'POST',credentials:'omit',redirect:'error',
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(input),
      });
      if (response.status === 401) throw new Error('DeepSeek 密钥无效，请点「DeepSeek 密钥」重新填写。');
      if (response.status === 402) throw new Error('此密钥所属的 DeepSeek 账户余额不足。');
      const data = await response.json();
      if (!response.ok) throw new Error('DeepSeek HTTP '+response.status+'：'+data.error.message);
      return data;
    },
  };
  const agent = import('./runtime/agent.mjs').then(({default:createAgent})=>createAgent(options));
  const [module] = await Promise.all([agent,workerCall('headers',runtime.headers)]);
  return async (instruction,sample,apiKey)=>{
    key = apiKey;
    try {
      await module.ccall('browser_turn',null,['string','string'],[instruction,JSON.stringify(sample)],{async:true});
    } finally { key = undefined; }
  };
}
