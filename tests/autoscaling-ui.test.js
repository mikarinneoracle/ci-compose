'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const mainSource = fs.readFileSync(require.resolve('../public/js/main'), 'utf8');
const getStateBadgeHtml = vm.runInNewContext(mainSource.slice(mainSource.indexOf('function getStateColor('), mainSource.indexOf('// Sidecar data storage')) + '; getStateBadgeHtml');

test('live LB panel survives a newer list poll and stays separate from saved configuration, without scope leaks', async () => {
  let finish; let currentPoll = true; const opened=[];
  const row={dataset:{balancerMaster:'master'},listeners:{},addEventListener(name,fn){this.listeners[name]=fn;}};
  const panels = { deploymentLoadBalancerCard: { hidden:true }, deploymentLoadBalancerContent: { innerHTML: '', querySelectorAll:()=>[row] }, autoscalingCardContent: { innerHTML: '' } };
  const configuration = { projectName: 'PHP' };
  const context = vm.createContext({ getStateBadgeHtml,
    URL, configurationState: { id: 'selected' }, getConfiguration: () => configuration,
    configurationResources: { PHP: { autoscaling: { enabled: true, scaleOutEnabled: true, maxReplicas: 1, loadBalancer: { type: 'lb', backendPort: 8080 } } } },
    document: { getElementById: id => panels[id] }, escapeHtml: value => String(value),
    withModalWaitCursor: (open, ...args) => open(...args),
    buildOCIUrl: path => path, fetch: () => new Promise(resolve => { finish = resolve; })
  });
  vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'), 'utf8'), context);
  context.recordOpen=id=>opened.push(id);vm.runInContext('showLoadBalancerDetails = recordOpen',context);
  context.canRender = () => currentPoll;
  const pending = vm.runInContext("refreshDeploymentBalancers([{id:'master',displayName:'PHP 2',lifecycleState:'ACTIVE',freeformTags:{ciComposeRole:'master'}}], canRender)", context);
  currentPoll = false;
  finish({ ok: true, json: async () => ({ loadBalancerId: 'lb', loadBalancerType: 'lb', loadBalancerState:'ACTIVE', ready:1, members:[{}], scaleOutEnabled:false, addresses: [{ ipAddress: '92.5.71.111' }], listener: { protocol: 'HTTP', port: 80 } }) });
  await pending;
  assert.match(panels.deploymentLoadBalancerContent.innerHTML, /href="http:\/\/92.5.71.111\/"/);
  vm.runInContext('renderAutoscalingCard()', context);
  assert.match(panels.deploymentLoadBalancerContent.innerHTML, /href="http:\/\/92.5.71.111\/"/);
  assert.equal(panels.autoscalingCardContent.innerHTML.includes('92.5.71.111'),false);
  assert.match(panels.autoscalingCardContent.innerHTML, /Auto-scaling ON/);
  assert.match(panels.autoscalingCardContent.innerHTML, /LB enabled/);
  assert.match(panels.deploymentLoadBalancerContent.innerHTML,/>ACTIVE</);
  assert.doesNotMatch(panels.deploymentLoadBalancerContent.innerHTML,/Auto-scaling/);
  assert.match(panels.deploymentLoadBalancerContent.innerHTML,/table table-hover/);
  assert.match(panels.deploymentLoadBalancerContent.innerHTML,/<strong>PHP 2<\/strong>/);
  row.listeners.click({type:'click',target:{closest:()=>null}});
  row.listeners.click({type:'click',target:{closest:()=>({})}});
  assert.deepEqual(opened,['master'],'row opens details but IP link does not');
  assert.doesNotMatch(panels.autoscalingCardContent.innerHTML, /Backend port|Maximum/);
  context.configurationState.id = 'different';
  vm.runInContext('renderAutoscalingCard()', context);
  assert.equal(panels.deploymentLoadBalancerContent.innerHTML.includes('92.5.71.111'), false);
  assert.equal(panels.deploymentLoadBalancerCard.hidden,true);
});

