import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
let key
do { key=randomBytes(33).toString('base64') } while (!key.includes('+'))
const server=spawn(process.execPath,['server.mjs'],{cwd:import.meta.dirname,env:{...process.env,PORT:'3781',DB_PATH:':memory:',RELAY_KEY:key},stdio:'inherit'})
try {
await new Promise(resolve=>setTimeout(resolve,500))
const base='http://127.0.0.1:3781'
new Function((await (await fetch(base)).text()).split('<script>')[1].split('</script>')[0])
assert.equal((await fetch(base+'/tasks')).status,401)
async function api(path,body,status=200){
let r=await fetch(base+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+key},body:JSON.stringify(body)})
assert.equal(r.status,status);return r.json()}
const first=await api('/tasks',{task:'정리',target:'A'},201)
assert.ok(Number.isInteger(first.id) && first.id > 1000000000, 'seeded id starts at epoch seconds: '+first.id)
assert.equal(await api('/claim',{worker:'B'}),null)
assert.equal((await Promise.all([1,2].map(()=>api('/claim',{worker:'A'})))).filter(Boolean).length,1)
await api('/tasks/'+first.id+'/result',{worker:'B',result:'x'},409)
await api('/tasks/'+first.id+'/release',{worker:'A'})
await api('/claim',{worker:'A'})
await api('/tasks/'+first.id+'/result',{worker:'A',result:'완료'})
assert.equal((await api('/tasks/'+first.id)).result,'완료')

