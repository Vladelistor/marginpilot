import {validateProposal,CONFIG} from './paper-risk.mjs';
// Simulation only. No Bybit private API credentials or order placement.
export function createPaperEngine({notify=async()=>{}, now=()=>Date.now()}={}) {
  const state={balance:CONFIG.capitalUSDT,position:null,trades:[],day:'',dayStartEquity:CONFIG.capitalUSDT,lastSignalCandle:null,lastError:null};
  function rollover(){const d=new Date(now()).toISOString().slice(0,10);if(state.day!==d){state.day=d;state.dayStartEquity=state.balance;}}
  function pnl(pos,price){return (price-pos.entry)*pos.quantity*(pos.side==='Buy'?1:-1);}
  async function update(snapshot){
    rollover();
    const m=snapshot?.markets?.find(x=>x.symbol===CONFIG.symbol);
    if(!m?.live || !Number.isFinite(Number(m.last)) || Number(m.last)<=0){state.lastError='stale or missing HYPE ticker';return state;}
    const price=Number(m.last);
    if(state.position){
      const p=state.position;
      const hitStop=p.side==='Buy'?price<=p.stop:price>=p.stop;
      const hitTake=p.side==='Buy'?price>=p.take:price<=p.take;
      if(hitStop||hitTake){
        // Gap/slippage conservative: execute at observed price if worse than stop.
        const exit=hitStop?(p.side==='Buy'?Math.min(price,p.stop):Math.max(price,p.stop)):price;
        const gross=pnl(p,exit),fees=(p.entry+exit)*p.quantity*0.0006;
        const net=gross-fees;
        state.balance+=net;
        state.trades.push({...p,exit,net,closedAt:now(),reason:hitStop?'STOP':'TAKE'});
        state.position=null;
        await notify('KOVAL PAPER '+(hitStop?'STOP':'TAKE')+' HYPE '+net.toFixed(3)+' USDT; balance '+state.balance.toFixed(2));
      }
    }
    if(state.position)return state;
    const candles=m.bars15;
    if(!Array.isArray(candles)||!candles.length)return state;
    const b=candles.at(-1);
    if(!b?.highVolumeBreak || !['up','down'].includes(b.direction))return state;
    if(state.lastSignalCandle===b.start)return state;
    state.lastSignalCandle=b.start;
    // OI growth is a confirmation, not proof of future direction.
    if(!(m.oi15?.pct>0))return state;
    const side=b.direction==='up'?'Buy':'Sell';
    const entry=price, stop=side==='Buy'?b.support:b.resistance;
    const distance=Math.abs(entry-stop);
    if(!Number.isFinite(distance)||distance<=0)return state;
    const maxRisk=CONFIG.riskPerTradeUSDT;
    const quantity=Math.floor((maxRisk/(distance+entry*0.0022))*10000)/10000;
    const dailyPnl=state.balance-state.dayStartEquity;
    const gate=validateProposal({side,entry,stop,quantity,availableUSDT:Math.max(0,state.balance),dailyRealizedPnlUSDT:dailyPnl,openPositions:0});
    if(!gate.accepted)return state;
    const take=side==='Buy'?entry+distance*1.8:entry-distance*1.8;
    if(take<=0)return state;
    state.position={side,entry,stop,take,quantity,openedAt:now(),candle:b.start};
    await notify('KOVAL PAPER HYPE '+side+' entry '+entry+' stop '+stop+' take '+take.toFixed(4)+' qty '+quantity+' (simulation only)');
    return state;
  }
  return {state,update};
}
export function telegramNotifier({token=process.env.TELEGRAM_BOT_TOKEN,chatId=process.env.TELEGRAM_CHAT_ID}={}){
  if(!token||!chatId)return async()=>{};
  return async(message)=>{
    const response=await fetch('https://api.telegram.org/bot'+token+'/sendMessage',{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({chat_id:chatId,text:message}),signal:AbortSignal.timeout(8000)});
    if(!response.ok)throw Error('Telegram HTTP '+response.status);
    const data=await response.json();if(!data.ok)throw Error('Telegram rejected message');
  };
}
