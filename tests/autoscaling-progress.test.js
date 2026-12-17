'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const main=fs.readFileSync(require.resolve('../public/js/main'),'utf8');
const badgeSource=main.slice(main.indexOf('function getStateColor('),main.indexOf('// Sidecar data storage'));
function fixture(){
  const requests=[],timers=[],intervals=[],shown=[],cleared=[],storage=new Map();let reloads=0,status='running',gap=false,replacement=null;
  const make=()=>({hidden:true,innerHTML:'',nodes:new Map(),querySelector(key){if(!this.nodes.has(key))this.nodes.set(key,{hidden:true,textContent:'',addEventListener(){},replaceChildren(...items){this.children=items;}});return this.nodes.get(key);},querySelectorAll(){return [];}});
  const ids=['rollingUpdateNotice','rollingUpdateProgressLink','loadBalancerProgressFooter','deploymentLoadBalancerCard','deploymentLoadBalancerContent','loadBalancerOperationProgress','loadBalancerDetails'];
  const elements=new Map(ids.map(id=>[id,make()]));
  const listeners=new Map();const element={addEventListener(name,fn){listeners.set(name,fn);}};
  elements.set('loadBalancerModal',element);
  const modal={show(){shown.push('loadBalancerModal');},hide(){listeners.get('hidden.bs.modal')?.();}};
  const config={projectName:'PHP'};
  const settings={loadBalancer:{backendPort:8080,backendSetName:'PHP',create:{displayName:'PHP LB'}},health:{path:'/ready',port:8080}};
  const job=()=>({id:'job',kind:'rolling',groupId:'group',deploymentName:'PHP 3',sourceMasterId:'master',replacementId:replacement,settings,status,completed:1,total:3,createdAt:1,updatedAt:1,message:status==='failed'?'Update stopped':'Waiting for backend health',error:status==='failed'?'Health timeout':null,events:[{at:1000,message:'Master healthy'}]});
  const context=vm.createContext({URL,configurationState:{id:'selected'},configurationResources:{PHP:{}},getConfiguration:()=>config,escapeHtml:String,
    document:{getElementById:id=>elements.get(id)||null,createElement:name=>{assert.notEqual(name,'dialog','operation progress must use the existing LB modal');return {}; }},
    bootstrap:{Modal:class {static getInstance(){return modal;}}},
    sessionStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)},
    buildOCIUrl:(url,params)=>`${url}?configId=${params.configId}`,loadContainerInstances:async()=>{reloads++;},
    withModalWaitCursor:(open,...args)=>open(...args),
    setTimeout:fn=>timers.push(fn),setInterval:fn=>{intervals.push(fn);return intervals.length;},clearInterval:id=>cleared.push(id),
    showNotification:text=>assert.fail(text),fetch:async(url,options)=>{
      requests.push({url,method:options?.method||'GET'});
      if(url.includes('/rolling-updates')){
        if(options?.method==='POST')status='running';
        return {ok:true,json:async()=>url.includes('/rolling-updates?')?{jobs:[job()]}:{job:job()}};
      }
      if(gap&&!url.includes('replacement'))return {ok:false,json:async()=>({error:'Master unavailable'})};
      return {ok:true,json:async()=>url.includes('/configuration')?{settings}:{groupId:'group',loadBalancerId:'lb',loadBalancerType:'lb',loadBalancerState:'ACTIVE',ready:1,minReplicas:1,maxReplicas:3,stateMode:'runtime',members:[{id:replacement||'master',name:'PHP 3',lifecycleState:'ACTIVE',backendHealth:'OK'}],addresses:[],listener:{protocol:'HTTP',port:80}}};
    }
  });
  vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'),'utf8'),context);vm.runInContext(badgeSource,context);
  return {context,requests,timers,intervals,shown,elements,config,modal,cleared,job:job,reloads:()=>reloads,setStatus:value=>{status=value;},setGap:value=>{gap=value;},setReplacement:value=>{replacement=value;},
    open:()=>vm.runInContext("showRollingUpdateProgress('job','selected')",context)};
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));
test('operation progress opens in LB modal and monitoring/main list continue after closing it',async()=>{
  const f=fixture();await f.open();await settle();
  const progress=f.elements.get('loadBalancerOperationProgress');
  assert.deepEqual(f.shown,['loadBalancerModal']);assert.equal(progress.hidden,false);
  assert.equal(progress.querySelector('[data-phase]').textContent,'Waiting for backend health');assert.equal(progress.querySelector('progress').max,3);
  assert.ok(f.reloads()>0);f.modal.hide();assert.deepEqual(f.cleared,[1]);
  const before=f.reloads();await f.timers.shift()();await settle();assert.ok(f.reloads()>before);assert.ok(f.requests.every(r=>r.method==='GET'));
  f.context.configurationState.id='other';const previous=f.reloads();await f.timers.shift()();await settle();assert.equal(f.reloads(),previous);
});
test('failed operation offers Resume inside LB modal using the same selected job',async()=>{
  const f=fixture();f.setStatus('failed');await f.open();await settle();const progress=f.elements.get('loadBalancerOperationProgress');
  assert.equal(progress.querySelector('[data-resume]').hidden,false);assert.match(progress.querySelector('[data-error]').textContent,/Health timeout/);
  await progress.querySelector('[data-resume]').onclick({target:{}});await settle();
  assert.deepEqual(f.requests.filter(r=>r.method==='POST').map(r=>r.url),['/api/autoscaling/rolling-updates/job/resume?configId=selected']);
  assert.equal(progress.querySelector('[data-resume]').hidden,true);
});
test('LB progress remains available during the master deletion gap and follows the replacement when discovered',async()=>{
  const f=fixture();f.setGap(true);await f.open();await settle();
  assert.equal(f.shown.length,1);assert.match(f.elements.get('loadBalancerDetails').innerHTML,/temporarily unavailable/);
  assert.equal(f.elements.get('deploymentLoadBalancerCard').hidden,false);assert.match(f.elements.get('deploymentLoadBalancerContent').innerHTML,/PHP 3/);
  f.setReplacement('replacement');await f.timers.shift()();await settle();
  assert.ok(f.requests.some(r=>r.url.includes('/replacement/autoscaling')));
  assert.match(f.elements.get('loadBalancerDetails').innerHTML,/Backend set/);
});
test('short operation label sits beside ACTIVE and the row opens detailed progress',()=>{
  const f=fixture(),opened=[],row={dataset:{balancerMaster:'master',balancerJob:'job'},listeners:{},addEventListener(name,fn){this.listeners[name]=fn;}};
  f.context.recordProgress=(id,configId)=>opened.push([id,configId]);
  vm.runInContext("showRollingUpdateProgress = recordProgress; deploymentBalancers = {scope:autoscalingCardLinkScope(),entries:new Map([['master',{id:'master',name:'PHP 3',groupId:'group',data:{loadBalancerState:'ACTIVE',loadBalancerId:'lb',addresses:[],members:[],ready:0}}]])}",f.context);
  f.context.job={...f.job(),phase:'health',message:'Waiting for backend health: PHP 3 auto-scaled 2'};
  const panel=f.elements.get('deploymentLoadBalancerContent');panel.querySelectorAll=()=>[row];
  const render=()=>vm.runInContext("renderRollingNotice(job,'selected')",f.context);
  render();assert.match(panel.innerHTML,/<td><div[^>]*>.*ACTIVE.*Health check.*<\/div><\/td>/);
  assert.doesNotMatch(panel.innerHTML,/Waiting for backend health/);
  row.listeners.click({type:'click',target:{closest:()=>null}});assert.deepEqual(opened,[['job','selected']]);
  f.context.job.status='failed';render();assert.match(panel.innerHTML,/bg-warning text-dark.*Update stopped/);
  f.context.job.status='complete';render();assert.doesNotMatch(panel.innerHTML,/Health check|Update stopped|bg-info/);
});

