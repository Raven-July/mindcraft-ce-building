// Opt-in real server test. See docs/chat-acknowledgements.md.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import mineflayer from 'mineflayer';
import mcData from 'minecraft-data';

if (process.argv.includes('--self')) {
    await import('./chat_acknowledgements_self.js');
} else {
    const option=name=>process.argv.find(a=>a.startsWith(`--${name}=`))?.slice(name.length+3);
    const auth=option('auth')||'offline',unsigned=process.argv.includes('--unsigned');
    const username=process.env.MC_TEST_USERNAME||(auth==='offline'?'AckSmoke':undefined);
    if(!username) throw new Error('Set MC_TEST_USERNAME locally for Microsoft authentication.');
    const rounds=Number(option('rounds')||1),commands=Number(option('commands')||3);
    for(const n of [rounds,commands]) if(!Number.isInteger(n)||n<1||n>20) throw new Error('rounds and commands must be integers from 1 to 20.');
    const require=createRequire(import.meta.url);
    const protocolRoot=option('protocol-root')?path.resolve(option('protocol-root')):path.dirname(require.resolve('minecraft-protocol/package.json'));
    const protocol=require(protocolRoot),source=readFileSync(path.join(protocolRoot,'src/client/chat.js'));
    const report={startedAt:new Date().toISOString(),auth,unsigned,host:option('host')||'127.0.0.1',port:Number(option('port')||25565),
        version:option('version')||'1.21.4',roundsRequested:rounds,commandsPerRound:commands,
        protocolVersion:require(path.join(protocolRoot,'package.json')).version,
        protocolChatSha256:createHash('sha256').update(source).digest('hex'),
        acknowledgementPatchDetected:source.includes('getAcknowledgements (commit = true)'),rounds:[]};
    if(process.argv.includes('--describe')) {
        process.stdout.write(JSON.stringify(report)+'\n');process.exit(0);
    }
    const emit=row=>process.stdout.write(JSON.stringify(row)+'\n');
    const save=()=>{
        if(!option('report')) return;
        const destination=path.resolve(option('report'));mkdirSync(path.dirname(destination),{recursive:true});
        writeFileSync(destination,JSON.stringify(report,null,2)+'\n');
    };
    // Raw library diagnostics can contain authentication response bodies.
    for(const name of ['log','warn','error','info','debug']) console[name]=()=>{};
    process.env.DEBUG='';require('debug').disable();
    const safeCode=value=>typeof value==='string'&&/^[A-Za-z0-9_.:-]{1,80}$/.test(value)?value:undefined;
    const fail=reason=>Object.assign(new Error(reason),{testReason:reason});
    const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    let bot,client,disconnected=false,lastError,kickKey=null,signedIncoming=0,queuedSignedIncoming=0;
    const packets=[];
    const pending=()=>client?._lastSeenMessages?.pending??0;
    const flags=()=>(client?._lastSeenMessages||[]).map(entry=>entry?Boolean(entry.pending):null);
    const waitFor=async(predicate,reason,timeout=120000)=>{
        const deadline=Date.now()+timeout;
        while(!predicate()) {
            if(lastError) throw lastError;
            if(disconnected) throw fail('server_disconnected');
            if(Date.now()>=deadline) throw fail(reason);
            await pause(50);
        }
    };
    try {
        let agent;
        if(option('proxy')) {
            const {setGlobalDispatcher,ProxyAgent}=require('undici');
            const {HttpsProxyAgent}=require('https-proxy-agent');
            setGlobalDispatcher(new ProxyAgent(option('proxy')));agent=new HttpsProxyAgent(option('proxy'));
        }
        const options={host:report.host,port:report.port,auth,username,version:report.version,disableChatSigning:unsigned,agent,
            hideErrors:true,logErrors:false,profilesFolder:path.resolve(option('auth-cache')||'bots/.chat-ack-auth'),
            onMsaCode:data=>{
                const uri=new URL(data.verification_uri);
                if(uri.protocol!=='https:'||!['microsoft.com','www.microsoft.com','login.microsoftonline.com'].includes(uri.hostname)) throw fail('unexpected_device_authorization_host');
                // Needed only for local login; never added to the report.
                emit({step:'microsoft_device_authorization',verificationUri:uri.href,userCode:data.user_code,expiresInSeconds:data.expires_in});
            }};
        client=protocol.createClient(options);
        client.on('error',error=>{lastError=error;});
        client.on('end',()=>{disconnected=true;});
        client.on('disconnect',packet=>{kickKey=JSON.stringify(packet).match(/(?:multiplayer\.disconnect|chat\.disabled)\.[a-z_]+/)?.[0]||'unclassified_disconnect';});
        client.on('player_chat',packet=>{
            if(packet.signature?.length&&packet.senderUuid?.replaceAll('-','')!==client.uuid?.replaceAll('-','')) {
                signedIncoming++;
                setImmediate(()=>{
                    const entry=(client._lastSeenMessages||[]).find(e=>e?.signature?.equals(packet.signature));
                    if(entry?.pending&&pending()>0) queuedSignedIncoming++;
                });
            }
        });
        bot=mineflayer.createBot({...options,client});bot.on('error',error=>{lastError=error;});
        let spawned=false;bot.once('spawn',()=>{spawned=true;});await waitFor(()=>spawned,'login_timeout',600000);
        report.encryptedLogin=Boolean(client.cipher);
        if(auth==='microsoft') assert.ok(client.cipher&&client.session?.accessToken,'Encrypted Microsoft login required');
        const decoder=protocol.createDeserializer({isServer:true,state:'play',version:bot.version,noErrorLogging:true});
        // Observe actual wire schemas; do not intercept write/chat or construct state.
        client.serializer.on('data',buffer=>{
            try {
                const {name,params}=decoder.parsePacketBuffer(buffer).data;
                if(!['chat_command','chat_command_signed','chat_message'].includes(name)) return;
                packets.push({name,fields:Object.keys(params),serializedBytes:buffer.length,offset:params.offset,messageCount:params.messageCount,
                    acknowledged:params.acknowledged?.toString('hex'),signatureBytes:params.signature?.length||0});
            } catch {lastError=fail('outgoing_packet_decode_failed');}
        });
        const modern=mcData(bot.version).supportFeature('seperateSignedChatCommandPacket');
        let consumedIncoming=0;
        for(let round=1;round<=rounds;round++) {
            if(auth==='microsoft') {
                emit({step:'ready',round,request:'A different, legitimately authenticated player must now send one ordinary signed message; then remain quiet until round completion.'});
                await waitFor(()=>queuedSignedIncoming>consumedIncoming&&pending()>0,'external_signed_message_timeout');
            }
            consumedIncoming=queuedSignedIncoming;
            const row={round,pendingBeforeCommand:pending(),flagsBeforeCommand:flags(),commands:[]};report.rounds.push(row);
            for(let index=0;index<commands;index++) {
                const start=packets.length;bot.chat('/help');
                await waitFor(()=>packets.slice(start).some(p=>p.name.startsWith('chat_command')),'command_not_serialized',15000);
                row.commands.push({...packets.slice(start).find(p=>p.name.startsWith('chat_command')),pendingAfter:pending(),flagsAfter:flags()});
            }
            row.pendingAfterCommand=pending();
            row.coreScenarioCovered=auth==='microsoft'&&modern&&unsigned&&row.pendingBeforeCommand>0&&
                row.commands.every(p=>p.name==='chat_command'&&!p.fields.includes('acknowledged')&&!p.fields.includes('messageCount'));
            const start=packets.length;bot.chat('Minecraft chat acknowledgement smoke check.');
            await waitFor(()=>packets.slice(start).some(p=>p.name==='chat_message'),'followup_not_serialized',15000);
            row.chat=packets.slice(start).find(p=>p.name==='chat_message');row.pendingAfterFollowup=pending();
            if(auth==='microsoft') {
                assert.ok(row.pendingBeforeCommand>0);
                if(unsigned&&modern) {
                    assert.ok(row.coreScenarioCovered,'Must observe the real unsigned schema');
                    for(const command of row.commands) {
                        assert.equal(command.pendingAfter,row.pendingBeforeCommand,'Unsigned commands must preserve pending count');
                        assert.deepEqual(command.flagsAfter,row.flagsBeforeCommand,'Unsigned commands must preserve individual flags');
                    }
                    assert.equal(row.chat.offset,row.pendingBeforeCommand,'Follow-up must carry the preserved offset');
                } else {
                    assert.equal(row.commands[0].name,modern?'chat_command_signed':'chat_command');
                    assert.equal(row.commands[0].messageCount,row.pendingBeforeCommand);
                    assert.equal(row.pendingAfterCommand,0);assert.equal(row.chat.signatureBytes>0,!unsigned);
                }
                assert.equal(row.pendingAfterFollowup,0);
            }
            await pause(5000);assert.equal(disconnected,false);if(lastError) throw lastError;
            row.connected=true;emit({step:'round_completed',...row});save();
        }
        report.status='passed';
        report.authenticatedChatPassed=auth==='microsoft'&&signedIncoming>0;
        report.coreScenarioCovered=report.rounds.some(r=>r.coreScenarioCovered);
        report.coreRegressionPassed=report.authenticatedChatPassed&&report.coreScenarioCovered;
        report.scope=auth==='microsoft'?'authenticated external signed-chat stream':'offline connection smoke only';
    } catch(error) {
        report.status='failed';report.reason=error.testReason||(error.code==='ERR_ASSERTION'?'test_assertion_failed':'authentication_or_network_error');
        report.errorCode=safeCode(error.code);report.causeCode=safeCode(error.cause?.code);process.exitCode=1;
    } finally {
        report.coreScenarioCovered=report.rounds.some(r=>r.coreScenarioCovered);
        report.coreRegressionPassed=report.status==='passed'&&report.authenticatedChatPassed===true&&report.coreScenarioCovered;
        report.signedIncoming=signedIncoming;report.queuedSignedIncoming=queuedSignedIncoming;
        report.connectedAtEnd=Boolean(client?.socket)&&!disconnected;report.kickKey=kickKey;
        report.finishedAt=new Date().toISOString();save();emit({step:'result',...report});bot?.quit();client?.end('smoke complete');
        setTimeout(()=>process.exit(process.exitCode||0),500);
    }
}
