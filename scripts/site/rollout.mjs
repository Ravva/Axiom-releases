import assert from "node:assert/strict";
import { receipt, compareTags, DEPLOY_ID, sha, TAG } from "./release.mjs";

// This is an offline transition model. It has no production adapter, origin or key.
export const LANDING = "https://landing.fixture.invalid";
export const FIRST_BASE = "a1111111111111111111";
const RELEASE_MARK = "/.well-known/axiom-site-release.json";
const hex=/^[0-9a-f]{64}$/;
const pathId = id => {assert(DEPLOY_ID.test(id),"Invalid deployment ID");return id;};
const checkType = d => {pathId(d.$id);assert(d.resourceId==="site"&&d.resourceType==="sites","Wrong deployment target");return d;};
const consistent = d => [d.$id,d.name,d.framework,d.adapter,d.enabled,d.installCommand,d.buildCommand,d.outputDirectory,d.buildRuntime,d.deploymentRetention,d.providerRepositoryId].join("\u001F");
const observed = d => [consistent(d),d.deploymentId,d.latestDeploymentId,d.latestDeploymentStatus,d.$updatedAt].join("\u001E");
const pathFile = p => {assert(/^\/(?!\/)[A-Za-z0-9._/-]*$/.test(p)&&!p.split("/").includes(".."));return p;};
const core = ["/","/changelog/","/docs/","/docs/start/","/docs/schedule/automatic/","/docs/schedule/manual/","/docs/reports/","/download/","/api/search.json","/sitemap.xml",RELEASE_MARK];
const baseChecks = ["/","/changelog/","/docs/"];
const entry = p => p.slice(1)+(p.endsWith("/")?"index.html":"");
const same = (a,b) => JSON.stringify(a)===JSON.stringify(b);

