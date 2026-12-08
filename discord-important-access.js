const VIEW = 1024n, HISTORY = 65536n;
export const isImportantPublicChannel = name => ["announcements","giveaway","giveaways"].includes(String(name||"").split(/[|│┃┊｜]/).pop().toLowerCase().replace(/[^a-z0-9]/g,""));
export function importantPaidOverwrites(actual, {guildId,paidRoleId,staffRoleId,appId,ownerId}) {
  if (!guildId || !paidRoleId || !appId || paidRoleId === guildId) throw new Error("ACO membership role unavailable.");
  const key=(id,type)=>String(type)+":"+id;
  const grants=[[paidRoleId,0],[staffRoleId,0],[appId,1],[ownerId,1]].filter(([id])=>id);
  const allowed=new Set(grants.map(([id,type])=>key(id,type)));
  const rows=new Map();
  for(const item of actual||[]){
    const id=String(item.id),type=Number(item.type),k=key(id,type);
    let allow=BigInt(item.allow||"0"),deny=BigInt(item.deny||"0");
    if(id===guildId&&type===0){allow&=~VIEW;deny|=VIEW;}
    else if(!allowed.has(k))allow&=~VIEW;
    else{allow|=VIEW|HISTORY;deny&=~(VIEW|HISTORY);}
    if(allow||deny)rows.set(k,{id,type,allow:String(allow),deny:String(deny)});
  }
  const ensure=(id,type,grant)=>{
    const k=key(id,type),prior=rows.get(k);
    let allow=BigInt(prior?.allow||"0"),deny=BigInt(prior?.deny||"0");
    if(grant){allow|=VIEW|HISTORY;deny&=~(VIEW|HISTORY);}
    else{allow&=~VIEW;deny|=VIEW;}
    rows.set(k,{id,type,allow:String(allow),deny:String(deny)});
  };
  ensure(guildId,0,false);
  for(const [id,type] of grants)ensure(id,type,true);
  return [...rows.values()];
}
export function importantPaidVisibilityMatches(actual,ids){
  const normalize=rows=>rows.map(row=>[String(row.id),Number(row.type),String(row.allow||"0"),String(row.deny||"0")])
    .filter(row=>row[2]!=="0"||row[3]!=="0").sort((a,b)=>(a[1]+":"+a[0]).localeCompare(b[1]+":"+b[0]));
  return JSON.stringify(normalize(actual||[]))===JSON.stringify(normalize(importantPaidOverwrites(actual,ids)));
}
