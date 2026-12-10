import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPersonality, Personality, readPersonality, writePersonality, personalityPath, TRAITS } from '../src/agent/personality.js';
import { attachPersonalitySetup, cancelPersonality, ensurePersonality, pendingPersonalities, submitPersonality } from '../src/mindcraft/personality_setup.js';

test('generated personality uses both ends of survival-related trait spectra', () => {
    const cautious=createPersonality({},()=>0);
    assert.equal(TRAITS.length,12);
    assert.equal(Object.keys(cautious.traits).length,12);
    assert.match(cautious.description,/prefers familiar places/);
    const expressive=createPersonality({},()=>0.999);
    assert.match(expressive.description,/exploring unfamiliar places/);
    const agent=new Personality('andy',expressive);
    assert.match(agent.context(),/irritability=.*high: can be grumpy/);
    assert.match(agent.context(),/hoarding=.*high: likes stockpiling/);
    assert.match(agent.context(),/selfishness, distrust, impulsiveness and irritability/);
    assert.doesNotMatch(agent.context(),/without sabotaging players|violating instructions/);
});

test('personality is per agent, persistent and editable', () => {
    const dir=mkdtempSync(path.join(os.tmpdir(),'mindcraft-personality-'));
    const previous=process.cwd();
    try {
        process.chdir(dir);
        const state=createPersonality({gender:'female',description:'A patient builder'},()=>0.5);
        writePersonality('lucy',state);
        const lucy=new Personality('lucy',readPersonality('lucy'));
        lucy.update({traits:{creativity:80},description:'Enjoys exploring'});
        assert.equal(readPersonality('lucy').traits.creativity,80);
        assert.equal(readPersonality('lucy').description,'Enjoys exploring');
        assert.equal(readPersonality('diana'),null);
        assert.throws(()=>lucy.update({traits:{creativity:101}}),/Invalid/);
        assert.throws(()=>personalityPath('../other'),/Invalid/);
        assert.equal(readPersonality('lucy').traits.creativity,80);
    } finally { process.chdir(previous); rmSync(dir,{recursive:true,force:true}); }
});

test('events drift traits at a bounded rate and refresh the description after a threshold', () => {
    const dir=mkdtempSync(path.join(os.tmpdir(),'mindcraft-personality-'));
    const previous=process.cwd(), originalNow=Date.now;
    let now=1000000;
    try {
        process.chdir(dir); Date.now=()=>now;
        const p=new Personality('diana',createPersonality({},()=>0.5));
        const before=p.snapshot();
        p.record('death'); p.record('death');
        assert.equal(p.snapshot().traits.caution,before.traits.caution+3);
        assert.equal(p.snapshot().events.length,1);
        for (let i=0;i<3;i++) {now+=60000;p.record('death');}
        assert.equal(p.snapshot().traits.caution,before.traits.caution+12);
        assert.notDeepEqual(p.snapshot().descriptionTraits,before.descriptionTraits);
        assert.equal(readPersonality('diana').events.length,4);
    } finally { Date.now=originalNow;process.chdir(previous);rmSync(dir,{recursive:true,force:true}); }
});

test('first-time setups are serialized and existing personalities do not prompt again', async () => {
    const dir=mkdtempSync(path.join(os.tmpdir(),'mindcraft-personality-'));
    const previous=process.cwd();
    try {
        process.chdir(dir);
        const events=[];
        attachPersonalitySetup({to:()=>({emit:(...args)=>events.push(args)})});
        const first=ensurePersonality('lucy');
        const second=ensurePersonality('diana');
        await new Promise(resolve=>setImmediate(resolve));
        assert.deepEqual(pendingPersonalities(),['lucy']);
        submitPersonality('lucy',{gender:'female',description:'Curious builder'});
        assert.equal((await first).description,'Curious builder');
        await new Promise(resolve=>setImmediate(resolve));
        assert.deepEqual(pendingPersonalities(),['diana']);
        submitPersonality('diana',{gender:'male'});
        assert.equal((await second).gender,'male');
        assert.equal((await ensurePersonality('lucy')).gender,'female');
        assert.deepEqual(pendingPersonalities(),[]);
        assert.ok(events.some(([event,name])=>event==='personality-setup' && name==='diana'));
    } finally {process.chdir(previous);rmSync(dir,{recursive:true,force:true});}
});

test('disconnecting during setup releases the next agent', async () => {
    const dir=mkdtempSync(path.join(os.tmpdir(),'mindcraft-personality-'));
    const previous=process.cwd();
    try {
        process.chdir(dir);
        const first=ensurePersonality('lucy');
        const rejected=assert.rejects(first,/disconnected/);
        const second=ensurePersonality('diana');
        await new Promise(resolve=>setImmediate(resolve));
        cancelPersonality('lucy');
        await rejected;
        await new Promise(resolve=>setImmediate(resolve));
        assert.deepEqual(pendingPersonalities(),['diana']);
        submitPersonality('diana',{gender:'female'});
        assert.equal((await second).gender,'female');
        assert.equal(readPersonality('lucy'),null);
    } finally {process.chdir(previous);rmSync(dir,{recursive:true,force:true});}
});
