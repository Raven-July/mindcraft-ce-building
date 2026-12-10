import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,readFileSync,rmSync,readdirSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {AgentSystem} from '../src/agent/agents/system.js';
import convoManager from '../src/agent/conversation.js';
import {History} from '../src/agent/history.js';
import {Goals} from '../src/agent/goals/goals.js';
import {getCommand} from '../src/agent/commands/index.js';
import {setSettings} from '../src/agent/settings.js';
import settings from '../src/agent/settings.js';
import {Replay} from '../src/models/replay.js';
import {writeFileSync} from 'node:fs';

const call=(name,args={})=>({id:`${name}-call`,name,arguments:args});
const turn=(...calls)=>['',calls];
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function setup(t,brain=[],task=[]) {
    setSettings({agent_max_steps:8,agent_max_tool_calls:10,max_messages:100,host:'local',port:1,tool_narration:'none'});
    let brainCalls=0,taskCalls=0,stops=0;
    const said=[],saved=[],history=[];
    const agent={name:'TestBot',bot:Object.assign(new EventEmitter(),{worldIdentity:'world-a',game:{dimension:'overworld'},inventory:{items:()=>[]}}),
        blocked_actions:[],self_prompter:{handleUserPromptedCmd:()=>{}},
        actions:{stop:()=>{stops++;return Promise.resolve();},currentActionLabel:''},
        history:{getHistory:()=>structuredClone(history),add:(name,content)=>{history.push({role:name==='system'?'system':'assistant',content});return Promise.resolve();},save:()=>{saved.push(1);return Promise.resolve();}},
        routeResponse:(source,text)=>{said.push([source,text]);return Promise.resolve();},
        prompter:{use_brain:true,profile:{use_rp_agent:false,tool_narration:'none'},replaceStrings:prompt=>Promise.resolve(prompt),
            handleRequest:()=>{const value=brain[brainCalls++];if(!value) return Promise.reject(new Error('Unexpected Brain request'));return Promise.resolve(value);},
            requestTools:()=>{const value=task[taskCalls++];if(!value) return Promise.reject(new Error('Unexpected Task request'));return Promise.resolve(value);},
            selectTaskModel:()=>null},
    };
    const system=new AgentSystem(agent);agent.agentSystem=system;
    t.after(()=>system.cancelTask());
    return {system,agent,said,saved,history,counts:()=>({brainCalls,taskCalls,stops})};
}
test('native Brain assigns a concrete task and Task explicitly hands completion back',async t=>{
    const {system,counts}=setup(t,[turn(call('directTask',{objective:'Check status',briefing:'Use stats'}))],[turn(call('taskDone',{summary:'Status checked'}))]);
    await system.handleMessage('Player','Check status');await system.activeTask;
    assert.equal(system.lastDirective.outcome,'done');assert.equal(system.currentDirective,null);
    assert.deepEqual(counts(),{brainCalls:1,taskCalls:1,stops:0});
    assert.equal(system.brain.message_history.at(-1).role,'tool');
});
test('directTask uses the planned task id despite rewording and preserves the original record',async t=>{
    const {system}=setup(t,[],[turn(call('taskDone',{summary:'Floor checked'}))]);
    const record=system.ledger.add('Build the second floor');
    await system.apply(call('directTask',{task_id:record.id,objective:'Build and inspect the upper floor'}),'Player');
    await system.activeTask;
    assert.equal(system.ledger.items.length,1);
    assert.equal(system.ledger.get(record.id).status,'completed');
    assert.equal(system.ledger.get(record.id).objective,'Build the second floor');
    assert.equal(system.lastDirective.taskId,record.id);
    assert.equal(system.ledger.get(record.id).evidence,'Floor checked');
});
test('a narrower child finishes without marking its parent complete',async t=>{
    const {system}=setup(t,[],[turn(call('taskDone',{summary:'Floor placed'}))]);
    const parent=system.ledger.add('Build floor and roof');
    await system.apply(call('directTask',{parent_task_id:parent.id,objective:'Build floor'}),'Player');
    await system.activeTask;
    const child=system.ledger.items.find(item=>item.parentId===parent.id);
    assert.equal(child.status,'completed');assert.equal(parent.status,'planned');
});
test('invalid and completed task ids cannot launch or replace work',async t=>{
    const {system}=setup(t);
    const record=system.ledger.add('Already done',{status:'completed'});
    await assert.rejects(system.startDirective({task_id:'missing',objective:'Do work',replace:true},'Player'),/Unknown task/);
    await assert.rejects(system.startDirective({task_id:record.id,objective:'Redo work'},'Player'),/explicitly reopen/);
    await assert.rejects(system.startDirective({parent_task_id:'missing',objective:'Child'},'Player'),/Unknown parent/);
    assert.equal(system.ledger.items.length,1);assert.equal(system.activeTask,null);
});
test('finished work survives snapshot and is supplied to later Brain decisions',async t=>{
    const {system,agent}=setup(t,[turn(call('directTask',{objective:'Inspect fountain'})),turn(call('wait'))],
        [turn(call('taskDone',{summary:'Fountain basin inspected'}))]);
    await system.handleMessage('Player','Inspect fountain');await system.activeTask;
    const snapshot=system.snapshot();
    assert.equal(snapshot.tasks[0].status,'completed');
    assert.match(snapshot.tasks[0].evidence,/basin inspected/);
    system.ledger.items=[];system.restore(snapshot);system.onSpawn();
    await system.handleMessage('Player','What next?');
    assert.ok(system.brain.message_history.some(m=>m.role==='user' && m.content.includes('Fountain basin inspected')));
    assert.equal(agent.agentSystem.ledger.items.length,1);
});
test('a model connection failure cannot replace the previous memory summary',async t=>{
    const {agent}=setup(t);
    agent.prompter.promptMemSaving=()=>Promise.resolve('My brain disconnected, try again.');
    const history=new History(agent);history.memory='Garden already completed';
    await history.summarizeMemories([{role:'user',content:'Keep this'}]);
    assert.equal(history.memory,'Garden already completed');
});
test('a thrown summary request retains memory and archives the original turns',async t=>{
    const {agent}=setup(t);const dir=mkdtempSync(path.join(tmpdir(),'ce-summary-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    agent.prompter.promptMemSaving=()=>Promise.reject(new Error('offline'));
    const history=new History(agent);history.memory='Garden already completed';history.max_messages=1;
    history.full_history_fp=path.join(dir,'history.json');writeFileSync(history.full_history_fp,'[]');
    await history.add('Player','A new update');
    assert.equal(history.memory,'Garden already completed');
    assert.match(JSON.parse(readFileSync(history.full_history_fp))[0].content,/A new update/);
});
test('taskDone without a factual summary cannot mark a task complete',async t=>{
    const {system}=setup(t,[],[turn(call('taskDone',{summary:''})),turn(call('taskDone',{summary:'Checked the result'}))]);
    await system.startDirective({objective:'Check the result'},'Player');await system.activeTask;
    assert.equal(system.ledger.items[0].status,'completed');
    assert.equal(system.ledger.items[0].evidence,'Checked the result');
});
test('injectNote without running work does not restart an old directive',async t=>{
    const {system}=setup(t);system.lastDirective={objective:'Previously completed',outcome:'done'};
    await assert.rejects(system.apply(call('injectNote',{note:'Another idea'}),'Player'),/No task is running/);
    assert.equal(system.activeTask,null);assert.equal(system.ledger.items.length,0);
});
test('idle reflection is scheduled at the configured interval and stop pauses it',async t=>{
    const {system,agent}=setup(t);let now=0;system.now=()=>now;system.lastIdleCheck=0;system.ready=true;
    agent.prompter.profile.brain_idle_seconds=30;
    const wakes=[];system.wake=(...args)=>wakes.push(args);
    now=29999;system.tick();assert.equal(wakes.length,0);
    now=30000;system.tick();assert.equal(wakes.length,1);
    await system.handleMessage('Player','stop');
    now=90000;system.tick();assert.equal(wakes.length,1);
});
test('goal bookkeeping continues to a task handoff rather than silently leaving the bot idle',async t=>{
    const {system,counts}=setup(t,[turn(call('addGoal',{name:'logs',item:'oak_log',count:3})),turn(call('directTask',{objective:'Gather three logs'}))],
        [turn(call('taskDone',{summary:'Gathered logs'}))]);
    await system.handleMessage('Player','Gather wood');await system.activeTask;
    assert.equal(counts().brainCalls,2);assert.equal(system.lastDirective.objective,'Gather three logs');
});
test('taskDone does not imply an inventory goal is fulfilled without the required items',async t=>{
    const {system}=setup(t);
    const goal=system.brain.goals.addGoal('logs','get wood',1,[],{item:'oak_log',count:5});
    await assert.rejects(system.apply(call('completeGoal',{name:goal.id}),'Player'),/inventory has 0/);
    assert.equal(goal.status,'active');
});
test('unknown tool categories are rejected before starting a Task',async t=>{
    const {system}=setup(t);
    await assert.rejects(system.startDirective({objective:'Gather wood',tools:['mine','craft']},'Player'),/exact available names/);
    assert.equal(system.activeTask,null);
});
test('Brain corrects malformed supervision calls boundedly and reports a final blocker',async t=>{
    const {system,said,counts}=setup(t,[turn(call('directTask',{objective:42})),turn(call('directTask',{objective:42})),turn(call('directTask',{objective:42}))]);
    await system.handleMessage('Player','Get wood');
    assert.equal(counts().brainCalls,3);assert.equal(system.activeTask,null);assert.match(said.at(-1)[1],/couldn't work out/);
    assert.ok(!said.at(-1)[1].includes('directTask'));
});
test('a plain stop cancels immediately without invoking the Brain or an optional decision model',async t=>{
    const {system,agent,counts,said}=setup(t);
    agent.decisions={enabled:true,triage:()=>{throw new Error('Stop must bypass classification');}};
    await system.handleMessage('Player','stop');assert.equal(counts().brainCalls,0);assert.equal(counts().stops,1);assert.equal(said[0][1],'Stopped.');
});

test('death pauses the active task and reassesses only after respawn',async t=>{
    const {system}=setup(t);system.ready=true;
    const item=system.ledger.add('Build shelter',{status:'running'});
    system.currentDirective={objective:item.objective,taskId:item.id};
    const sequence=system.onDeath();
    assert.equal(system.ledger.get(item.id).status,'paused');
    assert.equal(system.autonomyPaused,false);assert.equal(system.awaitingRespawn,true);
    system.tick();assert.equal(system.pendingWake,null);
    system.onRespawn(sequence);
    assert.equal(system.awaitingRespawn,false);
    assert.match(system.pendingWake.message,/respawned after dying/);
    assert.match(system.pendingWake.message,/Build shelter/);
    assert.match(system.pendingWake.message,/Do not assume previous actions completed/);
});

test('respawn respects explicit stops and ignores stale spawn completions',async t=>{
    const {system}=setup(t);system.ready=true;
    const old=system.onDeath(),latest=system.onDeath();
    system.onRespawn(old);assert.equal(system.awaitingRespawn,true);
    system.cancelTask();system.onRespawn(latest);
    assert.equal(system.awaitingRespawn,false);assert.equal(system.autonomyPaused,true);
    assert.equal(system.pendingWake,null);
});

test('messages received while dead are processed after respawn',async t=>{
    const {system,counts}=setup(t,[turn(call('wait'))]);system.ready=true;
    const sequence=system.onDeath();
    await system.handleMessage('Player','Check the shelter');
    assert.equal(counts().brainCalls,0);
    system.onRespawn(sequence);await system.pending;
    assert.equal(counts().brainCalls,1);
    assert.ok(system.brain.message_history.some(m=>m.role==='user'&&m.content.includes('Check the shelter')));
});
test('decision triage ignores confident unrelated chat and uncertainty falls back to Brain',async t=>{
    const {system,agent,counts}=setup(t,[turn(call('wait'))]);
    agent.decisions={enabled:true,config:{min_probability:0.85},triage:()=>Promise.resolve({addressed:0.01})};
    await system.handleMessage('Player','Conversation with someone else');assert.equal(counts().brainCalls,0);
    agent.decisions.triage=()=>Promise.resolve(null);
    await system.handleMessage('Player','An uncertain request');assert.equal(counts().brainCalls,1);
});
test('confident continue checks skip three routine Brain calls then require supervision',async t=>{
    const {system,agent,counts}=setup(t,[turn(call('wait'))]);let decisionCalls=0;
    agent.decisions={enabled:true,taskStatus:()=>{decisionCalls++;return Promise.resolve('continue');}};
    system.onSpawn();system.currentDirective={objective:'Gather wood',source:'Player'};
    for(let i=0;i<4;i++) {
        system.wake('Player','Periodic status: mining');clearTimeout(system.wakeTimer);system.wakeTimer=null;
        await system.flushWake();if(i<3) assert.equal(counts().brainCalls,0);
    }
    assert.equal(decisionCalls,4);assert.equal(counts().brainCalls,1);
});
test('addressed stop uses the actual bot name and never needs inference',async t=>{
    const {system,counts,said}=setup(t);
    await system.handleMessage('Player','TestBot, stop!');
    assert.equal(counts().brainCalls,0);assert.equal(counts().stops,1);assert.equal(said[0][1],'Stopped.');
});
test('a failed goal check prevents the rest of a completion announcement batch',async t=>{
    const {system,agent,said}=setup(t,[turn(call('completeGoal',{name:'logs'}),call('messagePlayer',{player:'Player',message:'All done!'})),turn(call('messagePlayer',{player:'Player',message:'I still need five logs.'}),call('wait'))]);
    agent.bot.players={Player:{}};
    system.brain.goals.addGoal('logs','',1,[],{item:'oak_log',count:5});
    await system.handleMessage('Player','Are you done?');
    assert.deepEqual(said.map(s=>s[1]),['I still need five logs.']);
    assert.ok(system.brain.message_history.some(m=>m.role==='tool'&&m.content.startsWith('NOT executed')));
});
test('a stale Brain response after cancellation cannot launch work',async t=>{
    const {system,agent}=setup(t);let release;
    agent.prompter.handleRequest=()=>new Promise(resolve=>{release=resolve;});
    const pending=system.handleMessage('Player','Mine');await settle();system.cancelTask();
    release(turn(call('directTask',{objective:'Mine'})));await pending;assert.equal(system.currentDirective,null);assert.equal(system.activeTask,null);
});
test('stop during replacement shutdown cannot launch the queued replacement task',async t=>{
    const {system}=setup(t,[turn(call('directTask',{objective:'Mine iron instead',replace:true}))]);
    let finish,starts=0;
    system.task.performTask=()=>{starts++;return new Promise(resolve=>{finish=resolve;});};
    await system.startDirective({objective:'Gather wood'},'Player');
    const replacement=system.handleMessage('Player','Mine iron instead');await settle();
    await system.handleMessage('Player','stop');finish({work_done:false});await replacement;
    assert.equal(starts,1);assert.equal(system.currentDirective,null);
});
test('stop invalidates an outstanding decision check before it can wake Brain',async t=>{
    const {system,agent,counts}=setup(t,[turn(call('wait'))]);let finish;
    agent.decisions={enabled:true,taskStatus:()=>new Promise(resolve=>{finish=resolve;})};
    system.onSpawn();system.currentDirective={objective:'Mine',source:'Player'};system.gatedChecks=3;
    system.pendingWake={source:'Player',message:'Periodic status: mining'};
    const pending=system.flushWake();system.cancelTask();finish('continue');await pending;
    assert.equal(counts().brainCalls,0);
});
test('an RP completion generated before stop is never delivered afterwards',async t=>{
    const {system,agent,said}=setup(t);let finish;agent.prompter.profile.use_rp_agent=true;
    system.rp.transform=()=>new Promise(resolve=>{finish=resolve;});
    const pending=system.say('Player','Done with the old task.',true);
    await system.handleMessage('Player','stop');finish('Old completion.');await pending;
    assert.deepEqual(said.map(s=>s[1]),['Stopped.']);
});
test('near-identical instructions become context while a task is running',async t=>{
    const {system,agent}=setup(t);let finish;
    system.task.performTask=()=>new Promise(resolve=>{finish=resolve;});
    await system.startDirective({objective:'collect oak logs'},'Player');
    const result=await system.startDirective({objective:'collect oak logs',briefing:'Use the tree beside me'},'Player');
    assert.match(result,/without restarting/);assert.equal(system.queue.hasItems(),true);
    finish({work_done:true});await system.activeTask;assert.equal(system.lastDirective.outcome,'done');
});
test('different Chinese tasks with the same coordinates are not treated as the same objective',async t=>{
    const {system}=setup(t);let finish;
    system.task.performTask=()=>new Promise(resolve=>{finish=resolve;});
    await system.startDirective({objective:'建造喷泉 x=-845 z=250'},'Player');
    const result=await system.startDirective({objective:'拆除喷泉 x=-845 z=250'},'Player');
    assert.match(result,/Task is running/);
    finish({work_done:false});await system.activeTask;
});
test('completion produces one supervision event and idle tick schedules no new requests',async t=>{
    const {system,counts}=setup(t,[turn(call('directTask',{objective:'Check'})),turn(call('say',{message:'Done.'}),call('wait'))],[turn(call('taskDone',{summary:'Checked'}))]);
    system.onSpawn();await system.handleMessage('Player','Check');await system.activeTask;
    clearTimeout(system.wakeTimer);system.wakeTimer=null;await system.flushWake();
    for(let i=0;i<100;i++) system.tick();
    assert.equal(counts().brainCalls,2);assert.equal(system.pendingWake,null);
});
test('repeated failed reassignments without observed progress are bounded',async t=>{
    const {system,said}=setup(t);
    system.task.performTask=()=>Promise.resolve({work_done:false,blocked:true});
    for(let i=0;i<5;i++) {await system.startDirective({objective:'mine unreachable iron'},'Player');await system.activeTask;}
    assert.match(said.map(s=>s[1]).join(' '),/paused repeated attempts/);assert.equal(system.currentDirective,null);
});
test('state saves atomically and restores durable goals, notes and same-world locations',async t=>{
    const {system,agent}=setup(t);const dir=mkdtempSync(path.join(tmpdir(),'ce-history-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    agent.memory_bank={getJson:()=>({home:[1,64,2]}),loadJson:value=>{agent.restored=value;}};
    agent.self_prompter={state:'stopped',isStopped:()=>true};agent.task={taskStartTime:1};
    const history=new History(agent);history.memory_fp=path.join(dir,'memory.json');agent.history=history;
    system.brain.goals.addGoal('iron tools');system.rp.playerNotes.Player='Likes brief replies.';
    await history.save();const data=JSON.parse(readFileSync(history.memory_fp));
    assert.equal(data.agent_system.version,1);system.brain.goals.goals=[];history.load();system.onSpawn();
    assert.equal(system.brain.goals.active()[0].name,'iron tools');assert.deepEqual(agent.restored,{home:[1,64,2]});
    agent.restored=null;agent.bot.worldIdentity='world-b';system.restore(data.agent_system);system.onSpawn();assert.equal(agent.restored,null);
});
test('each player request receives an error reply, while repeated supervision replies are suppressed', async t => {
    const {system, agent, said} = setup(t);
    agent.prompter.handleRequest = async () => { throw new Error('Andy temporarily unavailable'); };

    await system.handleMessage('Player', 'First question');
    await system.handleMessage('Player', 'Second question');
    await system.handleMessage('Player', '[Supervision event] Status update');

    assert.equal(said.length, 2);
    assert.match(said[0][1], /try again shortly/);
    assert.equal(said[0][1], said[1][1]);
});
test('Brain receives recent conversation restored from memory before it has been summarized', async t => {
    const {system, agent} = setup(t);
    const dir = mkdtempSync(path.join(tmpdir(), 'ce-brain-memory-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    agent.self_prompter = {state: 'stopped', isStopped: () => true};
    agent.task = {taskStartTime: 1};
    const history = new History(agent);
    history.memory_fp = path.join(dir, 'memory.json');
    agent.history = history;
    const priorTurn = {role: 'user', content: 'Player: Remember the passphrase cobalt lantern.'};
    writeFileSync(history.memory_fp, JSON.stringify({memory: '', turns: [priorTurn]}));
    history.load();
    system.onSpawn();

    let request;
    agent.prompter.handleRequest = async (role, turns) => {
        assert.equal(role, 'brain');
        request = structuredClone(turns);
        return ['cobalt lantern', []];
    };
    await system.handleMessage('Player', 'What passphrase did I ask you to remember?');

    assert.deepEqual(request[0], priorTurn);
    assert.match(request.at(-1).content, /What passphrase/);
});
test('restart reassesses a saved objective against fresh inventory instead of replaying work',async t=>{
    const {system,agent,said,counts}=setup(t,[turn(call('completeGoal',{name:'logs'}),call('messagePlayer',{player:'Player',message:'The logs are already here.'}),call('wait'))]);
    agent.bot.players={Player:{}};
    agent.bot.inventory.items=()=>[{name:'oak_log',count:3}];
    system.brain.goals.addGoal('logs','',1,[],{item:'oak_log',count:3});
    const state={...system.snapshot(),directive:{id:'old',objective:'Collect three logs',source:'Player'}};
    system.restore(state);system.onSpawn();
    assert.equal(system.currentDirective,null);assert.equal(counts().taskCalls,0);
    clearTimeout(system.wakeTimer);system.wakeTimer=null;await system.flushWake();
    assert.equal(system.brain.goals.getGoal('logs').status,'completed');assert.equal(counts().taskCalls,0);
    assert.equal(said[0][1],'The logs are already here.');
    system.restore({...state,scope:'other-world'});system.onSpawn();assert.equal(system.pendingWake,null);
});
test('RP retains player notes and cannot discard a required reply when empty or unavailable',async t=>{
    const {system,agent}=setup(t);agent.prompter.profile.use_rp_agent=true;
    agent.prompter.handleRequest=()=>Promise.resolve(['{"chat_response":"","internal_notes":"Likes clear updates."}',[]]);
    assert.equal(await system.rp.transform('The table is ready.','Player'),'The table is ready.');
    assert.equal(system.snapshot().notes.Player,'Likes clear updates.');
    agent.prompter.handleRequest=()=>Promise.reject(new Error('offline'));
    assert.equal(await system.rp.transform('A tool is missing.','Player'),'A tool is missing.');
});
test('role-separated replay consumes deterministic records and fails clearly when exhausted',async t=>{
    const dir=mkdtempSync(path.join(tmpdir(),'ce-replay-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const file=path.join(dir,'turns.json');writeFileSync(file,JSON.stringify([{role:'brain',calls:[call('wait')]},{role:'task',text:'done'}]));
    const replay=new Replay(file);
    assert.equal((await replay.sendToolRequest([], '',[],null,{role:'task'}))[0],'done');
    assert.equal((await replay.sendToolRequest([], '',[],null,{role:'brain'}))[1][0].name,'wait');
    assert.throws(()=>replay.sendToolRequest([], '',[],null,{role:'task'}),/exhausted/);
});
test('a delayed replay turn aborts promptly instead of holding a cancelled task open',async t=>{
    const dir=mkdtempSync(path.join(tmpdir(),'ce-replay-abort-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const file=path.join(dir,'turns.json');writeFileSync(file,JSON.stringify([{role:'task',delay_ms:10000,text:'late'}]));
    const replay=new Replay(file),controller=new AbortController();
    const pending=replay.sendToolRequest([], '',[],null,{role:'task',signal:controller.signal});
    controller.abort(new Error('Cancelled test turn'));await assert.rejects(pending,/Cancelled test turn/);
});
test('unreadable saved memory is preserved and does not crash the bot',t=>{
    const {agent}=setup(t);const dir=mkdtempSync(path.join(tmpdir(),'ce-corrupt-history-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const history=new History(agent);history.memory_fp=path.join(dir,'memory.json');
    writeFileSync(history.memory_fp,'{broken');
    assert.equal(history.load(),null);assert.deepEqual(history.getHistory(),[]);
    const backup=readdirSync(dir).find(f=>f.startsWith('memory.json.corrupt-'));
    assert.ok(backup);assert.equal(readFileSync(path.join(dir,backup),'utf8'),'{broken');
});


test('task ownership distinguishes executor state from direct peer reports', async t => {
    const {system}=setup(t);
    const own=JSON.parse(await system.apply(call('planTask',{objective:'Gather food'}),'Player'));
    await assert.rejects(system.apply(call('updateTask',{id:own.id,status:'running'}),'Player'),/executor/);
    const peer=JSON.parse(await system.apply(call('planTask',{objective:'Explore',assignee:'Partner'}),'Player'));
    await assert.rejects(system.apply(call('updateTask',{id:peer.id,status:'running'}),'Player'),/report/);
    await assert.rejects(system.apply(call('updateTask',{id:peer.id,reported_status:'running'}),'Player'),/assignee/);
    const reported=JSON.parse(await system.apply(call('updateTask',{id:peer.id,reported_status:'running',progress:'Searching the cave'}),'Partner'));
    assert.equal(reported.status,'planned'); assert.equal(reported.reportedStatus,'running'); assert.equal(reported.reportedBy,'Partner');
    await assert.rejects(system.startDirective({task_id:peer.id,objective:'Explore'},'Player'),/another person/);
    const done=system.ledger.add('Old work',{status:'completed'});
    await assert.rejects(system.apply(call('planTask',{objective:'Unrelated work',parent_task_id:done.id}),'Player'),/closed task/);
});

test('cooldown queues messages in order and persists them until delivery', async t => {
    const {system,agent,said}=setup(t); let now=1000000; system.now=()=>now;
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Partner',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    agent.bot.players={Partner:{}}; system.ready=true;
    assert.equal(await system.say('Partner','First'),true);
    assert.equal(await system.say('Partner','Second'),'queued');
    assert.equal(await system.say('Partner','Third'),'queued');
    assert.deepEqual(said.map(item=>item[1]),['First']);
    const saved=system.snapshot(); assert.deepEqual(saved.outbox.map(item=>item.text),['Second','Third']);
    system.outbox=[];system.restore(saved);system.onSpawn();
    now+=15000;await system.flushOutbox();
    assert.deepEqual(said.map(item=>item[1]),['First','Second']);
    now+=15000;await system.flushOutbox();
    assert.deepEqual(said.map(item=>item[1]),['First','Second','Third']);
    assert.equal(system.outbox.length,0);
});

test('active work triggers an independent social check with online peers', async t => {
    const {system,agent}=setup(t); let now=0;system.now=()=>now;system.ready=true;
    system.currentDirective={objective:'Find food',source:'Player'};system.lastSocialCheck=0;system.lastCheck=0;
    agent.prompter.profile.brain_social_check_seconds=30;agent.prompter.profile.brain_check_in_seconds=0;
    agent.bot.players={Partner:{}};
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Partner',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    const wakes=[];system.wake=(...args)=>wakes.push(args);
    now=29999;system.tick();assert.equal(wakes.length,0);
    now=30000;system.tick();assert.equal(wakes.length,1);
    assert.match(wakes[0][1],/Social check/);assert.match(wakes[0][1],/Find food/);assert.match(wakes[0][1],/Partner/);
});

test('player-like social checks invite casual conversation without requiring a message', async t => {
    const {system,agent}=setup(t); let now=0;system.now=()=>now;system.ready=true;
    system.lastSocialCheck=0;system.lastIdleCheck=0;
    agent.personality={context:()=>'',record:()=>{}};
    agent.prompter.profile.brain_social_check_seconds=30;agent.prompter.profile.brain_idle_seconds=0;
    agent.bot.players={Partner:{}};
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Partner',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    now=30000;system.tick();
    assert.match(system.pendingWake.message,/casual conversation/);
    assert.match(system.pendingWake.message,/messageEveryone/);
    assert.match(system.pendingWake.message,/may also wait/);
});


test('offline and failed deliveries remain queued; stop pauses delivery', async t => {
    const {system,agent,said}=setup(t); let now=1000000;system.now=()=>now;system.ready=true;
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Partner',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    agent.bot.players={};
    assert.equal(await system.say('Partner','Keep this'),'queued');
    agent.bot.players.Partner={};
    let attempts=0;const route=agent.routeResponse;
    agent.routeResponse=(...args)=>{if(!attempts++) throw new Error('disconnected');return route(...args);};
    await system.flushOutbox();assert.equal(system.outbox.length,1);
    await system.flushOutbox();assert.equal(attempts,1);
    system.cancelTask();now+=5000;await system.flushOutbox();assert.equal(attempts,1);
    system.autonomyPaused=false;await system.flushOutbox();
    assert.deepEqual(said.map(item=>item[1]),['Keep this']);assert.equal(system.outbox.length,0);
});

test('broadcast reaches online bots and human players and retains cooldown-queued recipients', async t => {
    const {system,agent}=setup(t); let now=1000000; system.now=()=>now;
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Lucy',in_game:true},
        {name:'Diana',in_game:true},{name:'Offline',in_game:false}]);
    t.after(()=>convoManager.updateAgents([]));
    agent.bot.players={TestBot:{},Lucy:{},Diana:{},Human:{}};
    const sent=[];
    agent.routeResponse=(peer,text,options)=>{sent.push({peer,text,options});return Promise.resolve();};
    system.botMessageTimes.set('Lucy',[now]);
    const result=JSON.parse(await system.apply(call('messageEveryone',{message:'Let us explore!'}),'Player'));
    assert.deepEqual(result.recipients,['Lucy','Diana','Human']);
    assert.deepEqual(result.sent,['Diana','Human']); assert.deepEqual(result.queued,['Lucy']);
    assert.deepEqual(sent.map(x=>x.peer),['Diana','Human']);
    assert.ok(sent.every(x=>x.text==='[Everyone] Let us explore!' && x.options.suppressBotMessageDiagnostic));
    assert.equal(system.snapshot().outbox[0].kind,'broadcast');
    now+=15000; await system.flushOutbox();
    assert.deepEqual(sent.map(x=>x.peer),['Diana','Human','Lucy']);
    assert.equal(system.outbox.length,0);
});

test('broadcast validates the full message before queuing and handles no online peers', async t => {
    const {system,agent}=setup(t);
    convoManager.updateAgents([{name:'TestBot',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    agent.bot.players={TestBot:{}};
    assert.match(await system.messageEveryone('Hello'),/No other players/);
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Lucy',in_game:true}]);
    agent.bot.players.Lucy={};
    await assert.rejects(system.messageEveryone('x'.repeat(10000)),/too long/);
    assert.equal(system.outbox.length,0);
});

test('observers receive neither instruction replies nor proactive messages or broadcasts', async t => {
    const {system,agent,said}=setup(t);
    settings.observer_players=['Raven_July'];
    t.after(()=>{delete settings.observer_players;});
    agent.bot.players={TestBot:{},Lucy:{},raven_july:{}};
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Lucy',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    await assert.rejects(system.apply(call('messagePlayer',{player:'raven_july',message:'Hello'}),'system'),/observer.*Do not send/);
    assert.equal(await system.say('Raven_July','Task complete'),false);
    system.outbox.push({id:'old',source:'Raven_July',text:'old message'});
    const result=JSON.parse(await system.messageEveryone('Hello all'));
    assert.deepEqual(result.recipients,['Lucy']);
    assert.deepEqual(said,[['Lucy','[Everyone] Hello all']]);
    assert.equal(system.outbox.length,0);
});

test('say records an inner thought and never sends it to the current speaker', async t => {
    const {system,agent,said}=setup(t);const diagnostics=[];
    agent.diagnostic=(role,text)=>diagnostics.push([role,text]);
    const result=await system.apply(call('say',{message:'I should tell Lucy.'}),'Lucy');
    assert.match(result,/no player received/i);
    assert.deepEqual(diagnostics,[['Brain','I should tell Lucy.']]);
    assert.deepEqual(said,[]);
});


test('idle social check gives Brain the online peer and can send a proactive private message', async t => {
    const {system,agent,said}=setup(t,[turn(call('messagePlayer',{player:'Partner',message:'Want to explore together?'}))]);
    let now=0;system.now=()=>now;system.ready=true;system.lastSocialCheck=0;system.lastIdleCheck=0;
    agent.prompter.profile.brain_social_check_seconds=30;agent.prompter.profile.brain_idle_seconds=0;
    agent.bot.players={Partner:{}};
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Partner',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    system.mailbox.add('in','Partner','There is a forest nearby.');
    now=30000;system.tick();assert.match(system.pendingWake.message,/No task is currently running/);
    assert.match(system.pendingWake.message,/forest nearby/);
    clearTimeout(system.wakeTimer);system.wakeTimer=null;await system.flushWake();
    assert.deepEqual(said,[['Partner','Want to explore together?']]);
});

test('social timer is not reset by a succession of short tasks', async t => {
    const {system,agent}=setup(t);let now=0;system.now=()=>now;system.ready=true;system.lastSocialCheck=0;
    agent.prompter.profile.brain_social_check_seconds=30;agent.prompter.profile.brain_idle_seconds=0;
    agent.bot.players={Partner:{}};
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Partner',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    system.task.performTask=()=>Promise.resolve({work_done:true,chat_response:'Done'});
    now=20000;await system.startDirective({objective:'Check food'},'Player');await system.activeTask;
    assert.equal(system.lastSocialCheck,0);
    clearTimeout(system.wakeTimer);system.wakeTimer=null;system.pendingWake=null;
    now=30000;system.tick();assert.match(system.pendingWake.message,/Social check/);
});

test('first social checks are independently staggered without delaying normal replies', async t => {
    const first=setup(t), second=setup(t);
    const early=new AgentSystem(first.agent,{now:()=>1000,random:()=>0});
    const late=new AgentSystem(second.agent,{now:()=>1000,random:()=>0.5});
    t.after(()=>{early.cancelTask();late.cancelTask();});
    assert.equal(early.lastSocialCheck,1000);
    assert.equal(early.socialIntervalMs,30000);
    assert.equal(late.lastSocialCheck,1000);
    assert.equal(late.socialIntervalMs,60000);
    assert.equal(await early.say('Player','Hello'),true);
    assert.deepEqual(first.said,[['Player','Hello']]);
    assert.equal(late.lastSocialCheck,1000);
});

test('only actual delivery resets the social countdown and diagnostics do not', async t => {
    const {system,agent}=setup(t);let now=0;system.now=()=>now;system.lastSocialCheck=0;system.ready=true;
    agent.prompter.profile.brain_social_check_seconds=90;agent.prompter.profile.brain_idle_seconds=0;
    system.random=()=>1;
    agent.bot.players={Partner:{}};
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Partner',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    now=10000;assert.equal(await system.say('Partner','First'),true);assert.equal(system.lastSocialCheck,10000);
    now=15000;assert.equal(await system.say('Partner','Second'),'queued');assert.equal(system.lastSocialCheck,10000);
    now=20000;await system.say('system','Diagnostic');assert.equal(system.lastSocialCheck,10000);
    now=25000;await system.flushOutbox();assert.equal(system.lastSocialCheck,25000);
    now=114999;system.tick();assert.ok(!system.pendingWake);
    now=115000;system.tick();assert.match(system.pendingWake.message,/Social check/);
});

test('social checks resample the interval on each check and successful message', async t => {
    const {system,agent}=setup(t);let now=0;system.now=()=>now;system.ready=true;
    agent.prompter.profile.brain_social_check_seconds=90;agent.prompter.profile.brain_idle_seconds=0;
    let rolls=[0,0.5,0.999];system.random=()=>rolls.shift();system.resetSocialCheck();
    agent.bot.players={Partner:{}};
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Partner',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    system.wake=()=>{};
    now=29999;system.tick();assert.equal(system.socialPending,null);
    now=30000;system.tick();assert.equal(system.socialIntervalMs,60000);
    system.socialPending=null;
    now=35000;await system.say('Player','Hello');
    assert.equal(system.lastSocialCheck,35000);assert.ok(system.socialIntervalMs>=89900&&system.socialIntervalMs<90000);
});

test('a queued social check is discarded after a message but preserves a task event', async t => {
    const {system,agent,counts}=setup(t,[turn(call('wait'))]);let now=0;system.now=()=>now;system.ready=true;system.lastSocialCheck=0;
    agent.prompter.profile.brain_social_check_seconds=30;agent.prompter.profile.brain_idle_seconds=0;
    agent.bot.players={Partner:{}};
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Partner',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    let release;system.pending=new Promise(resolve=>{release=resolve;});
    now=30000;system.tick();system.wake('system','Task completed: verified food supply.');
    clearTimeout(system.wakeTimer);system.wakeTimer=null;
    const pending=system.flushWake();
    now=31000;await system.say('Player','A fresh update.');
    now=100000;system.tick();assert.equal(system.pendingWake,null);
    release();await pending;
    assert.equal(counts().brainCalls,1);
    const input=system.brain.message_history.find(m=>m.role==='user').content;
    assert.match(input,/Task completed: verified food supply/);assert.doesNotMatch(input,/Social check/);
    assert.equal(system.socialPending,null);
});

test('a social check delayed behind Brain work is skipped if a message is sent', async t => {
    const {system,agent,counts}=setup(t);let now=0;system.now=()=>now;system.ready=true;system.lastSocialCheck=0;
    agent.prompter.profile.brain_social_check_seconds=30;agent.prompter.profile.brain_idle_seconds=0;
    agent.bot.players={Partner:{}};
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Partner',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    let release;system.pending=new Promise(resolve=>{release=resolve;});
    now=30000;system.tick();clearTimeout(system.wakeTimer);system.wakeTimer=null;
    const pending=system.flushWake();now=31000;await system.say('Player','Hello');release();await pending;
    assert.equal(counts().brainCalls,0);assert.equal(system.socialPending,null);
});

test('an unsent or rejected message does not reset the social timer', async t => {
    const {system,agent}=setup(t);let now=0;system.now=()=>now;system.lastSocialCheck=0;system.ready=true;
    convoManager.updateAgents([{name:'TestBot',in_game:true},{name:'Partner',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    agent.bot.players={Partner:{}};
    agent.routeResponse=async()=>false;
    now=1000;assert.equal(await system.say('Partner','Not sent'),'queued');
    assert.equal(system.outbox.length,1);assert.equal(system.lastSocialCheck,0);
    now=2000;assert.equal(await system.say('Player','Also not sent'),false);
    assert.equal(system.lastSocialCheck,0);
});
