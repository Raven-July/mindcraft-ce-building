// Live single-account runner, invoked through chat_acknowledgements.js --self.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import mineflayer from 'mineflayer';

const option = name => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const auth=option('auth') || 'microsoft';
const rounds=Number(option('rounds') || 5);
const username=process.env.MC_TEST_USERNAME;
if (!username) throw new Error('Set MC_TEST_USERNAME locally (authentication cache identifier).');
if (auth !== 'microsoft' || process.argv.includes('--unsigned')) throw new Error('--self requires Microsoft authentication with signing enabled.');
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20) throw new Error('rounds must be between 1 and 20.');
const require=createRequire(import.meta.url);
const protocolRoot=option('protocol-root') ? path.resolve(option('protocol-root')) : path.dirname(require.resolve('minecraft-protocol/package.json'));
const protocol=require(protocolRoot);
const source=readFileSync(path.join(protocolRoot,'src/client/chat.js'));
const label=option('label') || (source.includes('getAcknowledgements (commit = true)') ? 'patched' : 'unpatched');
const report={startedAt:new Date().toISOString(),label,host:option('host') || '127.0.0.1',port:Number(option('port') || 25565),
    version:option('version') || '1.21.4',auth,roundsRequested:rounds,
    protocolVersion:require(path.join(protocolRoot,'package.json')).version,
    protocolChatSha256:createHash('sha256').update(source).digest('hex'),
    acknowledgementPatchDetected:source.includes('getAcknowledgements (commit = true)'),events:[],rounds:[]};