test('deleting card configuration preserves other resources, supports Cancel and restores settings on save failure', async () => {
  for (const mode of ['cancel', 'success', 'failure']) {
    const previous = { ports: [{ port: 8080 }], autoscaling: { enabled: true, loadBalancer: { type: 'lb', backendPort: 8080 }, maxReplicas: 1 } };
    let saves = 0; const notices = []; const panels = {};
    const context = vm.createContext({ getStateBadgeHtml,
      configurationState:{id:'selected'}, configurationResources: { PHP: previous }, getConfiguration: () => ({ projectName: 'PHP' }),
      confirm: text => { assert.match(text, /Running deployments stay unchanged.*Master Edit → Save/); return mode !== 'cancel'; },
      persistSharedConfiguration: async () => { saves++; if (mode === 'failure') throw new Error('revision conflict'); },
      showNotification: text => notices.push(text),
      document: { getElementById: id => panels[id] ||= {} }
    });
    vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'), 'utf8'), context);
    await vm.runInContext('deleteAutoscalingConfiguration()', context);
    const resource = context.configurationResources.PHP;
    assert.equal(resource.ports, previous.ports);
    assert.equal(saves, mode === 'cancel' ? 0 : 1);
    if (mode === 'success') {
      assert.equal(resource.autoscaling, undefined);
      assert.match(panels.autoscalingCardContent.innerHTML, /Configuration removed\. Apply with master Edit → Save/);
      assert.equal(panels.createAutoscalingSummary.hidden, true);
    } else assert.equal(resource, previous);
    if (mode === 'failure') assert.match(notices[0], /revision conflict/);
  }
});

test('group Delete previews all targets, Cancel is read-only, and confirmation queues one scoped operation', async () => {
  for (const approved of [false,true]) {
    const requests=[], confirmations=[], progress=[];
    const context=vm.createContext({ getStateBadgeHtml, configurationState:{id:'selected'},
      buildOCIUrl:(path,params)=>`${path}?configId=${params.configId}&kind=${params.kind || ''}`,
      confirm:text=>{confirmations.push(text);return approved;}, showNotification:text=>assert.fail(text),
      fetch:async (url,options={})=>{requests.push({url,method:options.method||'GET',body:options.body&&JSON.parse(options.body)});return {ok:true,json:async()=>options.method==='POST'?{job:{id:'delete-job'}}:{plan:{kind:'delete',master:{name:'PHP 2'},balancer:{type:'lb',id:'lb-id'},children:[{id:'child',name:'PHP 2 auto-scaled 1'}],token:'reviewed'}}};}
    });
    vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'),'utf8'),context);
    context.recordProgress=async(id,scope)=>progress.push([id,scope]);
    vm.runInContext('trackRollingUpdate = recordProgress',context);
    await vm.runInContext("runGroupOperation('master','delete')",context);
    assert.match(confirmations[0],/entire deployment group/);assert.match(confirmations[0],/PHP 2 auto-scaled 1/);assert.match(confirmations[0],/lb-id/);
    assert.equal(requests.length,approved?2:1);
    if(approved){assert.equal(requests[1].body.confirm,true);assert.equal(requests[1].body.planToken,'reviewed');assert.deepEqual(progress,[['delete-job','selected']]);}
  }
});

test('Auto-scaling Add is enabled only for an empty card, while configured cards retain pencil edit', () => {
  const panels = { autoscalingCardContent: {}, autoscalingAddButton: {} }, resources = { PHP: {} };
  const context = vm.createContext({ getStateBadgeHtml, document: { getElementById: id => panels[id] }, configurationResources: resources,
    configurationState: { id: 'selected' }, getConfiguration: () => ({ projectName: 'PHP' }) });
  vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'), 'utf8'), context);
  vm.runInContext('renderAutoscalingCard()', context);
  assert.equal(panels.autoscalingAddButton.textContent, '+ Add'); assert.equal(panels.autoscalingAddButton.disabled, false);
  resources.PHP.autoscaling = { enabled: true };
  vm.runInContext('renderAutoscalingCard()', context);
  assert.equal(panels.autoscalingAddButton.disabled, true); assert.match(panels.autoscalingCardContent.innerHTML, /Edit auto-scaling configuration/);
  delete resources.PHP.autoscaling; vm.runInContext('renderAutoscalingCard()', context);
  assert.equal(panels.autoscalingAddButton.disabled, false);
});

