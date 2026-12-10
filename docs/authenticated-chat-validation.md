# Authenticated Minecraft chat validation — 2026-12-10

Real Microsoft-authenticated signed chat succeeded on vanilla Java 1.21.4 with
`online-mode=true` and `enforce-secure-profile=true`. Both the patched dependency
and an isolated pristine minecraft-protocol 1.68.0 completed five rounds. Each
received ten signed self echoes and remained connected through a final five-second
observation period. No `chat_validation_failed` was observed.

**This does not validate the unsigned-command regression.** The normal client API
selected `chat_command_signed` for every `/help` in both runs. Those packets
carried acknowledgements and legitimately consumed pending state. The pristine
run is a real control, but it does not discriminate between patched and unpatched
behavior on the affected unsigned path.

## Environment and authentication

- Local protocol worktree, branch `fix/minecraft-chat-acknowledgements`, baseline
  commit `0fd54421e194b4173e0f4d81692c0cae2cd7bab1`, plus the live-runner/doc changes.
- Vanilla `server.jar`, Java 1.21.4, Microsoft JDK 21.0.7.6; server properties read
  directly before and after the runs: both authentication settings remained true.
- Loopback address `127.0.0.1:25565`; Node 22.19.0, npm 10.9.3,
  Mineflayer 4.39.0, minecraft-protocol 1.68.0 in both runs.
- One licensed Java account; the human client was disconnected. Microsoft device
  authorization was completed by the account owner. Subsequent sequential runs
  reused an ignored local authentication cache. No second player was present.
- Both runs reported encrypted login, a Microsoft session, selected-profile UUID
  matching the server login UUID, profile signing keys and a chat session.
- The runner's optional `serverFeatures.enforcesSecureChat` property was absent
  (`null` in JSON); this is not evidence about the setting. The actual
  `server.properties` supplied the secure-profile setting above.

Initial attempts authenticated with Microsoft but were kicked with
`multiplayer.disconnect.authservers_down` before chat. They are retained as failed
network attempts and are not counted as successful chat tests. The server JVM's
direct connection to Mojang failed with the local fake-IP DNS route. After the
owner stopped the server and authorized restarting it, the same vanilla jar was
started with a **test-JVM-only** `-Djdk.net.hosts.file` mapping for
`sessionserver.mojang.com` and `api.minecraftservices.com`. Public DNS A records
were retrieved through HTTPS at 09:03:56 UTC; the connectivity probe then returned
HTTP 204 using the real session-server hostname. HTTPS hostname/certificate
validation and the official authentication endpoints remained in use. No system
hosts file, server properties, authentication logic or server jar was changed.
The mapping is a local network workaround, not a portable fixed-IP recommendation;
refresh DNS or repair routing before reusing it. The client used the local HTTP
proxy for Microsoft/session requests.

## Actual packet evidence

The runner decodes serializer output headed to the socket before encryption. It
does not replace `write`/`chat`, change packet selection, remove signing keys,
modify the session, insert acknowledgement entries, or reset pending state.

Each round used normal `bot.chat` calls: signed seed message, its server echo,
`/help`, signed follow-up, its server echo. Every echo had a 256-byte signature,
matched the actual local player's UUID, and its signature was found in
`_lastSeenMessages` with `pending: true`. Only signature lengths and equality
booleans are retained; no raw signature or UUID is published.

| Run | UTC start–finish | Rounds | Signed server echoes | `/help` packet | Connected at end | Core unsigned coverage |
| --- | --- | ---: | ---: | --- | --- | --- |
| Patched | 09:07:11.486–09:07:27.974 | 5 | 10 | `chat_command_signed` | Yes | No |
| Pristine | 09:10:00.731–09:10:17.813 | 5 | 10 | `chat_command_signed` | Yes | No |

These are the independently recorded per-round values. `ack bits` is the
three-byte acknowledgement bitset in serialized byte order. Follow-up offset is
the acknowledgement count carried by the next signed `chat_message`.

