import a from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";
import { BASE, sha } from "./release.mjs";

const PW=process.env.AXIOM_PLAYWRIGHT_MODULE;
a(PW&&path.isAbsolute(PW),"Pin and install Playwright outside the deploy secret step");
const { chromium }=createRequire(import.meta.url)(PW);
const HOME="https://axiom.ravva.su", gh="https://api.github.com/repos/Ravva/Axiom-releases/releases/latest";
const doc="/docs/schedule/automatic/", searchTitle="Поиск по документации";
const [mode,dir,proofPath,fixturePath]=process.argv.slice(2);
a.equal(mode,"preview","Only intercepted static QA is supported");
const dist=path.resolve(dir);
const p=JSON.parse(await fs.readFile(proofPath,"utf8"));
const release=JSON.parse(await fs.readFile(fixturePath,"utf8"));
const tag=p.marker.tag;
a.equal(release.tag_name,tag);
const byName=new Set(release.assets.map(x=>x.browser_download_url));
const args=["--disable-background-networking","--disable-sync","--no-proxy-server"];
args.push("--host-resolver-rules=MAP * ~NOTFOUND");
const browser=await chromium.launch({headless:true,args,...(process.env.AXIOM_CHROMIUM_PATH?{executablePath:process.env.AXIOM_CHROMIUM_PATH}:{})});
const fileName=u=>u.pathname.slice(1)+(u.pathname.endsWith("/")?"index.html":"");
const mediaType=f=>f.endsWith(".webm")?"video/webm":f.endsWith(".mp4")?"video/mp4":f.endsWith(".webp")?"image/webp":null;

