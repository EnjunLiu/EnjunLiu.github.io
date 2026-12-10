import {ZSTDDecoder} from './vendor/three/addons/libs/zstddec.module.js';

const decoder=new ZSTDDecoder();

export async function readSeekableZstd(url){
  const response=await fetch(url);
  if(!response.ok)throw new Error(url+' HTTP '+response.status);
  const bytes=new Uint8Array(await response.arrayBuffer()),view=new DataView(bytes.buffer);
  const frames=view.getUint32(bytes.length-9,true),table=bytes.length-9-8*frames;
  let size=0;
  for(let i=0;i<frames;i++)size+=view.getUint32(table+8*i+4,true);
  const output=new Uint8Array(size);
  await decoder.init();
  let src=0,dst=0;
  for(let i=0;i<frames;i++){
    const compressed=view.getUint32(table+8*i,true),decoded=view.getUint32(table+8*i+4,true);
    output.set(decoder.decode(bytes.subarray(src,src+compressed),decoded),dst);
    src+=compressed;dst+=decoded;
  }
  return output.buffer;
}
