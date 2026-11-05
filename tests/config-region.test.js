'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const main = fs.readFileSync(require.resolve('../public/js/main'),'utf8');
const selection = main.slice(main.indexOf('function getCurrentOCIConfigSelection('),main.indexOf('function getSavedOCIConfigSelection('));
const loader = main.slice(main.indexOf('let regionLoadSequence = 0;'),main.indexOf('async function loadCompartments('));
const save = main.slice(main.indexOf('async function saveConfiguration('),main.indexOf('function getConfiguration('));
function fixture() {
  const notices=[], requests=[], events=[];
  const fields = Object.fromEntries(Object.entries({region:'eu-frankfurt-1',ociConfigFile:'/config',ociConfigProfile:'DEFAULT',projectName:'PVP',compartmentId:'compartment',subnetId:'old-subnet',logGroupId:'',autoReloadTime:'5'})
    .map(([id,value])=>{const node={value,dataset:{},disabled:false,children:[],appendChild(option){this.children.push(option);}};
      Object.defineProperty(node,'innerHTML',{get(){return this.html;},set(html){this.html=html;this.value='';this.children=[];}});
      return [id,node];}));
  const context=vm.createContext({URLSearchParams,
    document:{getElementById:id=>fields[id],createElement:()=>({})},
    getConfiguration:()=>({projectName:'PVP',region:'eu-frankfurt-1'}),showNotification:text=>notices.push(text),
    loadOCIProfiles:async()=>events.push('profiles'),loadCompartments:async()=>events.push(`compartments:${fields.region.value}`),
    startMainPageAutoReload:()=>assert.fail('Invalid region must not save'),
    fetch:async url=>{requests.push(url);return {ok:true,json:async()=>({success:true,region:'us-phoenix-1'})};}
  });
  vm.runInContext(selection+loader+save,context);
  return {context,fields,notices,requests,events,load:()=>vm.runInContext('loadRegionFromConfig()',context)};
}

test('region dropdown only contains the selected CLI profile region and networking uses it instead of the saved region',async()=>{
  const f=fixture();
  await vm.runInContext('refreshOCIConfiguration(true)',f.context);
  assert.deepEqual(f.events,['profiles','compartments:us-phoenix-1']);
  assert.equal(f.fields.region.value,'us-phoenix-1');assert.equal(f.fields.region.disabled,false);
  assert.deepEqual(f.fields.region.children.map(o=>o.value),['us-phoenix-1']);
  assert.equal(f.fields.region.dataset.configPath,'/config');assert.equal(f.fields.region.dataset.profile,'DEFAULT');
  assert.equal(vm.runInContext('getCurrentOCIConfigSelection().region',f.context),'us-phoenix-1');
  assert.equal(f.fields.subnetId.value,'');
});
test('missing CLI region clears stale saved region and blocks Save instead of falling back',async()=>{
  const f=fixture();f.context.fetch=async()=>({ok:false,json:async()=>({error:'Missing region'})});
  await f.load();await vm.runInContext('saveConfiguration()',f.context);
  assert.equal(f.fields.region.value,'');assert.equal(f.fields.region.disabled,true);
  assert.match(f.notices.at(-1),/Add region.*CLI profile/);
});
test('a late previous-profile response cannot replace the newly selected profile region',async()=>{
  const f=fixture(),pending=[];
  f.context.fetch=url=>new Promise(resolve=>pending.push({url,resolve}));
  const old=f.load();f.fields.ociConfigProfile.value='PHX';const current=f.load();
  pending[1].resolve({ok:true,json:async()=>({success:true,region:'us-phoenix-1'})});await current;
  pending[0].resolve({ok:true,json:async()=>({success:true,region:'eu-frankfurt-1'})});await old;
  assert.equal(f.fields.region.value,'us-phoenix-1');assert.equal(f.fields.region.dataset.profile,'PHX');
});
test('Save requires a completed region refresh for the currently selected CLI file and profile',async()=>{
  const f=fixture();await f.load();f.fields.ociConfigProfile.value='OTHER';
  await vm.runInContext('saveConfiguration()',f.context);
  assert.match(f.notices.at(-1),/Add region.*Refresh/);
});