async function attempt(theme,width,height){
 const c=await browser.newContext({colorScheme:theme,viewport:{width,height},locale:"ru-RU",timezoneId:"Europe/Moscow",serviceWorkers:"block"});
 const w=await c.newPage(), errors=[], responses=[];
 w.setDefaultTimeout(7500);
 let armed=false, unlock, seen;
 const held=new Promise(resolve=>seen=resolve);
 const gate=new Promise(resolve=>unlock=resolve);
 w.on("pageerror",err=>errors.push(err.message));
 w.on("response",r=>responses.push([new URL(r.url()).pathname,r.request().resourceType(),r.status(),r.headers()["content-type"]||""]));
 try{
 await c.routeWebSocket("**/*",request=>{errors.push("Unplanned WebSocket");request.close();});
 await c.route("**/*",async r=>{
  const q=r.request(), u=new URL(q.url());
  try{
   a.equal(q.method(),"GET");
   if(q.url()===gh)return r.fulfill({json:release,headers:{"access-control-allow-origin":HOME}});
   a.equal(u.origin,HOME);
   let k=fileName(u);
   if(!p.files[k]&&p.files[k+"/index.html"])k+="/index.html";
   a(p.files[k],k);
   if(armed&&/^_astro\/Docs\.[\w-]+\.js$/.test(k)){seen(k);await gate;}
   const abs=path.resolve(dist,k);
   a(abs.startsWith(dist+path.sep),k);
   const b=await fs.readFile(abs);a.equal(sha(b),p.files[k],k);
   const type=mediaType(k), rr=type?.startsWith("video")?q.headers().range?.match(/^bytes=(\d+)-(\d*)$/):null;
   if(rr){
    const from=Number(rr[1]),end=Math.min(rr[2]?Number(rr[2]):b.length-1,b.length-1);
    a(from<=end);
    return await r.fulfill({status:206,headers:{"content-type":type,"accept-ranges":"bytes","content-range":"bytes "+from+"-"+end+"/"+b.length},body:b.subarray(from,end+1)});
   }
   return type?await r.fulfill({headers:{"content-type":type},body:b}):await r.fulfill({path:abs});
  }catch(e){errors.push(e.message);await r.abort().catch(()=>{});}
 });
 let r=await w.goto(HOME+"/",{waitUntil:"load"});a.equal(r.status(),200);
 const hero=w.locator("figure[data-hero-demo]"), video=hero.locator("video");
 a.equal(await video.count(),1);
 a.equal((await w.locator("html").getAttribute("class")||"").split(/\s+/).includes("dark"),theme==="dark");
 a.equal(await w.evaluate(()=>document.documentElement.scrollWidth),width);
 await video.scrollIntoViewIfNeeded();
 const play=()=>w.waitForFunction(()=>{const v=document.querySelector("figure[data-hero-demo] video");return v?.currentTime>.08&&!v.paused&&!v.error;});
 try { await play(); } catch(err){
  const button=hero.getByRole("button",{name:/^(Смотреть|Продолжить|Повторить)$/});
  if(!(await button.isVisible()&&await button.isEnabled()))throw err;
  await button.click();await play();
 }
 const v=await video.evaluate(e=>({path:new URL(e.currentSrc).pathname,muted:e.muted,inline:e.playsInline}));
 a(v.muted&&v.inline&&v.path.includes("axiom-lesson-"+theme)&&p.files[v.path.slice(1)]);
 await hero.getByRole("button",{name:"Пауза",exact:true}).click();
 await w.waitForFunction(()=>document.querySelector("figure[data-hero-demo] video")?.paused);
 a(responses.some(([name,,code,mime])=>name===v.path&&[200,206].includes(code)&&/^video\/(webm|mp4)/.test(mime)));
 await w.locator("#theme-toggle").click();
 await w.waitForFunction(d=>document.documentElement.classList.contains("dark")!==d,theme==="dark");

 // Test the first visible server-rendered search control with JS deliberately held.
 // This proves the guard itself, not just a long sleep or a second click.
 armed=true;
 r=await w.goto(HOME+doc,{waitUntil:"commit"});a.equal(r.status(),200);
 const b=w.locator('button[aria-label="Поиск по документации"]'), d=w.getByRole("dialog",{name:searchTitle});
 await b.waitFor();
 let timer;
 const k=await Promise.race([held,new Promise((_,no)=>timer=setTimeout(()=>no(Error("Docs module not requested")),7200))]).finally(()=>clearTimeout(timer));
 a(await b.isDisabled());
 a.equal(await b.getAttribute("aria-busy"),"true");
 a.equal(await b.getAttribute("title"),"Поиск загружается…");
 a(await b.evaluate(e=>e.closest("astro-island")?.hasAttribute("ssr")));
 const box=await b.boundingBox();a(box);
 await w.mouse.click(box.x+box.width/2,box.y+box.height/2);
 a(!await d.isVisible());
 armed=false;unlock();
 await b.click();await d.waitFor();
 a.equal(await b.getAttribute("aria-busy"),"false");
 a(!await b.evaluate(e=>e.closest("astro-island")?.hasAttribute("ssr")));
 await d.locator("input").fill("журнал автозаполнения");
 await d.getByRole("option").filter({hasText:"/docs/schedule/automatic#"}).first().waitFor();
 await w.keyboard.press("Escape");
 await w.waitForFunction(n=>document.activeElement?.getAttribute("aria-label")===n,searchTitle);
 a(responses.some(([name,,code,mime])=>name==="/"+k&&code===200&&/javascript/i.test(mime)));
 a(responses.some(([,,code,mime])=>code===200&&/^text\/css/.test(mime)));
 a(responses.some(([name,,code,mime])=>name==="/api/search.json"&&code===200&&/^application\/json/.test(mime)));

 r=await w.goto(HOME+"/changelog/",{waitUntil:"load"});a.equal(r.status(),200);
 a.equal(await w.locator("article").first().getByRole("link").first().getAttribute("href"),BASE+"/tag/"+tag);
 r=await w.goto(HOME+"/download/",{waitUntil:"load"});a.equal(r.status(),200);
 await w.waitForFunction(t=>document.querySelector("#release-line")?.textContent?.includes(t),tag.slice(1));
 const links=await w.locator("[data-os] a").evaluateAll(z=>z.map(e=>e.href));
 a.equal(new Set(links).size,7);a(links.every(u=>byName.has(u)),JSON.stringify(links));
 a.equal(errors.length,0,JSON.stringify(errors));
 a(responses.every(([, ,status])=>status<400),JSON.stringify(responses.filter(([, ,status])=>status>=400)));
 console.log(mode,theme,width,"Hero playback/pause, theme, cold first click+index, MIME, compact layout, changelog, 7 downloads");
 }finally{unlock();await c.close();}
}
try {
 for(const theme of ["dark","light"])for(const [w,h] of [[1440,900],[360,825]])await attempt(theme,w,h);
}finally{await browser.close();}
