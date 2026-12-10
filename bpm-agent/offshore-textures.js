export const surfaceTextureGroups=[
  ['Diffuse','nor_gl','Rough'],
  ['tp-paint','tp-roughness','barnacles','wind-slope-moments','landing-occlusion'],
  ['vessel-finish','pile-encrustation','galvanized-zinc','platform-topcoat','door-contact'],
];

export async function readTexturePack(link){
  async function read(cache){
    const response=await fetch(link.href,{cache});
    if(!response.ok)throw new Error(link.href+' HTTP '+response.status);
    return response.arrayBuffer();
  }
  const bytes=await read('default').catch(error=>{
    if(!(error instanceof TypeError))throw error;
    return read('reload');
  });
  let offset=0;
  return link.dataset.textureSizes.split(' ').map(size=>{
    const end=offset+Number(size),buffer=bytes.slice(offset,end);
    offset=end;
    return buffer;
  });
}

export async function loadSurfaceTextures(ktx){
  const packs=Array.from(document.querySelectorAll('link[data-texture-sizes]:not([data-marine])'));
  if(packs.length)return (await Promise.all(packs.map(async link=>{
    const buffers=await readTexturePack(link);
    return Promise.all(buffers.map(buffer=>new Promise((resolve,reject)=>ktx.parse(buffer,resolve,reject))));
  }))).flat();
  return Promise.all(surfaceTextureGroups.flat().map(name=>ktx.loadAsync('./assets/offshore/'+name+'.ktx2')));
}
