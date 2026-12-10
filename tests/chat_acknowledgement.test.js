import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const chatPlugin = require('minecraft-protocol/src/client/chat');

function clientFor(version, signed = false) {
    const client = new EventEmitter();
    client.version = version;
    client.serverFeatures = {};
    client.write = (name, packet) => client.packets.push({name, packet});
    client.packets = [];
    if (signed) {
        client.profileKeys = {};
        client._session = {};
        client.signMessage = () => Buffer.alloc(256);
    }
    chatPlugin(client, {});
    client._lastSeenMessages.push(Buffer.alloc(256, 1));
    return client;
}

test('1.21.4 unsigned command keeps acknowledgements for the next message', () => {
    const client = clientFor('1.21.4');
    client._signedChat('/tp @s Raven_July');
    assert.equal(client.packets[0].name, 'chat_command');
    assert.equal(client._lastSeenMessages.pending, 1);
    assert.equal(client._lastSeenMessages[0].pending, true);
    client._signedChat('I am here');
    assert.equal(client.packets[1].name, 'chat_message');
    assert.equal(client.packets[1].packet.offset, 1);
    assert.equal(client.packets[1].packet.acknowledged[2] & 8, 8);
    assert.equal(client._lastSeenMessages.pending, 0);
});

test('older commands and signed modern commands acknowledge immediately', () => {
    for (const [version, signed] of [['1.20.4', false], ['1.21.4', true]]) {
        const client = clientFor(version, signed);
        client._signedChat('/tp @s Raven_July');
        assert.equal(client.packets[0].name, signed ? 'chat_command_signed' : 'chat_command');
        assert.equal(client.packets[0].packet.messageCount, 1);
        assert.equal(client._lastSeenMessages.pending, 0);
        assert.equal(client._lastSeenMessages[0].pending, false);
    }
});

for (const version of ['1.21.4','1.21.5']) test(`${version} repeated unsigned commands preserve all pending messages exactly once`, () => {
    const client=clientFor(version);
    client._lastSeenMessages.push(Buffer.alloc(256,2));
    client._signedChat('/help');
    client._signedChat('/list');
    assert.equal(client._lastSeenMessages.pending,2);
    assert.equal(client._lastSeenMessages[0].pending,true);
    assert.equal(client._lastSeenMessages[1].pending,true);
    client._signedChat('after commands');
    assert.equal(client.packets[2].packet.offset,2);
    assert.notEqual(client.packets[2].packet.acknowledged.readUIntLE(0,3),0);
    assert.equal(client._lastSeenMessages.pending,0);
    client._signedChat('next message');
    assert.equal(client.packets[3].packet.offset,0);
});
