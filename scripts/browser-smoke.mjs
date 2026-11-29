import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const sleep=ms=>new Promise(ok=>setTimeout(ok,ms));
const root=path.resolve("dist/pages");
const evidence=path.resolve("evidence/browser");
await mkdir(evidence,{recursive:true});
let server,chrome,socket,profile,send;
const errors=[];
const mime={".html":"text/html",".css":"text/css",".js":"text/javascript",
 ".json":"application/json",".svg":"image/svg+xml",".woff2":"font/woff2"};
const serverPort=await new Promise((resolve,reject)=>{
  server=createServer(async(req,res)=>{
    try{
      const url=new URL(req.url,"http://localhost");
      if(!url.pathname.startsWith("/gategame/")){res.writeHead(404);res.end();return;}
      const file=path.resolve(root,decodeURIComponent(url.pathname.slice(10))||"index.html");
      if(!file.startsWith(root+path.sep)){res.writeHead(403);res.end();return;}
      const body=await readFile(file);
      res.writeHead(200,{"Content-Type":mime[path.extname(file)]||"application/octet-stream"});
      res.end(body);
    }catch{res.writeHead(404);res.end();}
  });
  server.once("error",reject);
  server.listen(0,"127.0.0.1",()=>resolve(server.address().port));
});
function findChrome(){
  for(const name of ["google-chrome","google-chrome-stable","chromium","chromium-browser"]){
    try{return execFileSync("which",[name],{encoding:"utf8"}).trim();}catch{}
  }
  throw Error("Chrome missing from GitHub runner");
}
async function evaluate(js){
  const response=await send("Runtime.evaluate",{expression:js,returnByValue:true,awaitPromise:true});
  if(response.exceptionDetails)throw Error("Browser JS exception: "+JSON.stringify(response.exceptionDetails));
  return response.result?.value;
}
async function waitFor(js,maxMs=17000){
  const deadline=Date.now()+maxMs;
  while(Date.now()<deadline){if(await evaluate(js))return;await sleep(100);}
  throw Error("Timed out waiting for "+js);
}
async function clickButton(label){
  const js="(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes("+JSON.stringify(label)+")&&x.getClientRects().length>0&&getComputedStyle(x).visibility!=='hidden');if(!b||b.disabled)return false;b.click();return true})()";
  assert.equal(await evaluate(js),true,"Button missing: "+label);
  await sleep(85);
}
async function screenshot(name){
  const image=await send("Page.captureScreenshot",{format:"png",captureBeyondViewport:true});
  await writeFile(path.join(evidence,name+".png"),Buffer.from(image.data,"base64"));
}
async function fullRound(preset,name,expectedCleared=25,expectedScore=null){
  await clickButton(preset);
  await clickButton("2× Rápido");
  assert.equal(await evaluate("document.querySelector('.pace button[aria-pressed=true]')?.textContent.includes('2× Rápido')"),true);
  await clickButton("Iniciar turno");
  await waitFor("document.querySelector('.metrics article:first-child strong')?.textContent!=='00:00'",7000);
  await screenshot(name+"-running");
  try {
    await waitFor("!!document.querySelector('section.debrief')",90000);
    await waitFor("document.activeElement?.classList.contains('debrief')",3000);
    assert.equal(await evaluate("document.querySelector('.debrief')?.getAttribute('role')"),"region",
      "Debrief must be navigable as a named landmark without claiming an untrapped modal");
    assert.equal(await evaluate("document.querySelector('.debrief')?.getAttribute('aria-labelledby')"),"gateflow-debrief-title");
  } catch (error) {
    console.error("BROWSER_TIMEOUT_DIAGNOSTICS "+JSON.stringify(await evaluate("(()=>({time:document.querySelector('.metrics article:first-child strong')?.textContent,header:document.querySelector('.top-actions')?.textContent,objective:document.querySelector('.objective')?.textContent.slice(0,250),errors:document.querySelector('.toolbar')?.textContent.slice(0,160)}))()")));
    await screenshot(name+"-timeout");
    throw error;
  }
  const data=await evaluate("(()=>({score:Number(document.querySelector('.debrief-copy strong')?.textContent),cleared:document.querySelector('.debrief-copy')?.textContent,layout:document.querySelector('.toolbar .label')?.textContent}))()");
  assert.ok(Number.isInteger(data.score)&&data.score>=0&&data.score<=1000,JSON.stringify(data));
  if(expectedScore!==null)assert.equal(data.score,expectedScore,`Score changed in ${name} without reviewed baseline update`);
  assert.match(data.cleared,new RegExp(expectedCleared+"/28"),"Passenger count unexpected");
  const feed=await evaluate("[...document.querySelectorAll('.incident-feed ol > li')].map(x=>x.textContent.slice(0,120))");
  assert.ok(feed.length<=3,`The feed promises the latest three events, but ${name} left ${feed.length} DOM rows: ${JSON.stringify(feed)}`);
  const delta=await evaluate("document.querySelector('.round-delta')?.textContent||''");
  if(name==="08-r04")assert.match(await evaluate("document.querySelector('.next-experiment')?.textContent||''"),
    /Restamos 15[,.]48 s.*aterrizó más tarde/i,"R04 must explain its 15.48-second scoring subtraction");
  if(name==="09-r05")assert.match(await evaluate("document.querySelector('.next-experiment')?.textContent||''"),
    /Sumamos 6[,.]28 s.*aterrizó antes/i,"R05 must explain why scoring adds 6.28 seconds");
  if(name==="02-guided")assert.equal(delta,"","First result has no previous-round comparison");
  if(name==="04-serpentine")assert.match(delta,/72 puntos menos/,"Second round must compare to Guided 868");
  if(name==="05-open-floor")assert.match(delta,/Mejoraste 137 puntos/,"Third round must compare to Serpentine 796");
  if(name==="08-r04"||name==="09-r05")assert.equal(delta,"","Changing missions must reset comparison baseline");
  await screenshot(name+"-debrief");
  console.info("BROWSER_ROUND "+JSON.stringify({preset,score:data.score,detail:data.cleared,layout:data.layout}));
}
try{
  profile=await mkdtemp(path.join(tmpdir(),"gateflow-ci-"));
  let chromeDiagnostics="";
  chrome=spawn(findChrome(),["--headless=new","--no-sandbox","--disable-dev-shm-usage",
    "--disable-gpu","--no-first-run","--disable-background-networking",
    "--remote-allow-origins=*","--remote-debugging-port=0",
    "--user-data-dir="+profile,"about:blank"],{stdio:["ignore","ignore","pipe"]});
  chrome.stderr?.on("data",(chunk)=>{chromeDiagnostics=(chromeDiagnostics+String(chunk)).slice(-6000);});
  let port=0;
  for(let i=0;i<400;i++){
    try{port=Number((await readFile(path.join(profile,"DevToolsActivePort"),"utf8")).split("\n")[0]);if(port>0)break;}catch{}
    if(chrome.exitCode!==null)throw Error("Chrome exited before CDP initialized. "+chromeDiagnostics);
    await sleep(100);
  }
  if(!port)throw Error("CDP port not ready after 40 seconds. "+chromeDiagnostics);
  const targets=await(await fetch("http://127.0.0.1:"+port+"/json")).json();
  const target=targets.find(t=>t.type==="page");
  assert.ok(target?.webSocketDebuggerUrl);
  socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok,fail)=>{
    socket.addEventListener("open",ok,{once:true});
    socket.addEventListener("error",fail,{once:true});
  });
  let nextId=0;
  const pending=new Map();
  socket.addEventListener("message",event=>{
    let msg;try{msg=JSON.parse(event.data)}catch{return}
    if(msg.id&&pending.has(msg.id)){
      const p=pending.get(msg.id);
      clearTimeout(p.timeout);pending.delete(msg.id);
      if(msg.error)p.reject(Error(msg.error.message));
      else p.resolve(msg.result);
    }
    if(msg.method==="Runtime.exceptionThrown")errors.push("JS "+JSON.stringify(msg.params.exceptionDetails?.text));
    if(msg.method==="Network.loadingFailed"&&!msg.params.canceled)errors.push("NETWORK "+msg.params.errorText);
  });
  send=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++nextId;
    const timeout=setTimeout(()=>{pending.delete(id);reject(Error("CDP command timeout "+method));},30000);
    pending.set(id,{resolve,reject,timeout});
    socket.send(JSON.stringify({id,method,params}));
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  // Speed up only the CI browser's wall clock. Simulation DT and seed remain unchanged.
  await send("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await send("Page.addScriptToEvaluateOnNewDocument",{source:
    "const originalInterval=window.setInterval.bind(window);window.__gateflowFreezeTimers=false;window.setInterval=(fn,ms,...args)=>originalInterval((...values)=>{if(!window.__gateflowFreezeTimers)fn(...values);},Math.min(ms,10),...args);"});
  await send("Page.navigate",{url:"http://127.0.0.1:"+serverPort+"/gategame/"});
  await waitFor("document.querySelector('h1')?.textContent==='Gateflow'");
  await screenshot("01-desktop-build");
  assert.equal(await evaluate("document.documentElement.lang"),"es-PE");
  assert.equal(await evaluate("document.querySelectorAll('.game-canvas').length"),1);
  for(const speed of ["½ Lento","1× Normal","2× Rápido"]){
    await clickButton(speed);
    assert.equal(await evaluate("document.querySelector('.pace button[aria-pressed=true]')?.textContent.includes("+JSON.stringify(speed)+")"),true);
  }
  const startLayout=await evaluate("document.querySelector('.toolbar .label')?.textContent");
  await clickButton("Serpentina");
  const otherLayout=await evaluate("document.querySelector('.toolbar .label')?.textContent");
  assert.notEqual(startLayout,otherLayout,"Preset did not change the layout");
  await clickButton("División guiada");
  // A clear corridor is the mathematical control: a single interior belt
  // increases the affected starting route length by two cells. Guided already
  // has detours, so an arbitrary extra belt may correctly change no summary.
  await clickButton("Espacio libre");
  // A brand-new player sees a measurable, non-scoring A* access preview.
  // One actual canvas edit must update that preview and be undoable; all
  // metrics, model geometry and saved baseline must return after Undo.
  const beforeWorkshop = await evaluate("document.querySelector('.toolbar .label')?.textContent");
  const routeBefore = await evaluate("document.querySelector('.route-preview')?.textContent");
  assert.ok(routeBefore.includes("28/28"), "Preflight access preview is not present on first visit");
  assert.equal(await evaluate("document.querySelector('.layout-history button')?.disabled"),true,
    "Undo must be unavailable before any actual edit");
  const tapWorkshopPost=async (x,y=10)=>{
    const script="(()=>{const c=document.querySelector('.game-canvas'),b=c.getBoundingClientRect();"+
      "const x="+x+",y="+y+",px=52+x*58+(y-5.5)*1.8,py=1160-(11-y)*40;"+
      "c.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:b.left+px/920*b.width,clientY:b.top+py/1240*b.height}));return true;})()";
    await evaluate(script);await sleep(70);
  };
  await tapWorkshopPost(0);await tapWorkshopPost(1);
  const afterWorkshop = await evaluate("document.querySelector('.toolbar .label')?.textContent");
  assert.notEqual(afterWorkshop,beforeWorkshop,"The player's belt edit must modify real geometry");
  assert.notEqual(await evaluate("document.querySelector('.route-preview')?.textContent"),routeBefore,
    "A* access preview must react to a belt that changes a shortest route");
  await clickButton("Deshacer");
  assert.equal(await evaluate("document.querySelector('.toolbar .label')?.textContent"),beforeWorkshop,
    "Undo failed to restore the exact starting layout");
  assert.equal(await evaluate("document.querySelector('.route-preview')?.textContent"),routeBefore,
    "Undo left a stale preview");
  await clickButton("Rehacer");
  assert.equal(await evaluate("document.querySelector('.toolbar .label')?.textContent"),afterWorkshop,
    "Redo failed to restore the edited layout");
  await clickButton("Deshacer");
  assert.equal(await evaluate("document.querySelector('.toolbar .label')?.textContent"),beforeWorkshop);
  await clickButton("División guiada");
  assert.equal(await evaluate("document.querySelector('.layout-history button')?.disabled"), true,
    "Changing preset must clear irrelevant Undo history");
  // Run→Running must lock layout in the same render even at exact t=0.
  // Freeze only the CI wall-clock dispatch, never the simulation DT or seed.
  await evaluate("window.__gateflowFreezeTimers=true");
  await clickButton("Iniciar turno");
  assert.equal(await evaluate("document.querySelector('.metrics article:first-child strong')?.textContent"),"00:00");
  assert.equal(await evaluate("document.querySelector('.presets button')?.disabled"),true,
    "The player must not edit the preset at zero elapsed time in a running turn");
  assert.equal(await evaluate("document.querySelector('.layout-history button')?.disabled"),true,
    "Preflight Undo must not bypass the scored-run layout lock");
  assert.equal(await evaluate("document.querySelector('.route-preview')"),null,
    "Preflight preview must not masquerade as live routing after start");
  await clickButton("Pausar turno");
  assert.equal(await evaluate("document.querySelector('.metrics article:first-child strong')?.textContent"),"00:00");
  assert.match(await evaluate("document.querySelector('.top-actions')?.textContent"),/en pausa/);
  assert.equal(await evaluate("document.querySelector('.presets button')?.disabled"),true,"Pausing before tick 1 unlocked a started run");
  assert.equal(await evaluate("document.querySelector('.route-preview')"),null);
  await clickButton("Reanudar turno");
  await evaluate("window.__gateflowFreezeTimers=false");
  await clickButton("Pausar turno");
  const paused=await evaluate("document.querySelector('.metrics article:first-child strong')?.textContent");
  await sleep(200);
  assert.equal(await evaluate("document.querySelector('.metrics article:first-child strong')?.textContent"),paused);
  await clickButton("Reiniciar turno");
  assert.equal(await evaluate("document.querySelector('.metrics article:first-child strong')?.textContent"),"00:00");
  // A tab switch is an actual lifecycle transition, not a background score
  // opportunity. Exercise the DOM event and assert the visible clock freezes.
  await clickButton("Iniciar turno");
  await waitFor("document.querySelector('.metrics article:first-child strong')?.textContent!=='00:00'");
  await evaluate("Object.defineProperty(document,'visibilityState',{value:'hidden',configurable:true});document.dispatchEvent(new Event('visibilitychange'))");
  await waitFor("document.querySelector('.top-actions')?.textContent.includes('en pausa')");
  const hiddenClock = await evaluate("document.querySelector('.metrics article:first-child strong')?.textContent");
  await sleep(150);
  assert.equal(await evaluate("document.querySelector('.metrics article:first-child strong')?.textContent"),hiddenClock,
    "Backgrounding advanced the player clock instead of automatically pausing");
  assert.match(await evaluate("document.querySelector('.toolbar')?.textContent||''"),/pausado automáticamente/);
  await evaluate("delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'))");
  await clickButton("Reiniciar turno");
  await fullRound("División guiada","02-guided");
  // Finished is a read-only snapshot. Otherwise the debrief can retain an old
  // score while a new layout fingerprint is silently edited behind the panel.
  const finishedFingerprint = await evaluate("document.querySelector('.toolbar .label')?.textContent");
  const finishedScore = await evaluate("document.querySelector('.debrief-copy strong')?.textContent");
  assert.equal(await evaluate("document.querySelector('.game-canvas')?.getAttribute('role')"),"img",
    "Completed canvas must cease being an interactive editing surface");
  assert.equal(await evaluate("document.querySelector('.game-canvas')?.tabIndex"),-1,
    "Keyboard focus must not enter a hidden finished-round canvas editor");
  assert.equal(await evaluate("document.querySelector('.mobile-post-actions .select-post')?.disabled"),true,
    "Precise-post control must not edit a completed score");
  const clickFinishedPost = async (x) => {
    const expr="(()=>{const c=document.querySelector('.game-canvas'),b=c.getBoundingClientRect();"+
      "const x="+x+",y=10,px=52+x*58+(y-5.5)*1.8,py=1160-(11-y)*40;"+
      "c.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:b.left+px/920*b.width,clientY:b.top+py/1240*b.height}));return true;})()";
    await evaluate(expr);
    await sleep(40);
  };
  await clickFinishedPost(0);
  await clickFinishedPost(1);
  assert.equal(await evaluate("document.querySelector('.toolbar .label')?.textContent"),finishedFingerprint,
    "Late post edits corrupted the completed layout fingerprint and challenge provenance");
  assert.equal(await evaluate("document.querySelector('.debrief-copy strong')?.textContent"),finishedScore,
    "Late post edits must not leave the score bound to a different layout");
  const decisions = await evaluate("([...document.querySelectorAll('.ops-counters span')].map(e=>e.textContent))");
  assert.ok(decisions.some(x=>/decisiones de quedarse/.test(x)),"Queue-stay choices are hidden from the player");
  const counts = decisions.filter((x)=>/cambios de fila|decisiones de quedarse/.test(x)).map((x)=>{
    const match = x.trim().match(/^([0-9]+) /);
    assert.ok(match,"Unparseable visible queue decision counter: "+JSON.stringify(x));
    return Number(match[1]);
  });
  assert.equal(counts.length,2,"Expected both visible stay and switch counts");
  assert.equal(counts[0]+counts[1],53,
    "The UI must expose all 53 stage choices, not just successful lane switches");
  await evaluate("document.querySelector('.score-ledger summary')?.click()");
  await screenshot("03-score-ledger");
  await clickButton("Copiar desafío");
  await fullRound("Serpentina","04-serpentine");
  await fullRound("Espacio libre","05-open-floor");
  await clickButton("R04 · Las maletas cantoras");
  assert.equal(await evaluate("document.querySelector('.round-picker button[aria-pressed=true]')?.textContent.includes('R04')"),true);
  assert.equal(await evaluate("document.querySelectorAll('.flight-timeline span').length"),4);
  assert.match(await evaluate("document.querySelector('.metrics article:first-child small')?.textContent"),/ajuste −15[,.]48 s/);
  await fullRound("División guiada","08-r04",25,856);
  await clickButton("R05 · Dos vuelos, una pista");
  assert.equal(await evaluate("document.querySelectorAll('.flight-timeline span').length"),2);
  assert.match(await evaluate("document.querySelector('.metrics article:first-child small')?.textContent"),/ajuste \+6[,.]28 s/,
    "R05 has not yet started; +6.28 is a rule adjustment, not elapsed time");
  await fullRound("Espacio libre","09-r05",24,810);
  await clickButton("R06 · La fila que respira");
  assert.match(await evaluate("document.querySelector('.contract')?.textContent||''"),
    /respiro desde 00:14.*retirar UNA cinta visible/,
    "Instructions must disclose R06's one exceptional allowed live removal");
  assert.equal(await evaluate("document.querySelectorAll('.flight-timeline span').length"),4);
  assert.match(await evaluate("document.querySelector('.breath-banner')?.textContent"),/0\/1 usado.*Disponible desde 00:14/);
  await fullRound("Serpentina","12-r06-no-breath",25,833);

  // Responsive acceptance: one real game page, four selectable missions, 12
  // reference device sizes, and three window/zoom modes. These CDP viewports
  // are emulations: they do not certify real Safari, OS fullscreen, or pinch zoom.
  const devices = [
    {id:"iphone-x",width:375,height:812,touch:true},
    {id:"iphone-13",width:390,height:844,touch:true},
    {id:"iphone-max",width:430,height:932,touch:true},
    {id:"pixel-7",width:412,height:915,touch:true},
    {id:"galaxy-s22",width:360,height:780,touch:true},
    {id:"galaxy-fold",width:280,height:653,touch:true},
    {id:"ipad-mini",width:768,height:1024,touch:true},
    {id:"ipad-air",width:820,height:1180,touch:true},
    {id:"ipad-pro",width:1024,height:1366,touch:true},
    {id:"laptop-13",width:1280,height:800,touch:false},
    {id:"laptop-15",width:1440,height:900,touch:false},
    {id:"desktop",width:1920,height:1080,touch:false},
  ];
  function modes(device) {
    const zoom = device.width >= 768 ? 2 : 1.25;
    return [
      {id:"full-window",width:device.width,height:device.height},
      {id:"windowed",width:Math.floor(device.width*.78),height:Math.floor(device.height*.75)},
      {id:"zoom-equivalent",width:Math.floor(device.width/zoom),height:Math.floor(device.height/zoom)},
      {id:"zoom-out-equivalent",width:Math.floor(device.width*1.25),height:Math.floor(device.height*1.25)},
      ...(device.touch ? [{id:"landscape",width:device.height,height:device.width}] : []),
    ];
  }
  async function setViewport(device,mode) {
    await send("Emulation.setDeviceMetricsOverride",{
      width:mode.width,height:mode.height,deviceScaleFactor:device.touch ? 2:1,
      mobile:device.touch,
      screenWidth:mode.width,screenHeight:mode.height,
    });
    await sleep(100);
  }
  async function geometry(phase,id) {
    const d=await evaluate("(()=>{"
      +"const w=innerWidth,root=document.documentElement,detail=document.querySelector('.debrief'),"
      +"map=document.querySelector('.canvas-wrap'),dpad=document.querySelector('.mobile-post-controls');"
      +"const visible=e=>e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';"
      +"const rect=e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};"
      +"const mobile=matchMedia('(max-width:720px)').matches;"
      +"const actions=[...document.querySelectorAll('.top-actions button,.toolbar-controls button,.mobile-post-controls button,.debrief-actions button,.run,.score-ledger summary')].filter(visible);"
      +"return {width:w,scrollWidth:root.scrollWidth,mobile,actions:actions.length,"
      +"offscreen:actions.filter(e=>{const r=rect(e);return r.left< -3||r.right>w+3}).map(e=>({text:e.getAttribute('aria-label')||e.textContent.slice(0,28),box:rect(e)})).slice(0,8),"
      +"short:mobile?actions.filter(e=>{const r=rect(e);return r.width<43.5||r.height<43.5}).map(e=>({text:e.getAttribute('aria-label')||e.textContent.slice(0,28),box:rect(e)})).slice(0,8):[],"
      +"debrief:visible(detail)?rect(detail):null,map:visible(map)?rect(map):null,"
      +"metricOverlaps:[...document.querySelectorAll('.metrics article')].map((card,i)=>{const a=card.querySelector('strong'),b=card.querySelector('small');if(!a||!b)return null;const u=rect(a),v=rect(b);const collide=u.right>v.left+1&&v.right>u.left+1&&u.bottom>v.top+1&&v.bottom>u.top+1;return collide?{index:i,clock:u,caption:v}:null}).filter(Boolean),"
      +"earlyRun:visible(document.querySelector('.mobile-run-early'))?rect(document.querySelector('.mobile-run-early')):null,"
      +"dpad:visible(dpad)?rect(dpad):null};})()");
    assert.ok(d.width>0,id+" zero browser viewport");
    assert.ok(d.scrollWidth<=d.width+3,id+" document horizontal overflow: "+JSON.stringify(d));
    assert.deepEqual(d.offscreen,[],id+" actionable element beyond viewport: "+JSON.stringify(d));
    assert.deepEqual(d.metricOverlaps,[],id+" score-caption collision: "+JSON.stringify(d));
    assert.deepEqual(d.short,[],id+" undersized touch target: "+JSON.stringify(d));
    if(phase==="debrief" && d.mobile) {
      assert.ok(d.debrief&&d.debrief.left>=-2&&d.debrief.right<=d.width+2,
        id+" mobile debrief offscreen "+JSON.stringify(d));
    }
    if(phase==="intro" && d.mobile) {
      assert.ok(d.dpad && d.dpad.width<=d.width+2,
        id+" missing or overflowing mobile precision controls "+JSON.stringify(d));
      assert.ok(d.earlyRun && d.earlyRun.height>=44 && d.earlyRun.bottom<=d.map.top+3,
        id+" mobile Start/Pause/Resume must be reachable above the tall map "+JSON.stringify(d));
    }
    console.info("RESPONSIVE_MATRIX "+JSON.stringify({phase,id,...d}));
  }
  // Completed R06 debrief, including its actual score, must remain accessible
  // before any subsequent mode or mission changes.
  for(const device of devices)for(const mode of modes(device)){
    const id=device.id+"-"+mode.id;
    await setViewport(device,mode);
    await geometry("debrief",id);
    await screenshot("matrix-"+id+"-debrief");
    if(device.touch && mode.width<=360) {
      const result=await evaluate("(()=>{const s=document.querySelector('.debrief');if(!s)return null;s.scrollTop=s.scrollHeight;const bounds=s.getBoundingClientRect();const actions=[...s.querySelectorAll('.debrief-actions button')];const boxes=actions.map(b=>b.getBoundingClientRect());return {scrollTop:s.scrollTop,scrollHeight:s.scrollHeight,clientHeight:s.clientHeight,visible:boxes.every(b=>b.top>=bounds.top-2&&b.bottom<=bounds.bottom+2),buttons:actions.length};})()");
      assert.ok(result?.buttons===3&&result.visible,id+" debrief share/retry buttons unreachable after scroll: "+JSON.stringify(result));
      await screenshot("matrix-"+id+"-debrief-bottom");
      await evaluate("document.querySelector('.debrief').scrollTop=0");
    }
  }
  await clickButton("Ajustar diseño");
  assert.equal(await evaluate("document.querySelector('.game-canvas')?.getAttribute('role')"),"application",
    "Only the explicit Finished → Editing transition may re-enable the canvas");
  assert.equal(await evaluate("document.querySelector('.mobile-post-actions .select-post')?.disabled"),false,
    "Post editing must become available again after leaving the debrief");
  const missionCases=[
    ["Turno clásico","Turno clásico",0],
    ["R04 · Las maletas cantoras","R04",4],
    ["R05 · Dos vuelos, una pista","R05",2],
    ["R06 · La fila que respira","R06",4],
  ];
  for(const device of devices)for(const mode of modes(device)){
    const id=device.id+"-"+mode.id;
    await setViewport(device,mode);
    for(const [button,active,waves] of missionCases) {
      await clickButton(button);
      assert.equal(await evaluate("document.querySelector('.round-picker button[aria-pressed=true]')?.textContent.includes("+JSON.stringify(active)+")"),true,id+" mission selection "+button);
      assert.equal(await evaluate("document.querySelectorAll('.flight-timeline span').length"),waves,id+" mission flight schedule "+button);
      await geometry("intro",id+"-"+active);
    }
    assert.match(await evaluate("document.querySelector('.breath-banner')?.textContent||''"),/0\/1 usado/,id+" R06 token missing");
    await clickButton("Serpentina");
    await clickButton("½ Lento");
    assert.equal(await evaluate("document.querySelector('.pace button[aria-pressed=true]')?.textContent.includes('½ Lento')"),true,id+" pace toggle");
    await clickButton("Iniciar turno");
    await clickButton("Pausar turno");
    await clickButton("Reiniciar turno");
    assert.equal(await evaluate("document.querySelector('.metrics article:first-child strong')?.textContent"),"00:00",id+" reset");
    await screenshot("matrix-"+id+"-intro");
  }
  console.info("RESPONSIVE_MATRIX_PASS devices="+devices.length+
    " variants="+devices.reduce((n,d)=>n+modes(d).length,0)+
    " mission_cases="+missionCases.length);
  await send("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await sleep(150);
  const width=await evaluate("({viewport:window.innerWidth,document:document.documentElement.scrollWidth})");
  assert.ok(width.document<=width.viewport+3,"Mobile viewport overflow "+JSON.stringify(width));
  const shortTargets=await evaluate("([...document.querySelectorAll('.debrief-actions button,.top-actions button,.toolbar-controls button,.run,.score-ledger summary')].filter(x=>getComputedStyle(x).display!=='none'&&x.getBoundingClientRect().height<43.5).map(x=>({text:x.textContent,height:x.getBoundingClientRect().height})))");
  assert.deepEqual(shortTargets,[],"Small touch targets in mobile view "+JSON.stringify(shortTargets));
  await screenshot("06-mobile-debrief");
  // A friend's URL is NOT permission to replace the player's personal layout.
  // Seed a non-empty local design and verify it survives import, editing and exit.
  const personalLayout = JSON.stringify([[{from:"2:3",to:"3:3"}],[]]);
  await evaluate("localStorage.setItem('gateflow-layout-v2',"+JSON.stringify(personalLayout)+")");
  await send("Page.navigate",{url:"http://127.0.0.1:"+serverPort+"/gategame/?layout=G1&beat=947"});
  await waitFor("document.querySelector('.challenge-ribbon')?.textContent.includes('947')");
  await waitFor("document.querySelector('.temporary-layout-note')?.textContent.includes('RETO TEMPORAL')");
  assert.equal(await evaluate("localStorage.getItem('gateflow-layout-v2')"),personalLayout,
    "Opening a shared challenge silently erased the personal saved belt design");
  await screenshot("07-shared-challenge");
  // Keyboard-equivalent mobile D-pad bypasses sub-44px map post spacing.
  const mobileButton = async (label) => {
    const expression="(()=>{const b=[...document.querySelectorAll('.mobile-post-controls button')].find(x=>x.getAttribute('aria-label')==="+JSON.stringify(label)+");if(!b||b.disabled)return false;b.click();return true})()";
    assert.equal(await evaluate(expression),true,"Mobile post control missing: "+label);
    await sleep(85);
  };
  const mobileButtons = await evaluate("([...document.querySelectorAll('.mobile-post-controls button')].map(b=>({label:b.getAttribute('aria-label'),height:b.getBoundingClientRect().height,width:b.getBoundingClientRect().width})))");
  assert.equal(mobileButtons.length,6,"Expected D-pad, zone and post selection");
  assert.ok(mobileButtons.every(b=>b.width>=43.5&&b.height>=43.5),JSON.stringify(mobileButtons));
  const emptyFingerprint = await evaluate("document.querySelector('.toolbar .label')?.textContent");
  await mobileButton("Seleccionar poste enfocado");
  await mobileButton("Mover al poste de arriba");
  await mobileButton("Seleccionar poste enfocado");
  const changedFingerprint = await evaluate("document.querySelector('.toolbar .label')?.textContent");
  assert.notEqual(emptyFingerprint,changedFingerprint,"D-pad did not create a belt");
  assert.match(await evaluate("document.querySelector('.toolbar')?.textContent"),/Cinta de borde conectada/);
  await screenshot("08-mobile-post-precision");
  await mobileButton("Seleccionar poste enfocado");
  await mobileButton("Mover al poste de abajo");
  await mobileButton("Seleccionar poste enfocado");
  assert.equal(await evaluate("document.querySelector('.toolbar .label')?.textContent"),emptyFingerprint,"D-pad did not remove the belt");
  await mobileButton("Cambiar zona del plano");
  assert.match(await evaluate("document.querySelector('.mobile-post-control-heading')?.textContent"),/seguridad/i);
  assert.equal(await evaluate("localStorage.getItem('gateflow-layout-v2')"),personalLayout,
    "Editing the temporary challenge unexpectedly persisted it over the personal map");
  await clickButton("Volver a mi plano");
  await waitFor("document.querySelector('.temporary-layout-note')===null && !new URL(location.href).searchParams.has('layout')");
  assert.equal(await evaluate("localStorage.getItem('gateflow-layout-v2')"),personalLayout,
    "Returning to the saved map failed to preserve the original");
  assert.notEqual(await evaluate("document.querySelector('.toolbar .label')?.textContent"),emptyFingerprint,
    "Return-to-personal did not restore the nonempty saved geometry");
  await send("Page.navigate",{url:"http://127.0.0.1:"+serverPort+"/gategame/?layout=G1&beat=947&round=r04&rules=waves-1"});
  await waitFor("document.querySelector('.challenge-ribbon')?.textContent.includes('947') && document.querySelector('.round-picker button[aria-pressed=true]')?.textContent.includes('R04')");
  assert.equal(await evaluate("localStorage.getItem('gateflow-layout-v2')"),personalLayout);
  await screenshot("10-round-shared-challenge");
  // Explicit saves must fail visibly if browser privacy settings deny writes.
  await evaluate("window.__nativeSetItem=Storage.prototype.setItem;Storage.prototype.setItem=function(){throw new DOMException('blocked','SecurityError')}");
  await clickButton("Guardar este plano");
  assert.match(await evaluate("document.querySelector('.toolbar')?.textContent||''"),/No se pudo guardar/,
    "An unsuccessful save must not tell the player it succeeded");
  assert.equal(await evaluate("!!document.querySelector('.temporary-layout-note')"),true,
    "Denied save must keep the challenge temporary");
  assert.equal(await evaluate("localStorage.getItem('gateflow-layout-v2')"),personalLayout,
    "Denied save corrupted the original personal map");
  await evaluate("Storage.prototype.setItem=window.__nativeSetItem");
  // Only an explicit, successful "Guardar" authorizes replacing the saved map.
  await clickButton("Guardar este plano");
  await waitFor("localStorage.getItem('gateflow-layout-v2')==='[[],[]]'");
  assert.equal(await evaluate("document.querySelector('.temporary-layout-note')"),null,
    "Saved design should no longer advertise a temporary draft");
  assert.equal(await evaluate("new URL(location.href).searchParams.has('layout')"),false,
    "Successful save left stale challenge import URL");
  await send("Page.reload",{ignoreCache:true});
  await waitFor("document.querySelector('.route-preview')?.textContent.includes('28/28')");
  await sleep(150);
  assert.equal(await evaluate("!!document.querySelector('.challenge-ribbon')"),false,"Saved personal map reopened the old challenge");
  await send("Page.navigate",{url:"http://127.0.0.1:"+serverPort+"/gategame/?layout=G1&beat=1000&round=r04&rules=waves-1"});
  await waitFor("document.querySelector('.challenge-ribbon')?.textContent.includes('igualar')");
  assert.match(await evaluate("document.querySelector('.toolbar')?.textContent||''"),/igualar los 1000 puntos máximos/,
    "Receiving the maximum possible score must not instruct an impossible beat-1000 win");
  await screenshot("11-perfect-shared-challenge");
  await send("Page.navigate",{url:"http://127.0.0.1:"+serverPort+"/gategame/?layout=G1&beat=947&round=r04&rules=wrong"});
  await waitFor("document.querySelector('.toolbar')?.textContent.includes('versión de reglas desconocida')");
  assert.equal(await evaluate("!!document.querySelector('.challenge-ribbon')"),false);
  await send("Page.navigate",{url:"http://127.0.0.1:"+serverPort+"/gategame/?layout=G1&beat=1001"});
  await waitFor("document.querySelector('h1')?.textContent==='Gateflow'");
  await sleep(200);
  assert.equal(await evaluate("!!document.querySelector('.challenge-ribbon')"),false);

  // A challenge with both directed encodings of one physical belt used to
  // pass layout validation despite providing zero additional corridor blockage.
  const physicalA = 1 * 15 + 1, physicalB = 1 * 15 + 2, postCount = 15 * 12;
  const physicalDuplicateCode = "G1." +
    (physicalA * postCount + physicalB).toString(36).toUpperCase() + "." +
    (physicalB * postCount + physicalA).toString(36).toUpperCase();
  await send("Page.navigate", {url: "http://127.0.0.1:" + serverPort +
    "/gategame/?layout=" + physicalDuplicateCode + "&beat=947"});
  await waitFor("document.querySelector('h1')?.textContent==='Gateflow'");
  await sleep(200);
  assert.equal(await evaluate("!!document.querySelector('.challenge-ribbon')"), false,
    "Reciprocal duplicate geometry must not create a comparable challenge");
  // Choosing a new preset explicitly exits the challenge, including its URL.
  // Otherwise the stale query silently re-imports the friend's layout on reload.
  await send("Page.navigate",{url:"http://127.0.0.1:"+serverPort+"/gategame/?layout=G1&beat=947"});
  await waitFor("!!document.querySelector('.challenge-ribbon')");
  await clickButton("Serpentina");
  const leftChallenge = await evaluate("({temporary:!!document.querySelector('.temporary-layout-note'),challenge:!!document.querySelector('.challenge-ribbon'),urlHasLayout:new URL(location.href).searchParams.has('layout')})");
  assert.deepEqual(leftChallenge,{temporary:false,challenge:false,urlHasLayout:false},
    "Preset exit left challenge state or URL provenance stale");
  const exitLayout = await evaluate("document.querySelector('.toolbar .label')?.textContent");
  await send("Page.reload",{ignoreCache:true});
  await waitFor("document.querySelector('h1')?.textContent==='Gateflow'");
  await waitFor("document.querySelector('.toolbar .label')?.textContent==="+JSON.stringify(exitLayout));
  assert.equal(await evaluate("!!document.querySelector('.challenge-ribbon')"),false,
    "Reload unexpectedly reopened an exited challenge");
  // A real same-origin second browsing context changes personal storage.
  // This event must never mutate the current board or overwrite the other tab.
  const foreignLayout = JSON.stringify([[{from:"2:3",to:"3:3"}],[]]);
  await evaluate("(()=>{const frame=document.createElement('iframe');frame.hidden=true;document.body.appendChild(frame);frame.contentWindow.localStorage.setItem('gateflow-layout-v2',"+JSON.stringify(foreignLayout)+");return true})()");
  await waitFor("!!document.querySelector('.layout-conflict')");
  assert.equal(await evaluate("document.querySelector('.toolbar .label')?.textContent"),exitLayout);
  await clickButton("Espacio libre");
  assert.equal(await evaluate("localStorage.getItem('gateflow-layout-v2')"),foreignLayout,"A stale tab overwrote another browsing context");
  await clickButton("Cargar plano guardado");
  await waitFor("!document.querySelector('.layout-conflict')");
  assert.equal(await evaluate("localStorage.getItem('gateflow-layout-v2')"),foreignLayout);
  assert.notEqual(await evaluate("document.querySelector('.toolbar .label')?.textContent"),exitLayout);
  assert.equal(errors.length,0,errors.join("\n"));
  console.info("BROWSER_SMOKE_PASS commit="+JSON.parse(await readFile(path.join(root,"version.json"),"utf8")).sourceRevision);
}finally{
  try{socket?.close();}catch{}
  try{chrome?.kill();}catch{}
  try{server?.close();}catch{}
  if(profile)await rm(profile,{recursive:true,force:true}).catch(()=>{});
}
