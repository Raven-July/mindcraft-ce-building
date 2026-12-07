import { Vec3 } from 'vec3';
import { assertActionOwner, cancellable } from '../../action_context.js';

// Check the whole player bounding box, including partial block collision shapes.
function clearAt(bot, p) {
    const r=0.3, height=bot.entity.height || 1.8, epsilon=1e-5;
    for (let x=Math.floor(p.x-r); x<=Math.floor(p.x+r-epsilon); x++)
        for (let y=Math.floor(p.y+epsilon); y<=Math.floor(p.y+height-epsilon); y++)
            for (let z=Math.floor(p.z-r); z<=Math.floor(p.z+r-epsilon); z++) {
                const block=bot.blockAt(new Vec3(x,y,z));
                if (!block) throw new Error(`Flight path enters an unloaded chunk near ${x}, ${y}, ${z}.`);
                const shapes=block.shapes ?? (block.boundingBox === 'empty' ? [] : [[0,0,0,1,1,1]]);
                for (const [x1,y1,z1,x2,y2,z2] of shapes) {
                    if (p.x+r>x+x1 && p.x-r<x+x2 && p.y+height>y+y1 && p.y<y+y2 && p.z+r>z+z1 && p.z-r<z+z2)
                        throw new Error(`Flight path blocked by ${block.name} at ${x}, ${y}, ${z}; choose another viewpoint.`);
                }
            }
}

// Move in short, checked steps. Mineflayer's flyTo cannot be cancelled and
// does not check collisions. On interruption remain hovering at the last step.
export async function flyObservation(bot, target, timeoutMs) {
    if (!bot.creative?.startFlying || !bot.physics) throw new Error('Creative flight is unavailable.');
    let stopped=false;
    const stop=()=>{ stopped=true; };
    const move=async()=>{
        const start=bot.entity.position.clone();
        const distance=start.distanceTo(target);
        if(distance>128) throw new Error('Flight viewpoint is over 128 blocks away; choose a nearer viewpoint.');
        const steps=Math.max(1,Math.ceil(distance/0.2));
        // Validate the entire straight path before moving, and recheck each step.
        for(let i=1;i<=steps;i++) clearAt(bot,start.plus(target.minus(start).scaled(i/steps)));
        assertActionOwner(bot);
        bot.creative.startFlying();
        for(let i=1;i<=steps;i++) {
            assertActionOwner(bot);
            if(stopped || bot.interrupt_code) throw new Error('Flight interrupted.');
            const next=start.plus(target.minus(start).scaled(i/steps));
            clearAt(bot,next);
            bot.entity.velocity=new Vec3(0,0,0);
            bot.entity.position=next;
            await new Promise(resolve=>setTimeout(resolve,50));
            assertActionOwner(bot);
            if (stopped || bot.interrupt_code) throw new Error('Flight interrupted.');
            if (bot.game?.gameMode !== 'creative') throw new Error('Creative mode was lost during flight.');
            if (bot.entity.position.distanceTo(next)>0.75) throw new Error('Flight position was corrected; choose another viewpoint.');
        }
        assertActionOwner(bot);
    };
    await cancellable(bot,move,timeoutMs,stop);
}
