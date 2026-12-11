import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loopback, assertDemo } from './lint-state.mjs';
const origin=loopback(process.argv[2]||'http://127.0.0.1:19325');
await assertDemo(origin);
const server = spawn(process.execPath,[fileURLToPath(new URL('./mcp.mjs',import.meta.url))], {
   stdio:['pipe','pipe','inherit'],env:{...process.env,DOPUSTIM_AUDIT_ORIGIN:origin},windowsHide:true
});
const waiters=new Map();let sequence=0;
const reader=createInterface({input:server.stdout});
const notify=(method,params)=>server.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params})+'\n');
reader.on('line',line=>{try {const msg=JSON.parse(line), settled=waiters.get(msg.id);
 if(!settled)return;waiters.delete(msg.id);clearTimeout(settled.timer);
 if(msg.error)settled.reject(Error(JSON.stringify(msg.error))); else settled.resolve(msg.result);
} catch(e) {console.error('Protocol error: '+e.message);}});
server.on('exit',code=>{for(const pending of waiters.values()){clearTimeout(pending.timer);pending.reject(Error('MCP exited ('+code+')'));}waiters.clear();});
function rpc(method,params={}){const id=++sequence;return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{waiters.delete(id);reject(Error('MCP timeout: '+method));},60000);
  waiters.set(id,{resolve,reject,timer});server.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
});}
async function call(name,args){const response=await rpc('tools/call',{name,arguments:args});if(response.isError)throw Error(JSON.stringify(response.content));return response;}
try{
 const init=await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'dopustim-ui-smoke',version:'1.0.0'}});
 notify('notifications/initialized',{});
 const {tools}=await rpc('tools/list');
 for(const name of ['browser_navigate','browser_snapshot','browser_resize','browser_close'])assert.ok(tools.some(t=>t.name===name),name);
 await call('browser_navigate',{url:origin+'/postcard'});
 await call('browser_resize',{width:375,height:812});
 const snapshot=JSON.stringify((await call('browser_snapshot',{})).content);
 assert.match(snapshot,/открытк/iu,'MCP did not render the demo postcard page');
 await call('browser_close',{});
 console.log('PASS '+init.serverInfo.name+' '+init.serverInfo.version+'; '+tools.length+' tools; navigation + 375px resize + Russian postcard snapshot + close via stdio.');
}finally{server.stdin.end();reader.close();const forced=setTimeout(()=>server.kill(),3000);forced.unref();}

