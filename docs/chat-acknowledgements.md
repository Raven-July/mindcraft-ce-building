# Minecraft chat acknowledgement regression

`minecraft-protocol` remains pinned to 1.68.0 by the upstream lockfile. Its modern
unsigned command packet does not carry acknowledgements, but the original client
consumed both its pending counter and individual message flags. The patch commits
them only when a packet actually carries acknowledgements. Signed commands and
pre-1.20.5 commands keep their original behavior. The patch includes surrounding
source context so a fresh `patch-package` installation cannot reorder `canSign`.

## Reproduce locally

Run `npm ci`, then:

```sh
node --test tests/chat_acknowledgement.test.js tests/disconnection_reason.test.js
```

The tests cover unsigned 1.21.4 and 1.21.5 commands, repeated commands, the next
chat packet's offset and bitset, signed modern commands, and 1.20.4 commands.
They execute the installed dependency rather than a copy of the algorithm.

## Authenticated server validation

Use a disposable Java 1.21.4 server with `online-mode=true`. Have a second player
join with a legitimately authenticated Microsoft account and ordinary signed chat.
Use a dedicated Minecraft account for the test bot. Keep its authentication cache
under the ignored `bots/.chat-ack-auth` directory. Never publish the cache,
device-login codes, access tokens, or full packet dumps.

Set `MC_TEST_USERNAME` locally to the test account's Microsoft login identifier.
Run these scenarios separately:

1. Set `enforce-secure-profile=false` and restart the test server. Run
   `node tests/live/chat_acknowledgements.js --auth=microsoft --unsigned --host=127.0.0.1 --port=25565`.
   Complete the device-login flow locally if requested. After the script reports
   ready, the second player sends a normal chat message. The authenticated bot
   deliberately has chat signing disabled, which exercises the affected unsigned
   command packet on a real signed-chat stream. `/help` must preserve the pending
   state; the following normal message must transmit it.
2. Set `enforce-secure-profile=true` and restart. Run the same command without
   `--unsigned`, then send a signed player message when ready. The command must be
   `chat_command_signed` and carry the pending count immediately. The following
   message must be signed, and the connection must survive.
3. For a real older-protocol comparison, use a separate vanilla 1.20.4 server and
   pass `--version=1.20.4`. The regression suite also covers that packet format.

The script requires encrypted Microsoft server login, an actual signed incoming
message and pending acknowledgement state before it labels a run authenticated.
It checks that the bot stays connected for five seconds. Confirm both messages
arrive in the other player's client and check the server log for
`multiplayer.disconnect.chat_validation_failed`. Preserve only the script's
sanitized JSON summary, server version/settings and observation notes.

For an already open offline LAN server, run
`node tests/live/chat_acknowledgements.js --port=55916`. Its output is explicitly
labelled **offline connection smoke only**, and is not authenticated evidence.

An offline test or a mock cannot establish that Microsoft chat authentication
works. The current local validation has no authenticated server/account fixture;
the authenticated scenarios above remain required before landing this PR.
