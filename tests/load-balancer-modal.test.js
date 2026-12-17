'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const main=fs.readFileSync(require.resolve('../public/js/main'),'utf8');
const badgeSource=main.slice(main.indexOf('function getStateColor('),main.indexOf('// Sidecar data storage'));
const cursorSource=main.slice(main.indexOf('let pendingModalOpens'),main.indexOf('async function showContainerInstanceDetails('));
function fixture(){
  const pending=new Map(),requests=[],shown=[],timers=[],cleared=[],operations=[],classes=new Set();
  const panel={innerHTML:'',querySelector(selector){return {addEventListener(name,fn){if(selector==='[data-scale-down]')panel.scaleDown=fn;}};}};
  const footer={innerHTML:'',querySelector:panel.querySelector};
  const element={listeners:new Map(),addEventListener(name,fn){this.listeners.set(name,fn);}};
  const modal={show(){shown.push(panel.innerHTML);},hide(){element.listeners.get('hidden.bs.modal')?.();}};
  const context=vm.createContext({URL,
    configurationState:{id:'selected'},getConfiguration:()=>({projectName:'PHP'}),
    document:{documentElement:{classList:{add:name=>classes.add(name),remove:name=>classes.delete(name)}},
      getElementById:id=>id==='loadBalancerModal'?element:id==='loadBalancerDetails'?panel:id==='loadBalancerFooterActions'?footer:null},
    bootstrap:{Modal:class {static getInstance(){return modal;}}},
    escapeHtml:value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'),
    buildOCIUrl:(path,params)=>`${path}?configId=${params.configId}`,
    setInterval:fn=>{timers.push(fn);return timers.length;},clearInterval:id=>cleared.push(id),
    showNotification:text=>assert.fail(text),recordOperation:(id,kind)=>operations.push({id,kind}),
    fetch:url=>{requests.push(url);const key=url.includes('/configuration')?'settings':'status';return new Promise((resolve,reject)=>pending.set(key,{resolve,reject}));}
  });
  vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'),'utf8'),context);
  vm.runInContext(badgeSource,context);
  vm.runInContext(cursorSource,context);
  vm.runInContext("deploymentBalancers = {scope:autoscalingCardLinkScope(),entries:new Map([['master',{id:'master',name:'PHP 3',data:null}]])}; runGroupOperation = recordOperation",context);
  const status={loadBalancerId:'lb',loadBalancerType:'lb',loadBalancerState:'ACTIVE',members:[{name:'PHP 3',privateIp:'10.0.0.1',backendHealth:'OK',lifecycleState:'ACTIVE'},{name:'PHP 3 auto-scaled 1',privateIp:'10.0.0.2',backendHealth:'OK',lifecycleState:'ACTIVE'},{name:'PHP 3 auto-scaled 2',privateIp:'10.0.0.3',backendHealth:'OK',lifecycleState:'ACTIVE'}],ready:3,minReplicas:2,maxReplicas:5,stateMode:'runtime',
    addresses:[{ipAddress:'192.0.2.3',isPublic:true}],listener:{protocol:'HTTP',port:80},loadBalancerShape:{name:'flexible',minBandwidthMbps:10,maxBandwidthMbps:100}};
  const settings={loadBalancer:{backendPort:8080,backendSetName:'PHP',create:{displayName:'PHP LB'}},health:{path:'/ready',port:8080}};
  return {context,panel,footer,element,modal,shown,requests,timers,cleared,operations,status,settings,
    waiting:()=>classes.has('modal-opening'),open:()=>vm.runInContext("withModalWaitCursor(showLoadBalancerDetails, 'master')",context),
    resolve:key=>pending.get(key).resolve({ok:true,json:async()=>key==='settings'?{settings}:status}),reject:key=>pending.get(key).reject(new Error('temporary outage'))};
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));
test('LB modal preloads both reads before opening, includes backend details and routes Scale down to its master',async()=>{
  const f=fixture(),opening=f.open();assert.equal(f.requests.length,2);assert.equal(f.shown.length,0);
  assert.equal(f.waiting(),true);
  f.resolve('status');await settle();assert.equal(f.shown.length,0);assert.equal(f.waiting(),true);
  f.resolve('settings');await opening;assert.equal(f.shown.length,1);assert.equal(f.waiting(),false);
  for(const text of ['PHP LB','/ready','8080','192.0.2.3','PHP 3 auto-scaled 1','flexible','10–100 Mbps'])assert.ok(f.panel.innerHTML.includes(text),text);
  assert.match(f.footer.innerHTML,/Scale down to minimum \(2\)/);
  assert.doesNotMatch(f.panel.innerHTML,/data-scale-down/);
  assert.equal(f.panel.innerHTML.includes('Auto-scaling OFF'),false);
  f.panel.scaleDown();assert.deepEqual(f.operations,[{id:'master',kind:'scaleDown'}]);
  f.modal.hide();assert.deepEqual(f.cleared,[1]);
  const before=f.requests.length;await f.timers[0]();assert.equal(f.requests.length,before,'hidden modal never polls');
});
test('configuration change during preload prevents a stale LB modal from opening',async()=>{
  const f=fixture(),opening=f.open();f.context.configurationState.id='other';f.resolve('status');f.resolve('settings');await opening;assert.equal(f.shown.length,0);
});
test('failed live refresh retains details with stale warning and disables scale down',async()=>{
  const f=fixture(),opening=f.open();f.resolve('status');f.resolve('settings');await opening;
  const refresh=f.timers[0]();f.reject('status');await refresh;
  assert.match(f.panel.innerHTML,/Showing the last known status/);assert.match(f.panel.innerHTML,/192.0.2.3/);
  assert.match(f.footer.innerHTML,/data-scale-down disabled/);
});
