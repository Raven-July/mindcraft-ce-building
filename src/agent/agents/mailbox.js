export class Mailbox {
    constructor(now = Date.now) { this.now = now; this.messages = []; }
    add(direction, peer, text) {
        this.messages.push({direction, peer, text, at:this.now()});
        if (this.messages.length > 100) this.messages.splice(0, this.messages.length - 100);
    }
    forPeer(peer) { return this.messages.filter(message => message.peer === peer).slice(-20); }
    toJSON() { return structuredClone(this.messages); }
    restore(messages) {
        if (Array.isArray(messages)) this.messages = messages.filter(m => m && typeof m.peer === 'string' && typeof m.text === 'string').slice(-100);
    }
}
