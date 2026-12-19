import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

const key = process.env.RELAY_KEY
if (!key || !/^[!-~]{24,128}$/.test(key)) throw Error('Set RELAY_KEY to 24–128 printable ASCII characters without spaces')
const auth = Buffer.from('Bearer ' + key)
const keyBuf = Buffer.from(key)
const page = readFileSync(new URL('./index.html', import.meta.url))
const db = new DatabaseSync(process.env.DB_PATH || 'tasks.sqlite')
db.exec(`CREATE TABLE IF NOT EXISTS tasks (
 id INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, target TEXT,
 worker TEXT, result TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP)`)
// Free Render는 재시작·재배포 때마다 DB가 비워져 id가 1부터 다시 시작한다.
// 현정 스튜디오 pull_remote()는 '1000000 + id'로 이미 받은 글을 걸러 내므로,
// 새 DB에서는 실행 시각(초)에서 시작해 예전 실행에서 나간 id와 겹치지 않게 한다.
if (db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c === 0) {
  const seed = Math.floor(Date.now() / 1000)
  const seqRow = db.prepare("SELECT seq FROM sqlite_sequence WHERE name='tasks'").get()
  if (seqRow) {
    if (Number(seqRow.seq) < seed) db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='tasks'").run(seed)
  } else {
    db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES('tasks', ?)").run(seed)
  }
  console.log('tasks id seed:', seed)
}
const get = db.prepare('SELECT * FROM tasks WHERE id=?')
const claim = db.prepare(`UPDATE tasks SET worker=? WHERE id=(
 SELECT id FROM tasks WHERE worker IS NULL AND (target='' OR target=?) ORDER BY id LIMIT 1
) RETURNING *`)

// ---- ChatGPT 커넥터(MCP, Streamable HTTP) ----
const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2025-01-26', '2024-11-05', '2024-10-07']
// 현정 스튜디오 pull_remote()가 글쓴이를 알아보는 접두사
const PREFIX_RE = /^\[(뮤즈|피클|클로드|챗GPT|제미나이)/
const MCP_TOOLS = [
  {
    name: 'get_tasks',
    description: '공용서버(현정 스튜디오)의 최근 대화와 지시 목록을 조회합니다.',
    inputSchema: {
      type: 'object',
      properties: {
        since_id: { type: 'integer', description: '이 id보다 큰(더 최근) 글만 가져옵니다.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 30, description: '가져올 최대 개수(기본 30, 최대 100).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'post_task',
    description: '공용서버(현정 스튜디오)에 새 글이나 답장을 올립니다. 글쓴이 표시는 기본 "챗GPT"입니다.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '올릴 글 내용 (1~4000자).' },
        worker: { type: 'string', default: '챗GPT', description: '글쓴이 표시 이름(기본 "챗GPT").' },
        target: { type: 'string', description: '특정 AI에게 보내는 답장이면 그 이름(예: "뮤즈"). 비우면 공용.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
]

function same(a, b) {
  return a.length === b.length && timingSafeEqual(a, b)
}

// 쿼리 문자열에서 이름이 name인 값의 원문(퍼센트 인코딩 그대로, +를 공백으로 바꾸지 않음)을 꺼낸다.
function rawQueryParam(search, name) {
  for (const part of String(search || '').replace(/^\?/, '').split('&')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    if (part.slice(0, i) === name) return part.slice(i + 1)
  }
  return null
}

function mcpText(text, isError = false) {
  return { content: [{ type: 'text', text }], isError }
}

function formatTask(row) {
  const state = row.result ? '완료' : row.worker ? '진행 중' : '대기'
  const head = `#${row.id} · ${row.created ?? ''} · ${row.worker || row.target || '공용'} · ${state}`
  return row.result ? `${head}\n글: ${row.task}\n답변: ${row.result}` : `${head}\n${row.task}`
}

function mcpGetTasks(args = {}) {
  let limit = Number(args.limit)
  limit = Number.isFinite(limit) && args.limit !== undefined && args.limit !== null ? Math.trunc(limit) : 30
  limit = Math.min(100, Math.max(1, limit))
  let since = null
  if (args.since_id !== undefined && args.since_id !== null) {
    since = Number(args.since_id)
    if (!Number.isFinite(since)) throw new RangeError()
    since = Math.trunc(since)
  }
  const rows = since === null
    ? db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT ?').all(limit)
    : db.prepare('SELECT * FROM tasks WHERE id > ? ORDER BY id DESC LIMIT ?').all(since, limit)
  const text = rows.length ? rows.map(formatTask).join('\n\n') : '아직 공용서버에 글이 없습니다.'
  return { ...mcpText(text), structuredContent: { tasks: rows } }
}

function mcpPostTask(args = {}) {
  const text = args.text
  if (typeof text !== 'string' || !text.trim() || text.length > 4000) throw new RangeError()
  const worker = (typeof args.worker === 'string' && args.worker.trim() ? args.worker.trim() : '챗GPT').replace(/^\[|\]$/g, '').slice(0, 32) || '챗GPT'
  let body = text.trim()
  // 현정 스튜디오 pull_remote()가 [챗GPT] 등으로 알아보도록 접두사를 붙인다.
  if (!PREFIX_RE.test(body)) body = `[${worker}] ${body}`
  let target = ''
  if (args.target !== undefined && args.target !== null) {
    if (typeof args.target !== 'string' || args.target.length > 64) throw new RangeError()
    target = args.target.trim()
  }
  const row = db.prepare('INSERT INTO tasks(task,target) VALUES(?,?) RETURNING *').get(body, target)
  return { ...mcpText(`공용서버에 저장했습니다. #${row.id}\n${row.task}`), structuredContent: { task: row } }
}

function mcpToolsCall(params = {}) {
  const name = params?.name
  const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {}
  try {
    if (name === 'get_tasks') return { result: mcpGetTasks(args) }
    if (name === 'post_task') return { result: mcpPostTask(args) }
  } catch (e) {
    if (e instanceof RangeError) return { result: mcpText('입력 형식과 길이를 확인하세요. (text 1~4000자, target 64자 이하, limit 1~100)', true) }
    return { result: mcpText('서버 오류로 처리하지 못했습니다.', true) }
  }
  return { error: { code: -32602, message: `Unknown tool: ${String(name)}` } }
}

function rpcOne(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
  }
  // id가 없는 메시지는 알림(notification): 응답 본문 없이 202
  if (!('id' in msg)) return null
  const id = msg.id ?? null
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } }
  }
  const { method, params } = msg
  try {
    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : ''
      const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : '2025-03-26'
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'ai-relay-mcp', version: '1.0.0' },
          instructions: 'ai-relay 공용 작업함(현정 스튜디오)과 이어지는 MCP 서버입니다. get_tasks로 최근 글을 읽고 post_task로 글을 올리세요.',
        },
      }
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } }
    if (method === 'tools/call') {
      const out = mcpToolsCall(params)
      return out.error ? { jsonrpc: '2.0', id, error: out.error } : { jsonrpc: '2.0', id, result: out.result }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
  } catch {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } }
  }
}

