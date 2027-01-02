// Упала база и 12 зависимых сервисов: сколько придёт алертов. Правила и параметры берутся из кода, вокруг них тестовый мир fixtures.ts.
// Положить в design_handoffs/dozor-next/ и запустить из корня:
//   node --experimental-strip-types design_handoffs/dozor-next/one-alert.mts
import { World, round, check, random } from '../../packages/core/src/incidents/fixtures.ts';
import { INTERIM_ROUND_PARAMS } from '../../packages/database/src/incidents/params.ts';
const N=12, RUNS=2000;
function run(seed:number, o:{deps:boolean; dbEvery:number; lag:number; params?:object}){
  const rnd=random(seed), checks=[check({id:'db',serviceId:'s-db'}),...Array.from({length:N},(_,i)=>check({id:'c'+i,serviceId:'s'+i}))];
  const dependsOn=new Map(o.deps?checks.slice(1).map(c=>[c.serviceId,['s-db']] as const):[]);
  const w=new World({checks,dependsOn,params:{...INTERIM_ROUND_PARAMS,...o.params},quorum:{minLocations:1},flap:{n:2,m:3},gapsMs:[300000]});
  const ev:{at:number;c:string;f:boolean}[]=[];
  for(const c of checks){ const every=(c.id==='db'?o.dbEvery:30)*1000, off=Math.floor(rnd()*every); for(let k=-4;k<12;k++){ const at=1e9+off+k*every; if(at>1e9+180000) break; ev.push({at,c:c.id,f: at>=1e9+(c.id==='db'?0:o.lag*1000)}); } }
  ev.sort((a,b)=>a.at-b.at);
  for(const e of ev) w.onRound(e.c, round(e.at, e.f?'F':'.'), e.at+100);
  const opened=w.store.sent.filter(s=>s.reason!=='repeat'&&s.reason!=='recovery');
  return {inc:w.store.open().length, first:new Set(opened.map(s=>s.incidentId)).size};
}
const stat=(name:string,o:Parameters<typeof run>[1])=>{ const a=Array.from({length:RUNS},(_,i)=>run(i+1,o)), m=a.map(x=>x.inc).sort((x,y)=>x-y); console.log(name.padEnd(64),'инцидентов в среднем',(m.reduce((x,y)=>x+y)/RUNS).toFixed(1),'| медиана',m[RUNS/2],'| ровно один в',(m.filter(x=>x===1).length/RUNS*100).toFixed(0)+'%','| алертов',(a.reduce((x,y)=>x+y.first,0)/RUNS).toFixed(1)); };
stat('связи НЕ указаны',{deps:false,dbEvery:30,lag:0});
stat('связи указаны, сервисы падают сразу',{deps:true,dbEvery:30,lag:0});
stat('связи указаны, сервисы падают через 30 с',{deps:true,dbEvery:30,lag:30});
stat('связи указаны, сервисы падают через 60 с',{deps:true,dbEvery:30,lag:60});
stat('то же, сразу, group_first_absorb_own',{deps:true,dbEvery:30,lag:0,params:{ownVsGrouping:'group_first_absorb_own'}});