test('empty local configuration recovers card settings from immutable master tags without saving them', async () => {
  const panels = { autoscalingCardContent: {}, autoscalingBalancerLink: {}, autoscalingAddButton: {} }, resources = { PHP: {} };
  const context = vm.createContext({ getStateBadgeHtml, URL, document: { getElementById: id => panels[id] }, configurationResources: resources,
    configurationState: { id: 'selected' }, getConfiguration: () => ({ projectName: 'PHP' }), escapeHtml: String, buildOCIUrl: path => path,
    fetch: async () => ({ ok: true, json: async () => ({ loadBalancerId: 'lb', addresses: [{ ipAddress: '92.5.71.111' }], listener: { protocol: 'HTTP', port: 80 } }) }) });
  vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'), 'utf8'), context);
  context.instances = [{ id: 'master', freeformTags: { ciComposeRole: 'master', ciComposeConfig: JSON.stringify({ v: 2, n: 2, x: 3, a: false, lb: 'lb', bp: 8080 }) } }];
  await vm.runInContext('refreshDeploymentBalancers(instances)', context);
  assert.match(panels.autoscalingCardContent.innerHTML, /Auto-scaling OFF/); assert.equal(panels.autoscalingAddButton.disabled, true);
  assert.equal(resources.PHP.autoscaling, undefined);
  context.configurationState.id = 'other'; vm.runInContext('renderAutoscalingCard()', context);
  assert.match(panels.autoscalingCardContent.innerHTML, /Not configured/); assert.equal(panels.autoscalingAddButton.disabled, false);
});

test('LB details show Scale down only above the deployed minimum and omit Actions/Dismantle controls', async()=>{
  for(const [count,minimum] of [[2,2],[3,2]]){
    const panel={dataset:{instance:'master'},isConnected:true,innerHTML:'',querySelector(){return {addEventListener(){}};}};
    const footer={innerHTML:'',querySelector:panel.querySelector};
    const data={members:Array.from({length:count},()=>({lifecycleState:'ACTIVE'})),minReplicas:minimum,stateMode:'runtime',lastLatencyMs:null};
    const context=vm.createContext({ getStateBadgeHtml,escapeHtml:String,configurationState:{id:'selected'},document:{getElementById:id=>id==='loadBalancerFooterActions'?footer:panel},buildOCIUrl:path=>path,
      fetch:async()=>({ok:true,json:async()=>data})});
    vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'),'utf8'),context);
    context.data=data;context.detailsContext={name:'PHP',instanceId:'master',settings:null};
    vm.runInContext('renderLoadBalancerDetails(data,detailsContext)',context);
    assert.equal(footer.innerHTML.includes('data-scale-down'),count>minimum);
    assert.equal(/Actions|Dismantle|Add replica/.test(panel.innerHTML),false);
    if(count>minimum)assert.match(footer.innerHTML,/minimum \(2\)/);
  }
});

test('LB modal exposes group export without an open CI details modal; busy and stale groups disable it', async () => {
  for (const state of ['stable','busy','stale']) {
    const listeners = new Map(), calls = [];
    const footer = {innerHTML:'',querySelector:selector=>({addEventListener:(event,fn)=>listeners.set(selector,fn)})};
    const panel = {innerHTML:''};
    const data = {stateMode:'runtime',minReplicas:2,members:[{role:'master',lifecycleState:'ACTIVE'},{role:'child',lifecycleState:'ACTIVE'}],stale:state==='stale'};
    const view = {instanceId:'master',name:'PHP 4',configId:'selected',settings:{compartmentId:'compartment',loadBalancer:{type:'lb'}},
      job:state==='busy'?{status:'running'}:null};
    const context = vm.createContext({escapeHtml:String,configurationState:{id:'selected'},
      document:{getElementById:id=>id==='loadBalancerFooterActions'?footer:panel},
      saveManagedGroupToResourceManager:(...args)=>calls.push(args),data,view});
    vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'),'utf8'),context);
    vm.runInContext('loadBalancerModalContext = view; renderLoadBalancerDetails(data,view)',context);
    assert.match(footer.innerHTML,/Save in Resource Manager/);
    assert.equal(/data-export-group disabled/.test(footer.innerHTML),state!=='stable');
    listeners.get('[data-export-group]')();
    assert.equal(calls.length,state==='stable'?1:0);
    if(calls.length){assert.equal(calls[0][0],'master');assert.equal(calls[0][1].compartmentId,'compartment');assert.equal(calls[0][2](),true);}
  }
});

