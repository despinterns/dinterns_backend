import {execFile,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {SaxesParser} from 'saxes';
import {config} from './config.js';
import {ensure,HttpError} from './http.js';
import type {LabToolchain} from './lab-curriculum.js';

const core='dinterns-lab-core:1';
const hardware='dinterns-lab-hardware:1';
const tools={
  c:{image:core,file:'main.c',command:'gcc -std=c17 -Wall -Wextra main.c -o main && ./main'},
  cpp:{image:core,file:'main.cpp',command:'g++ -std=c++17 -Wall -Wextra main.cpp -o main && ./main'},
  python:{image:core,file:'main.py',command:'python3 -B main.py'},
  java:{image:core,file:'Main.java',command:'javac -J-Xmx192m Main.java && java -Xmx192m Main'},
  kotlin:{image:core,file:'Main.kt',command:'kotlinc -J-Xmx256m Main.kt -d classes && kotlin -J-Xmx192m -classpath classes MainKt'},
  terraform:{image:core,file:'main.tf',command:'terraform init -input=false -no-color && terraform validate -no-color && terraform plan -input=false -no-color -out=planfile'},
  spice:{image:hardware,file:'circuit.cir',command:'ngspice -b circuit.cir'},
  kicad:{image:hardware,file:'board.kicad_pcb',command:'kicad-cli pcb drc --exit-code-violations --output drc.txt board.kicad_pcb; result=$?; if test -f drc.txt; then cat drc.txt; fi; exit "$result"'},
} satisfies Record<Exclude<LabToolchain,'design'>,{image:string;file:string;command:string}>;

let running=0;
export type RunResult={exitCode:number;stdout:string;stderr:string;timedOut:boolean};
const cleanup=(name:string)=>new Promise<void>(resolve=>{
  execFile('docker',['container','rm','--force',name],{timeout:3000,windowsHide:true},()=>resolve());
});

export async function runLabProgram(toolchain:LabToolchain,source:string,stdin:string):Promise<RunResult>{
  ensure(source.trim(),400,'Enter a project file before running it');
  if(toolchain==='design'){
    try{
      let root=false;
      const parser=new SaxesParser({xmlns:true});
      parser.on('doctype',()=>{throw new Error('Use a static SVG without a document type declaration.');});
      parser.on('opentag',tag=>{
        if(!root){
          if(tag.local!=='svg'||tag.uri!=='http://www.w3.org/2000/svg')throw new Error('Use an SVG root with the SVG namespace.');
          root=true;
        }
        if(tag.local==='script'||tag.local==='foreignObject'||Object.values(tag.attributes).some(item=>/^on/i.test(item.local))){
          throw new Error('Use static SVG shapes and text in the wireframe.');
        }
      });
      parser.write(source).close();
      return {exitCode:0,stdout:'SVG syntax is valid.',stderr:'',timedOut:false};
    }catch(error){return {exitCode:1,stdout:'',stderr:error instanceof Error?error.message:'Invalid SVG.',timedOut:false};}
  }
  ensure(config.LAB_RUNNER_ENABLED,503,'The isolated compiler runner is not configured. Download your file to use your local tool.');
  ensure(running<2,429,'The compiler is busy. Try again in a moment');
  const tool=tools[toolchain],name='dinterns-lab-'+randomUUID();
  const script='printf %s "$1" | base64 -d > "$2" || exit 124; shift 2; '+tool.command;
  const args=['run','--rm','--init','--interactive','--name',name,'--pull','never',
    '--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges',
    '--pids-limit','96','--memory','512m','--memory-swap','512m','--cpus','1','--log-driver','none',
    '--user','10001:10001','--ulimit','fsize=33554432:33554432',
    '--tmpfs','/workspace:rw,exec,nosuid,size=48m,mode=1777','--tmpfs','/tmp:rw,noexec,nosuid,size=48m,mode=1777',
    '--workdir','/workspace','--env','HOME=/workspace','--env','TF_IN_AUTOMATION=1','--env','CHECKPOINT_DISABLE=1',
    '--entrypoint','/bin/sh',tool.image,'-c',script,'lab',Buffer.from(source).toString('base64'),tool.file];
  running++;
  try{
    return await new Promise<RunResult>((resolve,reject)=>{
      const child=spawn('docker',args,{windowsHide:true,stdio:'pipe'});
      let stdout='',stderr='',timedOut=false,overflow=false;
      const timer=setTimeout(()=>{timedOut=true;child.kill();},25_000);
      const collect=(channel:'out'|'err',chunk:string)=>{
        if(channel==='out')stdout=(stdout+chunk).slice(0,12000);
        else stderr=(stderr+chunk).slice(0,12000);
        if(stdout.length+stderr.length>=12000){overflow=true;child.kill();}
      };
      child.stdout.setEncoding('utf8').on('data',chunk=>collect('out',chunk));
      child.stderr.setEncoding('utf8').on('data',chunk=>collect('err',chunk));
      child.stdin.on('error',()=>{});
      child.stdin.end(stdin);
      child.on('error',()=>{clearTimeout(timer);reject(new HttpError(503,'The isolated compiler runner is unavailable'));});
      child.on('close',async(code)=>{
        clearTimeout(timer);
        if(timedOut||overflow)await cleanup(name);
        if(code===125){reject(new HttpError(503,'The compiler container is unavailable. Check that its runner image is installed.'));return;}
        resolve({exitCode:code??1,stdout,stderr:overflow?'Program output exceeded the limit.':stderr,timedOut});
      });
    });
  }finally{running--;}
}