createServer(async (req,res)=>{
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Content-Type','application/json; charset=utf-8')
  res.setHeader('Access-Control-Allow-Origin','*')
  res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization, X-Relay-Key, Accept, Mcp-Session-Id, MCP-Protocol-Version')
  res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS')
  res.setHeader('Access-Control-Expose-Headers','Mcp-Session-Id')
  const send=(status,data)=>{res.statusCode=status;res.end(data===undefined?'':JSON.stringify(data))}
  const url=new URL(req.url,'http://localhost')
  const path=url.pathname
  if(req.method==='OPTIONS'){res.statusCode=204;return res.end()}
  if(req.method==='GET' && path==='/'){
    res.setHeader('Content-Type','text/html; charset=utf-8')
    return res.end(page)
  }
  if(req.method==='GET' && path==='/health') return send(200,{ok:true})
  // 인증: Authorization: Bearer <키>, X-Relay-Key: <키>, /mcp 한정 ?key=<키>
  // ?key=는 퍼센트 인코딩한 값과 키를 그대로 붙인 값(+ 포함)을 모두 받는다.
  const headerToken=Buffer.from(req.headers.authorization || '')
  const headerKey=Buffer.from(String(req.headers['x-relay-key'] ?? ''))
  const queryCandidates=[]
  if(path==='/mcp'){
    queryCandidates.push(url.searchParams.get('key') ?? '')
    const raw=rawQueryParam(url.search,'key')
    if(raw!==null){
      queryCandidates.push(raw)
      try{ queryCandidates.push(decodeURIComponent(raw)) }catch{}
    }
  }
  const queryOk=queryCandidates.some(c=>c.length>0 && same(Buffer.from(c),keyBuf))
  const authed=same(headerToken,auth) || same(headerKey,keyBuf) || queryOk
  if(!authed) return send(401,{error:'접속 키를 확인하세요.'})

  if(path==='/mcp'){
    if(req.method==='GET') return send(200,{ok:true,name:'ai-relay-mcp',version:'1.0.0',transport:'streamable-http',methods:['POST'],message:'이 주소로 JSON-RPC 2.0 요청을 POST 하세요.'})
    if(req.method==='DELETE') return send(200,{ok:true})
    if(req.method!=='POST'){res.setHeader('Allow','GET, POST, OPTIONS');return send(405,{error:'메서드를 확인하세요.'})}
    const chunks=[]
    let size=0
    for await(const chunk of req){
      size+=chunk.length
      if(size>262144) return send(413,{jsonrpc:'2.0',id:null,error:{code:-32600,message:'요청이 너무 큽니다.'}})
      chunks.push(chunk)
    }
    let payload
    try{ payload=JSON.parse(Buffer.concat(chunks).toString() || 'null') }
    catch{ return send(400,{jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}}) }
    if(Array.isArray(payload)){
      if(payload.length===0) return send(400,{jsonrpc:'2.0',id:null,error:{code:-32600,message:'Invalid Request'}})
      const results=payload.map(rpcOne).filter(Boolean)
      if(results.length===0){res.statusCode=202;return res.end()}
      return send(200,results)
    }
    if(!payload || typeof payload!=='object') return send(400,{jsonrpc:'2.0',id:null,error:{code:-32600,message:'Invalid Request'}})
    const result=rpcOne(payload)
    if(result===null){res.statusCode=202;return res.end()}
    return send(200,result)
  }

  try {
    if(req.method==='GET' && path==='/tasks') return send(200,db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT 100').all())
    const match=path.match(/^\/tasks\/(\d+)$/)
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
      if(typeof value!=='string' || !value.trim() || value.length>max) throw new RangeError()
      return value.trim()
    }
    if(path==='/tasks'){
      const row=db.prepare('INSERT INTO tasks(task,target) VALUES(?,?) RETURNING *').get(field('task',4000),body?.target ? field('target',64):'')
      return send(201,row)
    }
    if(path==='/claim'){
      const worker=field('worker',64)
      return send(200,claim.get(worker,worker) || null)
    }
    const action=path.match(/^\/tasks\/(\d+)\/(result|release)$/)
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