| Run | Round | Pending before `/help` | Command messageCount | Ack bits | Pending after `/help` | Follow-up offset | Pending after follow-up echo | Connected |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |
| Patched | 1 | 1 | 1 | `000008` | 0 | 0 | 1 | Yes |
| Patched | 2 | 1 | 1 | `00000e` | 0 | 0 | 1 | Yes |
| Patched | 3 | 1 | 1 | `00800f` | 0 | 0 | 1 | Yes |
| Patched | 4 | 1 | 1 | `00e00f` | 0 | 0 | 1 | Yes |
| Patched | 5 | 1 | 1 | `00f80f` | 0 | 0 | 1 | Yes |
| Pristine | 1 | 1 | 1 | `000008` | 0 | 0 | 1 | Yes |
| Pristine | 2 | 1 | 1 | `00000e` | 0 | 0 | 1 | Yes |
| Pristine | 3 | 1 | 1 | `00800f` | 0 | 0 | 1 | Yes |
| Pristine | 4 | 1 | 1 | `00e00f` | 0 | 0 | 1 | Yes |
| Pristine | 5 | 1 | 1 | `00f80f` | 0 | 0 | 1 | Yes |

All ten command packets were 27 bytes and contained exactly `command`,
`timestamp`, `salt`, `argumentSignatures`, `messageCount`, and `acknowledged`.
Each had zero argument signatures, but was still a `chat_command_signed` packet
carrying acknowledgement fields. No `chat_command` packet was observed. Seed
messages were 298 bytes and follow-ups 302 bytes, including a 256-byte signature;
their serialized fields were `message`, `timestamp`, `salt`, `signature`,
`offset`, and `acknowledged`. Seed offsets were 0 in round one and 1 in rounds
two through five, acknowledging the preceding follow-up echo.

The server log independently contains ten matching test-chat lines per run and
zero chat-validation-failure lines. The two disconnects were ordinary client
`Disconnected` events after the runner completed its observation and quit.

**Client verification limitation:** minecraft-protocol's `playerChat.verified`
counter was 1 out of 10 in each run, although all ten packets carried signatures
and were accepted and broadcast by the secure-profile vanilla server. The
remaining nine must not be described as locally verified signatures. The cause
was not established in this task; it also occurred with pristine 1.68.0, so it is
not a difference demonstrated by this patch. This report establishes successful
authenticated server login, real signed packet exchange, real queue population
and server acceptance, not successful local verification of all ten messages.

## Pristine control provenance

The official npm tarball was downloaded with `npm pack --ignore-scripts` and
extracted to ignored `tmp/authenticated-chat/unpatched/package`. Its SHA-512
matched the existing lockfile exactly:

```text
sha512-atAGg/fhIVqyK6voWvED5QA+4ah65PNwpoDnkHawWhVzQbwFii77KcF6OpsU/Xlbi0o9GpihHiPdORSxXEA+Ug==
```

SHA-256 of `src/client/chat.js`:

```text
patched:  2f8009a553f9921ba12be8a74663a1a1da88f33e5ae7c40889ba3c96aa688bda
pristine: 6f5f6f56a76179e429c8a8bd55aa711ddb73dab6280ddc7702945253a18e0eb0
```

The runner explicitly creates the protocol client from the selected package and
passes it into Mineflayer. The pristine package is separate from the installed
patched package; shared transitive dependencies resolve to the installed pinned
versions. Patch detection was true only in the patched run. No package in the
development or vision worktrees was replaced.

## Reproduce and retained evidence

From this worktree, after installing dependencies and starting the authenticated
server, run sequentially:

```powershell
$env:MC_TEST_USERNAME = 'Raven_July'
node tests/live/chat_acknowledgements.js --self --auth=microsoft --host=127.0.0.1 --port=25565 --version=1.21.4 --rounds=5 --label=patched --proxy=http://127.0.0.1:7890 --report=tmp/authenticated-chat/patched.json

npm.cmd pack minecraft-protocol@1.68.0 --ignore-scripts --pack-destination tmp/authenticated-chat --json
# Verify the tarball SHA-512 against package-lock.json before extracting.
New-Item -ItemType Directory -Force tmp/authenticated-chat/unpatched | Out-Null
tar -xzf tmp/authenticated-chat/minecraft-protocol-1.68.0.tgz -C tmp/authenticated-chat/unpatched
node tests/live/chat_acknowledgements.js --self --auth=microsoft --host=127.0.0.1 --port=25565 --version=1.21.4 --rounds=5 --label=unpatched --protocol-root=tmp/authenticated-chat/unpatched/package --proxy=http://127.0.0.1:7890 --report=tmp/authenticated-chat/unpatched.json
```

