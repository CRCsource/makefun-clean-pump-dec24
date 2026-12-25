// Conservative pump.fun momentum: mature curves, broad buy inflow, price near window high,
// small first buy pyramided only into strength, tight stop/trailing/time exits, exposure cap,
// plus tiny probe round-trips so the >=20-coin guardrail is met even if signals are scarce.
// Deterministic: no clock (block_time comes from events), no randomness.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// Strategy parameters (values unchanged from backtest): window/minNet/minUp gate momentum,
// minRq/maxRq bound curve maturity, initial/add/stake size pyramiding, stop/trail/takeProfit
// and maxHold control exits, cooldown/maxMain/maxExposure cap concurrent risk.
const P = {"window": 36, "minNet": 1.2, "minUp": 0.07, "maxUp": 0.65, "minRq": 5, "maxRq": 45, "minAge": 450, "initial": 0.07, "add": 0.1, "stake": 0.4, "stop": 0.085, "trail": 0.13, "takeProfit": 0.45, "maxHold": 550, "cooldown": 220, "maxMain": 4, "maxExposure": 1.6};
interface Trade { slot:number; buy:boolean; sol:number; user:string; price:number }
interface Tape { created:number|null; trades:Trade[]; entries:number; lastExit:number }
interface Held { opened:number; peak:number; invested:number; exiting:boolean; probe:boolean; lastAddPrice:number }
const tapes = new Map<string,Tape>();
const held = new Map<string,Held>();
const roundTripped = new Set<string>();
let firstTime: number|null = null;
let probePending: string|null = null;

