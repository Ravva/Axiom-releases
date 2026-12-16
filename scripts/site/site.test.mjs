import a from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { dirname,resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { eligible } from "./provenance.mjs";
import { fakeRelease } from "./fixtures.mjs";
import { makeProof, assetStamp, sha, REPO, BASE, StaleRelease } from "./release.mjs";
import { rollout, LANDING, FIRST_BASE } from "./rollout.mjs";

const GH="https://api.github.com/repos/"+REPO+"/releases";
const PAT="test-read-only-github-token";
const MARK="/.well-known/axiom-site-release.json";
const CANDIDATE="a8888888888888888888", STRANGER="a2222222222222222222";
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"content-type":"application/json"}});
function github(change){
 const f=fakeRelease();
 return {
  ...f,
  async fetcher(u,opt){
   a.equal(opt.headers["X-Appwrite-Key"],undefined);
   if(u.startsWith(GH))a.equal(opt.headers.Authorization,"Bearer "+PAT);
   else a.equal(opt.headers.Authorization,undefined);
   const answer=change&&await change(u,f);
   if(answer)return answer;
   if([GH+"/latest",GH+"/"+f.claim.releaseId].includes(u))return json(f.canonical);
   if(u===GH+"?per_page=30")return json(f.snapshot);
   if(u===BASE+"/latest/download/latest.json")return new Response(f.latestJson);
   throw Error("Unexpected fake GitHub URL "+u);
  }
 };
}
test("verified Latest claim, normalized history, pinned tag and legacy download bytes",async()=>{
 const x=github(), y=await makeProof(x.claim,{fetcher:x.fetcher,token:PAT,history:true});
 a.equal(y.snapshot.length,2);
 a.equal(y.snapshot[0].tag_name,x.claim.tag);
 a.equal(y.date,"2026-12-16");
 a.equal(y.latest.assets.length,17);
});
for(const [name,cause,error] of [
 ["stale Latest",u=>u===GH+"/latest"&&json({id:42,tag_name:"v1.0.0"}),StaleRelease],
 ["draft", (u,f)=>u===GH+"/latest"&&json({...f.canonical,draft:true}),/identity\/status/],
 ["pre-release", (u,f)=>u===GH+"/latest"&&json({...f.canonical,prerelease:true}),/identity\/status/],
 ["tag same ID changed", (u,f)=>u===GH+"/latest"&&json({...f.canonical,id:100}),StaleRelease],
 ["wrong digest in assets", (u,f)=>u===GH+"/"+f.claim.releaseId&&json({...f.canonical,assets:f.canonical.assets.map(a=>a.name==="latest.json"?{...a,digest:"sha256:"+"2".repeat(64)}:a)}),/Expected values/],
 ["updater bytes changed",u=>u===BASE+"/latest/download/latest.json"&&new Response("{}"),/bytes differ/],
 ["unexpected unsigned asset", (u,f)=>u===GH+"/"+f.claim.releaseId&&json({...f.canonical,assets:f.canonical.assets.slice(1)}),/asset set/],
 ["follow release garbage redirect",u=>u===BASE+"/latest/download/latest.json"&&new Response(null,{status:302,headers:{location:"https://other.invalid/private"}}),/Unexpected updater redirect/]
]){
 test("verify fails closed: "+name,async()=>{
  const q=github(cause);
  await a.rejects(makeProof(q.claim,{fetcher:q.fetcher,token:PAT}),error);
 });
}
test("GitHub redirect to canonical tag and releases CDN carries no credentials", async()=>{
 const x=github((u,f)=>{
  if(u===BASE+"/latest/download/latest.json")
   return new Response(null,{status:302,headers:{location:BASE+"/download/"+f.claim.tag+"/latest.json"}});
  if(u===BASE+"/download/"+f.claim.tag+"/latest.json")
   return new Response(null,{status:302,headers:{location:"https://release-assets.githubusercontent.com/download/test"}});
  if(u==="https://release-assets.githubusercontent.com/download/test")return new Response(f.latestJson);
 });
 await makeProof(x.claim,{fetcher:x.fetcher,token:PAT});
});

