import { createInterface } from 'node:readline/promises';
import { createPersonality, readPersonality, writePersonality } from '../agent/personality.js';

let io;
const pending = new Map();
let queue = Promise.resolve();

export function attachPersonalitySetup(server) { io=server; }
export function pendingPersonalities() { return [...pending.keys()]; }
export function cancelPersonality(name) {
    const request=pending.get(name);
    if (!request) return;
    pending.delete(name);
    io?.to('mindcraft:control').emit('personality-setup-complete',name);
    request.reject(new Error('Agent disconnected during personality setup.'));
}
export function submitPersonality(name, choices = {}) {
    const request=pending.get(name);
    if (!request) throw new Error('No personality setup is pending for this agent.');
    const state=createPersonality(choices);
    writePersonality(name,state);
    pending.delete(name);
    io?.to('mindcraft:control').emit('personality-setup-complete',name);
    request.resolve(state);
    return state;
}

export function ensurePersonality(name, isConnected = () => true) {
    const existing=readPersonality(name);
    if (existing) return Promise.resolve(existing);
    // Only one terminal prompt can own stdin at a time. The dashboard can answer too.
    const run=queue.then(()=>{
        if (!isConnected()) throw new Error('Agent disconnected before personality setup.');
        return setup(name);
    });
    queue=run.catch(()=>{});
    return run;
}

async function setup(name) {
    const existing=readPersonality(name);
    if (existing) return existing;
    let resolve,reject;
    const result=new Promise((r,j)=>{resolve=r;reject=j;});
    pending.set(name,{resolve,reject});
    io?.to('mindcraft:control').emit('personality-setup',name);
    console.log(`\n[${name}] Player-like mode: choose gender (male/female; blank=random) and an initial personality (blank=random). You can also answer in the dashboard.`);
    let terminal;
    if (process.stdin.isTTY) {
        terminal=createInterface({input:process.stdin,output:process.stdout});
        void (async()=>{
            try {
                let gender=(await terminal.question('Gender [male/female/random]: ')).trim().toLowerCase();
                while (gender && !['male','female'].includes(gender)) gender=(await terminal.question('Choose male, female, or leave blank: ')).trim().toLowerCase();
                const text=(await terminal.question('Initial personality [random]: ')).trim();
                if (pending.has(name)) submitPersonality(name,{gender:gender||undefined,description:text});
            } catch (error) { if (pending.has(name)) console.warn('Personality setup terminal:',error.message); }
        })();
    } else console.log(`[${name}] Waiting for personality setup in the dashboard.`);
    try { return await result; } finally { terminal?.close(); }
}
