export function environment() {
  let session;
  return async function dispatch(request) {
    if(request.op==='close'){
      await session?.close?.();
      session=null;
      return;
    }
    if(request.op!=='reset'){
      if(!session)throw new Error('Reset the environment before use');
      return session.request(request);
    }
    const scenario=request.scenario??{};
    if(scenario.mode!==undefined && scenario.mode!=='offshore')
      throw new Error('此场景已移除，当前仅支持 offshore 海上风场。');
    await session?.close?.();
    session=null;
    if(request.bowSensor==='control'){
      const [{createOffshorePlant},{offshoreSession}]=await Promise.all([import('./offshore-plant.js'),import('./offshore-sample.js')]);
      const config={seed:4100,...scenario,startPositionM:scenario.startPositionM??[0,-(scenario.rangeM??220)]};
      session={request:offshoreSession(createOffshorePlant(config),false)};
    }else{
      const {offshoreBrowser}=await import('../host/offshore.mjs');
      session=offshoreBrowser(scenario);
    }
    return session.request({op:'observe'});
  };
}
