import {WASI, File, OpenFile, ConsoleStdout} from './wasi/index.js';
import {compileModel} from './compile.mjs';

const modules = new Map();
let headers, compiler;

function invoke(module, request, answers) {
  const lines = [request,...answers].map(item=>JSON.stringify(item)).join('\n')+'\n';
  let reply, questions = 0;
  const pending = {};
  const out = ConsoleStdout.lineBuffered(line=>{
    const item = JSON.parse(line);
    if ('value' in item) reply = item;
    else if (questions++ === answers.length) { reply = item; throw pending; }
  });
  const wasi = new WASI([], [], [new OpenFile(new File(new TextEncoder().encode(lines))), out,
    ConsoleStdout.lineBuffered(line=>{throw new Error(line);})]);
  try {
    const code = wasi.start(new WebAssembly.Instance(module,{wasi_snapshot_preview1:wasi.wasiImport}));
    if (code !== 0) throw new Error('模型退出，状态码 '+code);
  } catch (e) { if (e !== pending) throw e; }
  return reply;
}

async function handle(op, input) {
  if (op === 'headers') { headers = input; return; }
  if (op === 'compile') {
    compiler ??= Promise.all([import('./compiler/bundle.js'), fetch('./compiler/json.hpp').then(r=>r.text()),
      fetch('./compiler/guest.o').then(r=>r.arrayBuffer())]);
    const [{runClang}, json, driver] = await compiler;
    const bytes = await compileModel(runClang,input.source,{...headers,nlohmann:{'json.hpp':json}},new Uint8Array(driver));
    modules.set(input.path,await WebAssembly.compile(bytes));
    return;
  }
  if (!modules.has(input.path)) {
    const url = new URL('./models/'+encodeURIComponent(input.path)+'.wasm',import.meta.url);
    const response = await fetch(url);
    if (!response.ok) throw new Error('无法加载过程模型 '+input.path);
    modules.set(input.path,await WebAssembly.compile(await response.arrayBuffer()));
  }
  return invoke(modules.get(input.path),input.request,input.answers);
}

self.onmessage = async ({data:{op,input}})=>{
  if (op === 'release') { modules.delete(input); return; }
  try { self.postMessage({value:await handle(op,input) ?? null}); }
  catch (e) { self.postMessage({error:String(e.message || e)}); }
};