test('completed rolling progress remains visible until close, then normal LB reopening hides it',async()=>{
  const f=fixture();await f.open();await settle();f.setStatus('complete');await f.timers.shift()();await settle();
  const progress=f.elements.get('loadBalancerOperationProgress');assert.equal(progress.hidden,false);
  f.modal.hide();
  await vm.runInContext("refreshDeploymentBalancers([{id:'master',displayName:'PHP 3',lifecycleState:'ACTIVE',freeformTags:{ciComposeRole:'master',ciComposeGroup:'group'}}])",f.context);
  await vm.runInContext("showLoadBalancerDetails('master')",f.context);
  assert.equal(progress.hidden,true);assert.match(f.elements.get('loadBalancerDetails').innerHTML,/Backend set/);
});

test('closing a failed operation does not hide its progress or Resume on reopening LB details',async()=>{
  const f=fixture();f.setStatus('failed');await f.open();await settle();f.modal.hide();
  await vm.runInContext("showLoadBalancerDetails('master')",f.context);
  const progress=f.elements.get('loadBalancerOperationProgress');assert.equal(progress.hidden,false);assert.equal(progress.querySelector('[data-resume]').hidden,false);
});

test('group removal label never claims the retained LB or NLB is being deleted',()=>{
  const f=fixture();f.context.job={...f.job(),kind:'detach',phase:'health'};
  const badge=()=>vm.runInContext('renderBalancerOperationBadge(job)',f.context);
  assert.match(badge(),/Removing group/);assert.doesNotMatch(badge(),/Health check/);
  f.context.job.phase='deleting';f.context.job.current='PHP 3';assert.match(badge(),/Removing group/);
  f.context.job.current=null;assert.match(badge(),/Removing group/);
  f.context.job.settings.loadBalancer.type='nlb';assert.match(badge(),/Removing group/);
  f.context.job.status='failed';assert.match(badge(),/Removal stopped/);
  f.context.job.status='complete';assert.equal(badge(),'');
});

