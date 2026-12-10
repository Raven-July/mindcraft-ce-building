import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Agent } from '../src/agent/agent.js';
import { AgentSystem } from '../src/agent/agents/system.js';
import { getCommand } from '../src/agent/commands/index.js';
import { setSettings } from '../src/agent/settings.js';
import conversationManager from '../src/agent/conversation.js';

const settle=()=>new Promise(resolve=>setImmediate(resolve));
const call=(id='status')=>({id,name:'stats',arguments:{}});
function deferred() {
    let resolve;
    const promise=new Promise(done=>{resolve=done;});
    return {promise,resolve};
}
function setup(t,options={}) {
    setSettings({language:'en',max_commands:-1,agent_max_steps:12,agent_max_tool_calls:6,
        max_tool_calls_per_response:4,max_messages:100,tool_narration:'none',...options});
    const agent=new Agent(),said=[],turns=[],requests=[];
    agent.name='TestBot';agent.task={data:null};agent.blocked_actions=[];
    agent.self_prompter={isActive:()=>false,shouldInterrupt:()=>false,handleUserPromptedCmd:()=>{}};
    agent.bot=Object.assign(new EventEmitter(),{modes:{flushBehaviorLog:()=>''},inventory:{items:()=>[]}});
    agent.actions={stop:()=>Promise.resolve()};
    agent.history={add:(source,content)=>{
        turns.push({role:source===agent.name?'assistant':source==='system'?'system':'user',content:source===agent.name||source==='system'?content:`${source}: ${content}`});
        return Promise.resolve();
    },save:()=>Promise.resolve(),getHistory:()=>structuredClone(turns)};
    agent.routeResponse=(source,text)=>{said.push([source,text]);return Promise.resolve();};
    agent.prompter={use_brain:false,profile:{use_rp_agent:false,tool_narration:'none'},
        promptTools:(history,definitions)=>{requests.push({history:structuredClone(history),definitions});return Promise.resolve(['Done.',[]]);}};
    const system=new AgentSystem(agent);agent.agentSystem=system;
    t.after(()=>system.cancelTask());
    return {agent,system,said,turns,requests};
}
function longTask(t,options={}) {
    const state=setup(t,options),entered=deferred(),release=deferred();
    const command=getCommand('!stats'),original=command.perform;
    let executions=0,mainRequests=0;
    command.perform=()=>{executions++;entered.resolve();return release.promise;};
    t.after(()=>{command.perform=original;});
    state.agent.prompter.promptTools=(history,definitions)=>{
        state.requests.push({history:structuredClone(history),definitions});
        if(!definitions.length) return Promise.resolve([`Reply: ${history.at(-1).content}`,[]]);
        return Promise.resolve(++mainRequests===1?['',[call()]]:['Original task complete.',[]]);
    };
    return {...state,entered,release,executions:()=>executions};
}

test('ordinary native conversation retains its source and uses one request',async t=>{
    const {agent,said,requests,system}=setup(t);
    await agent.handleMessage('Alice','Hello');
    assert.deepEqual(said,[['Alice','Done.']]);assert.equal(requests.length,1);
    assert.equal(system.queue.hasItems(),false);assert.equal(agent.isIdle(),true);
});

test('a message waits for a running tool boundary, replies to its sender, then resumes work',async t=>{
    const {agent,system,said,requests,entered,release,executions}=longTask(t);
    const active=agent.handleMessage('Alice','Check status');await entered.promise;
    assert.equal(await agent.handleMessage('Bob','How is it going?'),true);
    assert.equal(system.queue.hasItems(),true);assert.deepEqual(said,[]);
    release.resolve('Status checked.');await active;
    assert.equal(executions(),1);assert.equal(said[0][0],'Bob');
    assert.deepEqual(said.at(-1),['Alice','Original task complete.']);
    assert.match(requests.at(-1).history.map(m=>m.content).join('\n'),/Update from Bob/);
    assert.equal(system.queue.hasItems(),false);
});

test('several players, repeated text, and an inbound agent are consumed once in arrival order',async t=>{
    const {agent,system,said,entered,release}=longTask(t);
    const active=agent.handleMessage('Alice','Check status');await entered.promise;
    for(const source of ['Bob','Carol','HelperBot','Bob']) await agent.handleMessage(source,'same question');
    release.resolve('Checked.');await active;
    assert.deepEqual(said.map(([source])=>source),['Bob','Carol','HelperBot','Bob','Alice']);
    assert.equal(system.queue.hasItems(),false);
});

