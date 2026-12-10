// Opt-in real server test. See docs/chat-acknowledgements.md.
import assert from 'node:assert/strict';
import path from 'node:path';
import { once } from 'node:events';
import mineflayer from 'mineflayer';
import mcData from 'minecraft-data';

const option = name => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const auth=option('auth') || 'offline';
const username=process.env.MC_TEST_USERNAME || (auth === 'offline' ? 'AckSmoke' : undefined);
if (!username) throw new Error('Set MC_TEST_USERNAME locally for Microsoft authentication.');
const unsigned=process.argv.includes('--unsigned');
const bot=mineflayer.createBot({host:option('host') || '127.0.0.1',port:Number(option('port') || 55916),
    auth,username,version:option('version') || '1.21.4',disableChatSigning:unsigned,
    profilesFolder:path.resolve('bots/.chat-ack-auth')});
const client=bot._client;
const pause=ms => new Promise(resolve => setTimeout(resolve,ms));
const timeout=setTimeout(() => {console.error(JSON.stringify({status:'failed',reason:'timed out waiting for login or signed player chat'}));process.exit(1);},120000);
let signedIncoming=0,disconnected=false;
const packets=[];
client.on('player_chat',packet => {if (packet.signature?.length) signedIncoming++;});
client.on('end',() => {disconnected=true;});
const originalWrite=client.write;
client.write=function(name,packet) {
    if (['chat_command','chat_command_signed','chat_message'].includes(name))
        packets.push({name,offset:packet.offset,messageCount:packet.messageCount,signed:Boolean(packet.signature?.length)});
    return originalWrite.call(this,name,packet);
};
try {
    await once(bot,'spawn');
    if (auth === 'microsoft') {
        assert.ok(client.cipher,'Microsoft login must have completed encrypted server authentication');
        console.log(JSON.stringify({step:'ready',request:'Send a normal signed chat message from a second authenticated player now.'}));
        while (!signedIncoming || !client._lastSeenMessages?.pending) await pause(100);
    }
    const pending=client._lastSeenMessages?.pending || 0;
    bot.chat('/help');
    const command=packets.at(-1);
    const afterCommand=client._lastSeenMessages?.pending || 0;
    bot.chat('Minecraft chat acknowledgement smoke check.');
    const chat=packets.at(-1);
    if (auth === 'microsoft') {
        assert.ok(pending > 0);
        const modern=mcData(bot.version).supportFeature('seperateSignedChatCommandPacket');
        if (unsigned && modern) {
            assert.equal(command.name,'chat_command');
            assert.equal(afterCommand,pending);
            assert.equal(chat.offset,pending);
        } else {
            assert.equal(command.name,modern ? 'chat_command_signed' : 'chat_command');
            assert.equal(command.messageCount,pending);
            assert.equal(afterCommand,0);
            assert.equal(chat.signed,!unsigned);
        }
        assert.equal(client._lastSeenMessages.pending,0);
    }
    await pause(5000);
    assert.equal(disconnected,false);
    console.log(JSON.stringify({status:'passed',scope:auth === 'microsoft' ? 'authenticated real signed-chat regression' : 'offline connection smoke only',
        version:bot.version,auth,unsigned,encryptedLogin:Boolean(client.cipher),signedIncoming,pendingBeforeCommand:pending,afterCommand,command,chat}));
} catch (error) {
    console.error(JSON.stringify({status:'failed',error:error.name,code:error.code}));
    process.exitCode=1;
} finally {
    clearTimeout(timeout);
    bot.quit();
    setTimeout(() => process.exit(process.exitCode || 0),250);
}
