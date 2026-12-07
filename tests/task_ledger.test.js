import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskLedger } from '../src/agent/agents/task_ledger.js';

test('task records preserve completion evidence and interrupted work across restart', () => {
    const ledger = new TaskLedger(() => 42);
    const fountain = ledger.add('Build fountain', {location:'north courtyard'});
    ledger.update(fountain.id, {status:'completed', evidence:'5x5 basin inspected'});
    const garden = ledger.add('Plant garden');
    ledger.update(garden.id, {status:'running', progress:'flowers planted'});
    const restored = new TaskLedger();
    restored.restore(JSON.parse(JSON.stringify(ledger.toJSON())));
    assert.equal(restored.get(fountain.id).evidence, '5x5 basin inspected');
    assert.equal(restored.get(fountain.id).status, 'completed');
    assert.equal(restored.get(garden.id).status, 'paused');
    assert.match(restored.context(), /5x5 basin inspected/);
});

test('parent references survive restore and are shown to the planner', () => {
    const ledger = new TaskLedger();
    const parent = ledger.add('Build house');
    const child = ledger.add('Build floor', {parentId:parent.id, status:'running'});
    assert.throws(()=>ledger.add('Missing parent', {parentId:'missing'}), /Unknown parent/);
    const restored = new TaskLedger();restored.restore(ledger.toJSON());
    assert.equal(restored.get(child.id).parentId,parent.id);
    assert.equal(restored.get(child.id).status,'paused');
    assert.match(restored.context(),new RegExp(`parent id: ${parent.id}`));
});