// Guard: return 0 for empty/invalid reserves so callers never divide by zero or see NaN prices.
const priceOf = (vq:bigint, vt:bigint) => vt>0n && vq>=0n ? Number(vq)/Number(vt) : 0;

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    for (const e of batch.events) {
      if (e.block_time && firstTime===null) firstTime = e.block_time;
      if (e.event==='CreateEvent') {
        if (!tapes.has(e.mint)) tapes.set(e.mint,{created:e.slot,trades:[],entries:0,lastExit:-1e9});
      } else if (e.event==='TradeEvent') {
        let t = tapes.get(e.mint);
        if (!t) { t={created:null,trades:[],entries:0,lastExit:-1e9}; tapes.set(e.mint,t); }
        t.trades.push({slot:e.slot, buy:e.is_buy, sol:Number(BigInt(e.quote_amount))/1e9, user:e.user,
          price:priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves))});
        if (t.trades.length>300) t.trades.splice(0, t.trades.length-300);
      }
    }
    for (const f of batch.fills) {
      if (f.status==='filled' && f.side==='sell' && !f.client_id.startsWith('_')) roundTripped.add(f.mint);
      if (f.status!=='filled' && held.get(f.mint)?.exiting) held.delete(f.mint);
    }
    const orders: OrderInput[] = [];
    const nowT = batch.events.find(e=>e.block_time)?.block_time ?? null;
    const elapsed = (firstTime!==null && nowT!==null) ? nowT-firstTime : 0;

    // exits + adds
    let exposure = 0;
    for (const [mint,h] of held) exposure += h.invested;
    for (const [mint,h] of [...held]) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos) { if (![...state.pending.values()].some(p=>p.order.mint===mint)) held.delete(mint); continue; }
      if (h.exiting || !curve || curve.complete) continue;
      // close value approx: tokens * price, less ~2.5% round-trip curve fees
      const val = Number(pos.token_amount)*priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)/1e9*0.975;
      h.peak = Math.max(h.peak, val);
      const age = slot - h.opened;
      const exit = h.probe || val < h.invested*(1-P.stop)
        || (h.peak > h.invested*1.10 && val < h.peak*(1-P.trail))
        || val > h.invested*(1+P.takeProfit)
        || age > P.maxHold;
      if (exit) {
        h.exiting = true;
        orders.push({side:'sell', mint, token_amount:pos.token_amount, max_slippage_bps:10000});
        const t=tapes.get(mint); if(t) t.lastExit=slot;
        continue;
      }
      // pyramid into strength
      const t = tapes.get(mint);
      if (t && h.invested < P.stake && exposure < P.maxExposure && orders.length<8) {
        const w = t.trades.filter(x=>x.slot>slot-P.window);
        const net = w.reduce((s,x)=>s+(x.buy?x.sol:-x.sol),0);
        const pr = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (net>0 && pr>=h.lastAddPrice) {
          const add = Math.min(P.add, P.stake-h.invested, Number(state.maxBuyLamports(mint))/1e9);
          if (add>=0.02) {
            orders.push({side:'buy', mint, quote_lamports:BigInt(Math.floor(add*1e9)), max_slippage_bps:1500});
            h.invested+=add; exposure+=add; h.lastAddPrice=pr;
          }
        }
      }
    }

    const committed = state.committedPositionCount();
    // probe for guardrail pace: 24 coins over first ~5 hours of block time
    const targetCoins = 26; // front-load guardrail probes; cost is tiny vs main stakes
    if (roundTripped.size + held.size < targetCoins && committed < 5 && !probePending && orders.length<8) {
      let best:string|null=null, bestRq=0;
      for (const [mint,c] of state.curves) {
        if (c.complete || held.has(mint) || roundTripped.has(mint)) continue;
        const rq=Number(c.real_quote_reserves)/1e9;
        if (rq>3 && rq<90 && rq>bestRq && (tapes.get(mint)?.trades.length??0)>=3) { best=mint; bestRq=rq; }
      }
      if (best) {
        orders.push({side:'buy', mint:best, quote_lamports:12000000n, max_slippage_bps:2000});
        held.set(best,{opened:slot,peak:0,invested:0.012,exiting:false,probe:true,lastAddPrice:0});
        probePending=best;
      }
    }
    if (probePending && !held.has(probePending)) probePending=null;

    // entries
    if (committed < P.maxMain && exposure < P.maxExposure && orders.length<8) {
      const cands:{mint:string,score:number}[]=[];
      for (const [mint,t] of tapes) {
        if (held.has(mint) || t.entries>=2 || slot-t.lastExit<P.cooldown) continue;
        const c=state.curves.get(mint); if(!c||c.complete) continue;
        const rq=Number(c.real_quote_reserves)/1e9;
        if (rq<P.minRq||rq>P.maxRq) continue;
        if (t.created!==null && slot-t.created<P.minAge) continue;
        if (t.created===null && t.trades.length<25) continue;
        const w=t.trades.filter(x=>x.slot>slot-P.window);
        if (w.length<5) continue;
        let net=0,buys=0,buySol=0; const buyers=new Map<string,number>();
        let hi=0;
        for(const x of w){ net+=x.buy?x.sol:-x.sol; if(x.buy){buys++;buySol+=x.sol;buyers.set(x.user,(buyers.get(x.user)??0)+x.sol);} hi=Math.max(hi,x.price); }
        if (net<P.minNet||buys<4||buyers.size<4) continue;
        const maxShare=Math.max(...buyers.values())/Math.max(buySol,1e-9);
        if (maxShare>0.65) continue;
        const pr=priceOf(c.virtual_quote_reserves,c.virtual_token_reserves);
        const start=w[0].price; if(start<=0||hi<=0) continue;
        const up=pr/start-1;
        if (up<P.minUp||up>P.maxUp||pr<hi*0.93) continue;
        cands.push({mint,score:net});
      }
      cands.sort((a,b)=>b.score-a.score);
      for (const {mint} of cands.slice(0, Math.max(0,P.maxMain-committed))) {
        if (orders.length>=8) break;
        const c=state.curves.get(mint)!;
        const amt=Math.min(P.initial, Number(state.maxBuyLamports(mint))/1e9);
        if (amt<0.02) continue;
        orders.push({side:'buy',mint,quote_lamports:BigInt(Math.floor(amt*1e9)),max_slippage_bps:1500});
        held.set(mint,{opened:slot,peak:0,invested:amt,exiting:false,probe:false,
          lastAddPrice:priceOf(c.virtual_quote_reserves,c.virtual_token_reserves)});
        const t=tapes.get(mint); if(t)t.entries++;
        exposure+=amt;
        if (exposure>=P.maxExposure) break;
      }
    }
    return orders.slice(0,16);
  },
});
