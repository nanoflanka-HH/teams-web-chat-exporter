"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

async function main() {
  const edge = process.argv[2] || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  assert.ok(fs.existsSync(edge), "Supply an installed Chromium browser executable as the first argument.");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "workassistant-collector-smoke-"));
  const downloadRoot = path.join(profile, "downloads");
  fs.mkdirSync(downloadRoot);
  fs.mkdirSync(path.join(profile, "Default"));
  fs.writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({ download: { default_directory: downloadRoot, prompt_for_download: false, directory_upgrade: true } }));
  const extension = path.resolve(__dirname, "..", "extension");
  const manifest = JSON.parse(fs.readFileSync(path.join(extension, "manifest.json"), "utf8"));
  const semanticLayout = process.env.WORKASSISTANT_CHAT_LAYOUT === "semantic";
  const browser = spawn(edge, ["--headless=new", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-sync",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, `--disable-extensions-except=${extension}`, `--load-extension=${extension}`, "about:blank"
  ], { stdio: "ignore" });
  const exited = new Promise(resolve => browser.once("exit", resolve));
  let socket;
  let exitError;
  browser.on("error", error => { exitError = error; });
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) {
      if (exitError) throw exitError;
      if (browser.exitCode !== null) throw new Error(`Browser exited early: ${browser.exitCode}`);
      await wait(100);
    }
    assert.ok(fs.existsSync(portFile), "Browser DevTools did not start.");
    const port = fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0];
    const info = await fetch(`http://127.0.0.1:${port}/json/version`).then(response => response.json());
    socket = new WebSocket(info.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true }); });
    let nextId = 0;
    const pending = new Map();
    socket.addEventListener("message", event => {
      const message = JSON.parse(event.data);
      if (!pending.has(message.id)) return;
      const { resolve, reject, timer } = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(timer);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    });
    function cdp(method, params = {}, sessionId) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timed out: ${method}`)); }, 8000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    }
    let worker;
    for (let i = 0; i < 80 && !worker; i++) {
      const targets = await cdp("Target.getTargets");
      for (const candidate of targets.targetInfos.filter(target => target.type === "service_worker" && target.url.endsWith("/background.js"))) {
        const attachedWorker = await cdp("Target.attachToTarget", { targetId: candidate.targetId, flatten: true });
        const details = await cdp("Runtime.evaluate", { expression: "chrome.runtime.getManifest().name", returnByValue: true }, attachedWorker.sessionId);
        await cdp("Target.detachFromTarget", { sessionId: attachedWorker.sessionId });
        if (details.result?.value === "Work Assistant - Minimal Teams Collector") { worker = candidate; break; }
      }
      if (!worker) await wait(100);
    }
    assert.ok(worker, "Extension service worker did not load. This browser may block unpacked extensions.");
    const extensionUrl = new URL(worker.url);
    const extensionOrigin = `${extensionUrl.protocol}//${extensionUrl.host}`;
    const created = await cdp("Target.createTarget", { url: `${extensionOrigin}/popup.html` });
    const attached = await cdp("Target.attachToTarget", { targetId: created.targetId, flatten: true });
    const sessionId = attached.sessionId;
    await cdp("Emulation.setDeviceMetricsOverride", { width: 560, height: 600, deviceScaleFactor: 1, mobile: false }, sessionId);
    await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] }, sessionId);
    async function evaluate(expression) {
      const result = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    }
    async function screenshot(suffix) {
      if (!process.argv[3]) return;
      const destination = path.parse(path.resolve(process.argv[3]));
      const image = await cdp("Page.captureScreenshot", { format: "png" }, sessionId);
      fs.writeFileSync(path.join(destination.dir, `${destination.name}${suffix}.png`), Buffer.from(image.data, "base64"));
    }
    for (let i = 0; i < 50; i++) {
      if (await evaluate("document.getElementById('status')?.textContent.includes('首次確認')")) break;
      await wait(100);
    }
    assert.equal(await evaluate("document.title"), "Teams 訊息工作台");
    assert.equal((await evaluate("chrome.runtime.sendMessage({type:'AUTO_STATE'})")).ok, true);
    await evaluate("document.getElementById('start').click()");
    await wait(100);
    assert.match(await evaluate("document.getElementById('status').textContent"), /SCAN_CONSENT_REQUIRED/);
    assert.equal(await evaluate("document.getElementById('status').getAttribute('role')"), "alert");
    const blocked = await evaluate(`new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('No CSP event')),2000);document.addEventListener('securitypolicyviolation',e=>{clearTimeout(timer);resolve(e.violatedDirective);},{once:true});fetch('https://blocked.invalid/').catch(()=>{});})`);
    assert.equal(blocked,"connect-src");
    await evaluate("globalThis.uiAction=run(()=>new Promise(resolve=>{globalThis.finishUiAction=resolve;}));true");
    assert.equal(await evaluate("Array.from(document.querySelectorAll('button')).every(b=>b.disabled)"),true);
    await evaluate("(async()=>{finishUiAction();await uiAction;return true;})()");
    for (const width of [560,360,320]) {
      await cdp("Emulation.setDeviceMetricsOverride",{width,height:600,deviceScaleFactor:1,mobile:false},sessionId);
      assert.equal(await evaluate("document.documentElement.scrollWidth<=innerWidth"),true,`overflow ${width}`);
      assert.equal(await evaluate("Array.from(document.querySelectorAll('button')).every(b=>b.getBoundingClientRect().height>=36)"),true);
    }
    await cdp("Emulation.setEmulatedMedia",{features:[{name:"prefers-color-scheme",value:"dark"},{name:"prefers-reduced-motion",value:"reduce"}]},sessionId);
    assert.equal(await evaluate("getComputedStyle(document.body).backgroundColor"),"rgb(16, 24, 39)");
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.status-dot')).animationName"),"none");
    await screenshot("-automatic");
    const layoutTarget = await cdp("Target.createTarget", {url:"about:blank"});
    const layoutSession = (await cdp("Target.attachToTarget", {targetId:layoutTarget.targetId,flatten:true})).sessionId;
    async function layoutEval(expression) {
      const result = await cdp("Runtime.evaluate", {expression,awaitPromise:true,returnByValue:true}, layoutSession);
      assert.equal(result.exceptionDetails,undefined,JSON.stringify(result.exceptionDetails));
      return result.result.value;
    }
    await layoutEval(fs.readFileSync(path.join(extension,"policy.js"),"utf8") + "\n" + fs.readFileSync(path.join(extension,"diagnostics.js"),"utf8") + "\nglobalThis.CollectorSession={account:()=> 'synthetic'};\n" + fs.readFileSync(path.join(extension,"dom.js"),"utf8"));
    const layoutCases = [
      ['classic', '<button data-tid="chat-list-item" data-conversation-id="19:classic@thread.v2">Synthetic</button>', ['19:classic@thread.v2']],
      ['prefixed encoded ID', '<div role="tree" aria-label="Chats"><div role="treeitem" id="chat-list-tree-item-19%3Aencoded%40thread.v2">Synthetic</div></div>', ['19:encoded@thread.v2']],
      ['child item ID', '<div role="list" aria-label="聊天"><div role="listitem"><span data-itemid="19:child@thread.v2">Synthetic</span></div></div>', ['19:child@thread.v2']],
      ['no ID retained for confirmed click', '<div role="tree" aria-label="Chats"><div role="treeitem" aria-posinset="1">Synthetic</div></div>', [null]],
      ['hidden rows excluded', '<div hidden><button data-tid="chat-list-item" data-conversation-id="19:hidden@thread.v2">Hidden</button></div>', []],
      ['unrelated tree excluded', '<div role="tree" aria-label="Settings"><div role="treeitem">Synthetic</div></div>', []],
      ['external link cannot supply ID', '<div role="tree" aria-label="Chats"><div role="treeitem"><a href="https://untrusted.invalid/19:external@thread.v2">Synthetic</a></div></div>', [null]],
      ['nested rows deduplicated', '<div data-tid="chat-list-item-container" data-conversation-id="19:one@thread.v2"><button data-tid="chat-list-item" data-chat-id="19:one@thread.v2">Synthetic</button></div>', ['19:one@thread.v2']],
      ['section is not a conversation', '<div role="tree" aria-label="Chats"><div role="treeitem" aria-expanded="false">Chats</div></div>', []]
    ];
    async function setLayout(html) {
      const frame = (await cdp("Page.getFrameTree",{},layoutSession)).frameTree.frame.id;
      await cdp("Page.setDocumentContent",{frameId:frame,html:`<!doctype html><html><body>${html}</body></html>`},layoutSession);
    }
    for (const [name,html,expected] of layoutCases) {
      await setLayout(html);
      assert.deepEqual(await layoutEval("CollectorDom.rows().map(row=>CollectorDom.conversationId(row))"),expected,name);
    }
    await setLayout('<div id="late"></div>');
    assert.equal(await layoutEval(`(async()=>{setTimeout(()=>{const row=document.createElement('button');row.dataset.tid='chat-list-item';row.dataset.chatId='19:late@thread.v2';row.textContent='Synthetic';document.getElementById('late').append(row);},30);return (await CollectorDom.prepare('synthetic',new AbortController().signal)).length;})()`),1);
    await setLayout('<nav><button aria-label="Chats">One</button><button aria-label="Chats">Two</button></nav>');
    assert.equal(await layoutEval("(async()=>{try{await CollectorDom.prepare('synthetic',new AbortController().signal);return 'unexpected-success';}catch(error){return error.code;}})()"),"CHAT_NAVIGATION_AMBIGUOUS");
    await setLayout('<div role="tree" aria-label="Chats"><button aria-expanded="false">Chats</button></div>');
    assert.equal(await layoutEval("(async()=>{globalThis.layoutClicks=0;document.querySelector('button').onclick=()=>layoutClicks++;const controller=new AbortController();controller.abort();try{await CollectorDom.prepare('synthetic',controller.signal);return 'unexpected-success';}catch(error){return error.code;}})()"),"SCAN_PAUSED");
    assert.equal(await layoutEval("layoutClicks"),0);
    await setLayout('<div data-tid="chat-pane"><nav><button aria-label="Chats">Chats</button></nav></div>');
    assert.equal((await layoutEval("CollectorDom.diagnostics()")).navigation,0,"Message-pane navigation cannot be used as an app command");
    await setLayout('<div role="tree" aria-label="Chats" style="height:80px;overflow-y:auto"><button role="treeitem" aria-posinset="1">Unconfirmed</button></div><div data-tid="chat-pane" style="height:80px;overflow-y:auto"><div data-tid="chat-pane-item"><div data-tid="chat-pane-message" data-mid="stale"><div data-tid="message-body">Stale conversation</div></div></div></div>');
    const unconfirmed = await layoutEval(`(async()=>{const original=setTimeout;globalThis.setTimeout=(fn,ms)=>original(fn,Math.min(ms,1));globalThis.CollectorSession.activeConversation=()=> '19:previous@thread.v2';let emitted=0;try{const result=await CollectorDom.sweep({emit:async()=>{emitted++;},checkpoint:async()=>({}),signal:new AbortController().signal});return {emitted,result};}finally{globalThis.setTimeout=original;}})()`);
    assert.equal(unconfirmed.emitted,0,"Unconfirmed click must not archive the previous conversation under a new title");
    assert.equal(unconfirmed.result.conversations,0);
    assert.equal(unconfirmed.result.errors.length,1);
    assert.equal(unconfirmed.result.errors[0].code,"CHAT_NAVIGATION_NOT_CONFIRMED");
    await setLayout('<nav role="navigation"><button aria-label="Chats">private-name</button></nav><div role="tree" aria-label="Chats" id="private-id" data-tid="private-token"><button role="treeitem" data-chat-id="19:private@thread.v2">private-chat</button></div>' + '<div role="list" aria-label="private-label">private-body</div>'.repeat(15));
    const inspection = await layoutEval(`(()=>{globalThis.layoutClicks=0;for(const button of document.querySelectorAll('button'))button.onclick=()=>layoutClicks++;globalThis.fetch=()=>{throw Error('Network must not be used');};CollectorSession.token=CollectorSession.discover=()=>{throw Error('Credentials must not be used');};return CollectorDom.probe();})()`);
    assert.equal(inspection.session,null); assert.equal(inspection.conversation,null);
    assert.equal(inspection.truncated,true); assert.equal(inspection.samples.length,12);
    assert.equal(inspection.counts.semanticRows,1); assert.equal(inspection.counts.identifiedRows,1);
    assert.doesNotMatch(JSON.stringify(inspection),/private-|19:private/);
    assert.equal(await layoutEval("layoutClicks"),0);
    const signedOut = await layoutEval("(()=>{const original=CollectorSession.account;try{CollectorSession.account=()=>{throw new CollectorPolicy.Fault('SIGN_IN_REQUIRED');};return CollectorDom.probe();}finally{CollectorSession.account=original;}})()");
    assert.equal(signedOut.session,"SIGN_IN_REQUIRED"); assert.equal(signedOut.conversation,"NOT_CHECKED");
    await setLayout('<div role="tree" aria-label="Chats"><button role="treeitem" id="chat-list-tree-item-%E0%A4%A-private">private-chat</button></div>');
    const malformed = await layoutEval("CollectorDom.probe()");
    assert.equal(malformed.rowError,"CHAT_ID_NOT_SUPPORTED"); assert.doesNotMatch(JSON.stringify(malformed),/private/);
    await setLayout('<div role="tree" aria-label="Chats" style="height:80px;overflow-y:auto"><button role="treeitem" data-chat-id="19:previous@thread.v2">private-chat</button></div><div data-tid="chat-pane">Unsupported message structure</div>');
    const missingMessages = await layoutEval(`(async()=>{const original=setTimeout;globalThis.setTimeout=(fn,ms)=>original(fn,Math.min(ms,1));let emitted=0;try{const result=await CollectorDom.sweep({emit:async()=>{emitted++;},checkpoint:async()=>({}),signal:new AbortController().signal});return {emitted,result};}finally{globalThis.setTimeout=original;}})()`);
    assert.equal(missingMessages.emitted,0); assert.equal(missingMessages.result.errors[0].code,"EMPTY_OR_UNSUPPORTED_MESSAGE_LAYOUT");
    await cdp("Target.closeTarget",{targetId:layoutTarget.targetId});
    const teamTarget = await cdp("Target.createTarget",{url:"about:blank"});
    const teamAttached = await cdp("Target.attachToTarget",{targetId:teamTarget.targetId,flatten:true});
    const teamSession = teamAttached.sessionId;
    const fixtureAccount="11111111-1111-1111-1111-111111111111.22222222-2222-2222-2222-222222222222";
    const synthetic = `<!doctype html><html><head><meta charset="utf-8"></head><body>
      <nav><button id="chat-entry" aria-label="Chat (Ctrl+2)">Chat</button></nav>
      <div id="chat-root" role="tree" aria-label="Chats"><button id="section" aria-expanded="false" aria-label="Chats">Chats</button><div id="list" style="height:82px;overflow-y:auto"><div id="rows" style="height:220px;position:relative"></div></div></div>
      <div id="pane" data-tid="chat-pane" style="height:160px;overflow-y:auto"><div id="space" style="height:900px;position:relative"></div></div>
      <script>
      const account=${JSON.stringify(fixtureAccount)},semanticLayout=${JSON.stringify(semanticLayout)};
      localStorage.setItem('msal.2|'+account+'|login.windows.net|accesstoken|test|realm|https://ic3.teams.office.com/.default|',JSON.stringify({homeAccountId:account,target:'https://ic3.teams.office.com/.default',secret:'synthetic-not-real',expiresOn:'9999999999'}));
      const list=document.getElementById('list'),rows=document.getElementById('rows'),pane=document.getElementById('pane'),space=document.getElementById('space');
      const root=document.getElementById('chat-root'),section=document.getElementById('section');
      root.hidden=semanticLayout;list.hidden=semanticLayout;pane.hidden=semanticLayout;section.hidden=!semanticLayout;
      document.getElementById('chat-entry').onclick=()=>{root.hidden=false;pane.hidden=false;};
      section.onclick=()=>{section.setAttribute('aria-expanded','true');setTimeout(()=>{list.hidden=false;renderRows();},100);};
      let chat=0;const stampNow=Date.now();
      function renderMessages(){
        const old=pane.scrollTop<500;space.replaceChildren();
        const item=document.createElement('div');item.setAttribute('data-tid','chat-pane-item');item.style.cssText='position:absolute;top:'+(old?10:740)+'px';
        const body=document.createElement('div');body.setAttribute('data-tid','chat-pane-message');body.setAttribute('data-mid',chat+'-'+(old?'old':'new'));
        const author=document.createElement('span');author.setAttribute('data-tid','message-author-name');author.textContent='Synthetic Person '+chat;
        const time=document.createElement('time');if(chat===3&&old)time.textContent='Synthetic unknown time';else time.dateTime=new Date(stampNow-(old?86400000:0)).toISOString();
        const content=document.createElement('div');content.setAttribute('data-tid','message-body');content.textContent='Synthetic message '+chat+' '+(old?'old':'new')+' <img src="https://untrusted.invalid/pixel">';
        body.append(author,time,content);item.append(body);space.append(item);
      }
      function select(i){chat=i;const key='tmp.session.'+account.split('.')[0]+'-mainWindowNavHistory';sessionStorage.setItem(key,JSON.stringify([{activeEntities:{mainEntity:{type:'chats',action:'view',id:'19:synthetic'+i+'@thread.v2'}}}]));sessionStorage.setItem(key+'Index',JSON.stringify({windowHistoryIndex:0}));pane.scrollTop=740;renderMessages();renderRows();
}
      function renderRows(){rows.replaceChildren();const base=list.scrollTop>60?2:0;for(let i=base;i<base+2;i++){const b=document.createElement('button');b.style.cssText='position:absolute;top:'+(i*52)+'px;height:38px';if(semanticLayout){b.setAttribute('role','treeitem');b.setAttribute('aria-posinset',String(i+1));b.setAttribute('aria-selected',String(i===chat));}else{b.setAttribute('data-tid','chat-list-item');b.setAttribute('data-conversation-id','19:synthetic'+i+'@thread.v2');}b.textContent=semanticLayout?'Same display name':'Synthetic chat '+i;b.onclick=()=>select(i);rows.append(b);}
}
      list.addEventListener('scroll',renderRows);pane.addEventListener('scroll',renderMessages);select(0);
      </script></body></html>`;
    await cdp("Fetch.enable",{patterns:[{urlPattern:"https://teams.cloud.microsoft/*",requestStage:"Request"}]},teamSession);
    const failures=[];
    socket.addEventListener("message",event=>{
      const message=JSON.parse(event.data);
      if(message.method==="Fetch.requestPaused" && message.sessionId===teamSession) {
        void cdp("Fetch.fulfillRequest",{requestId:message.params.requestId,responseCode:200,responseHeaders:[{name:"Content-Type",value:"text/html; charset=utf-8"}],body:Buffer.from(synthetic).toString("base64")},teamSession).catch(error=>failures.push(error));
      }
    });
    await cdp("Page.navigate",{url:"https://teams.cloud.microsoft/v2/"},teamSession);
    const workerAttached=await cdp("Target.attachToTarget",{targetId:worker.targetId,flatten:true});
    async function workerEval(expression){const result=await cdp("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true},workerAttached.sessionId);assert.equal(result.exceptionDetails,undefined,JSON.stringify(result.exceptionDetails));return result.result.value;}
    let tabId;
    for(let i=0;i<60;i++) {
      tabId=await workerEval(`(async()=>{const tabs=await chrome.tabs.query({url:'https://teams.cloud.microsoft/*'});if(!tabs.length)return null;try{const r=await chrome.tabs.sendMessage(tabs[0].id,{type:'PING'},{frameId:0});return r?.data?.version===${JSON.stringify(manifest.version)}?tabs[0].id:null;}catch{return null;}})()`);
      if(tabId)break;await wait(100);
    }
    assert.ok(tabId,"Real isolated content scripts failed to load on synthetic Teams page");
    await workerEval(`chrome.storage.session.set({scannerTab:${tabId}})`);
    assert.equal((await evaluate("chrome.runtime.sendMessage({type:'AUTO_START',consent:true,downloads:false})")).ok,true);
    let scan;
    for(let i=0;i<180;i++) {
      scan=await evaluate("chrome.runtime.sendMessage({type:'AUTO_STATE'})");
      if(scan.data.status.phase==="attention")assert.fail(JSON.stringify(scan.data.status));
      if(scan.data.status.lastSweep && scan.data.pending===0)break;
      await wait(500);
    }
    assert.equal(scan.data.status.conversations,4,JSON.stringify(scan));
    assert.deepEqual(scan.data.status.errors,[]);
    assert.equal(scan.data.stats.messages,8,"Every virtualized chat and old/new message must be saved");
    assert.equal(scan.data.pending,0);
    assert.equal(scan.data.status.run.navigated,4); assert.equal(scan.data.status.run.completed,4);
    assert.equal(scan.data.status.run.messages,8); assert.equal(scan.data.status.run.changed,8);
    assert.equal(scan.data.status.run.timestampWarnings,1); assert.equal(scan.data.status.run.authorWarnings,0);
    assert.ok(scan.data.status.run.historySteps>0); assert.equal(scan.data.status.run.stage,"COMPLETE");
    assert.equal(scan.data.status.confirmedTextExports,8); assert.ok(scan.data.status.lastExportAt);
    assert.equal(failures.length,0);
    const inbox=path.join(downloadRoot,"WorkAssistant","Inbox");
    assert.ok(fs.existsSync(inbox), `Download directory missing; confirmed export: ${scan.data.status.exportPath}`);
    const exported=fs.readdirSync(inbox,{recursive:true}).filter(name=>name.endsWith('.json'));
    assert.equal(exported.length,8);
    for(const name of exported){const b=JSON.parse(fs.readFileSync(path.join(inbox,name),'utf8'));assert.equal(b.schema,1);assert.equal(b.messages.length,1);assert.match(b.messages[0].text,/Synthetic message/);assert.equal(b.account,fixtureAccount);}
    assert.equal(await workerEval("(async()=>JSON.stringify(await chrome.storage.local.get(null)).includes('synthetic-not-real'))()"),false);
    await evaluate("refresh()");
    assert.equal(await evaluate("document.querySelectorAll('img,iframe,video,audio').length"),0);
    assert.equal((await evaluate("chrome.runtime.sendMessage({type:'AUTO_PAUSE'})")).ok,true);
    assert.equal((await evaluate("chrome.runtime.sendMessage({type:'AUTO_STATE'})")).data.config.enabled,false);
    await evaluate("document.getElementById('diagnose').click()");
    for(let i=0;i<80;i++) { if(await evaluate("!working && Boolean(state.status?.inspection)"))break; await wait(100); }
    const live = await evaluate("state.status.inspection");
    assert.equal(live.error,null); assert.equal(live.snapshot.session,null); assert.equal(live.snapshot.conversation,null);
    assert.equal(live.snapshot.layout.messageBodies,1);
    assert.match(await evaluate("document.getElementById('run-evidence').textContent"),/讀取 8 則／新增或變更 8 則/);
    await evaluate("document.getElementById('report').click()");
    for(let i=0;i<100;i++) { if(await evaluate("!working && document.getElementById('report-result').textContent.includes('驗收報告已下載')"))break; await wait(100); }
    assert.match(await evaluate("document.getElementById('report-result').textContent"),/驗收報告已下載/);
    const reportPath=path.join(downloadRoot,"WorkAssistant","Diagnostics","teams-acceptance.json");
    const reportText=fs.readFileSync(reportPath,"utf8"),report=JSON.parse(reportText);
    assert.equal(report.type,"workassistant-acceptance"); assert.equal(report.version,manifest.version);
    assert.equal(report.run.messages,8); assert.equal(report.archive.confirmedTextExports,8);
    assert.equal(report.enabled,false); assert.equal(report.desktopImport,"NOT_OBSERVED_BY_EXTENSION");
    assert.equal(report.contentAccuracy,"REQUIRES_LOCAL_HUMAN_CHECK"); assert.equal(report.historyCompleteness,"NOT_PROVEN");
    assert.doesNotMatch(reportText,/Synthetic|synthetic|11111111|22222222|https:|thread\.v2|downloads|profile/);
    assert.equal(fs.readdirSync(inbox,{recursive:true}).filter(name=>name.endsWith('.json')).length,8,"Diagnostic report must not enter desktop Inbox");
    if(process.env.WORKASSISTANT_DESKTOP_TEST_DLL){
      const {spawnSync}=require('node:child_process');
      const check=spawnSync('dotnet',[process.env.WORKASSISTANT_DESKTOP_TEST_DLL,'--self-test','--inbox',inbox],{encoding:'utf8',timeout:30000});
      assert.equal(check.status,0,check.stdout+check.stderr);console.log(check.stdout.trim());
    }
    console.log(`PASS: 18 layout/recovery/diagnostic cases; ${semanticLayout ? 'same-name semantic no-ID rows with automatic Chat entry and expansion' : 'classic rows'}; real Edge content injection, progress/ACK evidence, four virtualized chats, eight old/new messages, local JSON exports, read-only diagnosis, sanitized report download outside Inbox, pause, CSP, consent, busy controls, dark mode and narrow layouts.`);
    await cdp("Browser.close");
  } finally {
    if (socket) socket.close();
    if (browser.exitCode === null) browser.kill();
    await Promise.race([exited, wait(5000)]);
    assert.ok(path.basename(profile).startsWith("workassistant-collector-smoke-"));
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });