export const flags = ['clang++', '-std=c++20', '-O2', '-DNDEBUG', '-fno-exceptions', '-DJSON_NOEXCEPTION', '-I.'];

export async function compileModel(runClang, source, headers, driver) {
  let diagnostic = '';
  const result = await runClang([...flags, 'model.cpp', 'guest.o', '-Wl,--strip-all',
    '-Wl,--max-memory=67108864', '-o', 'model.wasm'],
    {...headers, 'model.cpp':source, 'guest.o':driver}, {
      stderr:bytes=>{ if (bytes) diagnostic += new TextDecoder().decode(bytes); },
    }).catch(error=>{throw new Error(diagnostic.slice(-1600) || error.message);});
  return result['model.wasm'];
}