test('identical replies to repeated requests from one player are not deduplicated away',async t=>{
    const {agent,said,entered,release}=longTask(t);
    const active=agent.handleMessage('Alice','Check status');await entered.promise;
    await agent.handleMessage('Bob','same');await agent.handleMessage('Bob','same');
    release.resolve('Checked.');await active;
    assert.equal(said.filter(([source])=>source==='Bob').length,2);
});

test('triage rejects unrelated messages before admission and leaves player protections intact',async t=>{
    const {agent,system,said,requests,entered,release}=longTask(t);
    const triaged=[];
    agent.decisions={enabled:true,config:{min_probability:0.85},triage:(source,message)=>{
        triaged.push([source,message]);return Promise.resolve({addressed:source==='Carol'?0.01:0.99});
    }};
    const active=agent.handleMessage('Alice','Check status');await entered.promise;
    assert.equal(await agent.handleMessage('Carol','Bob, hello'),false);
    assert.equal(system.queue.hasItems(),false);
    await agent.handleMessage('Bob','A relevant question');release.resolve('Checked.');await active;
    assert.deepEqual(triaged.map(([source])=>source),['Alice','Carol','Bob']);
    assert.ok(!said.some(([source])=>source==='Carol'));
    assert.ok(!requests.filter(r=>!r.definitions.length).some(r=>JSON.stringify(r.history).includes('Carol')));
});

test('slow triage preserves arrival order without delaying task execution',async t=>{
    const {agent,said,entered,release}=longTask(t),gate=deferred();
    const active=agent.handleMessage('Alice','Check status');await entered.promise;
    agent.decisions={enabled:true,config:{min_probability:0.85},triage:source=>source==='Bob'?gate.promise:Promise.resolve({addressed:1})};
    const b=agent.handleMessage('Bob','first'),c=agent.handleMessage('Carol','second');
    await settle();gate.resolve({addressed:1});await Promise.all([b,c]);
    release.resolve('Checked.');await active;
    assert.deepEqual(said.map(([source])=>source),['Bob','Carol','Alice']);
});

test('triage finishing after the task ends schedules the message as its own ordinary turn',async t=>{
    const {agent,system,said,entered,release}=longTask(t),gate=deferred();
    const active=agent.handleMessage('Alice','Check status');await entered.promise;
    agent.decisions={enabled:true,config:{min_probability:0.85},triage:()=>gate.promise};
    const late=agent.handleMessage('Bob','late');await settle();release.resolve('Checked.');await active;
    gate.resolve({addressed:1});await late;
    assert.deepEqual(said.map(([source])=>source),['Alice','Bob']);assert.equal(system.queue.hasItems(),false);
});

test('a tool batch yields unexecuted calls before replying and replanning',async t=>{
    const {agent,requests,entered,release,executions}=longTask(t);
    const original=agent.prompter.promptTools;let first=true;
    agent.prompter.promptTools=(history,definitions)=>{
        if(first) {first=false;return Promise.resolve(['',[call('one'),call('two'),call('three')]]);}
        return original(history,definitions);
    };
    // The resumed main request is terminal in this fixture.
    let resumed=false;
    agent.prompter.promptTools=((wrapped)=>(history,definitions)=>{
        if(!first&&definitions.length) {resumed=true;requests.push({history:structuredClone(history),definitions});return Promise.resolve(['Done.',[]]);}
        return wrapped(history,definitions);
    })(agent.prompter.promptTools);
    const active=agent.handleMessage('Alice','Check');await entered.promise;
    await agent.handleMessage('Bob','Update');release.resolve('Checked.');await active;
    assert.equal(executions(),1);assert.equal(resumed,true);
    const history=requests.at(-1).history;
    assert.equal(history.filter(m=>m.role==='tool').length,3);
    assert.match(history.find(m=>m.tool_call_id==='two').content,/NOT executed/);
    const assistantIndex=history.findIndex(m=>m.tool_calls?.length);
    assert.deepEqual(history.slice(assistantIndex+1,assistantIndex+4).map(m=>m.role),['tool','tool','tool']);
});

test('new messages do not renew the tool-call budget or launch a second loop',async t=>{
    const {agent,system,requests,entered,release,executions}=longTask(t,{agent_max_tool_calls:1});
    const active=agent.handleMessage('Alice','Check');await entered.promise;
    await agent.handleMessage('Bob','Update');release.resolve('Checked.');await active;
    assert.equal(executions(),1);assert.equal(requests.filter(r=>r.definitions.length).length,1);
    assert.equal(system.queue.hasItems(),false);
});