const emit=event => {const row={at:new Date().toISOString(),...event};report.events.push(row);process.stdout.write(JSON.stringify(row)+'\n');};
const save=() => {
    if (!option('report')) return;
    const destination=path.resolve(option('report'));mkdirSync(path.dirname(destination),{recursive:true});
    writeFileSync(destination,JSON.stringify(report,null,2)+'\n');
};
if (process.argv.includes('--describe')) {
    process.stdout.write(JSON.stringify({...report,events:undefined,rounds:undefined})+'\n');process.exit(0);
}
// Library errors may contain response bodies; only our whitelisted telemetry is printed.
for (const name of ['log','warn','error','debug','info']) console[name]=() => {};
process.env.DEBUG='';
require('debug').disable();
const pause=ms => new Promise(resolve => setTimeout(resolve,ms));
const safeCode=value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(value) ? value : undefined;
const fail=reason => Object.assign(new Error(reason),{testReason:reason});
let client,bot,disconnected=false,lastError,closing=false,kickKey=null,stage='authentication';
const waitFor=async (predicate,reason,timeoutMs=15000) => {
    const deadline=Date.now()+timeoutMs;
    while (!predicate()) {
        if (lastError) throw lastError;
        if (disconnected) throw fail('server_disconnected');
        if (Date.now()>=deadline) throw fail(reason);
        await pause(50);
    }
};
const pending=() => client?._lastSeenMessages?.pending ?? 0;
const queueFlags=() => (client?._lastSeenMessages || []).map(e => e ? Boolean(e.pending) : null);
const wires=[],echoes=[];
const runId=Date.now().toString(36);
let signedIncoming=0,verifiedIncoming=0;
const authDeadline=setTimeout(() => {
    report.status='failed';report.reason='authentication_deadline';report.stage=stage;save();
    process.stdout.write(JSON.stringify({status:'failed',reason:report.reason,stage})+'\n');process.exit(1);
},600000);
try {
    let agent;
    if (option('proxy')) {
        const {setGlobalDispatcher,ProxyAgent}=require('undici');
        const {HttpsProxyAgent}=require('https-proxy-agent');
        setGlobalDispatcher(new ProxyAgent(option('proxy')));agent=new HttpsProxyAgent(option('proxy'));
    }
    const options={host:report.host,port:report.port,version:report.version,auth,username,agent,hideErrors:true,logErrors:false,
        profilesFolder:path.resolve(option('auth-cache') || 'bots/.chat-ack-auth'),
        onMsaCode:data => {
            const uri=new URL(data.verification_uri);
            if (uri.protocol !== 'https:' || !['microsoft.com','www.microsoft.com','login.microsoftonline.com'].includes(uri.hostname))
                throw fail('unexpected_device_authorization_host');
            // User-authorized device code display; deliberately excluded from the saved report.
            process.stdout.write(JSON.stringify({step:'microsoft_device_authorization',verificationUri:uri.href,userCode:data.user_code,expiresInSeconds:data.expires_in})+'\n');
        }};
    client=protocol.createClient(options);
    client.on('error',error => {lastError=error;emit({event:'client_error',code:safeCode(error.code),causeCode:safeCode(error.cause?.code),stage});});
    client.on('session',() => emit({event:'microsoft_session_obtained'}));
    client.on('end',() => {disconnected=true;if (!closing) emit({event:'server_disconnected',stage});});
    client.on('disconnect',packet => {
        const keys=JSON.stringify(packet).match(/(?:multiplayer\.disconnect|chat\.disabled)\.[a-z_]+/g);
        kickKey=keys?.[0] || 'unclassified_disconnect';emit({event:'server_kick',key:kickKey});
    });
    client.on('playerChat',packet => {if (packet.verified) verifiedIncoming++;});
    client.on('player_chat',packet => {
        if (packet.signature?.length) signedIncoming++;
        // Run after NMP's own handler has updated the queue, without mutating it.
        setImmediate(() => {
            const own=packet.senderUuid?.replaceAll('-','')===client.uuid?.replaceAll('-','');
            const entry=(client._lastSeenMessages || []).find(e => e?.signature?.equals(packet.signature));
            const echo={own,signatureBytes:packet.signature?.length || 0,queueContainsSignature:Boolean(entry),entryPending:entry?.pending ?? false,
                pending:pending(),tag:typeof packet.plainMessage==='string' && packet.plainMessage.startsWith(`ack-${runId}-`) ? packet.plainMessage : undefined};
            echoes.push(echo);emit({event:'incoming_player_chat',...echo,signedIncoming,verifiedIncoming});
        });
    });
    bot=mineflayer.createBot({...options,client});
    bot.on('error',error => {lastError=error;});
    let spawned=false;bot.once('spawn',() => {spawned=true;});
    await waitFor(() => spawned,'login_or_spawn_timeout',540000);
    clearTimeout(authDeadline);stage='chat';
    const decoder=protocol.createDeserializer({isServer:true,state:'play',version:report.version,noErrorLogging:true});
    // Decode the actual serializer output headed to the socket, before encryption.
    // Do not replace write/chat, alter keys/session, or construct pending state.
    client.serializer.on('data',buffer => {
        try {
            const {name,params}=decoder.parsePacketBuffer(buffer).data;
            if (!['chat_command','chat_command_signed','chat_message','message_acknowledgement'].includes(name)) return;
            const row={name,serializedBytes:buffer.length,fields:Object.keys(params),offset:params.offset,messageCount:params.messageCount,
                acknowledgementCount:params.count,acknowledged:params.acknowledged?.toString('hex'),signatureBytes:params.signature?.length || 0,
                argumentSignatures:params.argumentSignatures?.length,pendingAtSerialize:pending()};
            wires.push(row);emit({event:'outgoing_serialized_packet',...row});
        } catch {lastError=fail('outgoing_packet_decode_failed');}
    });
    report.login={encrypted:Boolean(client.cipher),microsoftSession:Boolean(client.session?.accessToken),
        profileMatchesServerUuid:client.session?.selectedProfile?.id===client.uuid?.replaceAll('-',''),
        hasProfileKeys:Boolean(client.profileKeys),hasChatSession:Boolean(client._session),
        serverEnforcesSecureChat:client.serverFeatures?.enforcesSecureChat ?? null};
    emit({event:'spawned',...report.login});
    assert.ok(report.login.encrypted && report.login.microsoftSession && report.login.profileMatchesServerUuid,'Authenticated profile must match encrypted server login');
    assert.ok(report.login.hasProfileKeys && report.login.hasChatSession,'Signing keys and a real server chat session are required');
    await pause(1000);
    for (let round=1;round<=rounds;round++) {
        stage=`round_${round}`;
        const evidence={round};report.rounds.push(evidence);
        const seed=`ack-${runId}-${round}-seed`;
        const seedStart=wires.length;bot.chat(seed);
        await waitFor(() => echoes.some(e => e.tag===seed),'self_signed_echo_timeout');
        const seedEcho=echoes.find(e => e.tag===seed);
        evidence.seedPacket=wires.slice(seedStart).find(p => p.name==='chat_message');
        evidence.seedEcho={...seedEcho};
        assert.ok(evidence.seedPacket?.signatureBytes>0 && seedEcho.own && seedEcho.signatureBytes>0,'Seed must be signed and broadcast back by the server');
        if (!seedEcho.queueContainsSignature || !seedEcho.entryPending || seedEcho.pending<=0) {
            report.status='unsupported';report.reason='self_message_did_not_create_pending_acknowledgement';break;
        }
        evidence.pendingBeforeCommand=pending();evidence.flagsBeforeCommand=queueFlags();
        const commandStart=wires.length;bot.chat('/help');
        await waitFor(() => wires.slice(commandStart).some(p => p.name.startsWith('chat_command')),'command_not_serialized');
        evidence.command=wires.slice(commandStart).find(p => p.name.startsWith('chat_command'));
        evidence.pendingAfterCommand=pending();evidence.flagsAfterCommand=queueFlags();
        const noAck=evidence.command.name==='chat_command' && !evidence.command.fields.includes('acknowledged') && !evidence.command.fields.includes('messageCount');
        evidence.unsignedCommandWithoutAcknowledgements=noAck;
        evidence.coreScenarioCovered=noAck && evidence.pendingBeforeCommand>0;
        evidence.pendingPreserved=evidence.pendingAfterCommand===evidence.pendingBeforeCommand;
        if (!noAck) {
            assert.equal(evidence.command.messageCount,evidence.pendingBeforeCommand,'Signed command must carry pending count');
            assert.equal(evidence.pendingAfterCommand,0,'Signed command legitimately consumes acknowledgements');
        }
        const followup=`ack-${runId}-${round}-followup`;
        const followupStart=wires.length;bot.chat(followup);
        await waitFor(() => wires.slice(followupStart).some(p => p.name==='chat_message'),'followup_not_serialized');
        evidence.followup=wires.slice(followupStart).find(p => p.name==='chat_message');
        evidence.pendingAfterFollowupSend=pending();
        await waitFor(() => echoes.some(e => e.tag===followup),'followup_signed_echo_timeout');
        evidence.followupEcho={...echoes.find(e => e.tag===followup)};
        assert.ok(evidence.followup.signatureBytes>0 && evidence.followupEcho.own && evidence.followupEcho.signatureBytes>0,'Followup must be signed and echoed by the real server');
        await pause(1200);
        if (disconnected || lastError) throw fail('connection_failed_after_followup');
        evidence.connected=true;evidence.signedIncoming=signedIncoming;evidence.verifiedIncoming=verifiedIncoming;
        emit({event:'round_completed',...evidence});save();
    }
    if (!report.status) {
        await pause(5000);
        if (disconnected || lastError) throw fail('connection_failed_during_observation');
        report.status='passed';
    }
    report.authenticatedChatPassed=report.status==='passed' && signedIncoming>0;
    report.coreScenarioCovered=report.rounds.some(r => r.coreScenarioCovered);
    report.coreRegressionPassed=report.status==='passed' && report.coreScenarioCovered && report.rounds.filter(r => r.coreScenarioCovered).every(r => r.pendingPreserved);
    report.signedIncoming=signedIncoming;report.verifiedIncoming=verifiedIncoming;report.connectedAtEnd=!disconnected;report.kickKey=kickKey;
    report.coverageNote=report.coreScenarioCovered ? 'Actual unsigned command with pending acknowledgements observed.' :
        'No actual unsigned command with pending acknowledgements: cannot validate the unsigned-command fix or establish a failing unpatched control.';
    emit({event:'result',status:report.status,label,authenticatedChatPassed:report.authenticatedChatPassed,coreScenarioCovered:report.coreScenarioCovered,
        coreRegressionPassed:report.coreRegressionPassed,signedIncoming,verifiedIncoming,connectedAtEnd:report.connectedAtEnd,coverageNote:report.coverageNote});
} catch (error) {
    report.status='failed';report.stage=stage;report.reason=error.testReason || (error.code==='ERR_ASSERTION' ? 'test_assertion_failed' : 'authentication_or_network_error');
    report.errorCode=safeCode(error.code);report.causeCode=safeCode(error.cause?.code);report.kickKey=kickKey;
    report.signedIncoming=signedIncoming;report.verifiedIncoming=verifiedIncoming;report.connectedAtEnd=Boolean(client?.socket) && !disconnected;
    emit({event:'result',status:report.status,reason:report.reason,errorCode:report.errorCode,causeCode:report.causeCode,stage,kickKey});process.exitCode=1;
} finally {
    clearTimeout(authDeadline);report.finishedAt=new Date().toISOString();save();closing=true;bot?.quit();client?.end('smoke complete');
    setTimeout(() => process.exit(process.exitCode || 0),500);
}
