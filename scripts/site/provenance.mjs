import a from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { HEX40, receipt } from "./release.mjs";

export function eligible({ claim, reviewedHead, publicHead, runnerCommit, sealed, ancestor, tagCommit }) {
 const r=receipt(claim);
 a(HEX40.test(reviewedHead)&&HEX40.test(publicHead)&&HEX40.test(runnerCommit),"Unverified source origin");
 a.equal(runnerCommit,publicHead,"Workflow runner is no longer current public main");
 a(ancestor,"Site source is not in approved private main history");
 if(sealed) {
  a.equal(tagCommit,r.desktopSha,"Private release tag does not match the signed desktop source");
  a.equal(r.sourceSha,r.desktopSha,"Automatic site source differs from the reviewed checkout bound by Publish");
  a.equal(r.publicSha,runnerCommit,"Automatic call not from the publish workflow's sealed public SHA");
 } else {
  a.equal(r.sourceSha,reviewedHead,"Manual dry source must be the current reviewed private main tip");
 }
 return r;
}
const command=(cwd,...args)=>execFileSync("git",args,{cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:20000}).trim();
const origin=(cwd,name)=>{
 const target=command(cwd,"remote","get-url","origin");
 a(["https://github.com/"+name,"https://github.com/"+name+".git"].includes(target),"Unexpected repo origin");
};
function noExecutionCheck(cwd,r) {
 // Using Git only to prove ancestry. Checked-out source has not yet been run.
 try {
  command(cwd,"merge-base","--is-ancestor",r.sourceSha,"HEAD");
  return true;
 }catch { return false; }
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url) {
 a.equal(process.env.GITHUB_REPOSITORY,"Ravva/Axiom-releases");
 a.equal(process.env.GITHUB_REF,"refs/heads/main");
 const sealed=process.env.AXIOM_SEALED_CALL==="true";
 const pub=resolve(process.argv[2]), priv=resolve(process.argv[3]), claim=receipt({
  tag:process.env.AXIOM_TAG,releaseId:process.env.AXIOM_RELEASE_ID,sourceSha:process.env.AXIOM_SITE_SHA,
  desktopSha:process.env.AXIOM_DESKTOP_SHA,publicSha:process.env.AXIOM_PUBLIC_SHA,
  updaterSha:process.env.AXIOM_UPDATER_SHA,assetSha:process.env.AXIOM_ASSET_SHA
 });
 origin(pub,"Ravva/Axiom-releases");
 origin(priv,"Ravva/Axiom");
 const publicHead=command(pub,"ls-remote","--exit-code","origin","refs/heads/main").split("\t")[0];
 const runnerCommit=command(pub,"rev-parse","HEAD");
 a.equal(runnerCommit,process.env.GITHUB_SHA);
 a.equal(command(priv,"symbolic-ref","--short","HEAD"),"main");
 const reviewedHead=command(priv,"rev-parse","HEAD");
 a.equal(command(priv,"rev-parse","refs/remotes/origin/main"),reviewedHead);
 const tagCommit=sealed?command(priv,"rev-parse","refs/tags/"+claim.tag+"^{commit}"):"";
 eligible({claim,reviewedHead,publicHead,runnerCommit,sealed,ancestor:noExecutionCheck(priv,claim),tagCommit});
 command(priv,"checkout","--detach",claim.sourceSha);
 a.equal(command(priv,"rev-parse","HEAD"),claim.sourceSha);
 const tauri=JSON.parse(readFileSync(resolve(priv,"src-tauri/tauri.conf.json"),"utf8"));
 a.equal(tauri.version,claim.tag.slice(1));
 console.log("Pinned site source in private main",claim.sourceSha,"on current releases main",runnerCommit,"dry-only");
}