Omit `--proxy` where direct connectivity works. On first login follow only the
official authorization URL and device code printed by the callback. Never attach
the authentication cache. The output distinguishes `authenticatedChatPassed`
from `coreScenarioCovered` and `coreRegressionPassed`; the latter two were false
in both runs. A `status: passed` result describes the authenticated signed-chat
scenario only.

Local sanitized evidence remains under ignored `tmp/authenticated-chat/`:
`patched.json`, `unpatched.json`, `summary.json`, `server-evidence.json`,
`provenance.json`, and `official-dns.json`. Full packet dumps, tokens, device
codes, private keys and authentication-cache contents are excluded. Share only
these allowlisted reports, not the directory wholesale.

Reviewable copies of the per-round summary, server observations and package
provenance are tracked in [evidence/authenticated-chat](evidence/authenticated-chat/).
Its manifest records SHA-256 hashes of the retained full sanitized reports, which
remain local with the existing allowlisted evidence archive. No authentication
cache, raw packet dump or device-login transcript is part of these copies.

The normal API in pinned 1.68.0 chooses the signed packet whenever profile keys
and a session exist, even for `/help`. Command selection is a separate upstream
issue ([PrismarineJS/node-minecraft-protocol #1525](https://github.com/PrismarineJS/node-minecraft-protocol/pull/1525));
this acknowledgement patch does not change it. A genuinely unsigned-command
real-server fixture remains necessary before claiming that path validated or
claiming an unpatched failing negative control. The existing documented
two-account fixture requires different secure-profile settings; it was not run
here. No real older-protocol server test was performed in this session either.
Installed-dependency regression tests remain separate evidence for unsigned
modern commands, signed modern commands, and legacy protocol behavior.

The [remaining Issue #1541 reproduction procedure](chat-acknowledgements.md#remaining-unsigned-command-reproduction-issue-1541)
now specifies online mode, disabled secure-profile enforcement, the public
`disableChatSigning` option, real independently signed incoming messages,
repeated commands, and sequential pristine comparison. It remains not run with
the owner's single account. Subsequent fixture preparation does not change any
historical result above. The self-echo runner used for those runs is preserved;
the external-player runner now supports the same explicit package selection,
proxy and report output and observes serialized packets without intercepting
client writes. Its new external-player path has only been checked locally for
syntax and lint, not run against an authenticated server in this follow-up.

## Local checks and workspace isolation

- `npm test`: initial run 476/477 passed; the existing
  `minecraft_proxy_version.test.js` fixture timed out pinging its temporary
  loopback server. Its isolated recheck alongside both acknowledgement and
  disconnect test files passed 7/7, without source changes.
- `node --test --test-concurrency=4 "tests/**/*.test.js"`: 477/477 passed on the
  complete rerun. The original timeout is retained in the local test log.
- `node --check` and ESLint passed for both live-runner JavaScript files;
  `git diff --check` passed. This is a targeted lint result, not a new claim
  about repository-wide lint.
- Root development `settings.js`, `andy.json`, `diana.json`, and `lucy.json`
  matched their pre-test SHA-256 snapshots. The vision worktree remained clean at
  `0ad80753a311a16237fdc14792d0fb857913c834`.
- Only the acknowledgement worktree's two live-runner files and two Markdown
  documents changed. The production acknowledgement patch was not broadened.
  Authentication cache and generated artifacts are Git-ignored. No staging,
  commit, push, remote PR comment, or remote branch operation was performed.
- After testing, the owner requested shutdown. The console input channel had
  closed, so a one-use local Java attach helper requested normal JVM exit,
  invoking vanilla's registered save/stop shutdown hook. `world/level.dat` was
  saved at 17:27:41 Asia/Shanghai on 2026-12-10; the test JVM exited and port
  25565 was released. The helper and its generated agent remain local, ignored
  test artifacts and were not installed in the server.