test('queued reply turns share the step budget and excess messages get explicit delivery failures',async t=>{
    const {agent,system,said,requests,entered,release}=longTask(t,{agent_max_steps:2});
    const active=agent.handleMessage('Alice','Check');await entered.promise;
    for(const source of ['Bob','Carol','Dave']) await agent.handleMessage(source,'Update');
    release.resolve('Checked.');await active;
    assert.equal(requests.length,2);assert.equal(said.filter(([s])=>s==='Bob').length,1);
    for(const source of ['Carol','Dave']) assert.match(said.find(([s])=>s===source)[1],/Please send it again/);
    assert.equal(system.queue.hasItems(),false);
});

test('no tools returned by a queued reply can execute',async t=>{
    const {agent,entered,release,executions}=longTask(t);
    const original=agent.prompter.promptTools;
    agent.prompter.promptTools=(history,definitions)=>!definitions.length?Promise.resolve(['I will act',[call('rogue')]]):original(history,definitions);
    const active=agent.handleMessage('Alice','Check');await entered.promise;
    await agent.handleMessage('Bob','Do something');release.resolve('Checked.');await active;
    assert.equal(executions(),1);
});

test('stop during a tool clears queued messages and suppresses stale results',async t=>{
    const {agent,system,said,entered,release}=longTask(t);
    const active=agent.handleMessage('Alice','Check');await entered.promise;
    await agent.handleMessage('Bob','Update');await agent.handleMessage('Carol','stop');
    assert.equal(system.queue.hasItems(),false);release.resolve('Checked.');await active;
    assert.deepEqual(said,[['Carol','Stopped.']]);assert.equal(agent.isIdle(),true);
});

test('stop invalidates both outstanding triage and a pending queued reply',async t=>{
    for(const duringTriage of [true,false]) {
        const {agent,system,said,entered,release}=longTask(t),gate=deferred();
        const active=agent.handleMessage('Alice','Check');await entered.promise;
        if(duringTriage) agent.decisions={enabled:true,config:{min_probability:0.85},triage:()=>gate.promise};
        else {
            const original=agent.prompter.promptTools;
            agent.prompter.promptTools=(h,d)=>d.length?original(h,d):gate.promise;
        }
        const incoming=agent.handleMessage('Bob','Update');await settle();
        if(!duringTriage) {await incoming;release.resolve('Checked.');await settle();}
        await agent.handleMessage('Carol','stop');
        gate.resolve(duringTriage?{addressed:1}:['Stale reply.',[]]);
        release.resolve('Checked.');await Promise.all([incoming,active]);
        assert.deepEqual(said,[['Carol','Stopped.']]);assert.equal(system.queue.hasItems(),false);
    }
});

test('queue handling errors reply to that sender and allow the original task to continue',async t=>{
    const {agent,said,entered,release}=longTask(t);
    const original=agent.prompter.promptTools;
    agent.prompter.promptTools=(h,d)=>d.length?original(h,d):Promise.reject(new Error('offline'));
    const active=agent.handleMessage('Alice','Check');await entered.promise;
    await agent.handleMessage('Bob','Update');release.resolve('Checked.');await active;
    assert.equal(said[0][0],'Bob');assert.match(said[0][1],/try again/);
    assert.deepEqual(said.at(-1),['Alice','Original task complete.']);
});

test('messages arriving during a queued reply are handled once; empty agent replies do not cause a loop',async t=>{
    const {agent,system,said,requests,entered,release}=longTask(t),gate=deferred();
    const original=agent.prompter.promptTools;let replies=0;
    agent.prompter.promptTools=(h,d)=>d.length?original(h,d):++replies===1?gate.promise:Promise.resolve(['',[]]);
    const active=agent.handleMessage('Alice','Check');await entered.promise;
    await agent.handleMessage('Bob','Question');release.resolve('Checked.');await settle();
    await agent.handleMessage('HelperBot','FYI');gate.resolve(['Answer.',[]]);await active;
    assert.equal(replies,2);assert.deepEqual(said,[['Bob','Answer.'],['Alice','Original task complete.']]);
    assert.equal(requests.filter(r=>r.definitions.length).length,2);assert.equal(system.queue.hasItems(),false);
});

