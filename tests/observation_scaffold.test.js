import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { buildObservationScaffold, cleanupObservationScaffold } from '../src/agent/commands/tools/observation_scaffold.js';

function fixture(count=4, extra=[]) {
    const blocks=new Map(), position=new Vec3(0.5,64,0.5);
    const items=[{type:1,count},...extra]; let held;
    const names={1:'dirt',2:'cobblestone',3:'oak_planks'};
    const bot={entity:{position,onGround:true},game:{gameMode:'survival'},registry:{itemsByName:{dirt:{id:1},cobblestone:{id:2},oak_planks:{id:3}}},
        inventory:{items:()=>items.filter(i=>i.count>0)},
        blockAt(pos){const name=pos.y===63?'stone':blocks.get(pos.toString())||'air';return {name,position:pos,shapes:name==='stone'?[[0,0,0,1,1,1]]:[]};},
        async equip(item){held=item;},async lookAt(){},setControlState(key,value){if(key==='jump'&&value){this.entity.onGround=false;this.entity.position.y+=1.1;}},
        async placeBlock(ref,face){const pos=ref.position.plus(face);blocks.set(pos.toString(),names[held.type]);this.entity.position.y=pos.y+1;this.entity.onGround=true;held.count--;},
        async dig(block){blocks.delete(block.position.toString());this.entity.position.y=block.position.y;this.entity.onGround=true;},stopDigging(){}};
    return {bot,blocks,agent:{bot}};
}

test('scaffold climbs confirmed blocks and cleans down to ground',async()=>{
    const f=fixture();const record=await buildObservationScaffold(f.agent,new Vec3(.5,66,.5),5000);
    assert.equal(f.bot.entity.position.y,66);assert.equal(record.blocks.length,2);assert.ok(record.blocks.every(b=>b.confirmed));
    const result=await cleanupObservationScaffold(f.agent);assert.equal(result.removed,2);
    assert.equal(f.bot.entity.position.y,64);assert.equal(f.blocks.size,0);
});

test('scaffold refuses inadequate supplies and occupied space without placing blocks',async()=>{
    const f=fixture(1);await assert.rejects(buildObservationScaffold(f.agent,new Vec3(.5,66,.5),5000),/Need 2 suitable/);
    const g=fixture();g.blocks.set('(0, 65, 0)','stone');
    await assert.rejects(buildObservationScaffold(g.agent,new Vec3(.5,65,.5),5000),/occupied/);
    assert.equal(g.blocks.size,1);
});

test('automatically combines suitable materials and cleans each recorded type',async()=>{
    const f=fixture(1,[{type:2,count:1}]);
    const record=await buildObservationScaffold(f.agent,new Vec3(.5,66,.5),5000);
    assert.deepEqual(record.blocks.map(b=>b.name),['dirt','cobblestone']);
    assert.equal((await cleanupObservationScaffold(f.agent)).removed,2);assert.equal(f.blocks.size,0);
});

test('explicit material is honored and unsafe or unavailable choices are refused',async()=>{
    const f=fixture(3,[{type:3,count:2}]);
    const record=await buildObservationScaffold(f.agent,new Vec3(.5,66,.5),5000,'minecraft:oak_planks');
    assert.deepEqual(record.blocks.map(b=>b.name),['oak_planks','oak_planks']);
    await cleanupObservationScaffold(f.agent);
    await assert.rejects(buildObservationScaffold(f.agent,new Vec3(.5,65,.5),5000,'sand'),/Unsupported/);
    await assert.rejects(buildObservationScaffold(f.agent,new Vec3(.5,65,.5),5000,'oak_planks'),/found 0/);
});

test('cleanup refuses changed and unconfirmed blocks',async()=>{
    const f=fixture();await buildObservationScaffold(f.agent,new Vec3(.5,65,.5),5000);
    f.blocks.set('(0, 64, 0)','stone');await assert.rejects(cleanupObservationScaffold(f.agent),/was changed/);
    f.blocks.set('(0, 64, 0)','dirt');f.agent.observationScaffold.blocks[0].confirmed=false;
    await assert.rejects(cleanupObservationScaffold(f.agent),/not confirmed/);
    assert.equal(f.blocks.get('(0, 64, 0)'),'dirt');
});

test('scaffold persists placement intent, confirmation and cleanup',async()=>{
    const f=fixture(), snapshots=[];
    f.agent.history={save:async()=>snapshots.push(structuredClone(f.agent.observationScaffold))};
    await buildObservationScaffold(f.agent,new Vec3(.5,65,.5),5000);
    assert.equal(snapshots[0].blocks[0].confirmed,false);
    assert.equal(snapshots[1].blocks[0].confirmed,true);
    await cleanupObservationScaffold(f.agent);
    assert.deepEqual(snapshots.at(-1).blocks,[]);
});
