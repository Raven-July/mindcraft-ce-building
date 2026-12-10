import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/agent/agent.js';
import { Mailbox } from '../src/agent/agents/mailbox.js';
import { RPAgent } from '../src/agent/agents/rp.js';
import { TaskLedger } from '../src/agent/agents/task_ledger.js';
import { BotMessageAssembler, splitBotMessage } from '../src/agent/dm_chunks.js';
import convoManager from '../src/agent/conversation.js';
import { setSettings } from '../src/agent/settings.js';
import { serverProxy } from '../src/agent/mindserver_proxy.js';

test('observers do not receive automatic responses', async () => {
    setSettings({observer_players:['Raven_July']});
    const sent=[];
    const agent={name:'diana',prompter:{use_brain:false},openChat:message=>sent.push(message)};
    assert.equal(await Agent.prototype.routeResponse.call(agent,'raven_july','Done'),false);
    assert.deepEqual(sent,[]);
});

test('RP receives task ownership and message direction from its own perspective', async () => {
    const mailbox = new Mailbox(() => 123);
    mailbox.add('in', 'diana', 'I am building.');
    const ledger = new TaskLedger(() => 123);
    ledger.add('Build the house', {assignee:'diana'});
    ledger.add('Plant flowers', {assignee:'lucy'});
    let prompt;
    const agent = {name:'lucy', agentSystem:{mailbox,ledger}, prompter:{
        handleRequest:async (_role, messages) => {prompt=messages.at(-1).content;return ['{"chat_response":"How is your building going?"}'];}
    }};
    const reply = await new RPAgent(agent).respond('diana', 'I am building.', {});
    assert.equal(reply, 'How is your building going?');
    assert.match(prompt, /You are lucy; you are speaking directly to diana/);
    assert.match(prompt, /peer diana: status unconfirmed/);
    assert.match(prompt, /\[self: planned\] Plant flowers/);
    assert.match(prompt, /in means from diana and out means from you/);
});

test('Brain replies to bots through Minecraft whisper and records outgoing messages', async () => {
    const sent=[];
    const mailbox=new Mailbox(() => 123);
    const agent={name:'diana',prompter:{use_brain:true},agentSystem:{mailbox},
        bot:{whisper:(peer,text)=>sent.push([peer,text])}};
    await Agent.prototype.routeResponse.call(agent,'lucy','Hello\nLucy');
    assert.deepEqual(sent,[['lucy','Hello Lucy']]);
    assert.deepEqual(mailbox.forPeer('lucy')[0],{direction:'out',peer:'lucy',text:'Hello\nLucy',at:123});
    const restored=new Mailbox();restored.restore(mailbox.toJSON());
    assert.equal(restored.forPeer('lucy').length,1);
});

test('long bot whispers reassemble exactly once in order even when chunks arrive out of order', () => {
    const input='坐标 x=-849..-837，z=262..274。'.repeat(20);
    const chunks=splitBotMessage(input);
    assert.ok(chunks.length>2);
    assert.ok(chunks.every(chunk=>chunk.wire.length<180));
    const receiver=new BotMessageAssembler();
    assert.equal(receiver.receive('lucy',chunks[1].wire),null);
    assert.equal(receiver.receive('lucy',chunks[0].wire),null);
    let result;
    for (const chunk of chunks.slice(2)) result=receiver.receive('lucy',chunk.wire);
    assert.equal(result,input);
});

test('bot private messages are mirrored to diagnostic public chat when enabled', async t => {
    setSettings({chat_bot_messages:true});
    convoManager.updateAgents([{name:'lucy',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    const sent=[], diagnostics=[];
    const agent={name:'diana',prompter:{use_brain:true},agentSystem:{mailbox:new Mailbox()},
        diagnostic:(role,text)=>diagnostics.push([role,text]),bot:{whisper:(peer,text)=>sent.push([peer,text])}};
    await Agent.prototype.routeResponse.call(agent,'lucy','坐标确认。');
    assert.deepEqual(sent,[['lucy','坐标确认。']]);
    assert.deepEqual(diagnostics,[['DM','To lucy: 坐标确认。']]);
});

test('broadcast whispers do not mirror their contents to public diagnostics', async t => {
    setSettings({chat_bot_messages:true});
    convoManager.updateAgents([{name:'lucy',in_game:true}]);
    t.after(()=>convoManager.updateAgents([]));
    const sent=[],diagnostics=[];
    const agent={name:'diana',prompter:{use_brain:true},agentSystem:{mailbox:new Mailbox()},
        diagnostic:(role,text)=>diagnostics.push([role,text]),bot:{whisper:(peer,text)=>sent.push([peer,text])}};
    await Agent.prototype.routeResponse.call(agent,'lucy','[Everyone] Hello',{suppressBotMessageDiagnostic:true});
    assert.deepEqual(sent,[['lucy','[Everyone] Hello']]);
    assert.deepEqual(diagnostics,[]);
});

test('chat_ingame disables public diagnostics without disabling private replies or dashboard output', async t => {
    setSettings({chat_ingame:false,chat_bot_messages:false});
    const previous=serverProxy.socket;const events=[],chats=[],whispers=[];
    serverProxy.socket={emit:(...args)=>events.push(args)};
    t.after(()=>{serverProxy.socket=previous;});
    const agent={name:'diana',prompter:{use_brain:true},agentSystem:{mailbox:new Mailbox()},
        bot:{chat:text=>chats.push(text),whisper:(peer,text)=>whispers.push([peer,text])}};
    Agent.prototype.diagnostic.call(agent,'Task','Checking the garden');
    await Agent.prototype.routeResponse.call(agent,'Player','Hello');
    assert.deepEqual(chats,[]);
    assert.deepEqual(whispers,[['Player','Hello']]);
    assert.ok(events.some(event=>event[0]==='bot-output'));
});
