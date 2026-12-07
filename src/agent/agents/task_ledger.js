import { randomUUID } from 'node:crypto';

const statuses = new Set(['planned', 'running', 'blocked', 'paused', 'completed', 'cancelled']);

// Durable work records are separate from the short, lossy conversation summary.
export class TaskLedger {
    constructor(now = Date.now) { this.now = now; this.items = []; }
    add(objective, fields = {}) {
        if (typeof objective !== 'string' || !objective.trim()) throw new Error('Task objective is required');
        if (fields.parentId && !this.get(fields.parentId)) throw new Error(`Unknown parent task: ${fields.parentId}`);
        const item = { id: randomUUID(), objective: objective.trim(), status: 'planned', source: '',
            goal: '', location: '', evidence: '', progress: '', assignee: '', reportedStatus: '', reportedBy: '', createdAt: this.now(), updatedAt: this.now(), ...fields };
        if (!statuses.has(item.status)) throw new Error('Invalid task status');
        this.items.push(item);
        return item;
    }
    get(id) { return this.items.find(item => item.id === id); }
    update(id, fields) {
        const item = this.get(id);
        if (!item) throw new Error(`Unknown task: ${id}`);
        if (fields.status && !statuses.has(fields.status)) throw new Error('Invalid task status');
        for (const key of ['status', 'progress', 'evidence', 'location', 'goal', 'reportedStatus', 'reportedBy'])
            if (fields[key] !== undefined) item[key] = fields[key];
        item.updatedAt = this.now();
        return item;
    }
    toJSON() { return structuredClone(this.items); }
    restore(items) {
        if (!Array.isArray(items)) return;
        this.items = structuredClone(items.filter(item => item && typeof item.id === 'string' &&
            typeof item.objective === 'string' && statuses.has(item.status)));
        // A process restart interrupts the executor; it does not complete its work.
        for (const item of this.items) if (item.status === 'running') item.status = 'paused';
    }
    context(ownName = '') {
        if (!this.items.length) return 'No recorded tasks.';
        return this.items.slice(-50).map(item => {
            const other = item.assignee && ownName && item.assignee.toLowerCase() !== ownName.toLowerCase();
            const status = other ? `peer ${item.assignee}: ${item.reportedStatus ? `reported ${item.reportedStatus} by ${item.reportedBy}` : 'status unconfirmed'}` : `self: ${item.status}`;
            const evidence = item.evidence ? ` evidence: ${item.evidence.slice(0, 500)}` : '';
            const progress = item.progress && item.progress.trim() !== (item.evidence || '').trim() ? ` progress: ${item.progress.slice(0, 500)}` : '';
            return `[${status}] ${item.objective} (id: ${item.id}${item.parentId ? `, parent id: ${item.parentId}` : ''})${item.location ? ` location: ${item.location}` : ''}${evidence}${progress}`;
        }).join('\n');
    }
}
