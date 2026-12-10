import { randomUUID } from 'node:crypto';
import { BrainAgent, brainTools } from './brain.js';
import { validateArguments } from './structured.js';
import { RPAgent } from './rp.js';
import { TaskAgent } from './task.js';
import { MessageQueue } from '../message_queue.js';
import settings from '../settings.js';
import { getToolDefinitions } from '../commands/tool_registry.js';
import { responseProblem } from '../user_messages.js';
import { TaskLedger } from './task_ledger.js';
import { Mailbox } from './mailbox.js';
import convoManager from '../conversation.js';
import { splitBotMessage } from '../dm_chunks.js';
import { isObserver } from '../observers.js';

const sameObjective = (a,b) => String(a).trim().replace(/\s+/gu,' ').toLocaleLowerCase() ===
    String(b).trim().replace(/\s+/gu,' ').toLocaleLowerCase();
export class AgentSystem {
    constructor(agent,{now=Date.now,random=Math.random}={}) {
        this.agent=agent;this.now=now;this.queue=new MessageQueue();this.brain=new BrainAgent(agent,this.queue);
        this.ledger=new TaskLedger(now);
        this.mailbox=new Mailbox(now);
        this.rp=new RPAgent(agent);this.task=new TaskAgent(agent,this.queue);agent.taskAgent=this.task;
        this.pending=Promise.resolve();this.activeTask=null;this.generation=0;this.currentDirective=null;this.lastDirective=null;
        this.ready=false;this.lastCheck=now();this.retasks=0;this.lastFingerprint='';this.lastSaid=null;
        this.lastIdleCheck=now();this.autonomyPaused=false;this.awaitingRespawn=false;this.deathSequence=0;this.respawnMessages=[];
        this.botMessageTimes=new Map();this.outbox=[];this.outboxFlushing=null;this.outboxRetryAt=new Map();
        this.random=random;this.lastSocialCheck=now();this.socialIntervalMs=this.sampleSocialInterval();
        this.socialGeneration=0;this.socialPending=null;this.socialCheckSequence=0;
    }
    sampleSocialInterval() {
        const max=Number(this.agent.prompter.profile?.brain_social_check_seconds??settings.brain_social_check_seconds??90);
        if(!Number.isFinite(max)||max<=0) return Infinity;
        const min=Math.min(30,max);
        return (min+this.random()*(max-min))*1000;
    }
    resetSocialCheck() {this.lastSocialCheck=this.now();this.socialIntervalMs=this.sampleSocialInterval();}
    cancelTask({pauseAutonomy=true,reason='stopped'}={}) {
        if(pauseAutonomy) this.autonomyPaused=true;
        if(pauseAutonomy) this.respawnMessages=[];
        this.generation++;this.task.cancelTask();this.queue.clear();clearTimeout(this.wakeTimer);this.wakeTimer=null;
        this.agent.prompter?.cancelPending?.();this.pendingWake=null;this.socialPending=null;
        if(this.currentDirective) {
            this.lastDirective={...this.currentDirective,outcome:reason==='death'?'paused':'stopped'};
            if(this.currentDirective.taskId && this.ledger.get(this.currentDirective.taskId)) this.ledger.update(this.currentDirective.taskId,reason==='death'
                ? {status:'paused',progress:'Interrupted by death; reassess after respawn.'} : {status:'cancelled'});
        }
        this.currentDirective=null;
    }
    onDeath() {
        this.awaitingRespawn=true;
        const sequence=++this.deathSequence;
        this.cancelTask({pauseAutonomy:false,reason:'death'});
        return sequence;
    }
    onRespawn(sequence) {
        if(!this.awaitingRespawn||sequence!==this.deathSequence) return;
        this.awaitingRespawn=false;
        const messages=this.respawnMessages.splice(0);
        for(const {source,message} of messages) void this.handleMessage(source,message).catch(error=>console.warn('Message after respawn:',error.message));
        if(this.autonomyPaused||this.agent.shut_up) return;
        this.lastIdleCheck=this.now();this.resetSocialCheck();
        const prior=this.lastDirective?.outcome==='paused' ? this.lastDirective : null;
        this.wake('system',`You have respawned after dying. Reassess your position, health, inventory, surroundings and priorities before deciding what to do. Do not assume previous actions completed or resume them blindly.${prior ? ` Interrupted task (id: ${prior.taskId||'unknown'}): ${prior.objective}` : ''}`);
    }
    async recordWorldEvent(note) {
        if (this.agent.prompter.use_brain) this.brain.message_history.push({ role: 'system', content: note });
        await this.agent.history.add('system', note);
        await this.agent.history.save();
    }
    handleMessage(source,message,shouldInterrupt=()=>false,maxResponses=settings.agent_max_steps??50,prepareMessage=null) {
        if(maxResponses<=0) return Promise.resolve(false);
        const addressed=message.trim().replace(new RegExp(`^${String(this.agent.name).replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}[, ]+`,'i'),'');
        if(/^(?:stop|cancel|stop it|cancel that|stop now)[.!\s]*$/i.test(addressed)) {
            this.cancelTask();
            this.autonomyPaused=true;
            return Promise.resolve(this.agent.actions?.stop()).then(async()=>{await this.say(source,'Stopped.');return true;});
        }
        if(this.awaitingRespawn) {
            if(!['system',this.agent.name,'ADMIN'].includes(source)) this.respawnMessages.push({source,message});
            return Promise.resolve(false);
        }
        if(!['system',this.agent.name,'ADMIN'].includes(source)) {this.autonomyPaused=false;this.lastIdleCheck=this.now();}
        if (this.agent.personality && convoManager.isOtherAgent(source)) {
            try { this.agent.personality?.record('collaboration'); }
            catch (error) { console.warn('Personality update failed:',error.message); }
        }
        // A single-agent tool loop can run for many steps. Deliver new player
        // messages into that loop instead of waiting for the entire task to end.
        if (!this.agent.prompter.use_brain && this.task.is_running && this.task.requestRole === 'conversation' &&
            !['system', this.agent.name, 'ADMIN'].includes(source)) {
            this.queue.enqueue({source, message, type:'context'});
            return Promise.resolve(true);
        }
        const generation=this.generation;
        const interrupted=()=>generation!==this.generation||shouldInterrupt();
        const operation=this.pending.then(async()=>{
            if(interrupted()) return false;
            if(prepareMessage) {
                message=await prepareMessage();
                if(!message||interrupted()) return false;
            }
            const supervision = message.startsWith('[Supervision event]');
            if (!supervision) {
                this.retasks = 0;
                // A reply to an earlier request must not silence the current one.
                if (this.lastSaid?.source === source) this.lastSaid = null;
            }
            const botBroadcast=convoManager.isOtherAgent(source) && message.startsWith('[Everyone] ');
            if(this.agent.decisions?.enabled && !['system',this.agent.name,'ADMIN'].includes(source) && !supervision && !botBroadcast) {
                const triage=await this.agent.decisions.triage(source,message);
                if(interrupted()) return false;
                const named=message.toLowerCase().includes(String(this.agent.name).toLowerCase());
                if(!named&&triage?.addressed<=1-this.agent.decisions.config.min_probability) return false;
                if(triage?.intent==='stop'&&triage.addressed>=this.agent.decisions.config.min_probability) {
                    this.cancelTask();await this.agent.actions.stop();await this.say(source,'Stopped.');return true;
                }
            }
            if(!this.agent.prompter.use_brain) {
                const runner=new TaskAgent(this.agent,this.queue);
                this.task=runner;this.agent.taskAgent=runner;runner.source=source;
                let result, usedTool=false;
                try {
                    result=await runner.runLoop(this.agent.history.getHistory(),null,true,interrupted,
                        Math.min(maxResponses,settings.agent_max_steps??50));
                    usedTool ||= result.usedTool;
                    if(!result.work_done&&result.chat_response&&!interrupted()) await this.say(result.replySource||source,result.chat_response);
                    // A message can arrive at the end of the tool budget. Do not
                    // silently discard it just because the original loop ended.
                    while (this.queue.hasItems() && !runner.cancelJob && !interrupted()) {
                        result=await runner.runLoop(this.agent.history.getHistory(),null,true,interrupted,
                            Math.min(maxResponses,settings.agent_max_steps??50));
                        usedTool ||= result.usedTool;
                        if(!result.work_done&&result.chat_response&&!interrupted()) await this.say(result.replySource||source,result.chat_response);
                    }
                } catch(error) {
                    if(!interrupted()) {
                        console.warn('Native conversation failed:',error.stack||error);
                        await this.say(source,responseProblem(error));
                    }
                    return false;
                }
                await this.agent.history.save();return usedTool;
            }
            try { return await this.assess(source,message,interrupted); }
            catch(error) {
                if(!interrupted()) {
                    console.warn('Brain request failed:',error.stack||error);
                    await this.say(source,responseProblem(error));
                }
                return false;
            }
        });
        this.pending=operation.catch(()=>{});
        return operation;
    }
    async assess(source,message,interrupted=()=>false,attempt=0,steps=0) {
        const decision=await this.brain.processRequest(source,message);
        if(interrupted()||!decision) return false;
        if(decision.operations) {
            const privateBroadcast=decision.operations.some(call=>call.name==='messageEveryone');
            if(this.agent.diagnostic) await this.agent.diagnostic('Brain',`Decision: ${decision.operations.map(call=>call.name).join(', ')}${decision.text && !privateBroadcast ? ` — ${decision.text}` : ''}`);
            let errorText='',terminal=false;
            for(const call of decision.operations) {
                if(interrupted()) {this.brain.recordToolResult(call,'Cancelled before execution.');continue;}
                if(errorText) {this.brain.recordToolResult(call,'NOT executed: an earlier supervision tool failed. Reassess its error first.');continue;}
                let result;
                try {
                    result=await this.apply(call,source,interrupted);
                    if(['directTask','injectNote','stopTask','say','messagePlayer','messageEveryone','wait'].includes(call.name)) terminal=true;
                } catch(error) {result=`Error: ${error.message}`;errorText=result;}
                this.brain.recordToolResult(call,result);
            }
            await this.agent.history?.save();
            if(errorText&&!this.currentDirective&&!interrupted()) {
                if(attempt<2) return await this.assess(source,`Correct the reported supervision-tool errors or explain the blocker: ${errorText}`,interrupted,attempt+1,steps+1);
                console.warn('Brain could not proceed:',errorText);
                await this.say(source,"I couldn't work out how to do that. Could you give me a smaller next step?");
            }
            if(!errorText&&!terminal&&!interrupted()) {
                if(steps+1<(settings.agent_max_steps??50))
                    return await this.assess(source,'Continue from these supervision-tool results. Assign concrete work, answer the player, or wait if no work remains.',interrupted,attempt,steps+1);
                await this.say(source,"I'm having trouble finishing this. Could you give me a smaller next step?");
            }
            return Boolean(this.currentDirective);
        }
        if(decision.route==='rp') {await this.reply(source,message,decision,interrupted);return false;}
        if(decision.route==='task') {
            await this.reply(source,message,decision,interrupted);
            return await this.startDirective({objective:decision.task_description,briefing:decision.task_system_prompt,
                replace:decision.task_action==='cancel_and_start'},source,interrupted);
        }
        throw new Error(`Unknown Brain route: ${decision.route}`);
    }
    async apply(call,source,interrupted=()=>false) {
        const a=call.arguments||{};
        const definition=brainTools.find(t=>t.function.name===call.name);
        if(!definition) throw new Error(`Unknown Brain tool '${call.name}'`);
        validateArguments(definition,a);
        if(['addGoal','completeGoal','removeGoal'].includes(call.name)) return this.brain.applyGoalCall(call);
        if(call.name==='planTask') {
            const parentId=a.parent_task_id||undefined;
            if(parentId&&!this.ledger.get(parentId)) throw new Error(`Unknown parent task: ${parentId}`);
            const parent=parentId&&this.ledger.get(parentId);
            if(parent&&['completed','cancelled'].includes(parent.status)) throw new Error('Cannot add a child to a closed task; reopen it or create a separate task.');
            const assignee=a.assignee?.trim()||this.agent.name;
            const existing=this.ledger.items.find(item=>item.status==='planned'&&sameObjective(item.objective,a.objective)&&(item.assignee||this.agent.name).toLowerCase()===assignee.toLowerCase()&&(item.parentId||undefined)===parentId);
            return JSON.stringify(existing||this.ledger.add(a.objective,{source,assignee,goal:a.goal||'',location:a.location||'',...(parentId?{parentId}:{})}));
        }
        if(call.name==='updateTask') {
            const item=this.ledger.get(a.id);
            if(!item) throw new Error(`Unknown task: ${a.id}`);
            const other=item.assignee&&item.assignee.toLowerCase()!==this.agent.name.toLowerCase();
            if(other&&a.status) throw new Error('Another person’s task status is a report, not your executor status; use reported_status from that person.');
            if(a.reported_status&&(!other||source.toLowerCase()!==item.assignee.toLowerCase())) throw new Error('Only the assignee can directly report their task status.');
            if(a.status==='running'&&this.currentDirective?.taskId!==item.id) throw new Error('Only the executor can mark its active task running; use directTask.');
            if(this.currentDirective?.taskId===item.id&&a.status&&a.status!=='running') throw new Error('The executor controls the active task status.');
            if((a.status==='completed'||a.reported_status==='completed')&&!a.evidence?.trim()) throw new Error('Completion requires evidence');
            return JSON.stringify(this.ledger.update(a.id,{...a,...(a.reported_status?{reportedStatus:a.reported_status,reportedBy:source}:{})}));
        }
        if(call.name==='say') {
            if(typeof a.message!=='string') throw new Error('say requires message');
            await this.agent.diagnostic?.('Brain',a.message);
            return 'Inner thought recorded for diagnostics only; no player received a message.';
        }
        if(call.name==='messagePlayer') {
            if(isObserver(a.player)) throw new Error(`${a.player} is an observer. Do not send them messages.`);
            if(!this.agent.bot?.players?.[a.player]) throw new Error(`Player ${a.player} is not online`);
            const sent=await this.say(a.player,a.message,true);return sent==='queued'?'Private message queued for delivery.':sent?'Private message sent.':'Message was not sent.';
        }
        if(call.name==='messageEveryone') return await this.messageEveryone(a.message);
        if(call.name==='wait') return 'Waiting for relevant events.';
        if(call.name==='stopTask') {this.task.cancelTask();await this.agent.actions.stop();if(this.currentDirective?.taskId) this.ledger.update(this.currentDirective.taskId,{status:'cancelled'});this.currentDirective=null;return 'Task stopped.';}
        if(call.name==='injectNote') {
            if(typeof a.note!=='string') throw new Error('injectNote requires a note');
            if(!this.activeTask||!this.currentDirective) throw new Error('No task is running; assign a task instead.');
            this.queue.enqueue({source,message:a.note,type:'context'});return 'Context queued without replacing work.';
        }
        if(call.name==='directTask') return await this.startDirective(a,source,interrupted);
        throw new Error(`Unknown Brain tool '${call.name}'`);
    }
    async startDirective(args,source,interrupted=()=>false) {
        if(typeof args.objective!=='string'||!args.objective.trim()) throw new Error('directTask requires an objective');
        if(args.task_id&&args.parent_task_id) throw new Error('Specify task_id or parent_task_id, not both');
        const selected=args.task_id?this.ledger.get(args.task_id):null;
        if(args.task_id&&!selected) throw new Error(`Unknown task: ${args.task_id}`);
        if(args.parent_task_id&&!this.ledger.get(args.parent_task_id)) throw new Error(`Unknown parent task: ${args.parent_task_id}`);
        if(args.parent_task_id&&['completed','cancelled'].includes(this.ledger.get(args.parent_task_id).status)) throw new Error('Cannot add a child to a closed task.');
        if(selected?.assignee&&selected.assignee.toLowerCase()!==this.agent.name.toLowerCase()) throw new Error('Cannot execute another person’s task record.');
        if(selected&&!['planned','paused','blocked'].includes(selected.status)&&
            !(selected.status==='running'&&this.currentDirective?.taskId===selected.id))
            throw new Error(`Task ${selected.id} is ${selected.status}; explicitly reopen it before assigning work`);
        if(args.tools!==undefined) {
            const available=new Set(getToolDefinitions(this.agent).map(t=>t.function.name));
            if(!Array.isArray(args.tools)||args.tools.some(name=>typeof name!=='string'||!available.has(name)))
                throw new Error(`Tool grants require exact available names. Available: ${[...available].join(', ')}`);
        }
        // A correction while the same action runs is context, not a fresh task.
        if(this.activeTask&&!this.task.cancelJob&&!args.replace&&this.currentDirective&&
            (args.task_id ? this.currentDirective.taskId===args.task_id : sameObjective(this.currentDirective.objective,args.objective))) {
            this.queue.enqueue({source,message:[args.objective,args.briefing,args.constraints].filter(Boolean).join('\n'),type:'context'});
            return 'Updated the active task without restarting it.';
        }
        if(this.activeTask&&!this.currentDirective) await this.activeTask;
        if(this.activeTask) {
            if(!args.replace&&!this.task.cancelJob) {
                this.queue.enqueue({source,message:args.briefing||args.objective,type:'context'});
                return 'Task is running; context queued. Set replace=true to change objectives.';
            }
            this.task.cancelTask();
            if(this.currentDirective?.taskId) this.ledger.update(this.currentDirective.taskId,{status:'paused',progress:'Replaced by another directive.'});
            await this.agent.actions.stop();await this.activeTask;this.queue.clear();
        }
        if(interrupted()) return false;
        const fingerprint=this.fingerprint();
        if(this.lastDirective&&sameObjective(this.lastDirective.objective,args.objective)&&fingerprint===this.lastFingerprint) this.retasks++;
        else this.retasks=0;
        this.lastFingerprint=fingerprint;
        if(this.retasks>=3) {
            await this.say(source,'I have paused repeated attempts without progress. I need a different approach.');
            return 'Repeated unchanged task refused. Change approach or ask the player.';
        }
        // Validate selected endpoints before handing the task off.
        this.agent.prompter.selectTaskModel?.(args.model||this.agent.prompter.model_selection?.default_task_model);
        const directive={id:randomUUID(),objective:args.objective,briefing:args.briefing||'',constraints:args.constraints||'',
            tools:args.tools,model:args.model||(this.agent.prompter.model_selection?.enabled?this.agent.prompter.model_selection.default_task_model:undefined),source,startedAt:this.now()};
        const matches=this.ledger.items.filter(item=>['planned','paused','blocked'].includes(item.status)&&sameObjective(item.objective,args.objective)&&(!item.assignee||item.assignee.toLowerCase()===this.agent.name.toLowerCase())&&
            (item.parentId||undefined)===(args.parent_task_id||undefined));
        const record=selected||(matches.length===1?matches[0]:null)||this.ledger.add(args.objective,{source,assignee:this.agent.name,...(args.parent_task_id?{parentId:args.parent_task_id}:{})});
        this.ledger.update(record.id,{status:'running'});directive.taskId=record.id;
        this.currentDirective=directive;this.lastCheck=this.now();
        const generation=this.generation;
        this.task.source=source;
        const active=this.task.performTask(directive.objective,[directive.briefing,directive.constraints].filter(Boolean).join('\n'),directive)
            .then(async result=>{
                if(generation!==this.generation||this.task.cancelJob||this.currentDirective?.id!==directive.id) return;
                this.lastDirective={...directive,outcome:result.work_done?'done':result.blocked?'blocked':'paused',result};
                this.ledger.update(directive.taskId,{status:result.work_done?'completed':result.blocked?'blocked':'paused',
                    evidence:result.work_done?(result.chat_response||'Task reported completion without details.'):'',progress:result.chat_response||''});
                this.currentDirective=null;this.brain.recordTaskOutcome(result);
                try { this.agent.personality?.record(result.work_done ? 'task_completed' : result.blocked ? 'task_blocked' : ''); }
                catch (error) { console.warn('Personality update failed:',error.message); }
                if(this.agent.decisions?.enabled&&result.work_done) {
                    const goals=this.brain.goals.active().filter(g=>!g.target);
                    const completed=await this.agent.decisions.checkGoals(goals,{results:this.task.lastResults,inventory:this.fingerprint()});
                    if(generation===this.generation) for(const id of completed) this.brain.goals.complete(id,this.agent.bot);
                }
                if(generation!==this.generation||this.task.cancelJob) return;
                if(!result.work_done&&result.chat_response) await this.say(source,result.chat_response);
                if(this.ready) this.wake(source,`Task ${this.lastDirective.outcome}: ${JSON.stringify(result)}\nRecent tools: ${JSON.stringify(this.task.lastResults)}\nConsider whether an online peer should receive a factual update or coordination message; use messagePlayer if useful.`);
            }).catch(async error=>{
                if(generation!==this.generation||this.task.cancelJob) return;
                this.lastDirective={...directive,outcome:'blocked',error:error.message};this.currentDirective=null;
                this.ledger.update(directive.taskId,{status:'blocked',progress:error.message});
                console.warn('Task failed:',error.stack||error);
                await this.say(source,responseProblem(error));
                if(this.ready) this.wake(source,`Task error: ${error.message}`);
            }).finally(async()=>{
                if(this.activeTask===active) this.activeTask=null;
                await this.agent.history?.save();
            });
        this.activeTask=active;
        return 'Task assigned.';
    }
    wake(source,message,options={}) {
        if(!this.ready||!this.agent.prompter.use_brain) return;
        // Keep event parts separate so a stale social check cannot discard a task event.
        const part={message,...options};
        if(this.pendingWake) {
            this.pendingWake.parts ||= [{message:this.pendingWake.message}];
            this.pendingWake.message += `\n${message}`;this.pendingWake.parts.push(part);
        }
        else this.pendingWake={source,message,parts:[part]};
        if(this.wakeTimer) return;
        this.wakeTimer=setTimeout(()=>{this.wakeTimer=null;this.flushWake().catch(error=>console.warn('Brain wake:',error.message));},250);
        this.wakeTimer.unref?.();
    }
    async flushWake() {
        const event=this.pendingWake;this.pendingWake=null;
        if(!event||!this.ready) return;
        const generation=this.generation;
        if(event.message.startsWith('Periodic status:')&&!event.message.includes('[Social check]')&&this.agent.decisions?.enabled&&this.currentDirective) {
            const status=await this.agent.decisions.taskStatus(this.currentDirective.objective,this.task.lastResults);
            if(generation!==this.generation) return;
            if(status==='continue'&&(this.gatedChecks||0)<3) {this.gatedChecks=(this.gatedChecks||0)+1;return;}
            this.gatedChecks=0;
        }
        const parts=event.parts||[{message:event.message}];
        const socialCheckId=parts.find(part=>part.socialCheckId!==undefined)?.socialCheckId;
        try {
            await this.handleMessage(event.source,`[Supervision event] ${event.message}`,()=>false,1,async()=>{
                const valid=parts.filter(part=>part.socialGeneration===undefined||
                    (!this.autonomyPaused&&part.socialGeneration===this.socialGeneration));
                if(!valid.length) return null;
                if(valid.some(part=>part.socialGeneration!==undefined)) {
                    this.resetSocialCheck();
                    await this.agent.diagnostic?.('Brain','Social check: considering whether to contact an online peer.');
                }
                return `[Supervision event] ${valid.map(part=>part.message).join('\n')}`;
            });
        } finally {if(socialCheckId!==undefined&&this.socialPending===socialCheckId) this.socialPending=null;}
    }
    tick() {
        if(!this.ready||this.awaitingRespawn) return;
        if(!this.autonomyPaused&&this.outbox.length) void this.flushOutbox().catch(error=>console.warn('Outbox:',error.message));
        if(!this.agent.prompter.use_brain) return;
        const socialSeconds=this.agent.prompter.profile?.brain_social_check_seconds??settings.brain_social_check_seconds??90;
        if(!this.autonomyPaused&&!this.socialPending&&socialSeconds>0&&this.now()-this.lastSocialCheck>=Math.min(this.socialIntervalMs,socialSeconds*1000)) {
            this.resetSocialCheck();
            const peers=convoManager.getInGameAgents().filter(name=>name!==this.agent.name&&this.agent.bot?.players?.[name]);
            if(peers.length) {
                const recent=peers.map(peer=>({peer,messages:this.mailbox.forPeer(peer).slice(-3).map(({direction,text})=>({direction,text}))}));
                const work=this.currentDirective ? `Current work: ${this.currentDirective.objective}. Action: ${this.agent.actions.currentActionLabel||'awaiting Task response'}. Progress: ${this.agent.actions.progress?.message||'no new progress reported'}. Recent tool results: ${JSON.stringify(this.task.lastResults||[]).slice(-2000)}.` : 'No task is currently running.';
                const socialCheckId=++this.socialCheckSequence;
                this.socialPending=socialCheckId;
                const socialPrompt=this.agent.personality
                    ? 'Consider starting or continuing a casual conversation as well as coordinating work. A brief greeting, reaction, question, or observation about a real recent event can be worthwhile even when no help is needed. Let your personality and the recent conversation guide whether and whom to contact; avoid repeating messages or inventing events. Use messagePlayer for one person or messageEveryone for all online players. You may also wait.'
                    : 'Consider a natural message, question, shared idea, or coordination with a peer using messagePlayer. Respect any instruction to wait or stay; avoid repetition and invented facts. You may wait.';
                this.wake('system',`[Social check] Online peers: ${peers.join(', ')}. ${work} Recent peer messages: ${JSON.stringify(recent).slice(-2000)}. ${socialPrompt}`,{socialGeneration:this.socialGeneration,socialCheckId});
            }
        }
        if(!this.currentDirective) {
            const idleSeconds=this.agent.prompter.profile?.brain_idle_seconds??settings.brain_idle_seconds??0;
            if(!this.autonomyPaused && !this.activeTask && idleSeconds>0 && this.now()-this.lastIdleCheck>=idleSeconds*1000) {
                this.lastIdleCheck=this.now();
                this.wake('system','Idle reflection: Review outstanding tasks, commitments, recent events and the world before choosing a useful next step. You may wait. To contact someone use messagePlayer; never claim work is done without evidence.');
            }
            return;
        }
        const seconds=this.agent.prompter.profile?.brain_check_in_seconds??settings.brain_check_in_seconds??60;
        if(seconds<=0||this.now()-this.lastCheck<seconds*1000) return;
        this.lastCheck=this.now();
        this.wake(this.currentDirective.source,`Periodic status: ${this.agent.actions.currentActionLabel||'awaiting Task response'}. ${this.agent.actions.progress?.message||''}`);
    }
    async reply(source,message,decision,interrupted) {
        const reply=this.agent.prompter.profile?.use_rp_agent===false ? decision.reply : await this.rp.respond(source,message,decision);
        if(reply&&!interrupted()) {await this.say(source,reply);await this.agent.history.save();}
    }
    async say(source,text,transform=false) {
        if(!text?.trim()||this.agent.shut_up) return false;
        if(source==='system'||source===this.agent.name) {await this.agent.diagnostic?.('Brain',text);return;}
        if(isObserver(source)) return false;
        const generation=this.generation;
        if(this.lastSaid?.source===source&&this.lastSaid.text===text&&this.now()-this.lastSaid.at<10000) return false;
        if(transform&&this.agent.prompter.profile?.use_rp_agent!==false) text=await this.rp.transform(text,source);
        if(generation!==this.generation) return false;
        if(convoManager.isOtherAgent(source)) {
            if(this.outbox.length>=100) {await this.agent.diagnostic?.('RP','Outgoing message queue is full.');return false;}
            const message={id:randomUUID(),source,text,createdAt:this.now()};
            this.outbox.push(message);
            await this.agent.history?.save();
            await this.flushOutbox();
            if(this.outbox.some(entry=>entry.id===message.id)) {
                await this.agent.diagnostic?.('RP',`Message to ${source} queued for delivery.`);
                return 'queued';
            }
            return true;
        }
        return await this.deliverMessage(source,text);
    }
    async messageEveryone(text) {
        if(typeof text!=='string'||!text.trim()) throw new Error('messageEveryone requires a non-empty message');
        if(this.agent.shut_up || this.autonomyPaused) return 'Messaging is paused.';
        const others=Object.keys(this.agent.bot?.players || {}).filter(name=>name.toLowerCase()!==this.agent.name.toLowerCase());
        const observers=others.filter(isObserver);
        const recipients=others.filter(name=>!isObserver(name));
        if(!recipients.length) return observers.length ? `Only observers are online; do not send messages to them: ${observers.join(', ')}.` : 'No other players are online.';
        if(this.outbox.length+recipients.length>100) throw new Error('Outgoing message queue has insufficient space.');
        const body=`[Everyone] ${text.trim()}`;
        splitBotMessage(body); // Reject oversized broadcasts before queuing any recipient.
        const messages=recipients.map(source=>({id:randomUUID(),source,text:body,kind:'broadcast',createdAt:this.now()}));
        this.outbox.push(...messages);
        await this.agent.history?.save();
        await this.flushOutbox();
        const queued=messages.filter(message=>this.outbox.some(entry=>entry.id===message.id)).map(message=>message.source);
        return JSON.stringify({recipients, sent:recipients.filter(name=>!queued.includes(name)), queued, excludedObservers:observers});
    }
    async deliverMessage(source,text,options={}) {
        const delivered=await this.agent.routeResponse(source,text,options);
        if(delivered===false) return false;
        this.resetSocialCheck();this.socialGeneration++;
        this.lastSaid={source,text,at:this.now()};
        try {await this.agent.history?.add(this.agent.name,text);} catch(error) {console.warn('Reply history:',error.message);}
        return true;
    }
    async flushOutbox() {
        if(this.outboxFlushing) return this.outboxFlushing;
        const flush=async()=>{
            if(this.autonomyPaused||this.agent.shut_up) return;
            const attempted=new Set();
            for(const message of [...this.outbox]) {
                if(this.autonomyPaused||attempted.has(message.source)) continue;
                if(isObserver(message.source)) {
                    this.outbox=this.outbox.filter(entry=>entry.id!==message.id);
                    await this.agent.history?.save();
                    continue;
                }
                attempted.add(message.source);
                if(this.agent.bot?.players&&!this.agent.bot.players[message.source]) continue;
                const now=this.now();
                if(now<(this.outboxRetryAt.get(message.source)||0)) continue;
                const recent=(this.botMessageTimes.get(message.source)||[]).filter(at=>now-at<120000);
                if(recent.length>=4||(recent.length&&now-recent.at(-1)<15000)) continue;
                try {if(!await this.deliverMessage(message.source,message.text,{suppressBotMessageDiagnostic:message.kind==='broadcast'})) continue;}
                catch(error) {this.outboxRetryAt.set(message.source,this.now()+5000);console.warn(`Message to ${message.source} remains queued:`,error.message);continue;}
                this.outboxRetryAt.delete(message.source);
                this.botMessageTimes.set(message.source,[...recent,this.now()]);
                this.outbox=this.outbox.filter(entry=>entry.id!==message.id);
                await this.agent.history?.save();
            }
        };
        this.outboxFlushing=flush();
        try {await this.outboxFlushing;} finally {this.outboxFlushing=null;}
    }
    fingerprint() {return JSON.stringify(this.agent.bot?.inventory?.items()?.map(i=>[i.name,i.count])||[]);}
    snapshot() {return {version:1,goals:this.brain.goals.toJSON(),tasks:this.ledger.toJSON(),mailbox:this.mailbox.toJSON(),outbox:structuredClone(this.outbox),botMessageTimes:[...this.botMessageTimes],notes:this.rp.playerNotes,locations:this.agent.memory_bank?.getJson?.(),
        directive:this.currentDirective,lastDirective:this.lastDirective,observationScaffold:this.agent.observationScaffold,scope:this.scope()};}
    scope() {return `${settings.host}:${settings.port}/${settings.world_id||this.agent.bot?.worldIdentity||'unknown'}/${this.agent.bot?.game?.dimension||'unknown'}`;}
    restore(state, turns = []) {
        if (state?.version === 1) this.saved = state;
        if (this.agent.prompter.use_brain && turns.length) {
            this.brain.message_history.push(...turns, {
                role: 'system',
                content: 'The preceding conversation is from before the restart. Use it for context. Reassess any prior work against the current world and the latest request before taking action.'
            });
        }
    }
    onSpawn() {
        this.ready=true;
        if(this.saved) {
            this.brain.goals.restore(this.saved.goals);
            this.mailbox.restore(this.saved.mailbox);
            this.outbox=Array.isArray(this.saved.outbox)?this.saved.outbox.filter(m=>m&&typeof m.id==='string'&&typeof m.source==='string'&&typeof m.text==='string'):[];
            this.botMessageTimes=new Map(Array.isArray(this.saved.botMessageTimes)?this.saved.botMessageTimes:[]);
            if(this.saved.scope===this.scope()) {
                this.ledger.restore(this.saved.tasks);
            }
            this.rp.playerNotes=Object.assign(Object.create(null),this.saved.notes||{});
            if(this.saved.scope===this.scope()&&this.saved.locations) this.agent.memory_bank?.loadJson?.(this.saved.locations);
            if(this.saved.scope===this.scope()&&this.saved.observationScaffold?.blocks?.length)
                this.agent.observationScaffold=this.saved.observationScaffold;
            if(this.saved.scope===this.scope()&&this.saved.directive) {
                this.lastDirective={...this.saved.directive,outcome:'paused'};
                this.wake(this.saved.directive.source,`Restarted. The interrupted task is paused (task id: ${this.saved.directive.taskId||'unknown'}). Reassess it against fresh world state before resuming; use this task_id if continuing the same work: ${this.saved.directive.objective}`);
            }
            this.saved=null;
        }
    }
}