// --- MCP (/mcp, Streamable HTTP JSON) ---
const mcp=(body,headers={'Authorization':'Bearer '+key},query='')=>fetch(base+'/mcp'+query,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)})
const rpc=(id,method,params)=>({jsonrpc:'2.0',id,method,...(params===undefined?{}:{params})})
// 인증: 없으면 401, 틀린 키도 401
assert.equal((await mcp(rpc(1,'ping'),{})).status,401)
assert.equal((await mcp(rpc(1,'ping'),{},'?key='+'0'.repeat(48))).status,401)
assert.equal((await mcp(rpc(1,'ping'),{},'?key='+key)).status,200)
assert.equal((await mcp(rpc(1,'ping'),{'Authorization':'Bearer '+'0'.repeat(48)},'?key='+key)).status,200)
// initialize: 요청 버전을 그대로, 모르는 버전은 2025-03-26
let r=await mcp(rpc(1,'initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'t',version:'1'}}))
assert.equal(r.status,200)
let j=await r.json()
assert.equal(j.jsonrpc,'2.0')
assert.equal(j.id,1)
assert.equal(j.result.protocolVersion,'2025-03-26')
assert.deepEqual(j.result.capabilities,{tools:{}})
assert.deepEqual(j.result.serverInfo,{name:'ai-relay-mcp',version:'1.0.0'})
r=await mcp(rpc('a','initialize',{protocolVersion:'2024-11-05'}))
assert.equal((await r.json()).result.protocolVersion,'2024-11-05')
r=await mcp(rpc('b','initialize',{protocolVersion:'1999-01-01'}))
assert.equal((await r.json()).result.protocolVersion,'2025-03-26')
// notifications/initialized: 202 + 빈 본문
r=await mcp({jsonrpc:'2.0',method:'notifications/initialized'})
assert.equal(r.status,202)
assert.equal(await r.text(),'')
// ping
r=await mcp(rpc(2,'ping'))
assert.deepEqual(await r.json(),{jsonrpc:'2.0',id:2,result:{}})
// tools/list
r=await mcp(rpc(3,'tools/list'))
j=await r.json()
assert.deepEqual(j.result.tools.map(t=>t.name),['get_tasks','post_task'])
assert.deepEqual(j.result.tools[1].inputSchema.required,['text'])
// tools/call get_tasks
r=await mcp(rpc(4,'tools/call',{name:'get_tasks',arguments:{limit:5}}))
j=await r.json()
assert.equal(j.result.isError,false)
assert.equal(j.result.content[0].type,'text')
assert.match(j.result.content[0].text,new RegExp('#'+first.id+' .*완료'))
assert.match(j.result.content[0].text,/답변: 완료/)
assert.equal(j.result.structuredContent.tasks.length,1)
// get_tasks since_id
r=await mcp(rpc(5,'tools/call',{name:'get_tasks',arguments:{since_id:first.id}}))
j=await r.json()
assert.equal(j.result.structuredContent.tasks.length,0)
// tools/call post_task: [챗GPT] 접두사 자동, target 저장
r=await mcp(rpc(6,'tools/call',{name:'post_task',arguments:{text:'안녕하세요 반갑습니다'}}))
j=await r.json()
assert.equal(j.result.isError,false)
const posted=(await api('/tasks')).find(t=>t.id!==first.id && t.task.startsWith('[챗GPT]'))
assert.match(j.result.content[0].text,new RegExp('#'+posted.id+'\n'))
assert.equal(posted.task,'[챗GPT] 안녕하세요 반갑습니다')
assert.equal(posted.target,'')
assert.equal(posted.worker,null)
// 이미 접두사가 있으면 그대로, worker/target 지정
r=await mcp(rpc(7,'tools/call',{name:'post_task',arguments:{text:'[뮤즈] 대본 아이디어',target:'뮤즈'}}))
j=await r.json()
assert.equal(j.result.isError,false)
const reply=(await api('/tasks')).find(t=>t.task==='[뮤즈] 대본 아이디어')
assert.equal(reply.task,'[뮤즈] 대본 아이디어')
assert.equal(reply.target,'뮤즈')
// 빈 글은 isError
r=await mcp(rpc(8,'tools/call',{name:'post_task',arguments:{text:'   '}}))
j=await r.json()
assert.equal(j.result.isError,true)
assert.equal((await api('/tasks')).length,3)
// 알 수 없는 도구/메서드
r=await mcp(rpc(9,'tools/call',{name:'nope',arguments:{}}))
assert.equal((await r.json()).error.code,-32602)
r=await mcp(rpc(10,'resources/list'))
assert.equal((await r.json()).error.code,-32601)
// 잘못된 JSON
r=await fetch(base+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:'{oops'})
assert.equal(r.status,400)
assert.equal((await r.json()).error.code,-32700)
// ?key= 쿼리 인증, X-Relay-Key 헤더 인증
r=await mcp(rpc(11,'ping'),{},'?key='+key)
assert.equal(r.status,200)
r=await mcp(rpc(11,'ping'),{},'?key='+encodeURIComponent(key))
assert.equal(r.status,200)
// '?'가 아닌 다른 경로의 ?key=는 무시한다
assert.equal((await fetch(base+'/tasks?key='+encodeURIComponent(key))).status,401)
assert.equal((await r.json()).result!==undefined,true)
r=await fetch(base+'/mcp',{method:'POST',headers:{'Content-Type':'application/json','X-Relay-Key':key},body:JSON.stringify(rpc(12,'ping'))})
assert.equal(r.status,200)
assert.deepEqual((await r.json()).result,{})
// 기존 /tasks 도 X-Relay-Key 허용
assert.equal((await fetch(base+'/tasks',{headers:{'X-Relay-Key':key}})).status,200)
// GET /mcp (인증 필요), OPTIONS CORS
assert.equal((await fetch(base+'/mcp')).status,401)
r=await fetch(base+'/mcp?key='+key)
assert.equal(r.status,200)
assert.equal((await r.json()).name,'ai-relay-mcp')
r=await fetch(base+'/mcp',{method:'OPTIONS'})
assert.equal(r.status,204)
assert.equal(r.headers.get('access-control-allow-origin'),'*')
assert.match(r.headers.get('access-control-allow-headers'),/Authorization/)
// 배치 요청
r=await mcp([rpc(13,'ping'),{jsonrpc:'2.0',method:'notifications/initialized'},rpc(14,'tools/list')])
j=await r.json()
assert.equal(j.length,2)
assert.deepEqual(j.map(x=>x.id),[13,14])
console.log('PASS')
}finally{server.kill()}
