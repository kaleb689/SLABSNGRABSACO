const eastern = new Intl.DateTimeFormat('en-US', {timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function parts(ms) {
  return Object.fromEntries(eastern.formatToParts(ms).filter(p=>p.type!=='literal').map(p=>[p.type,Number(p.value)]));
}
export function nextDayEasternExpiration(receivedAt) {
  const ms=typeof receivedAt==='number'?receivedAt:Date.parse(receivedAt);
  if(!Number.isFinite(ms)) throw new TypeError('Invalid receipt timestamp');
  const p=parts(ms);
  const local=Date.UTC(p.year,p.month-1,p.day+1,11,0,0);
  // At 11 AM the local clock is unambiguous even on DST transition days.
  let candidate=local;
  for(let i=0;i<3;i++){
    const q=parts(candidate);
    const observed=Date.UTC(q.year,q.month-1,q.day,q.hour,q.minute,q.second);
    candidate+=local-observed;
  }
  return new Date(candidate).toISOString();
}
export function isShopAllocationAvailable(allocation, now=Date.now()) {
  return allocation.status==='available' && Number.isFinite(now) && Date.parse(allocation.expiresAt)>now;
}
export function availableShopCounts(allocations, now=Date.now()) {
  const counts=Object.create(null);
  for(const a of allocations) if(isShopAllocationAvailable(a,now)) counts[a.productId]=(counts[a.productId]||0)+1;
  return counts;
}