function mock(opts={}) {
 const {claim}=fakeRelease();
 const filePaths=["/","/changelog/","/docs/","/docs/start/","/docs/schedule/automatic/","/docs/schedule/manual/","/docs/reports/","/download/","/api/search.json","/sitemap.xml",MARK];
 const entry=p=>p.slice(1)+(p.endsWith("/")?"index.html":"");
 const oldPages=Object.fromEntries(filePaths.filter(f=>f!==MARK).map(f=>[f,Buffer.from("previous-public "+f)]));
 const candidate=Object.fromEntries(filePaths.filter(f=>f!==MARK).map(f=>[f,Buffer.from("immutable artifact "+f)]));
 const marker={format:2,...claim,contentSha:"f".repeat(64)};
 candidate[MARK]=Buffer.from(JSON.stringify(marker));
 const artifact=Buffer.from("sealed synthetic static artifact"), output=Buffer.from("actual Appwrite synthetic output"), backup=Buffer.from("prior verified artifact"), backupOutput=Buffer.from("prior verified build");
 const proof={marker,files:Object.fromEntries(Object.entries(candidate).map(([k,b])=>[entry(k),sha(b)])),archiveSize:artifact.length,archiveSha:sha(artifact)};
 const current={
  $id:"site",name:"Лендинг axiom.ravva.su",adapter:"static",framework:"other",enabled:true,
  buildRuntime:"node-22",buildCommand:"",installCommand:"",outputDirectory:"./",deploymentRetention:0,providerRepositoryId:"",
  deploymentId:FIRST_BASE,latestDeploymentId:FIRST_BASE,latestDeploymentStatus:"ready",$updatedAt:"2026-12-16T04:39:00.445Z",
 };
 const meta=($id,sourceSize,buildSize,status="ready")=>({
  $id,resourceType:"sites",resourceId:"site",sourceSize,buildSize,status,activate:false,$createdAt:new Date(Date.now()-120000).toISOString(),
  screenshotLight:status==="ready",screenshotDark:status==="ready",buildLogs:"Screenshot capturing finished."
 });
 const row=[meta(FIRST_BASE,backup.length,backupOutput.length)];
 const writes=[],events=[],ops=[];
 let verification=0, serial=0, holds=0;
 const bump=()=>current.$updatedAt=new Date(1797395934000+(++serial)*1000).toISOString();
 const memory=Object.fromEntries([[FIRST_BASE,backup],[CANDIDATE,artifact]]);
 const fetcher=async (u,o={})=>{
  ops.push([o.method||"GET",u]);
  a(u.startsWith(LANDING+"/"),"Only synthetic public browser bytes are available");
  const path=u.slice(LANDING.length), data=current.deploymentId===CANDIDATE?candidate:oldPages;
  if(data[path])return new Response(Uint8Array.from(data[path]));
  return new Response(null,{status:404});
 };
 const appw={
  async site(){
   a(current.$id==="site"&&current.adapter==="static","Unexpected Appwrite site target/config");
   ops.push(["model read","site"]);return structuredClone(current);
  },
  async deployment(id){
   const d=row.find(x=>x.$id===id);a(d,"Invalid deployment ID");
   return structuredClone(d);
  },
  async list(offset){
   return {total:row.length,deployments:structuredClone(row.slice(offset,offset+100))};
  },
  async stage(buf){
   writes.push(["stage","/deployments"]);
   a.equal(sha(buf),proof.archiveSha);
   if(opts.lostEmpty)throw Error("Lost ACK without stored bytes");
   const q=meta(CANDIDATE,artifact.length,output.length,opts.buildStatus||"ready");
   row.push(q);current.latestDeploymentId=CANDIDATE;current.latestDeploymentStatus=q.status;bump();
   if(opts.lostStageAck)throw Error("Lost ACK after accepted");
   return structuredClone(q);
  },
  async switch(id){
   a([CANDIDATE,FIRST_BASE].includes(id),"Only the model landing can be switched");
   writes.push(["switch",id]);
   if(opts.lostSwitchEmpty)throw Error("Lost switch ACK; not applied");
   current.deploymentId=id;bump();
   if(opts.lostSwitchAck)throw Error("Lost ACK after switch");
   return structuredClone(current);
  },
  download(id,kind) {
   a(row.some(x=>x.$id===id),"Invalid deployment ID");
   a(["source","output"].includes(kind),"Invalid archive type");
   if(id===FIRST_BASE&&kind==="output"){
    if(opts.drift==="rollback-read"&&current.deploymentId===CANDIDATE){current.deploymentId=STRANGER;current.latestDeploymentId=STRANGER;bump();}
    return opts.oldBackupMissing?Buffer.alloc(0):backupOutput;
   }
   return kind==="source"?memory[id]:opts.badOutput?Buffer.from("short"):output;
  },
 };
 const coordination={
  async exclusive(next){
   let active=true;
   try{return await next(async()=>active&&++holds!==opts.loseOn);}
   finally{active=false;}
  }
 };
 const launch=arg=>rollout({
  mode:"model",coordination,appw,claim,artifact,proof,fetcher,sleep:async()=>{},log:()=>{},
  async latest(){ if(++verification===opts.staleOn)throw new StaleRelease("Stale Latest by simulated newer release"); },
  async verifyArchives(s,o){
   a.equal(current.deploymentId,FIRST_BASE);
   a.equal(sha(s),proof.archiveSha);
   a.equal(sha(o),sha(output));
   events.push("verified bodies");
   if(opts.badAudit)throw Error("CRC/media verification failure");
  },
  async preview(){
   a.equal(current.deploymentId,FIRST_BASE);
   events.push("inactive browser");
   if(opts.drift==="preview"){current.deploymentId=STRANGER;current.latestDeploymentId=STRANGER;bump();}
  },
  async live(){
   a.equal(current.deploymentId,CANDIDATE);
   events.push("live browser");
   if(opts.drift==="live"){current.deploymentId=STRANGER;current.latestDeploymentId=STRANGER;bump();throw Error("Live fail after external change");}
   if(opts.badLive)throw Error("Live browser failure");
  },...arg
 });
 return {launch,claim,artifact,proof,writes,current,events,oldPages,ops,appw,row,memory};
}

