import test from "node:test";
import assert from "node:assert/strict";
import {importantPaidOverwrites,importantPaidVisibilityMatches,isImportantPublicChannel} from "../discord-important-access.js";
test("only announcements and giveaways are public in Important",()=>{
  for(const name of ["❗️│announcements","❗️│giveaways"])assert.equal(isImportantPublicChannel(name),true);
  for(const name of ["target-skus","upcoming-drops","dropping-tonight","raffle","in-store-drops"])assert.equal(isImportantPublicChannel(name),false);
});
test("raffle and notification roles cannot bypass paid ACO visibility; bot keeps permissions",()=>{
  const ids={guildId:"guild",paidRoleId:"paid",staffRoleId:"staff",appId:"bot",ownerId:"owner"};
  const old=[{id:"guild",type:0,allow:"66560",deny:"2048"},{id:"raffle",type:0,allow:"1024",deny:"0"},{id:"alerts",type:0,allow:"1024",deny:"0"},{id:"bot",type:1,allow:"8192",deny:"1024"}];
  const result=importantPaidOverwrites(old,ids);
  const find=id=>result.find(row=>row.id===id);
  assert.equal(BigInt(find("guild").deny)&1024n,1024n);
  assert.equal(BigInt(find("guild").allow)&1024n,0n);
  assert.equal(find("raffle"),undefined);
  assert.equal(find("alerts"),undefined);
  assert.equal(BigInt(find("paid").allow)&66560n,66560n);
  assert.equal(BigInt(find("staff").allow)&1024n,1024n);
  assert.equal(BigInt(find("bot").allow)&8192n,8192n);
  assert.equal(importantPaidVisibilityMatches(result,ids),true);
  assert.equal(importantPaidVisibilityMatches(old,ids),false);
});
