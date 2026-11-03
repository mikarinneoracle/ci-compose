'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const main = fs.readFileSync(require.resolve('../public/js/main'), 'utf8');
const restart = main.slice(main.indexOf('async function restartContainerInstance('), main.indexOf('// Stop container instance\n'));
const stop = main.slice(main.indexOf('async function stopContainerInstance('), main.indexOf('// Save to Resource Manager\n'));
const footerStart = main.indexOf('// Edit, Save, Cancel, Restart, Delete, and Close buttons');
const footer = main.slice(footerStart, main.indexOf('    detailsDiv.innerHTML = html;', footerStart));

test('master Stop/Restart route through group preview; children never reach individual power endpoints', async () => {
  for (const role of ['master', 'child']) {
    const calls = [], notices = [];
    const context = vm.createContext({
      currentEditingInstance: { id: 'member', freeformTags: { ciComposeGroup: 'group', ciComposeRole: role } },
      runGroupOperation(id, kind) { calls.push([id,kind]); }, showNotification(text) { notices.push(text); },
      fetch() { assert.fail('Must not call individual power/restore endpoints'); }
    });
    vm.runInContext(restart + '\n' + stop, context);
    await vm.runInContext("restartContainerInstance('member'); stopContainerInstance('member')", context);
    assert.deepEqual(calls, role === 'master' ? [['member','restart'],['member','stop']] : []);
    assert.equal(notices.length, role === 'child' ? 2 : 0);
  }
});

test('master footer explicitly says Restart group and Stop group; standalone controls retain their labels', () => {
  for (const managed of [true,false]) {
    const context = vm.createContext({ html: '', containerInstanceId: 'master', isAutoscalingReplica: false,
      instance: { lifecycleState: 'ACTIVE', freeformTags: managed ? { ciComposeGroup: 'group', ciComposeRole: 'master' } : {} } });
    const html = vm.runInContext(footer+'\nhtml;', context);
    assert.equal(html.includes('Restart group'), managed); assert.equal(html.includes('Stop group'), managed);
    assert.match(html,/detailsRestartBtn/); assert.match(html,/detailsStopBtn/);
  }
});

test('power confirmation previews the whole group and retains LB; Cancel sends no mutation and approval queues selected kind', async () => {
  for (const kind of ['stop','restart']) for (const approved of [false,true]) {
    const requests = [], confirmations = [], progress = [];
    const context = vm.createContext({ configurationState: { id: 'selected' },
      buildOCIUrl:(path,params)=>`${path}?configId=${params.configId}&kind=${params.kind || ''}`,
      confirm:text=>{confirmations.push(text); return approved;}, showNotification:text=>assert.fail(text),
      fetch:async(url,options={})=>{requests.push({url,options});return {ok:true,json:async()=>options.method==='POST'?{job:{id:'power'}}:{plan:{master:{name:'PHP 3'},children:[{id:'child',name:'replica'}],token:'reviewed'}}};}
    });
    vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'),'utf8'),context);
    context.progress = async(id,cid)=>progress.push([id,cid]); vm.runInContext('trackRollingUpdate = progress',context);
    await vm.runInContext(`runGroupOperation('master','${kind}')`,context);
    assert.match(confirmations[0],/entire deployment group/); assert.match(confirmations[0],/replica/);
    assert.match(confirmations[0],/LB and instance IDs stay/);
    assert.equal(requests.length, approved ? 2 : 1);
    if (approved) {
      assert.deepEqual(JSON.parse(requests[1].options.body),{kind,confirm:true,planToken:'reviewed'});
      assert.deepEqual(progress,[['power','selected']]);
    }
  }
});


test('active group confirmation describes rolling drain/health and paused scaling instead of stopping the whole group first', async () => {
  const confirmations = [];
  const context = vm.createContext({ configurationState:{id:'selected'}, buildOCIUrl:path=>path,
    confirm:text=>{confirmations.push(text);return false;}, showNotification:text=>assert.fail(text),
    fetch:async()=>({ok:true,json:async()=>({plan:{restartMode:'rolling',master:{name:'master'},children:[],token:'reviewed'}})})
  });
  vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'),'utf8'),context);
  await vm.runInContext("runGroupOperation('master','restart')",context);
  assert.match(confirmations[0],/Scaling pauses/);
  assert.match(confirmations[0],/Members restart one at a time after drain and health checks/);
  assert.doesNotMatch(confirmations[0],/controller is stopped first/);
});

test('accepted group operation closes only its originating details modal and never opens LB details', async () => {
  for (const scenario of ['accepted', 'cancelled', 'failed', 'navigated', 'changed-config']) {
    const events = [];
    const context = vm.createContext({
      configurationState: { id: 'selected' }, currentEditingInstance: { id: 'master' },
      buildOCIUrl: path => path, confirm: () => scenario !== 'cancelled',
      closeDetailsModal: () => events.push('closed'), showNotification: () => events.push('error'),
      fetch: async (url, options = {}) => {
        if (options.method !== 'POST') return { ok: true, json: async () => ({ plan: { master: { name: 'master' }, children: [], token: 'reviewed' } }) };
        if (scenario === 'navigated') context.currentEditingInstance = { id: 'other' };
        if (scenario === 'changed-config') context.configurationState.id = 'other';
        return { ok: scenario !== 'failed', json: async () => ({ job: { id: 'job' }, error: 'Rejected' }) };
      }
    });
    vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'), 'utf8'), context);
    context.progress = () => events.push('tracked');
    vm.runInContext('trackRollingUpdate = progress; showRollingUpdateProgress = () => { throw new Error("LB modal must stay closed"); }', context);
    await vm.runInContext("runGroupOperation('master', 'restart')", context);
    assert.deepEqual(events, scenario === 'accepted' ? ['closed', 'tracked'] : scenario === 'cancelled' ? [] : scenario === 'failed' ? ['error'] : ['tracked'], scenario);
  }
});