test('failed preflight offers scoped cancellation and removes stopped progress without cancelling resources', async () => {
  const f = fixture(); f.setStatus('failed'); await f.open(); await settle();
  const progress = f.elements.get('loadBalancerOperationProgress');
  assert.equal(progress.querySelector('[data-cancel-update]').hidden, true);
  f.context.pendingJob = { ...f.job(), canCancel: true, completed: 0 };
  vm.runInContext("renderRollingProgress(pendingJob, 'selected')", f.context);
  const cancel = progress.querySelector('[data-cancel-update]'); assert.equal(cancel.hidden, false);
  const fetch = f.context.fetch;
  const notices = [];
  f.context.confirm = () => false;
  await cancel.onclick({ target: cancel });
  assert.equal(f.requests.some(r => r.url.includes('/cancel')), false);
  f.context.confirm = () => true;
  f.context.showNotification = message => notices.push(message);
  f.context.fetch = async (url, options) => {
    if (url.includes('/cancel')) {
      f.requests.push({ url, method: options.method });
      return { ok: true, json: async () => ({ job: { ...f.job(), status: 'cancelled', canCancel: false, message: 'Update cancelled before any resource changes.' } }) };
    }
    return fetch(url, options);
  };
  await cancel.onclick({ target: cancel }); await settle();
  assert.equal(f.requests.find(r => r.url.includes('/cancel')).url, '/api/autoscaling/rolling-updates/job/cancel?configId=selected');
  assert.equal(progress.hidden, true);
  assert.equal(vm.runInContext("jobForBalancer('master', 'group')", f.context), undefined);
  assert.equal(vm.runInContext("renderBalancerOperationBadge({status:'cancelled'})", f.context), '');
  assert.equal(notices.length, 1);
});

test('Archive failed update keeps refused jobs visible and removes archived rows immediately', async () => {
  const f = fixture(); f.setStatus('failed'); await f.open(); await settle();
  const progress = f.elements.get('loadBalancerOperationProgress');
  const button = progress.querySelector('[data-archive-update]');
  const panel = f.elements.get('deploymentLoadBalancerContent');
  assert.equal(button.hidden, false);
  assert.match(panel.innerHTML, /Update stopped/);
  const fetch = f.context.fetch, notices = [];
  let allowed = false;
  f.context.showNotification = message => notices.push(message);
  f.context.fetch = async (url, options) => {
    if (!url.includes('/archive')) return fetch(url, options);
    assert.equal(url, '/api/autoscaling/rolling-updates/job/archive?configId=selected');
    assert.equal(options.method, 'POST');
    return { ok: allowed, json: async () => allowed
      ? { job: { ...f.job(), status: 'archived' } }
      : { error: 'The load balancer still exists in OCI.' } };
  };
  await button.onclick({ currentTarget: button });
  assert.match(progress.querySelector('[data-error]').textContent, /load balancer still exists/);
  assert.match(panel.innerHTML, /Update stopped/);
  allowed = true;
  await button.onclick({ currentTarget: button });
  assert.equal(f.elements.get('deploymentLoadBalancerCard').hidden, true);
  assert.equal(panel.innerHTML, '');
  assert.deepEqual(notices, ['Failed update archived.']);
  f.context.staleJob = f.job();
  vm.runInContext("renderRollingNotice(staleJob, 'selected')", f.context);
  assert.equal(panel.innerHTML, '');
});


test('starting an operation tracks the row badge and refreshes instances without opening any modal', async () => {
  const f = fixture(); f.context.startedJob = f.job();
  vm.runInContext("trackRollingUpdate('job', 'selected', startedJob)", f.context);
  await settle();
  assert.deepEqual(f.shown, []);
  assert.equal(f.elements.get('loadBalancerOperationProgress').hidden, true);
  assert.ok(f.elements.get('deploymentLoadBalancerContent').innerHTML.includes('Health check') || f.elements.get('deploymentLoadBalancerContent').innerHTML.includes('Updating'));
  assert.ok(f.reloads() > 0);
  assert.ok(f.timers.length > 0);
  await f.open(); await settle();
  assert.deepEqual(f.shown, ['loadBalancerModal']);
});