test("stage and read back exact inactive body, verify browser before switch and live after",async()=>{
 const m=mock(), out=await m.launch();
 a.equal(out.result,"active");a.equal(out.active,CANDIDATE);a.equal(out.rollback,FIRST_BASE);
 a.deepEqual(m.writes,[["stage","/deployments"],["switch",CANDIDATE]]);
 a.deepEqual(m.events,["verified bodies","inactive browser","live browser"]);
 a(m.ops.every(([,u])=>u==="site"||u.startsWith(LANDING)));
 const same=await m.launch({expectedActive:FIRST_BASE});
 a.equal(same.result,"no-op");a.equal(m.writes.length,2);
});
test("abort a stale job before writes",async()=>{
 const m=mock({staleOn:1});
 await a.rejects(m.launch(),StaleRelease);
 a.equal(m.writes.length,0);
});
test("Latest changes after offline stage and browser checks, no switch",async()=>{
 const m=mock({staleOn:4});
 await a.rejects(m.launch(),StaleRelease);
 a.deepEqual(m.writes,[["stage","/deployments"]]);a.equal(m.current.deploymentId,FIRST_BASE);
});
test("prevent older GitHub Latest from overriding newer site release",async()=>{
 const m=mock();m.oldPages[MARK]=Buffer.from(JSON.stringify({...m.proof.marker,tag:"v1.0.0"}));
 await a.rejects(m.launch(),/newer site/);a.equal(m.writes.length,0);
});
test("same desktop tag but a different source requires the exact active ID",async()=>{
 const m=mock();m.oldPages[MARK]=Buffer.from(JSON.stringify({...m.proof.marker,sourceSha:"1".repeat(40)}));
 await a.rejects(m.launch(),/explicit previous ID/);a.equal(m.writes.length,0);
 await a.rejects(m.launch({expectedActive:STRANGER}),/no longer current/);a.equal(m.writes.length,0);
 const out=await m.launch({expectedActive:FIRST_BASE});
 a.equal(out.result,"active");a.equal(m.writes.length,2);
});
test("immutable source with byte drift cannot silently supersede",async()=>{
 const m=mock();m.oldPages[MARK]=Buffer.from(JSON.stringify({...m.proof.marker,contentSha:"e".repeat(64)}));
 await a.rejects(m.launch(),/different content/);a.equal(m.writes.length,0);
});
test("already-uploaded artifact resumes without a duplicate POST",async()=>{
 const m=mock({staleOn:4});
 await a.rejects(m.launch(),StaleRelease);
 await m.launch();
 a.deepEqual(m.writes,[["stage","/deployments"],["switch",CANDIDATE]]);
});
test("recover accepted upload after lost ACK; do not retry side effect",async()=>{
 const m=mock({lostStageAck:true});
 await m.launch();a.deepEqual(m.writes,[["stage","/deployments"],["switch",CANDIDATE]]);
});
test("missing upload ACK and no match; never re-POST",async()=>{
 const m=mock({lostEmpty:true});
 await a.rejects(m.launch(),/uncertain/);
 a.deepEqual(m.writes,[["stage","/deployments"]]);
});
test("unverifiable Appwrite build is not activated",async()=>{
 const m=mock({buildStatus:"failed"});
 await a.rejects(m.launch(),/Inactive deployment failed/);a.equal(m.writes.length,1);
});
test("bytes served by staging differ from verified package; never switch",async()=>{
 const m=mock({badOutput:true});
 await a.rejects(m.launch());
 a.deepEqual(m.writes,[["stage","/deployments"]]);
});
test("inactive audit catches corrupt archive despite successful Appwrite code",async()=>{
 const m=mock({badAudit:true});
 await a.rejects(m.launch(),/CRC\/media/);
 a.equal(m.writes.length,1);
});
test("live trouble rolls back only this site and checks prior bytes",async()=>{
 const m=mock({badLive:true});
 await a.rejects(m.launch(),/restored verified previous deployment/);
 a.equal(m.current.deploymentId,FIRST_BASE);
 a.deepEqual(m.writes,[["stage","/deployments"],["switch",CANDIDATE],["switch",FIRST_BASE]]);
});
test("external deployment drift during validation blocks activation",async()=>{
 const m=mock({drift:"preview"});
 await a.rejects(m.launch(),/Concurrent site change before activation/);a.equal(m.writes.length,1);
});
test("rollback refused when another publisher already switched the site",async()=>{
 const m=mock({drift:"live"});
 await a.rejects(m.launch(),/Refuse rollback/);a.equal(m.current.deploymentId,STRANGER);
 a.deepEqual(m.writes,[["stage","/deployments"],["switch",CANDIDATE]]);
});
test("lost acknowledge but actual site switched, receives one verified PATCH",async()=>{
 const m=mock({lostSwitchAck:true});
 await m.launch();a.equal(m.writes.length,2);
});
test("missing switch response without active readback; no retries or blind rollback",async()=>{
 const m=mock({lostSwitchEmpty:true});
 await a.rejects(m.launch(),/Uncertain or changed activation/);a.equal(m.writes.length,2);
 a.equal(m.current.deploymentId,FIRST_BASE);
});
test("unknown unmarked previous deployment fails closed",async()=>{
 const m=mock();m.current.deploymentId=STRANGER;m.current.latestDeploymentId=STRANGER;
 await a.rejects(m.launch(),/unmarked baseline/);a.equal(m.writes.length,0);
});
test("Appwrite adapter and settings are explicit; no broad client paths",async()=>{
 const m=mock();m.current.adapter="SSR";await a.rejects(m.launch(),/Unexpected Appwrite site/);
 await a.rejects(m.appw.deployment("other-resource"),/Invalid deployment ID/);
 a.throws(()=>m.appw.download(FIRST_BASE,"logs"),/Invalid archive type/);
 a.equal(m.writes.length,0);
});