function markerLike(x) {
 assert(x?.format===2&&hex.test(x.contentSha),"Unverified deployed marker");
 assert.deepEqual(Object.keys(x).sort(),["assetSha","contentSha","desktopSha","format","publicSha","releaseId","sourceSha","tag","updaterSha"]);
 receipt(x);
 return x;
}
function markerEquals(a,b) {return a&&Object.keys(b).every(k=>a[k]===b[k]);}
async function publicRequest(fetcher,path,allowMissing=false) {
 const r=await fetcher(LANDING+pathFile(path),{
  redirect:"error", headers:{"Cache-Control":"no-cache","Accept-Encoding":"identity"},signal:AbortSignal.timeout(12000)
 });
 if(allowMissing&&r.status===404)return null;
 assert(r.ok,"Public site HTTP "+r.status+" "+path);
 return r;
}
async function pubHashes(fetcher,paths) {
 const values=await Promise.all(paths.map(async p => {
  const x=await publicRequest(fetcher,p);
  assert(!(Number(x.headers.get("content-length"))>5*1024*1024));
  const b=Buffer.from(await x.arrayBuffer());
  assert(b.length>0&&b.length<5*1024*1024);
  return [p,sha(b)];
 }));
 return Object.fromEntries(values);
}
async function publicMarker(fetcher) {
 const r=await publicRequest(fetcher,RELEASE_MARK,true);
 return r?markerLike(await r.json()):null;
}
async function findUpload(appw,proof) {
 const matches=[];
 const seen=new Set();
 let total=null;
 for(let offset=0;offset<=1000;offset+=100){
  const page=await appw.list(offset);
  if(total===null)total=page.total;
  assert.equal(page.total,total,"Deployment list changed during idempotence check");
  for(const d of page.deployments) {
   checkType(d);
   assert(!seen.has(d.$id),"Duplicated deployment during readback");
   seen.add(d.$id);
   if(d.sourceSize!==proof.archiveSize)continue;
   if(sha(await appw.download(d.$id,"source"))===proof.archiveSha)matches.push(d);
  }
  if(seen.size===total)break;
  assert.equal(page.deployments.length,100,"Incomplete deployment list");
 }
 assert.equal(seen.size,total,"Could not verify every idempotence candidate");
 assert(matches.length<=1,"Multiple identical deployments; use manual recovery");
 return matches[0];
}
function oldStamp(d){
 return [d.$id,d.status,d.sourceSize,d.buildSize].join("\u001E");
}
export async function rollout(options) {
 assert(options?.mode==="model"&&typeof options.fetcher==="function","Offline rollout model has no network adapter");
 assert(typeof options.coordination?.exclusive==="function","No exclusive writer; activation unavailable");
 return options.coordination.exclusive(async held=>{
  assert(typeof held==="function"&&await held(),"Exclusive site writer is not verified");
  return step({...options,held});
 });
}
async function step({held,appw,claim,artifact,proof,latest,verifyArchives,preview,live,manual=false,expectedActive="",fetcher,sleep,log=()=>{}}) {
 const requireHeld=async()=>assert(await held(),"Exclusive site writer lost; refuse write");
 assert(typeof sleep==="function");
 if(manual)assert(DEPLOY_ID.test(expectedActive),"Manual recovery needs the expected active ID, even without a site marker");
 const approved=receipt({...claim,expectedActive});
 assert(markerEquals(markerLike(proof.marker),approved),"Build proof does not match approved release");
 assert.equal(artifact.length,proof.archiveSize);
 assert.equal(sha(artifact),proof.archiveSha);
 assert(core.every(p=>hex.test(proof.files[entry(p)])),"Protected site routes not in build proof");
 const before=await appw.site();
 await latest();
 const prior=await publicMarker(fetcher);
 if(!prior) assert.equal(before.deploymentId,FIRST_BASE,"Unknown unmarked baseline");
 if(prior){
  const cmp=compareTags(prior.tag,approved.tag);
  assert(cmp<=0,"A newer site is already active");
  if(cmp===0){
   assert(prior.releaseId===approved.releaseId&&prior.updaterSha===approved.updaterSha,"Same tag, different trusted desktop identity");
   if(prior.sourceSha===approved.sourceSha) {
    assert(markerEquals(prior,proof.marker),"Same approved source generated different content; require a new source revision");
    await publicExact();
    await live(proof);
    assert.equal(observed(await appw.site()),observed(before),"Concurrent change during no-op check");
    return {result:"no-op",active:before.deploymentId,proof:proof.archiveSha};
   }
   assert(expectedActive,"This desktop release already has a different approved site; require explicit previous ID");
  }
 }
 if(expectedActive) assert.equal(before.deploymentId,expectedActive,"Expected active ID no longer current");
 const old=await appw.deployment(before.deploymentId);
 assert(old.status==="ready"&&old.sourceSize>0&&old.buildSize>0,"Previous deployment is not ready for rollback");
 const oldCode=await appw.download(old.$id,"source"), oldBuild=await appw.download(old.$id,"output");
 assert.equal(oldCode.length,old.sourceSize,"Rollback source unavailable");
 assert.equal(oldBuild.length,old.buildSize,"Rollback output unavailable");
 const oldCodeSha=sha(oldCode),oldBuildSha=sha(oldBuild);
 const oldHashes=await pubHashes(fetcher,baseChecks);
 assert.equal(observed(await appw.site()),observed(before),"Concurrent change before staging");
 await latest();
 let d=await findUpload(appw,proof);
 if(!d){
  assert.equal(observed(await appw.site()),observed(before),"Concurrent change during deployment search");
  await latest();
  await requireHeld();
  assert.equal(observed(await appw.site()),observed(before),"Concurrent change after staging lease check");
  try { d=await appw.stage(artifact); }
  catch {
   // Never repeat POST on a missing ACK, even on a transient connection failure.
   for(let i=0;i<3&&!d;i++){await sleep(2500);d=await findUpload(appw,proof);}
   assert(d,"Upload response uncertain; verify Appwrite state before any new run. No retry performed.");
  }
 }
 assert.notEqual(d.$id,before.deploymentId);
 assert.equal(d.activate,false,"Not an inactive deployment");
 for(let i=0;i<40;i++){
  d=await appw.deployment(d.$id);
  if(d.status==="ready"&&d.screenshotLight&&d.screenshotDark&&d.buildLogs?.includes("Screenshot capturing finished.")&&!/Screenshot capturing failed/i.test(d.buildLogs))break;
  assert(!["failed","error","canceled"].includes(d.status),"Inactive deployment failed; active site unchanged");
  await sleep(2500);
 }
 assert(d.status==="ready"&&d.activate===false&&d.screenshotLight&&d.screenshotDark&&d.buildSize>0&&d.buildLogs?.includes("Screenshot capturing finished.")&&!/Screenshot capturing failed/i.test(d.buildLogs),"Inactive deployment lacks verified readiness and screenshots");
 assert.equal(d.sourceSize,proof.archiveSize);
 const a=await appw.download(d.$id,"source"), out=await appw.download(d.$id,"output");
 assert.equal(sha(a),proof.archiveSha);
 assert.equal(out.length,d.buildSize);
 await verifyArchives(a,out,proof);
 await preview(proof);
 const inactivity=Date.now()-Date.parse(d.$createdAt);
 assert(Number.isFinite(inactivity)&&inactivity>=-5000,"Invalid deployment creation time");
 if(inactivity<90000)await sleep(90000-inactivity);
 const ready=await appw.site();
 assert(consistent(ready)===consistent(before)&&ready.deploymentId===before.deploymentId&&ready.latestDeploymentId===d.$id&&ready.latestDeploymentStatus==="ready","Concurrent site change before activation");
 assert.equal(oldStamp(await appw.deployment(old.$id)),oldStamp(old),"Rollback evidence changed");
 assert.equal(sha(await appw.download(old.$id,"source")),oldCodeSha,"Rollback source bytes changed");
 assert.equal(sha(await appw.download(old.$id,"output")),oldBuildSha,"Rollback output bytes changed");
 assert(same(await pubHashes(fetcher,baseChecks),oldHashes),"Public baseline changed");
 await latest();
 await requireHeld();
 assert.equal(observed(await appw.site()),observed(ready),"Site changed during final activation fence");
 log("Switch only axiom public site",d.$id,"rollback",old.$id);
 let ack;
 try{ ack=await appw.switch(d.$id); }
 catch{ /* With missing ACK, reconcile exact readback; never blindly repeat a PATCH. */ }
 const active=await appw.site();
 assert(active.deploymentId===d.$id&&active.latestDeploymentId===d.$id&&active.latestDeploymentStatus==="ready"&&consistent(active)===consistent(before),"Uncertain or changed activation. Do not retry automatically.");
 if(ack)assert(ack.$id==="site"&&ack.deploymentId===active.deploymentId&&ack.$updatedAt===active.$updatedAt,"Activation ACK conflicts with actual state");
 try{
  await publicExact();
  await live(proof);
  await latest();
  assert.equal(observed(await appw.site()),observed(active),"Concurrent change after activation");
  return {result:"active",active:active.deploymentId,at:active.$updatedAt,rollback:old.$id,proof:proof.archiveSha,outputSha:sha(out)};
 }catch(err){
  assert.equal(observed(await appw.site()),observed(active),"Refuse rollback over a concurrent site change");
  assert.equal(oldStamp(await appw.deployment(old.$id)),oldStamp(old),"Rollback evidence changed");
  assert.equal(sha(await appw.download(old.$id,"source")),oldCodeSha,"Rollback source bytes changed");
  assert.equal(sha(await appw.download(old.$id,"output")),oldBuildSha,"Rollback output bytes changed");
  await requireHeld();
  assert.equal(observed(await appw.site()),observed(active),"Refuse rollback over a concurrent site change during backup readback");
  let rolled;
  try { rolled=await appw.switch(old.$id); }catch{ /* Same single write/readback policy. */ }
  const check=await appw.site();
  assert(check.deploymentId===old.$id&&check.latestDeploymentId===d.$id&&consistent(check)===consistent(before),"Rollback uncertain; verify manually");
  if(rolled)assert(rolled.$id==="site"&&rolled.deploymentId===old.$id&&rolled.$updatedAt===check.$updatedAt,"Rollback ACK conflicts with state");
  assert(same(await pubHashes(fetcher,baseChecks),oldHashes),"Rollback public proof failed");
  log("Known good site restored",old.$id);
  throw new Error("Live checks failed; restored verified previous deployment",{cause:err});
 }
 async function publicExact(){
  const pages=Object.keys(proof.files).filter(p=>p.endsWith("index.html")||/^_astro\/.*\.(webm|mp4|webp|css|js)$/.test(p)).map(p=>"/"+p.replace(/index\.html$/,""));
  const ur=[...new Set([...core,...pages])].sort();
  for(let i=0;i<ur.length;i+=6)for(const [p,h] of Object.entries(await pubHashes(fetcher,ur.slice(i,i+6)))) assert.equal(h,proof.files[entry(p)],"Public bytes differ "+p);
 }
}
