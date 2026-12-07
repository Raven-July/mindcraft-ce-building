import { randomUUID } from 'node:crypto';

const prefix = /^\[mc-dm:([0-9a-f]{8}):(\d+)\/(\d+)\] /;
const maxParts = 64;

export function splitBotMessage(message) {
    const clean = message.replace(/\s+/g, ' ').trim();
    const parts = []; let part = '';
    for (const character of clean) {
        if (part.length + character.length > 140) { parts.push(part); part = ''; }
        part += character;
    }
    if (part) parts.push(part);
    if (parts.length > maxParts) throw new Error('Private message is too long');
    if (parts.length < 2) return parts.map(text => ({wire:text, text}));
    const id = randomUUID().slice(0, 8);
    return parts.map((text, i) => ({wire:`[mc-dm:${id}:${i+1}/${parts.length}] ${text}`, text}));
}

export class BotMessageAssembler {
    constructor(now = Date.now) { this.now = now; this.pending = new Map(); }
    receive(peer, message) {
        const match = prefix.exec(message);
        if (!match) return message;
        const index = Number(match[2]), total = Number(match[3]);
        if (total < 2 || total > maxParts || index < 1 || index > total) return null;
        for (const [key, value] of this.pending) if (this.now() - value.at > 120000) this.pending.delete(key);
        const key = `${peer}:${match[1]}`;
        let entry = this.pending.get(key);
        if (!entry) { entry = {at:this.now(), parts:new Array(total), count:0}; this.pending.set(key, entry); }
        if (entry.parts.length !== total) { this.pending.delete(key); return null; }
        if (entry.parts[index-1] === undefined) entry.count++;
        entry.parts[index-1] = message.slice(match[0].length);
        if (entry.count !== total) return null;
        this.pending.delete(key);
        return entry.parts.join('');
    }
}