test('Brain routes player and agent replies through supervision/RP while task context stays separate',async t=>{
    const {agent,system,said}=setup(t),gate=deferred();agent.prompter.use_brain=true;
    agent.prompter.profile.use_rp_agent=true;
    let rpCalls=0,brainCalls=0;
    agent.prompter.handleRequest=(role,history)=>{
        if(role==='rp') {rpCalls++;return Promise.resolve(['{"chat_response":"In character."}',[]]);}
        brainCalls++;return Promise.resolve(['',[
            {id:'say',name:'say',arguments:{message:'Still working.'}},
            {id:'note',name:'injectNote',arguments:{note:'Use the north side.'}},
        ]]);
    };
    system.task.performTask=()=>gate.promise;
    await system.startDirective({objective:'Gather wood'},'Alice');
    await agent.handleMessage('Bob','Use the north side');await agent.handleMessage('HelperBot','FYI');
    assert.equal(brainCalls,2);assert.equal(rpCalls,2);
    assert.deepEqual(said.map(([source])=>source),['Bob','HelperBot']);
    assert.equal(system.queue.drain().every(item=>item.message==='Use the north side.'),true);
    system.queue.enqueue({source:'Bob',message:'late task context',type:'context'});
    gate.resolve({work_done:true});await system.activeTask;assert.equal(system.queue.hasItems(),false);
});

test('Brain stopTask, failed tasks, and stopped injectNote cannot leak context into another task',async t=>{
    for(const stop of [true,false]) {
        const {agent,system}=setup(t),gate=deferred();agent.prompter.use_brain=true;
        system.task.performTask=()=>gate.promise;
        await system.startDirective({objective:'Gather'},'Alice');
        system.queue.enqueue({source:'Bob',message:'old',type:'context'});
        if(stop) await system.apply({name:'stopTask',arguments:{}},'Alice');
        gate.resolve({work_done:false,blocked:true});await system.activeTask;
        assert.equal(system.queue.hasItems(),false);
        if(stop) {
            const result=await system.apply({name:'injectNote',arguments:{note:'stale'}},'Alice');
            assert.match(result,/No active task/);assert.equal(system.queue.hasItems(),false);
        }
    }
});

test('a known inbound agent uses existing private routing while the original player keeps public replies',async t=>{
    const {agent,said,entered,release}=longTask(t);
    conversationManager.initAgent(agent);conversationManager.updateAgents([{name:'HelperBot',in_game:true}]);
    conversationManager._getConvo('HelperBot').active=true;
    const original=conversationManager.sendToBot;
    conversationManager.sendToBot=(source,text)=>{said.push([source,text]);};
    agent.routeResponse=Agent.prototype.routeResponse.bind(agent);
    agent.openChat=text=>{said.push(['public',text]);return Promise.resolve();};
    t.after(()=>{
        conversationManager.sendToBot=original;conversationManager.updateAgents([]);
        conversationManager.convos={};conversationManager._stopMonitor();
    });
    const active=agent.handleMessage('Alice','Check');await entered.promise;
    await agent.handleMessage('HelperBot','(FROM OTHER BOT)Where are you?');
    release.resolve('Checked.');await active;
    assert.deepEqual(said.map(([source])=>source),['HelperBot','public']);
    assert.equal(agent.last_sender,'HelperBot');
});

test('a stop admits fresh requests without waiting for an obsolete classifier',async t=>{
    const {agent,said}=setup(t),gate=deferred();
    agent.decisions={enabled:true,config:{min_probability:0.85},triage:()=>gate.promise};
    const stale=agent.handleMessage('Alice','Old request');await settle();
    await agent.handleMessage('Bob','stop');agent.decisions.enabled=false;
    await agent.handleMessage('Carol','New request');
    gate.resolve({addressed:1});await stale;
    assert.deepEqual(said,[['Bob','Stopped.'],['Carol','Done.']]);
});

test('triage-classified stop cancels the active loop before a queued update is consumed',async t=>{
    const {agent,system,said,entered,release}=longTask(t);
    const active=agent.handleMessage('Alice','Check');await entered.promise;
    await agent.handleMessage('Bob','Update');
    agent.decisions={enabled:true,config:{min_probability:0.85},triage:()=>Promise.resolve({addressed:0.99,intent:'stop'})};
    await agent.handleMessage('Carol','Please end the task');release.resolve('Checked.');await active;
    assert.deepEqual(said,[['Carol','Stopped.']]);assert.equal(system.queue.hasItems(),false);
});

test('stop while recording a queued reply cannot deliver it after cancellation',async t=>{
    const {agent,said,entered,release}=longTask(t),recording=deferred(),finish=deferred();
    const add=agent.history.add;
    agent.history.add=(source,text)=>{
        if(source===agent.name&&text.startsWith('Reply:')) {recording.resolve();return finish.promise;}
        return add(source,text);
    };
    const active=agent.handleMessage('Alice','Check');await entered.promise;
    await agent.handleMessage('Bob','Question');release.resolve('Checked.');await recording.promise;
    await agent.handleMessage('Carol','stop');finish.resolve();await active;
    assert.deepEqual(said,[['Carol','Stopped.']]);
});
