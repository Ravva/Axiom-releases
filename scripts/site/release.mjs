import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const REPO = "Ravva/Axiom-releases";
export const BASE = "https://github.com/" + REPO + "/releases";
const TARGET = "https://api.github.com/repos/" + REPO + "/releases";
const CDN = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
export const TAG = /^v(?:0|[1-9]\d{0,6})(?:\.(?:0|[1-9]\d{0,6})){2}$/;
const HEX64 = /^[0-9a-f]{64}$/;
export const HEX40 = /^[0-9a-f]{40}$/;
export const DEPLOY_ID = /^[a-z0-9]{20}$/;
export const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
export class StaleRelease extends Error { }
export function receipt(i) {
 assert(TAG.test(i.tag)&&/^[1-9]\d{0,15}$/.test(String(i.releaseId)), "Invalid release tag or ID");
 assert(HEX40.test(i.sourceSha)&&HEX40.test(i.desktopSha)&&HEX40.test(i.publicSha)
  &&HEX64.test(i.updaterSha)&&HEX64.test(i.assetSha), "Immutable source and full signed asset receipt required");
 assert(!i.expectedActive || DEPLOY_ID.test(i.expectedActive), "Invalid expected active deployment");
 return {tag:i.tag,releaseId:String(i.releaseId),sourceSha:i.sourceSha,desktopSha:i.desktopSha,
  publicSha:i.publicSha,updaterSha:i.updaterSha,assetSha:i.assetSha};
}
export function fromEnv(e=process.env) {
 return receipt({tag:e.AXIOM_TAG,releaseId:e.AXIOM_RELEASE_ID,sourceSha:e.AXIOM_SITE_SHA,desktopSha:e.AXIOM_DESKTOP_SHA,
  publicSha:e.AXIOM_PUBLIC_SHA,updaterSha:e.AXIOM_UPDATER_SHA,assetSha:e.AXIOM_ASSET_SHA});
}
export function compareTags(a,b) {
 assert(TAG.test(a)&&TAG.test(b));
 const x=a.slice(1).split(".").map(Number), y=b.slice(1).split(".").map(Number);
 return (x[0]-y[0]) || (x[1]-y[1]) || (x[2]-y[2]);
}
export function routes(tag) {
 assert(TAG.test(tag));
 const v=tag.slice(1), exe="Axiom_"+v+"_x64-setup.exe", img="Axiom_"+v+"_amd64.AppImage";
 return {
  "windows-x86_64":exe,"windows-x86_64-nsis":exe,"windows-x86_64-msi":"Axiom_"+v+"_x64_en-US.msi",
  "darwin-x86_64":"Axiom_x64.app.tar.gz","darwin-x86_64-app":"Axiom_x64.app.tar.gz",
  "darwin-aarch64":"Axiom_aarch64.app.tar.gz","darwin-aarch64-app":"Axiom_aarch64.app.tar.gz",
  "linux-x86_64":img,"linux-x86_64-appimage":img,"linux-x86_64-deb":"Axiom_"+v+"_amd64.deb",
  "linux-x86_64-rpm":"Axiom-"+v+"-1.x86_64.rpm"
 };
}
export function assetStamp(j, desktopSha) {
 const notes=j.body.replaceAll("\r\n","\n").replace(/\n+$/,"");
 const items=j.assets.map(x=>{
  assert(Number.isSafeInteger(x.id)&&x.id>0&&Number.isSafeInteger(x.size)&&x.size>0,"Invalid asset ID/size");
  assert(/^sha256:[a-f0-9]{64}$/.test(x.digest),"Public asset digest unavailable; refuse unsealed build");
  return [x.name,String(x.id),String(x.size),x.digest];
 }).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
 assert(new Set(items.map(x=>x[1])).size===items.length,"Nonunique release asset ID");
 return sha(JSON.stringify(["axiom-site-verified-desktop-v2",j.tag_name,desktopSha,j.target_commitish,String(j.id),sha(notes),items]));
}
function identity(j, claim) {
 assert(j&&j.tag_name===claim.tag&&String(j.id)===claim.releaseId&&!j.draft&&!j.prerelease&&j.published_at, "Release identity/status is not public");
 assert(j.html_url===BASE+"/tag/"+claim.tag&&j.target_commitish===claim.publicSha,"GitHub release target URL/commit mismatch");
}
async function request(fetcher,url,opts={}) {
 const r=await fetcher(url,{ redirect:"error", signal:AbortSignal.timeout(16000), headers:{"Cache-Control":"no-cache",...opts} });
 assert(r.ok,"Public GitHub HTTP "+r.status+" for "+new URL(url).pathname);
 return r;
}
export async function makeProof(raw, {fetcher=globalThis.fetch, token="", history=false}={}) {
 const claim=receipt(raw), h={Accept:"application/vnd.github+json",...(token?{Authorization:"Bearer "+token}:{})};
 const get=async p=>(await request(fetcher,TARGET+p,h)).json();
 const last=await get("/latest");
 if (last.tag_name!==claim.tag || String(last.id)!==claim.releaseId) throw new StaleRelease("Requested public GitHub release is no longer Latest");
 identity(last,claim);
 const exact=await get("/"+claim.releaseId);
 identity(exact,claim);
 assert(last.published_at===exact.published_at&&last.body===exact.body&&typeof exact.body==="string"&&exact.body.trim(), "GitHub release readback differs");
 const targets=routes(claim.tag), n=[...new Set(Object.values(targets))], v=claim.tag.slice(1);
 const names=new Set([...n,...n.map(x=>x+".sig"),"Axiom_"+v+"_aarch64.dmg","Axiom_"+v+"_x64.dmg","latest.json"]);
 assert(names.size===17&&exact.assets?.length===17, "Expected current full signed asset set");
 const prefix=BASE+"/download/"+claim.tag+"/";
 for(const a of exact.assets){
  assert(names.delete(a.name)&&a.state==="uploaded"&&a.size>0&&/^sha256:[0-9a-f]{64}$/.test(a.digest), "Incomplete or unexpected release asset");
  assert(a.browser_download_url===prefix+a.name, "Noncanonical asset path");
 }
 assert.equal(exact.assets.find(a=>a.name==="latest.json").digest,"sha256:"+claim.updaterSha);
 assert.equal(assetStamp(exact,claim.desktopSha),claim.assetSha,"All-17 signed-public-asset receipt does not match");
 assert.equal(assetStamp(last,claim.desktopSha),claim.assetSha,"Latest asset receipt differs from exact release");
 async function manifest(url) {
  let res=await fetcher(url,{redirect:"manual",headers:{"Cache-Control":"no-cache"},signal:AbortSignal.timeout(16000)});
  for(let i=0;i<2&&[301,302,307,308].includes(res.status);i++){
   const to=new URL(res.headers.get("location")||"",url);
   assert(to.protocol==="https:"&&(!to.port)&&(!to.username)&&(!to.password)&&((to.origin==="https://github.com"&&to.href===prefix+"latest.json")||CDN.has(to.hostname)), "Unexpected updater redirect");
   url=to.href;
   res=await fetcher(url,{redirect:"manual",headers:{"Cache-Control":"no-cache"},signal:AbortSignal.timeout(16000)});
  }
  assert(res.ok&&!(Number(res.headers.get("content-length"))>1024*1024), "Public latest.json unavailable/too large");
  const b=Buffer.from(await res.arrayBuffer());
  assert(b.length<=1024*1024&&sha(b)===claim.updaterSha, "Public updater bytes differ from verified Publish");
  return JSON.parse(b.toString("utf8"));
 }
 const m=await manifest(BASE+"/latest/download/latest.json");
 assert(m.version===v&&m.platforms&&Object.keys(m.platforms).length===11,"Wrong updater version/routes");
 for(const [key,file] of Object.entries(targets)) {
  const part=m.platforms[key];
  assert(part?.url===prefix+file&&typeof part.signature==="string"&&part.signature.trim(),"Unverified platform route");
 }
 const date=Object.fromEntries(new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Moscow",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date(exact.published_at)).map(x=>[x.type,x.value]));
 const result={claim,latest:exact,date:date.year+"-"+date.month+"-"+date.day};
 if(history) {
  const list=await get("?per_page=30");
  assert(Array.isArray(list)&&list.length<=30);
  const seen=new Set([claim.tag]);
  result.snapshot=[exact,...list.filter(x=>{
   if(x.draft||x.prerelease||!TAG.test(x.tag_name)||seen.has(x.tag_name))return false;
   assert(compareTags(x.tag_name,claim.tag)<0,"History contains a newer public release");
   seen.add(x.tag_name);
   return true;
  })].map(({tag_name,name,published_at,body,html_url,draft,prerelease})=>{
   assert(html_url===BASE+"/tag/"+tag_name&&typeof published_at==="string");
   return {tag_name,name:name||tag_name,published_at,body:body||"",html_url,draft,prerelease};
  });
 }
 return result;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url) {
 const file=process.argv[2];
 const p=await makeProof(fromEnv(),{token:process.env.GH_READ_TOKEN,history:!!file});
 if(file){
  await writeFile(file,JSON.stringify(p.snapshot)+"\n",{flag:"wx"});
  if(process.argv[3]) await writeFile(process.argv[3],JSON.stringify(p.latest)+"\n",{flag:"wx"});
  if(process.env.GITHUB_ENV) await writeFile(process.env.GITHUB_ENV,"AXIOM_SITE_RELEASE_SNAPSHOT="+file+"\nAXIOM_SITE_RELEASE_TAG="+p.claim.tag+"\nAXIOM_SITE_RELEASE_DATE="+p.date+"\n",{flag:"a"});
 }
 console.log("Verified public Latest",p.claim.tag,p.claim.releaseId,p.claim.updaterSha);
}