test('deployment LB panel renders multiple live groups and clearly marks cached status on failure, then clears deleted groups',async()=>{
  let now=Date.now(),fail=false,calls=0;
  class Clock extends Date {static now(){return now;}}
  const panels={deploymentLoadBalancerCard:{hidden:true},deploymentLoadBalancerContent:{innerHTML:''},autoscalingCardContent:{innerHTML:''}};
  const context=vm.createContext({ getStateBadgeHtml,URL,Date:Clock,configurationState:{id:'selected'},getConfiguration:()=>({projectName:'PHP'}),configurationResources:{PHP:{autoscaling:{enabled:true,scaleOutEnabled:false}}},
    document:{getElementById:id=>panels[id]},escapeHtml:value=>String(value),buildOCIUrl:path=>path,
    fetch:async url=>{calls++;if(fail)throw new Error('temporary outage');return {ok:true,json:async()=>({loadBalancerId:url.includes('master-2')?'second':'first',loadBalancerType:'lb',loadBalancerState:url.includes('master-2')?'FAILED':'ACTIVE',ready:0,members:[{backendHealth:'CRITICAL'}],scaleOutEnabled:true,addresses:[{ipAddress:url.includes('master-2')?'192.0.2.2':'192.0.2.1'}],listener:{protocol:'HTTP',port:80}})};}});
  vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'),'utf8'),context);
  context.instances=[{id:'master-1',displayName:'PHP 1',lifecycleState:'ACTIVE',freeformTags:{ciComposeRole:'master'}},{id:'master-2',displayName:'PHP 2',lifecycleState:'FAILED',freeformTags:{ciComposeRole:'master'}}];
  await vm.runInContext('refreshDeploymentBalancers(instances)',context);
  assert.equal(calls,2);assert.equal(panels.deploymentLoadBalancerCard.hidden,false);
  assert.match(panels.deploymentLoadBalancerContent.innerHTML,/PHP 1/);assert.match(panels.deploymentLoadBalancerContent.innerHTML,/PHP 2/);
  assert.match(panels.deploymentLoadBalancerContent.innerHTML,/>ACTIVE</);assert.match(panels.deploymentLoadBalancerContent.innerHTML,/>FAILED</);
  assert.match(panels.deploymentLoadBalancerContent.innerHTML,/0 \/ 1 healthy/);
  assert.match(panels.deploymentLoadBalancerContent.innerHTML,/192.0.2.1/);assert.match(panels.deploymentLoadBalancerContent.innerHTML,/192.0.2.2/);
  fail=true;now+=11000;await vm.runInContext('refreshDeploymentBalancers(instances)',context);
  assert.match(panels.deploymentLoadBalancerContent.innerHTML,/Showing the last known status/);
  assert.match(panels.deploymentLoadBalancerContent.innerHTML,/192.0.2.1/);
  await vm.runInContext('refreshDeploymentBalancers([])',context);
  assert.equal(panels.deploymentLoadBalancerCard.hidden,true);assert.equal(panels.deploymentLoadBalancerContent.innerHTML,'');
});

test('enabling automatic scale-out requires the image-version warning; Cancel restores OFF',()=>{
  for(const approved of [false,true]){
    const checkbox={checked:true},warnings=[];let toggles=0;
    const context=vm.createContext({document:{getElementById:()=>checkbox},confirm:text=>{warnings.push(text);return approved;},recordToggle:()=>toggles++});
    vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'),'utf8'),context);
    vm.runInContext('toggleAutoscalingForm = recordToggle; confirmAutomaticScaleOut()',context);
    assert.equal(checkbox.checked,approved);assert.equal(toggles,1);assert.equal(warnings.length,1);
    assert.match(warnings[0],/different version from the master/);assert.match(warnings[0],/immutable image digests/);
  }
});

test('turning automatic scale-out OFF does not require the image-version confirmation',()=>{
  const checkbox={checked:false};let toggles=0;
  const context=vm.createContext({document:{getElementById:()=>checkbox},confirm:()=>assert.fail('Disabling must not prompt'),recordToggle:()=>toggles++});
  vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'),'utf8'),context);
  vm.runInContext('toggleAutoscalingForm = recordToggle; confirmAutomaticScaleOut()',context);
  assert.equal(checkbox.checked,false);assert.equal(toggles,1);
});
