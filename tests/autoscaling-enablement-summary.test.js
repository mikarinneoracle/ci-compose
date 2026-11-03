'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const ContainerPortTags=require('../public/js/container-port-tags');
function fixture(){
  const elements=new Map();let dialog;
  const parent={listeners:new Map(),addEventListener(name,fn){this.listeners.set(name,fn);},removeEventListener(name){this.listeners.delete(name);},appendChild(d){elements.set(d.id,d);}};
  const context=vm.createContext({ContainerPortTags,
    escapeHtml:text=>String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;'),
    document:{getElementById:id=>id==='containerInstanceModal'?parent:elements.get(id),createElement(){
      const handlers=new Map();dialog={back:{},save:{},setAttribute(){},querySelectorAll(){return [this.back];},querySelector(){return this.save;},
        addEventListener(name,fn){handlers.set(name,fn);},showModal(){this.open=true;},close(){this.open=false;handlers.get('close')();},remove(){elements.delete(this.id);}};return dialog;
    }}});
  vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'),'utf8'),context);
  context.payload={displayName:'PHP 3',shape:'CI.Standard.E4.Flex',shapeConfig:{ocpus:1,memoryInGBs:4},compartmentId:'compartment',subnetId:'private-subnet',freeformTags:{app:'8080'},
    containers:[{displayName:'app',imageUrl:'example/php:1'},{displayName:'LogWriter',imageUrl:'example/log:1'}]};
  context.settings={enabled:true,controllerImage:'mikarinneoracle/ci-sidecar-autoscaler:0.1.1',minReplicas:2,maxReplicas:5,scaleOutEnabled:true,
    loadBalancer:{type:'lb',protocol:'HTTP',backendPort:8080,create:{displayName:'PHP LB',listenerPort:80,isPrivate:false}},health:{path:'/ready',port:8080}};
  return {context,parent,getDialog:()=>dialog,open:()=>vm.runInContext('confirmAutoscalingEnablement(payload,settings)',context)};
}
test('enablement summary includes app, sidecar and injected controller; Back preserves the edited payload',async()=>{
  const f=fixture(),before=JSON.stringify(f.context.payload),decision=f.open(),dialog=f.getDialog();
  assert.match(dialog.innerHTML,/Container Instance Summary/);assert.match(dialog.innerHTML,/example\/php:1/);assert.match(dialog.innerHTML,/LogWriter/);
  assert.match(dialog.innerHTML,/CIComposeAutoscaler/);assert.match(dialog.innerHTML,/ci-sidecar-autoscaler:0.1.1/);assert.match(dialog.innerHTML,/Added automatically/);
  assert.match(dialog.innerHTML,/Minimum 2, maximum 5/);assert.match(dialog.innerHTML,/Readiness: \/ready/);
  dialog.back.onclick();assert.equal(await decision,false);assert.equal(JSON.stringify(f.context.payload),before);
  assert.equal(f.parent.listeners.size,0);
  const second=f.open();f.getDialog().save.onclick();assert.equal(await second,true);
});
test('closing the parent cancels review and dynamic summary content is escaped',async()=>{
  const f=fixture();f.context.payload.containers[0].imageUrl='<img src=x onerror=alert(1)>';
  const decision=f.open();assert.equal(f.getDialog().innerHTML.includes('<img'),false);assert.match(f.getDialog().innerHTML,/&lt;img/);
  f.parent.listeners.get('hidden.bs.modal')();assert.equal(await decision,false);
});
