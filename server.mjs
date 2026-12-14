import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

const key = process.env.RELAY_KEY
if (!key || !/^[!-~]{24,128}$/.test(key)) throw Error('Set RELAY_KEY to 24–128 printable ASCII characters without spaces')
const auth = Buffer.from('Bearer ' + key)
const page = readFileSync(new URL('./index.html', import.meta.url))
const db = new DatabaseSync(process.env.DB_PATH || 'tasks.sqlite')
db.exec(`CREATE TABLE IF NOT EXISTS tasks (
 id INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, target TEXT,
 worker TEXT, result TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP)`)
const get = db.prepare('SELECT * FROM tasks WHERE id=?')
const claim = db.prepare(`UPDATE tasks SET worker=? WHERE id=(
 SELECT id FROM tasks WHERE worker IS NULL AND (target='' OR target=?) ORDER BY id LIMIT 1
) RETURNING *`)

createServer(async (req,res)=>{
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Content-Type','application/json; charset=utf-8')
  const send=(status,data)=>{res.statusCode=status;res.end(JSON.stringify(data))}
  const route=req.method+' '+req.url
  if(route==='GET /'){
    res.setHeader('Content-Type','text/html; charset=utf-8')
    return res.end(page)
  }
  if(route==='GET /health') return send(200,{ok:true})
  const token=Buffer.from(req.headers.authorization || '')
  if(token.length!==auth.length || !timingSafeEqual(auth,token)) return send(401,{error:'접속 키를 확인하세요.'})
  try {
    if(route==='GET /tasks') return send(200,db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT 100').all())
    const match=req.url.match(/^\/tasks\/(\d+)$/)
    if(match && req.method==='GET'){
      const item=get.get(Number(match[1]))
      return item ? send(200,item) : send(404,{error:'작업이 없습니다.'})
    }
    if(req.method!=='POST') return send(404,{error:'경로를 확인하세요.'})
    const chunks=[]
    let size=0
    for await(const chunk of req){
      size+=chunk.length
      if(size>65536) return send(413,{error:'64KB 이하로 보내세요.'})
      chunks.push(chunk)
    }
    const body=JSON.parse(Buffer.concat(chunks).toString())
    const field=(name,max)=>{
      const value=body?.[name]
      if(typeof value!=='string'|| !value.trim() || value.length>max) throw new RangeError()
      return value.trim()
    }
    if(route==='POST /tasks'){
      const row=db.prepare('INSERT INTO tasks(task,target) VALUES(?,?) RETURNING *').get(field('task',4000),body?.target ? field('target',64):'')
      return send(201,row)
    }
    if(route==='POST /claim'){
      const worker=field('worker',64)
      return send(200,claim.get(worker,worker) || null)
    }
    const action=req.url.match(/^\/tasks\/(\d+)\/(result|release)$/)
    if(action){
      const sql=action[2]==='release'?'worker=NULL':'result=?'
      const args=action[2]==='release'?[]:[field('result',16000)]
      const row=db.prepare('UPDATE tasks SET '+sql+' WHERE id=? AND worker=? AND result IS NULL RETURNING *')
        .get(...args,Number(action[1]),field('worker',64))
      return row ? send(200,row):send(409,{error:'담당자와 진행 상태를 확인하세요.'})
    }
    send(404,{error:'경로를 확인하세요.'})
  }catch(e){
    if(e instanceof SyntaxError || e instanceof RangeError) return send(400,{error:'입력 형식과 길이를 확인하세요.'})
    send(500,{error:'서버 오류'})
  }
}).listen(Number(process.env.PORT || 3000),'0.0.0.0')
