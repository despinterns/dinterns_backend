import {createHash} from 'node:crypto';
import type {Request,Response} from 'express';
import {config} from './config.js';

const workerSource=String.raw`
const runtimeRoot = 'https://python-runtime.invalid/';
const publish = self.postMessage.bind(self);

self.addEventListener('message', async ({data}) => {
  const {assets,source,stdin} = data;
  let python;
  try {
    const modules = [];
    for (const file of [assets.glue,assets.loader]) {
      const url = URL.createObjectURL(new Blob([file],{type:'text/javascript'}));
      try { modules.push(await import(url)); } finally { URL.revokeObjectURL(url); }
    }
    self.fetch = async input => {
      const url = typeof input === 'string' ? input : input.url ?? input.href;
      if (url === runtimeRoot + 'pyodide.asm.wasm') {
        return new Response(assets.wasm,{headers:{'Content-Type':'application/wasm'}});
      }
      if (url === runtimeRoot + 'python_stdlib.zip') return new Response(assets.stdlib);
      throw new Error('Network access is unavailable in the Python lab.');
    };
    python = await modules[1].loadPyodide({
      indexURL:runtimeRoot,lockFileContents:assets.lock,stdout:()=>{},stderr:()=>{},
    });
    Object.defineProperty(self,'Worker',{value:undefined});
    Object.defineProperty(self,'SharedWorker',{value:undefined});
  } catch (error) {
    console.error('Python runtime initialization failed.',error);
    publish({type:'unavailable'});
    return;
  }

  const input = new TextEncoder().encode(stdin);
  let offset = 0, remaining = 12000, truncated = false;
  const streams = {
    stdout:{decoder:new TextDecoder(),text:''},
    stderr:{decoder:new TextDecoder(),text:''},
  };
  function write(stream, bytes) {
    const length = Math.min(remaining,bytes.length);
    stream.text += stream.decoder.decode(bytes.subarray(0,length),{stream:true});
    remaining -= length;
    truncated ||= length < bytes.length;
    return bytes.length;
  }
  python.setStdin({read(buffer){
    const length = Math.min(input.length-offset,buffer.length);
    buffer.set(input.subarray(offset,offset+length));
    offset += length;
    return length;
  }});
  python.setStdout({write:bytes=>write(streams.stdout,bytes)});
  python.setStderr({write:bytes=>write(streams.stderr,bytes)});
  python.FS.writeFile('/home/pyodide/main.py',source);
  publish({type:'running'});
  let exitCode = 0;
  try {
    python.runPython("import runpy\ntry:\n    _ = runpy.run_path('/home/pyodide/main.py', run_name='__main__')\nexcept SystemExit as error:\n    if error.code not in (0, None):\n        raise");
  } catch (error) {
    exitCode = 1;
    write(streams.stderr,new TextEncoder().encode(String(error)));
  }
  publish({type:'result',result:{
    exitCode,timedOut:false,
    stdout:streams.stdout.text + streams.stdout.decoder.decode(),
    stderr:streams.stderr.text + streams.stderr.decoder.decode() + (truncated ? '\nOutput truncated.' : ''),
  }});
},{once:true});
`;

export function pythonLabFrame(_req:Request,res:Response){
  const origins=[...new Set([config.FRONTEND_URL,config.PUBLIC_SITE_URL])];
  const script=String.raw`
  function connect(event){
    if (event.source !== parent || !${JSON.stringify(origins)}.includes(event.origin) ||
        event.data?.type !== 'dinterns-python' || event.ports.length !== 1) return;
    removeEventListener('message',connect);
    const port=event.ports[0];
    const job=event.data.job;
    const url=URL.createObjectURL(new Blob([${JSON.stringify(workerSource)}],{type:'text/javascript'}));
    let worker,timer;
    function finish(message){
      clearTimeout(timer);
      worker?.terminate();
      URL.revokeObjectURL(url);
      port.postMessage(message);
      port.close();
    }
    try {
      worker=new Worker(url);
      worker.onerror=error=>{
        console.error('Python worker stopped.',error.message);
        finish({type:'unavailable'});
      };
      worker.onmessage=({data})=>{
        if(data?.type==='running'){
          clearTimeout(timer);
          timer=setTimeout(()=>finish({type:'result',result:{exitCode:1,stdout:'',stderr:'Execution timed out.',timedOut:true}}),5000);
        } else if(data?.type==='result'||data?.type==='unavailable')finish(data);
      };
      timer=setTimeout(()=>finish({type:'unavailable'}),15000);
      const assets=job.assets;
      worker.postMessage(job,[assets.loader,assets.glue,assets.wasm,assets.stdlib]);
    } catch (_) { finish({type:'unavailable'}); }
  }
  addEventListener('message',connect);
  `;
  const hash=createHash('sha256').update(script).digest('base64');
  res.removeHeader('X-Frame-Options');
  res.set({
    'Content-Security-Policy':"sandbox allow-scripts; default-src 'none'; script-src 'sha256-"+hash+"' 'wasm-unsafe-eval' blob:; worker-src blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors "+origins.join(' '),
    'Cross-Origin-Resource-Policy':'cross-origin','Cache-Control':'no-store','Referrer-Policy':'no-referrer',
  });
  res.type('html').send('<!doctype html><meta charset="utf-8"><title>Python sandbox</title><script>'+script+'</script>');
}
