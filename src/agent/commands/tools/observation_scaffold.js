import { Vec3 } from 'vec3';
import { assertActionOwner, cancellable, onActionCleanup } from '../../action_context.js';

// Deliberately exclude gravity blocks, containers, valuables and blocks with
// unusual placement behavior. Names match both inventory items and placed blocks.
const scaffoldMaterials=['dirt','coarse_dirt','rooted_dirt','netherrack','cobblestone','cobbled_deepslate',
    'stone','granite','diorite','andesite','tuff',
    'oak_planks','spruce_planks','birch_planks','jungle_planks','acacia_planks','dark_oak_planks',
    'mangrove_planks','cherry_planks','bamboo_planks','crimson_planks','warped_planks'];

// Only a vertical pillar in the bot's current column is permitted. Record
// attempted placements before awaiting the server so interrupted work remains visible.
export async function buildObservationScaffold(agent, target, timeoutMs, scaffoldBlock) {
    const bot=agent.bot, p=bot.entity.position, x=Math.floor(p.x), z=Math.floor(p.z), base=Math.round(p.y);
    if (agent.observationScaffold?.blocks.length) throw new Error('A previous observation scaffold needs cleanup first.');
    if(bot.game?.gameMode!=='survival') throw new Error('Observation scaffolding requires survival mode.');
    if(!bot.entity.onGround || Math.abs(p.y-base)>0.05 || Math.abs(p.x-x-0.5)>0.2 || Math.abs(p.z-z-0.5)>0.2 || Math.floor(target.x)!==x || Math.floor(target.z)!==z)
        throw new Error('Stand on a full block in the requested viewpoint column before scaffolding.');
    const height=Math.round(target.y)-base;
    if(Math.abs(target.y-Math.round(target.y))>0.05 || height<1 || height>8)
        throw new Error('Scaffold viewpoint must be 1 to 8 whole blocks above the current position.');
    const preferred=scaffoldBlock?.replace(/^minecraft:/,'');
    if(preferred && !scaffoldMaterials.includes(preferred))
        throw new Error(`Unsupported scaffold block ${preferred}; choose an ordinary solid block such as dirt, cobblestone, or planks.`);
    const names=preferred?[preferred]:scaffoldMaterials;
    const materials=names.map(name=>({name,id:bot.registry.itemsByName[name]?.id})).filter(m=>m.id!==undefined);
    const stock=()=>materials.reduce((total,m)=>total+bot.inventory.items().filter(i=>i.type===m.id).reduce((s,i)=>s+i.count,0),0);
    if(stock()<height) throw new Error(`Need ${height} suitable scaffold blocks${preferred ? ` (${preferred})` : ''}; found ${stock()}.`);
    const baseBlock=bot.blockAt(new Vec3(x,base-1,z));
    if(!baseBlock || !baseBlock.shapes?.some(s=>s[0]===0&&s[1]===0&&s[2]===0&&s[3]===1&&s[4]===1&&s[5]===1))
        throw new Error('Scaffolding requires a full solid support block.');
    for(let y=base;y<=base+height+1;y++) {
        const b=bot.blockAt(new Vec3(x,y,z));
        if(!b || !['air','cave_air','void_air'].includes(b.name)) throw new Error(`Scaffold column is occupied or unloaded at ${x}, ${y}, ${z}.`);
    }
    const record={blocks:[],x,z,base};agent.observationScaffold=record;
    let cleaned=false,stopped=false;
    const stop=()=>{if(cleaned)return;cleaned=true;stopped=true;bot.setControlState('jump',false);};
    const unregister=onActionCleanup(bot,stop);
    try {
        await cancellable(bot,async()=>{
            for(let i=0;i<height;i++) {
                assertActionOwner(bot);
                const material=materials.find(m=>bot.inventory.items().some(v=>v.type===m.id));
                const item=material && bot.inventory.items().find(v=>v.type===material.id);
                if(!item) throw new Error('Ran out of suitable blocks while scaffolding.');
                await bot.equip(item,'hand');
                assertActionOwner(bot);if(stopped) throw new Error('Scaffolding interrupted.');
                const ref=bot.blockAt(new Vec3(x,base+i-1,z)), dest=bot.blockAt(new Vec3(x,base+i,z));
                if(!ref || !dest || !['air','cave_air','void_air'].includes(dest.name)) throw new Error('Scaffold column changed before placement.');
                await bot.lookAt(ref.position.offset(0.5,1,0.5),true);
                assertActionOwner(bot);if(stopped) throw new Error('Scaffolding interrupted.');
                bot.setControlState('jump',true);
                const started=Date.now();
                while(bot.entity.position.y<base+i+1.02) {
                    assertActionOwner(bot);
                    if(stopped || Date.now()-started>3000) throw new Error('Could not jump high enough to place scaffold.');
                    await new Promise(r=>setTimeout(r,25));
                }
                const entry={x,y:base+i,z,name:material.name,confirmed:false};
                record.blocks.push(entry);
                await agent.history?.save();
                assertActionOwner(bot);if(stopped) throw new Error('Scaffolding interrupted.');
                await bot.placeBlock(ref,new Vec3(0,1,0));
                entry.confirmed=true;
                await agent.history?.save();
                assertActionOwner(bot);
                bot.setControlState('jump',false);
                const landing=Date.now();
                while(!bot.entity.onGround || Math.abs(bot.entity.position.y-(base+i+1))>0.1) {
                    assertActionOwner(bot);
                    if(stopped || Date.now()-landing>4000) throw new Error('Could not land on the temporary scaffold.');
                    await new Promise(r=>setTimeout(r,50));
                }
            }
        },timeoutMs,stop);
    } finally {stop();unregister();}
    return record;
}

export async function cleanupObservationScaffold(agent, timeoutMs=30000) {
    const bot=agent.bot, record=agent.observationScaffold;
    if(!record?.blocks.length) return {removed:0,remaining:[]};
    let removed=0;
    for(const entry of [...record.blocks].sort((a,b)=>b.y-a.y)) {
        assertActionOwner(bot);
        const pos=new Vec3(entry.x,entry.y,entry.z), block=bot.blockAt(pos), p=bot.entity.position;
        if(!block) throw new Error(`Scaffold cleanup stopped: block at ${pos} is unloaded.`);
        if(['air','cave_air','void_air'].includes(block.name)) {record.blocks.splice(record.blocks.indexOf(entry),1);await agent.history?.save();continue;}
        if(!entry.confirmed) throw new Error(`Scaffold cleanup stopped: placement at ${pos} was not confirmed; inspect it manually.`);
        if(block.name!==entry.name) throw new Error(`Scaffold cleanup stopped: block at ${pos} was changed to ${block.name}.`);
        if(Math.floor(p.x)!==entry.x||Math.floor(p.z)!==entry.z||Math.abs(p.y-(entry.y+1))>0.25)
            throw new Error(`Scaffold cleanup stopped: bot is not safely standing above ${pos}.`);
        if(bot.tool?.equipForBlock) await cancellable(bot,()=>bot.tool.equipForBlock(block),timeoutMs);
        assertActionOwner(bot);
        await cancellable(bot,()=>bot.dig(block),timeoutMs,()=>bot.stopDigging());
        assertActionOwner(bot);
        await cancellable(bot,async()=>{
            while(bot.entity.position.y>entry.y+0.15) await new Promise(r=>setTimeout(r,50));
        },5000);
        record.blocks.splice(record.blocks.indexOf(entry),1);removed++;
        await agent.history?.save();
    }
    return {removed,remaining:record.blocks};
}
