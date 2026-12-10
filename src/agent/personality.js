import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Each trait is a spectrum, not a score for being a good or bad person.
export const TRAIT_DEFINITIONS = {
    curiosity:       {low:'prefers familiar places', high:'enjoys exploring unfamiliar places'},
    sociability:     {low:'enjoys solitude', high:'enjoys company and conversation'},
    caution:         {low:'takes risks readily', high:'assesses danger before acting'},
    persistence:     {low:'moves on readily when frustrated', high:'keeps working through setbacks'},
    creativity:       {low:'prefers familiar designs', high:'enjoys experimenting with designs'},
    generosity:       {low:'is reluctant to share resources', high:'freely shares resources'},
    trust:            {low:'is suspicious of unfamiliar players', high:'is quick to trust others'},
    patience:         {low:'becomes impatient with delays', high:'is patient with delays'},
    competitiveness:  {low:'is unconcerned with competing', high:'enjoys friendly competition'},
    impulsiveness:    {low:'thinks before making decisions', high:'sometimes acts on impulse'},
    irritability:     {low:'usually stays even-tempered', high:'can be grumpy or easily frustrated'},
    hoarding:         {low:'keeps only what is needed', high:'likes stockpiling resources'}
};
export const TRAITS = Object.keys(TRAIT_DEFINITIONS);
const clamp = n => Math.max(0, Math.min(100, Math.round(n)));
const copy = value => JSON.parse(JSON.stringify(value));

export function personalityPath(name) {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_]{1,16}$/.test(name)) throw new Error('Invalid agent name');
    return path.join('bots', name, 'personality.json');
}

function description(traits, seed = '') {
    const ranked = [...TRAITS].sort((a,b) => Math.abs(traits[b] - 50) - Math.abs(traits[a] - 50));
    const parts = ranked.filter(k => Math.abs(traits[k] - 50) >= 10).slice(0, 4)
        .map(k => TRAIT_DEFINITIONS[k][traits[k] >= 50 ? 'high' : 'low']);
    return [seed.trim(), parts.length ? `Usually ${parts.join('; ')}.` : 'Tends to be adaptable and balanced.'].filter(Boolean).join(' ');
}

export function createPersonality({gender, description:initial = ''} = {}, random = Math.random) {
    if (gender && !['male','female'].includes(gender)) throw new Error('Gender must be male or female');
    if (typeof initial !== 'string' || initial.length > 1000) throw new Error('Personality description must be at most 1000 characters');
    const traits = Object.fromEntries(TRAITS.map(k => [k, 25 + Math.floor(random() * 51)]));
    return {version:1, gender:gender || (random() < 0.5 ? 'male' : 'female'), traits,
        initialDescription:initial.trim(), description:initial.trim() || description(traits), descriptionTraits:{...traits}, events:[]};
}

export function readPersonality(name) {
    const file = personalityPath(name);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8'));
}

export function writePersonality(name, state) {
    const file = personalityPath(name);
    mkdirSync(path.dirname(file), {recursive:true});
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(state, null, 2), 'utf8');
    renameSync(temp, file);
}

export class Personality {
    constructor(name, state) { this.name=name; this.state=copy(state); }
    snapshot() { return copy(this.state); }
    context() {
        const p=this.state;
        const traits=TRAITS.map(k=>`${k}=${p.traits[k]} (low: ${TRAIT_DEFINITIONS[k].low}; high: ${TRAIT_DEFINITIONS[k].high})`).join('; ');
        return `Player-like roleplay is enabled. Play as a Minecraft player with your own preferences and initiative; adapt to survival, exploration and building. Let your personality, including selfishness, distrust, impulsiveness and irritability, influence your choices and interactions naturally. Traits are tendencies, not obligations. After reporting completion, you may pursue your own interests or engage other players; waiting is also fine. Gender: ${p.gender}. Personality: ${p.description} Traits (0–100): ${traits}.`;
    }
    update({gender, description: text, traits} = {}) {
        const next = copy(this.state);
        if (gender !== undefined) { if (!['male','female'].includes(gender)) throw new Error('Invalid gender'); next.gender=gender; }
        if (text !== undefined) { if (typeof text !== 'string' || text.length > 1000) throw new Error('Invalid personality description'); next.initialDescription=text.trim(); }
        if (traits !== undefined) {
            if (!traits || typeof traits !== 'object' || Array.isArray(traits) || Object.keys(traits).some(k=>!TRAITS.includes(k))) throw new Error('Invalid traits');
            for (const [key,value] of Object.entries(traits)) {
                if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error(`Invalid ${key}`);
                next.traits[key]=clamp(value);
            }
        }
        next.description=next.initialDescription || description(next.traits); next.descriptionTraits={...next.traits};
        writePersonality(this.name,next); this.state=next; return this.snapshot();
    }
    record(type) {
        const traits=this.state.traits;
        const changes={
            task_completed:{persistence:1,curiosity:traits.creativity>=50 ? 1 : 0,irritability:-1},
            task_blocked:{caution:traits.persistence<50 ? 2 : 1,creativity:traits.curiosity>=50 ? 1 : 0,irritability:traits.patience<40 ? 1 : 0},
            death:{caution:3,curiosity:-1,impulsiveness:-1},
            collaboration:{sociability:1,curiosity:traits.sociability>=65 ? 1 : 0,trust:traits.trust<70 ? 1 : 0}
        }[type];
        if (!changes) return;
        const next=copy(this.state);
        if (next.events.some(event=>event.type===type && Date.now()-event.at<60000)) return;
        for (const [key,delta] of Object.entries(changes)) next.traits[key]=clamp(next.traits[key]+delta);
        next.events.push({type,at:Date.now()}); next.events=next.events.slice(-30);
        if (TRAITS.some(k=>Math.abs(next.traits[k]-next.descriptionTraits[k])>=10)) {
            next.description=description(next.traits,next.initialDescription); next.descriptionTraits={...next.traits};
        }
        writePersonality(this.name,next); this.state=next;
    }
}