test("without an exclusive site writer, the offline rollout model refuses even an initial read",async()=>{
 const m=mock();
 await a.rejects(m.launch({coordination:undefined}),/No exclusive writer/);
 a.equal(m.ops.length,0);a.equal(m.writes.length,0);
});
test("writer lease lost after validated staging blocks the switch",async()=>{
 const m=mock({loseOn:3});
 await a.rejects(m.launch(),/Exclusive site writer lost/);
 a.deepEqual(m.writes,[["stage","/deployments"]]);a.equal(m.current.deploymentId,FIRST_BASE);
});
test("known prior revision must still have real rollback source and output",async()=>{
 const m=mock({oldBackupMissing:true});
 await a.rejects(m.launch(),/Rollback output unavailable/);
 a.equal(m.writes.length,0);
});
test("manual same-release bootstrap needs previous active ID even without a marker",async()=>{
 const m=mock();
 await a.rejects(m.launch({manual:true}),/expected active ID/);a.equal(m.writes.length,0);
 await m.launch({manual:true,expectedActive:FIRST_BASE});
});
test("no rollback PATCH if another writer moved the active ID during backup readback",async()=>{
 const m=mock({badLive:true,drift:"rollback-read"});
 await a.rejects(m.launch(),/concurrent site change during backup readback/);
 a.equal(m.current.deploymentId,STRANGER);
 a.deepEqual(m.writes,[["stage","/deployments"],["switch",CANDIDATE]]);
});
test("portable all-17 asset receipt matches the existing Python signed draft checker",()=>{
 const f=fakeRelease(), here=dirname(fileURLToPath(import.meta.url));
 const p=resolve(here,"../");
 const payload={notes:f.canonical.body+"\r\n\r\n",assets:Object.fromEntries(f.canonical.assets.map(x=>[x.name,[x.id,x.size,x.digest]])),claim:f.claim};
 const code="import json,sys; import check_desktop as c; x=json.loads(sys.stdin.buffer.read()); r=x['claim']; print(c.site_receipt(r['tag'],r['desktopSha'],r['publicSha'],int(r['releaseId']),c.normalized(x['notes']),x['assets']))";
 const py=execFileSync(process.platform==="win32"?"python":"python3",["-c",code],{cwd:p,input:JSON.stringify(payload),encoding:"utf8"});
 a.equal(py.trim(),assetStamp({...f.canonical,body:payload.notes},f.claim.desktopSha));
 a.equal(py.trim(),f.claim.assetSha);
});
for(const [kind,alter,err] of [
 ["installer replaced",(f)=>{f.canonical.assets.find(x=>x.name.endsWith(".exe")).digest="sha256:"+"2".repeat(64);},/receipt does not match/],
 ["new asset ID",(f)=>{f.canonical.assets.find(x=>x.name.endsWith(".AppImage")).id=891;},/receipt does not match/],
 ["new asset size",(f)=>{f.canonical.assets.find(x=>x.name.endsWith(".rpm")).size+=1;},/receipt does not match/],
 ["missing digest",(f)=>{f.canonical.assets.find(x=>x.name.endsWith(".msi")).digest=null;},/asset/],
 ["changed public target",(f)=>{f.canonical.target_commitish="3".repeat(40);},/target URL\/commit mismatch/],
 ["changed prose",(f)=>{f.canonical.body+=" Unauthorized extra note.";},/receipt does not match/],
]){
 test("sealed release proof fails for "+kind,async()=>{
  const q=github();alter(q);
  await a.rejects(makeProof(q.claim,{fetcher:q.fetcher,token:PAT}),err);
 });
}
test("automatic provenance binds source to both published receipt and reviewed branch ancestry",()=>{
 const x=fakeRelease(), v={claim:x.claim,reviewedHead:"c".repeat(40),publicHead:x.claim.publicSha,runnerCommit:x.claim.publicSha,sealed:true,ancestor:true,tagCommit:x.claim.desktopSha};
 a.deepEqual(eligible(v),x.claim);
 a.throws(()=>eligible({...v,ancestor:false}),/approved private main history/);
 a.throws(()=>eligible({...v,tagCommit:"d".repeat(40)}),/signed desktop source/);
 a.throws(()=>eligible({...v,claim:{...x.claim,sourceSha:"d".repeat(40)}}),/reviewed checkout/);
 a.throws(()=>eligible({...v,publicHead:"d".repeat(40)}),/no longer current public main/);
});
test("manual dry source must be exact current private main even when older chosen SHA is an ancestor",()=>{
 const x=fakeRelease(), v={claim:x.claim,reviewedHead:"d".repeat(40),publicHead:"e".repeat(40),runnerCommit:"e".repeat(40),sealed:false,ancestor:true,tagCommit:""};
 a.throws(()=>eligible(v),/current reviewed private main tip/);
 a.equal(eligible({...v,claim:{...x.claim,sourceSha:v.reviewedHead}}).sourceSha,v.reviewedHead);
});
