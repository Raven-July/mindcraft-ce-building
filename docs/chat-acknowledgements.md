# Minecraft chat acknowledgement regression

The [2026-12-10 authenticated test report](authenticated-chat-validation.md)
records real single-account runs and the remaining unsigned-command coverage gap.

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
Run these scenarios separately. The unsigned fixture needs a different legitimate
account to supply signed incoming messages. With only the owner's one account,
it remains **not run**; server `/say`, offline players, synthetic signatures and
manually populated pending state are not substitutes.

1. Set `enforce-secure-profile=false` and restart the test server. Run
   `node tests/live/chat_acknowledgements.js --auth=microsoft --unsigned --host=127.0.0.1 --port=25565 --rounds=5 --commands=3 --report=tmp/authenticated-chat/unsigned-patched.json`.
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
message from another player, its matching signature in the client's own pending
queue, and positive pending state before it labels a run authenticated. Each
round waits for a new signed message and asks the sender to stay quiet until that
round completes. It decodes actual serialized packet schemas and checks every
unsigned command preserves both the counter and individual flags, then checks
the follow-up chat carries the preserved offset. Replies cannot manufacture
pending state. `--protocol-root`, `--proxy`, and `--report` work in this external
fixture as well as in the self-echo fixture.
It checks that the bot stays connected for five seconds. Confirm both messages
arrive in the other player's client and check the server log for
`multiplayer.disconnect.chat_validation_failed`. Preserve only the script's
sanitized JSON summary, server version/settings and observation notes.

For an already open offline LAN server, run
`node tests/live/chat_acknowledgements.js --port=55916`. Its output is explicitly
labelled **offline connection smoke only**, and is not authenticated evidence.

### Remaining unsigned-command reproduction (Issue #1541)

The [upstream issue](https://github.com/PrismarineJS/node-minecraft-protocol/issues/1541)
reports Paper 1.21.11, `online-mode=true`, `enforce-secure-profile=false`, and
`disableChatSigning=true`. This runner's `--unsigned` sets that public client
option. Start with a disposable 1.21.4 fixture matching the tested dependency;
an exact Paper 1.21.11 reproduction is a separate version check, not evidence
already obtained here. The patch does not address the issue's separate
`hide_message` concerns.

Once a different, legitimately authenticated signed-chat sender is available:

1. Save/restart the disposable server with online mode enabled and secure-profile
   enforcement disabled. Record exact server build, properties and dependency
   hashes. Keep the human client for the bot's account disconnected.
2. Run the unsigned command above with the patched package. The other player sends
   one ordinary signed message at each ready prompt. The runner checks that its
   real signature is pending, sends three ordinary `/help` calls, sends follow-up
   chat, and observes the connection for five seconds. Observe server acceptance
   and the other client's received chat as separate manual checks.
3. Run sequentially with the integrity-checked pristine package using
   `--protocol-root=tmp/authenticated-chat/unpatched/package` and
   `--report=tmp/authenticated-chat/unsigned-pristine.json`. Repeat the same real
   incoming stream. The direct regression discriminator is preserved pending
   state and the follow-up offset, not merely whether a server kick occurs. A
   pristine assertion failure is evidence only after this run actually occurs.
4. Retain sanitized reports and server observations, including any validation kick
   keys. Neither an unsigned outgoing chat message nor a successful encrypted
   login establishes signed outgoing chat compatibility; retain the separate
   signed self-echo evidence for that. The two existing self-echo runs are passing
   compatibility controls and are not an unsigned-path failing negative control.

No account, signature or queue state is fabricated by these steps. A one-account
installation can run the signed self-echo test below, but cannot run this unsigned
fixture without an independent real source of signed messages.

An offline test or a mock cannot establish that Microsoft chat authentication
works. Keep authentication evidence separate from coverage of the unsigned-command
regression: a successful signed-command test does not prove that regression fixed.

## Single-account authenticated self echo

With the human client disconnected, a single Java account can attempt real
self-echo validation on an online-mode server. This does not require a second
account or a second player. In PowerShell, from this checkout:

```powershell
$env:MC_TEST_USERNAME = 'Raven_July'
node tests/live/chat_acknowledgements.js --self --auth=microsoft --host=127.0.0.1 --port=25565 --version=1.21.4 --rounds=5 --report=tmp/authenticated-chat/patched.json
```

`MC_TEST_USERNAME` identifies the local auth cache; the account actually selected
in the Microsoft browser flow must own Java Edition. The callback displays only
the official Microsoft authorization URL, user code, and lifetime. Tokens, keys,
raw signatures, UUIDs and device codes are excluded from the saved JSON. Cache
files remain under ignored `bots/.chat-ack-auth`. `--auth-cache` can select another
local cache. `--proxy=http://127.0.0.1:7890` optionally uses the installed HTTP
proxy dependencies for Microsoft requests and the server session join request.

Each round sends signed seed chat through `bot.chat`, waits for the actual
server `player_chat` echo, and checks that its real signature appears in
`_lastSeenMessages` with positive pending state. It then uses `bot.chat('/help')`,
sends signed follow-up chat and waits for its echo. No acknowledgement entries
are inserted by the runner. If self chat is not queued, the result is explicitly
`unsupported`. The script only observes the dependency's chosen packet types;
it never changes keys, sessions, packet names, or outgoing fields.

Packet summaries are decoded from actual serializer output before encryption,
so `fields` lists fields really present on the wire, rather than extra properties
of the object passed to `client.write`. Saved telemetry includes pending counts,
pending flags, incoming signature/verification counts, command/message offsets,
packet names, connection state and standard disconnect translation keys.

There is a limitation in pinned minecraft-protocol 1.68.0: when profile keys and a
chat session exist, its normal API sends even `/help` as `chat_command_signed`.
That packet carries acknowledgements and legitimately consumes pending state.
The existing acknowledgement patch does not change command packet selection.
Consequently an authenticated self-echo run can pass signed chat while reporting
`coreScenarioCovered: false` and `coreRegressionPassed: false`. Do not interpret
those results as a successful unsigned-command regression or invent a failing
negative control. `--unsigned` is incompatible with `--self`: removing signing
would prevent generating the required signed seed and fail secure-profile login.

For an isolated unpatched comparison, download the official 1.68.0 npm tarball
into ignored `tmp/authenticated-chat`, verify its SHA-512 against the lockfile,
and extract its pristine package without applying patch-package. Run the same
entry point with `--protocol-root=tmp/authenticated-chat/unpatched/package`,
`--label=unpatched` and a separate `--report` path. Mineflayer receives a client
created by that explicit protocol package; transitive dependency versions stay
the installed versions. The patched package is never overwritten. Runs are
sequential so the single account is never logged in twice. If both choose signed
commands, a passing unpatched run is a non-discriminating control, not proof that
the unsigned-command bug is absent.
