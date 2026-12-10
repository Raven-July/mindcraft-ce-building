# Conversation queue and routing

This change restores the useful part of PR #178's conversation experiment on
develop `dcb4066`, including the upstream Perception architecture. It does not
restore the old files or cherry-pick mixed feature commits.

## Admission and delivery

Messages still enter through `Agent.handleMessage`, including translation,
history, self-prompt interruption checks and the existing ConversationManager's
bot-message scheduling. Optional Decision triage runs before queue admission.
Admission is serialized separately from execution, so classification preserves
arrival order without waiting for a long-running task. Existing explicit stop
handling and the named-player/uncertain-triage fallbacks remain in place. No new
language-specific matching is used.

With Brain disabled, accepted external messages join the active native
conversation's FIFO queue. They wait for the currently executing tool to return.
The remaining calls in that response are recorded as **not executed**, preserving
one tool result per call before inserting new user turns. Each queued message
then gets a separate tool-free reply turn with the current conversation context,
and an explicit sender is passed through `AgentSystem.say` to `routeResponse`.
The task's original narrator and reply source remain unchanged. The next task
turn receives the updates and resumes or adjusts the original work.

Tool-free replies consume the original loop's model-step budget; they cannot
execute tools or renew either budget. Empty replies remain empty, including bot
acknowledgements that do not need another response. There are no proactive bot
conversations or queue-driven loop restarts. At budget exhaustion, any messages
still queued receive an explicit request to resend, rather than silently being
discarded. The original task's budget/failure notice goes to its original sender.

With Brain enabled, messages continue through Brain and RP while Task runs in
parallel. Only Brain-authorized context enters Task's queue; raw external chat
does not bypass supervision. Existing RP notes, voice transformation and required
player-reply protection are retained. Single-agent mode keeps its existing native
conversation voice rather than adding a new RP pipeline.

## Lifecycle and limits

Cancellation invalidates pending admission and generation work, clears the queue,
closes narration and cancels the existing request role. New admission need not
wait for a stale classifier to return. Brain stopTask, task completion, task
failure and replacement also clear task-scoped context. injectNote cannot leave
orphan context when there is no active task to receive it.

A single long-running tool is not preempted to answer chat: doing so could race
world actions. Explicit stop retains its upstream immediate action cancellation.
Decision-disabled mode retains upstream admission behavior; this change does not
invent a separate heuristic for unrelated chat. The legacy text-command loop and
chat segmentation are unchanged. Perception, protocol, vision and building tools
are outside this branch's implementation.

## Verification

`tests/conversation_queue_routing.test.js` exercises ordinary conversation,
messages during tools and replies, concurrent senders, FIFO and slow triage,
unrelated-message rejection, cancellation, task completion/failure cleanup,
budget exhaustion, forbidden reply tools, resumed work, Brain context routing and
RP compatibility. Existing lifecycle, bot-conversation races, player-reply and
chat-segmentation suites remain part of the full suite. The native-tool overlap
test now waits for an actual request-start signal, allowing asynchronous admission.

These are deterministic local regressions, not a real-server multi-agent or
long-duration gameplay validation. Real autonomous building validation remains
the owner's separate follow-up for the vision PR.
