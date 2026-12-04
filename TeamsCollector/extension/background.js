"use strict";
importScripts("policy.js", "diagnostics.js", "archive.js", "automation.js");
const P = CollectorPolicy;
const ready = Promise.all([
 chrome.storage.local.setAccessLevel({accessLevel:"TRUSTED_CONTEXTS"}),
 chrome.storage.session.setAccessLevel({accessLevel:"TRUSTED_CONTEXTS"})
]);
let busy = false;
async function execute(command) {
 await ready;
 switch(command?.type) {
 case "AUTO_STATE": return CollectorAutomation.state();
 case "AUTO_DIAGNOSE": return CollectorAutomation.diagnose();
 case "AUTO_REPORT": return CollectorAutomation.report();
 case "AUTO_START": return CollectorAutomation.start(command);
 case "AUTO_PAUSE": return CollectorAutomation.pause();
 case "AUTO_RETRY": return CollectorAutomation.retry();
 case "AUTO_RESET": return CollectorAutomation.reset();
 case "AUTO_OPEN": { const id=await CollectorAutomation.ownedTab(); await chrome.tabs.update(id,{active:true}); return null; }
 default: throw new P.Fault("UNKNOWN_COMMAND");
 }
}
chrome.runtime.onMessage.addListener((command,sender,respond) => {
 if(sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("popup.html")) return false;
 const mutation = command?.type !== "AUTO_STATE";
 if(mutation && busy) { respond({ok:false,code:"BUSY"}); return false; }
 if(mutation) busy=true;
 execute(command).then(data=>{if(mutation) busy=false;respond({ok:true,data});},error=>{if(mutation) busy=false;respond({ok:false,code:error instanceof P.Fault ? error.code : "BROWSER_OPERATION_FAILED"});});
 return true;
});