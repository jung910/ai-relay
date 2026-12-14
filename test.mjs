import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
const key=randomBytes(24).toString('hex')
const server=spawn(process.execPath,['server.mjs'],{cwd:import.meta.dirname,env:{...process.env,PORT:'3781',DB_PATH:':memory:',RELAY_KEY:key},stdio:'inherit'})
try{
await new Promise(resolve=>setTimeout(resolve,500))
const base='http://127.0.0.1:3781'
new Function((await (await fetch(base)).text()).split('<script>')[1].split('</script>')[0])
assert.equal((await fetch(base+'/tasks')).status,401)
async function api(path,body,status=200){
let r=await fetch(base+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+key},body:JSON.stringify(body)})
assert.equal(r.status,status);return r.json()}
await api('/tasks',{task:'정리',target:'A'},201)
assert.equal(await api('/claim',{worker:'B'}),null)
assert.equal((await Promise.all([1,2].map(()=>api('/claim',{worker:'A'})))).filter(Boolean).length,1)
await api('/tasks/1/result',{worker:'B',result:'x'},409)
await api('/tasks/1/release',{worker:'A'})
await api('/claim',{worker:'A'})
await api('/tasks/1/result',{worker:'A',result:'완료'})
assert.equal((await api('/tasks/1')).result,'완료')
console.log('PASS')
}finally{server.kill()}
