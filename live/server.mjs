import {createPaperEngine,telegramNotifier} from './paper-engine.mjs'
import {createServer} from 'node:http'
import {readFileSync} from 'node:fs'
const pairs=['HYPEUSDT','BTCUSDT','ETHUSDT']
const state={}, history={}, frames=['15','60','240','D']
let ws,ack=false,last=0,retry=1000
function reset(){
  for(const s of pairs)state[s]={ticker:{},at:0,from:null,bins:new Map()}
}
reset()
function ingest(m){
  const [topic,s]=m.topic.split('.'), p=state[s]
  if(!p)return
  if(topic==='tickers'){
    Object.assign(p.ticker,m.data)
    p.at=m.ts
    return
  }
  for(const d of m.data){
    const k=Math.floor(d.T/1000)
    let b=p.bins.get(k)
    if(!b)p.bins.set(k,b={buy:0,sell:0,long:0,short:0})
    const buy=d.S==='Buy'
    if(topic==='publicTrade')b[buy?'buy':'sell']+=Number(d.v)
    else if(topic==='allLiquidation')b[buy?'long':'short']+=d.v*d.p
  }
}
function connect(){
  reset()
  const sock=ws=new WebSocket('wss://stream.bybit.com/v5/public/linear')
  last=Date.now()
  sock.onopen=()=>sock.send(JSON.stringify({op:'subscribe',args:pairs.flatMap(s=>['tickers','publicTrade','allLiquidation'].map(t=>t+'.'+s))}))
  sock.onmessage=({data})=>{
    last=Date.now()
    const m=JSON.parse(data)
    if(m.op==='subscribe'){
      if(!m.success){ console.error(m.ret_msg);sock.close();return }
      ack=true;retry=1000
      for(const s of pairs)state[s].from=last
      console.log('Bybit subscribed',pairs)
    }
    if(m.topic)ingest(m)
  }
  sock.onerror=e=>console.error('WS',e.message)
  sock.onclose=()=>{
    ack=false
    setTimeout(connect,retry)
    retry=Math.min(30000,retry*2)
  }
}
const paper=createPaperEngine({notify:async message=>{try{await telegramNotifier()(message)}catch(e){console.error('Telegram notify:',e.message)}}})
const bars={},oi={}
function scan(a,now){
  const step=900000,end=Math.floor(now/step)*step
  if(!a||a.length<25||a.slice(-25).some((r,i)=>r[0]!==end-(25-i)*step||!r.every(Number.isFinite)))return null
  return a.slice(-4).map(([start,open,high,low,close,volume],i)=>{
    const before=a.slice(a.length-24+i,a.length-4+i)
    const resistance=Math.max(...before.map(r=>r[2])),support=Math.min(...before.map(r=>r[3]))
    const avg=before.reduce((n,r)=>n+r[5],0)/20
    const volumeRatio=avg>0?volume/avg:null
    const direction=close>resistance?'up':close<support?'down':null
    const prev=before.at(-1),earlier=a.slice(a.length-25+i,a.length-5+i)
    const r=Math.max(...earlier.map(b=>b[2])),s=Math.min(...earlier.map(b=>b[3]))
    const retest=prev[4]>r&&low<=r&&close>r?{side:'up',level:r}:prev[4]<s&&high>=s&&close<s?{side:'down',level:s}:null
    return {start,open,high,low,close,volume,support,resistance,volumeRatio,direction,highVolumeBreak:!!direction&&volumeRatio>=1.5,retest}
  })
}
async function refreshOI(s){
 try{
 const res=await fetch('https://api.bybit.com/v5/market/open-interest?category=linear&symbol='+s+'&intervalTime=15min&limit=4',{signal:AbortSignal.timeout(8000)})
 const j=await res.json()
 if(j.retCode)return
 const [b,a]=j.result.list.map(x=>({at:+x.timestamp,value:+x.openInterest})).sort((x,y)=>y.at-x.at)
 if(b.at-a.at===900000&&a.value>0&&b.value>0&&b.at<=j.time)oi[s]={a,b,pct:100*(b.value/a.value-1)}
 }catch{}
}
function signals(){
 const {now,markets,source}=snapshot()
 return {now,source,markets:markets.map(({symbol,live,at,ticker,flow,candles})=>({
 symbol,live,at,last:ticker?.lastPrice,mark:ticker?.markPrice,index:ticker?.indexPrice,oi:ticker?.openInterest,funding:ticker?.fundingRate,flow,
 oi15:oi[symbol]?.b.at<=now&&now-oi[symbol].b.at<1200000?oi[symbol]:null,
 bars15:scan(bars[symbol],now),h1:candles['60'],h4:candles['240']
 }))}
}
function indicators(rows,now,frame){
  const a=rows.filter(r=>+r[0]+(frame==='D'?1440:+frame)*60000<=now).reverse()
  if(a.length<21)throw Error('short history')
  const c=a.map(r=>+r[4])
  let u=0,d=0
  for(let i=1;i<c.length;i++){
    const diff=c[i]-c[i-1]
    u=(i<=14?u:u*13/14)+Math.max(0,diff)/14
    d=(i<=14?d:d*13/14)+Math.max(0,-diff)/14
  }
  function wr(n){
    const h=Math.max(...a.slice(-n).map(r=>+r[2])),l=Math.min(...a.slice(-n).map(r=>+r[3]))
    return h===l?null:-100*(h-c.at(-1))/(h-l)
  }
  const [start,open,high,low,close,volume]=a.at(-1).map(Number)
  return {start,open,high,low,close,volume,rsi14:u+d?100*u/(u+d):null,wr14:wr(14),wr20:wr(20)}
}
async function refresh(s,f){
  try{
    const r=await fetch('https://api.bybit.com/v5/market/kline?category=linear&symbol='+s+'&interval='+f+'&limit=201',{signal:AbortSignal.timeout(8000)})
    if(!r.ok)throw Error('HTTP '+r.status)
    const j=await r.json()
    if(j.retCode)throw Error(j.retMsg)
    if(f==='15')bars[s]=j.result.list.filter(r=>+r[0]+900000<=j.time).slice(0,25).reverse().map(r=>r.slice(0,6).map(Number))
    ;(history[s]??={})[f]=indicators(j.result.list,j.time,f)
  }catch(e){if(f==='15')console.warn(s,e.message)}
}
function snapshot(){
  const now=Date.now()
  return {now,source:'Bybit linear USDT',markets:pairs.map(symbol=>{
    const {ticker:t,at,from,bins}=state[symbol],live=ack&&now-at<15000&&at<=now+5000&&+t.lastPrice>0
    const flow={buy:0,sell:0,long:0,short:0}
    for(const [sec,b] of bins){
      if(sec*1000<=now-900000){bins.delete(sec);continue}
      for(const key in flow)flow[key]+=b[key]
    }
    const candles={}
    for(const f of frames){
      const x=history[symbol]?.[f],ms=(f==='D'?1440:+f)*60000
      if(x&&x.start===Math.floor(now/ms)*ms-ms)candles[f]=x
    }
    return {symbol,live,at:at||null,candles,ticker:live?t:null,flow:live?{...flow,cvd:flow.buy-flow.sell,seconds:Math.min(900,Math.floor((now-from)/1000))}:null}
  })}
}
if(process.argv.includes('--test')){
  const {default:assert}=await import('node:assert/strict')
  ack=true
  const ts=Date.now()
  ingest({topic:'tickers.HYPEUSDT',ts,data:{lastPrice:'12'}})
  ingest({topic:'tickers.HYPEUSDT',ts,data:{openInterest:'45'}})
  for(const [topic,S,v] of [['publicTrade','Sell',3],['publicTrade','Buy',5],['allLiquidation','Buy',2]])
    ingest({topic:topic+'.HYPEUSDT',data:[{T:ts,S,v,p:12}]})
  const m=snapshot().markets[0]
  assert.equal(m.flow.cvd,2);assert.equal(m.flow.long,24);assert.equal(m.ticker.lastPrice,'12')
  state.HYPEUSDT.at-=16000
  assert.equal(snapshot().markets[0].ticker,null)
  assert.equal(indicators(Array.from({length:30},(_,i)=>[i,0,i+1,i-1,i,1]).reverse(),ts,'15').rsi14,100)
  const rows=Array.from({length:25},(_,i)=>[i*900000,10,11,9,10,100])
  rows[23]=[23*900000,10,13,10,12,160]
  rows[24]=[24*900000,12,12,11,12,90]
  assert.ok(scan(rows,25*900000).at(-2).highVolumeBreak)
  assert.equal(scan(rows,25*900000).at(-1).retest.level,11)
  assert.equal(scan(rows,26*900000),null)
  rows[23]=[23*900000,10,10,7,8,180]
  rows[24]=[24*900000,8,9,7,8,90]
  assert.equal(scan(rows,25*900000).at(-1).retest.side,'down')
  const {validateProposal}=await import('./paper-risk.mjs')
  assert.equal(validateProposal({side:'Buy',entry:10,stop:9.9,quantity:1}).accepted,true)
  assert.equal(validateProposal({side:'Buy',entry:10,stop:9,quantity:1}).accepted,false)
  const notes=[]
  const engine=createPaperEngine({notify:async x=>notes.push(x),now:()=>Date.parse('2026-12-17T12:00:00Z')})
  const bar={start:1,highVolumeBreak:true,direction:'up',support:9.9,resistance:10.1}
  const market={symbol:'HYPEUSDT',live:true,last:'10',bars15:[bar],oi15:{pct:1}}
  await engine.update({markets:[market]})
  assert.equal(engine.state.position?.side,'Buy')
  await engine.update({markets:[{...market,last:'9.8'}]})
  assert.equal(engine.state.position,null)
  assert.equal(engine.state.trades.length,1)
  assert.equal(notes.length,2)
  console.log('ok')
}else{
  const html=readFileSync(new URL('./index.html',import.meta.url))
  createServer((req,res)=>{
    const path=req.url.split('?')[0]
    res.setHeader('Cache-Control','no-store')
    if(path==='/'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(html)}
    if(path==='/healthz')return res.end('ok')
    if(path==='/api/signals'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(signals()))}
    if(path==='/api/paper'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(paper.state))}
    if(path==='/api/live'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(snapshot()))}
    res.writeHead(404);res.end()
  }).listen(process.env.PORT||10000,'0.0.0.0')
  connect()
  setInterval(()=>{
    if(Date.now()-last>30000)ws.close()
    else if(ws.readyState===1)ws.send('{"op":"ping"}')
  },15000)
  function update(){pairs.forEach(refreshOI);for(const s of pairs)for(const f of frames)refresh(s,f)}
  update()
  setInterval(update,60000)
  setInterval(()=>paper.update(signals()).catch(e=>console.error('Paper update:',e.message)),15000)
  setInterval(()=>{const {markets}=snapshot();console.log('feed',markets.map(m=>[m.symbol,m.at,m.ticker?.lastPrice,Object.keys(m.candles).length,m.flow?.seconds]))},30000)
}
