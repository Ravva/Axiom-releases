import { BASE, assetStamp, routes, sha } from "./release.mjs";

export function fakeRelease(tag = "v0.9.0", earlier = "v0.8.9") {
 const prefix=BASE+"/download/"+tag+"/", v=tag.slice(1);
 const paths=routes(tag), unique=[...new Set(Object.values(paths))];
 const notes="Тестовый выпуск Axiom, только для изолированной проверки.";
 const latestJson=JSON.stringify({
  version:v,notes,pub_date:"2026-12-16T04:30:14.000Z",
  platforms:Object.fromEntries(Object.entries(paths).map(([k,f])=>[k,{url:prefix+f,signature:"TEST_ONLY_FIXTURE_NOT_A_SIGNATURE"}]))
 });
 const updaterSha=sha(latestJson), releaseId="284";
 const claim={tag,releaseId,sourceSha:"b".repeat(40),desktopSha:"b".repeat(40),publicSha:"a".repeat(40),updaterSha};
 const all=[...unique,...unique.map(x=>x+".sig"),"Axiom_"+v+"_aarch64.dmg","Axiom_"+v+"_x64.dmg","latest.json"];
 const canonical={
  id:Number(releaseId),tag_name:tag,name:"Тестовый Axiom "+tag,body:notes,draft:false,prerelease:false,target_commitish:claim.publicSha,
  published_at:"2026-12-16T04:30:14Z",html_url:BASE+"/tag/"+tag,
  assets:all.map((name,i)=>({name,id:700+i,state:"uploaded",size:name==="latest.json"?Buffer.byteLength(latestJson):100,
   digest:"sha256:"+(name==="latest.json"?updaterSha:"1".repeat(64)),browser_download_url:prefix+name}))
 };
 claim.assetSha=assetStamp(canonical,claim.desktopSha);
 const old={...canonical,id:283,tag_name:earlier,name:"Тестовый Axiom "+earlier,html_url:BASE+"/tag/"+earlier,published_at:"2026-12-14T16:52:33Z"};
 return {claim,latestJson,canonical,snapshot:[canonical,old]};
}
