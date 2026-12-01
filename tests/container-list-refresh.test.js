'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const main = fs.readFileSync(require.resolve('../public/js/main'),'utf8');
const source = main.slice(main.indexOf('function escapeRegExp('),main.indexOf('async function displayContainerInstancesWithDetails('));
const settle = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const content = { innerHTML:'UPDATING', querySelector(){return null;} };
  const renders = []; let requests = 0;
  const config = { projectName:'PHP',compartmentId:'compartment',region:'eu-frankfurt-1' };
  const context = vm.createContext({
    ProjectInstances: require('../public/js/project-instances'),
    console, configurationState:{id:'selected'},pendingContainerInstancesLoad:null,containerInstancesLoadSequence:0,
    containerInstancesStateScope:null,previousInstanceStates:new Map([['member','UPDATING']]),containerInstancesCount:0,
    getConfiguration:()=>config,document:{getElementById:()=>content},buildQueryString:()=>'',
    refreshRollingUpdateNotice(){},refreshDeploymentBalancers(){},
    fetch:async()=>{requests++;return {json:async()=>({success:true,data:[{id:'member',displayName:'PHP 3',lifecycleState:'ACTIVE'}]})};},
    displayContainerInstancesWithDetails:async(items,loadId,snapshot)=>new Promise(resolve=>renders.push({items,loadId,snapshot,finish(paint=true){
      const valid = vm.runInContext(`isCurrentContainerInstancesLoad(${loadId}, ${JSON.stringify(snapshot)})`,context);
      if(paint&&valid)content.innerHTML=items[0].lifecycleState;
      resolve(paint&&valid);
    }}))
  });
  vm.runInContext(source,context);
  vm.runInContext('containerInstancesStateScope = getContainerInstancesStateScope(getConfiguration())',context);
  return {context,content,renders,config,requests:()=>requests,load:force=>vm.runInContext(`loadContainerInstances(${Boolean(force)})`,context)};
}

test('background polls join a slow table update and commit lifecycle cache only after ACTIVE is painted',async()=>{
  const f=fixture(),first=f.load();await settle();
  assert.equal(f.renders.length,1);assert.equal(f.context.previousInstanceStates.get('member'),'UPDATING');
  const overlap=f.load();await settle();assert.equal(f.requests(),1);assert.equal(f.renders.length,1);
  f.renders[0].finish();await Promise.all([first,overlap]);
  assert.equal(f.content.innerHTML,'ACTIVE');assert.equal(f.context.previousInstanceStates.get('member'),'ACTIVE');
});

test('discarded table render does not poison state cache; unchanged ACTIVE response is rendered on the next refresh',async()=>{
  const f=fixture(),first=f.load();await settle();f.renders[0].finish(false);await first;
  assert.equal(f.context.previousInstanceStates.get('member'),'UPDATING');
  const second=f.load();await settle();assert.equal(f.renders.length,2);
  f.renders[1].finish();await second;assert.equal(f.content.innerHTML,'ACTIVE');
});

test('configuration switch starts a new load immediately and late old render cannot overwrite the selected scope',async()=>{
  const f=fixture(),first=f.load();await settle();
  f.config.region='us-phoenix-1';const second=f.load();await settle();assert.equal(f.requests(),2);
  f.renders[0].finish();await first;assert.equal(f.content.innerHTML,'UPDATING');
  f.renders[1].finish();await second;assert.equal(f.content.innerHTML,'ACTIVE');
});

test('explicit refresh paints the table even when cached lifecycle states are unchanged',async()=>{
  const f=fixture();f.context.previousInstanceStates.set('member','ACTIVE');
  const loading=f.load(true);await settle();assert.equal(f.renders.length,1);
  f.renders[0].finish();await loading;assert.equal(f.content.innerHTML,'ACTIVE');
});

test('replacement progress repaints on the main page even while OCI lifecycle remains ACTIVE', async () => {
  const f = fixture(); let phase = 'creating', sent;
  f.context.buildQueryString = params => { sent = params; return ''; };
  f.context.fetch = async () => ({ json: async () => ({ success: true, data: [{ id: 'member', displayName: 'PHP 3', lifecycleState: 'ACTIVE', replacementOperation: { id: 'job', status: 'running', phase } }] }) });
  const first = f.load(); await settle(); f.renders[0].finish(); await first;
  assert.equal(sent.configId, 'selected');
  phase = 'deleting';
  const second = f.load(); await settle();
  assert.equal(f.renders.length, 2);
  assert.equal(f.renders[1].items[0].replacementOperation.phase, 'deleting');
  f.renders[1].finish(); await second;
});

test('independent Gateway status repaints the new CI row after replacement cleanup is complete', async () => {
  const f = fixture(); let status = 'running';
  f.context.fetch = async () => ({ json: async () => ({ success: true, data: [{ id: 'member', displayName: 'PHP 3', lifecycleState: 'ACTIVE', gatewayOperation: { status } }] }) });
  const first = f.load(); await settle(); f.renders[0].finish(); await first;
  status = 'failed';
  const second = f.load(); await settle();
  assert.equal(f.renders.length, 2);
  assert.equal(f.renders[1].items[0].replacementOperation, undefined);
  assert.equal(f.renders[1].items[0].gatewayOperation.status, 'failed');
  f.renders[1].finish(); await second;
});
