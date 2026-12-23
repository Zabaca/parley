# Parley

A Claude Code mod plus a relay Worker (README). Only what the code does not show is here. The repository is public:
no private names, addresses or keys, and no em dashes.

## What a mod cannot do (each checked in a live session, 2.1.355 or later)

- `crypto.subtle` has only `digest`. That is why the cipher is vendored (`plugin/vendor/noble-ciphers/VENDORED.md`);
  `test/gcm.test.ts` holds `plugin/hooks/gcm.ts` to WebCrypto's output. Change either only with that test.
- No WebSocket, timers or Node: the helper holds the socket, `$.clock` the timers.
- A slash command's arguments reach the model, even when its output is display-only. Anything secret is typed into
  a pane, whose text does not.
- A `$.ui.log` row draws no line break and only its first 2000 characters. A command's `text` keeps its lines.
- `$.ui.log` lines do not reach the model; a plugin's `$.prompt.submit` does not expand `@file`.
- A person's mod cannot add to the system prompt: the built-in security mod bypasses its `prompt.compose` and
  `prompt.section` hooks. They pass in `claude plugin test`. So what Claude must always have is in the send tool's
  description, at most 2048 characters.
- A tool registered once the session is talking reaches the model with the person's next prompt, not with a plugin's
  (`run.described`, which decides whether a message carries the rules itself).
- `$.tool.list` cuts each description to 300 characters.
- `$` can be passed into an imported function only if it is a `function` declaration, not a `const` arrow.
- A `$.ui.log` row wider than the window wraps with no bar at the start of the next line. Parley cuts the rows of
  another person's text itself, to the width the `AbovePrompt` render is told (`bodyColumns`), so each has the bar.
- The mod API raises no `ui.press`: only a person does, and `claude plugin test`.
- In a hooks module `on` is the registration function's name: a helper that takes `$` cannot be called `on`.
- `claude plugin test`'s `$` cannot raise a person's close of a pane: `closer` (tests/world.ts) closes it as another
  caller.
- A pane that cannot be docked gets about a third of the screen unless `$.ui.open` asks for `rows`.
- A Button on a `$.ui.place` row can be clicked and not reached by keyboard: only a pane and `AbovePrompt` have a
  focus ring. So a card is text, and what can be done about it is in the panel and on the strip.
- A focus ring does not always stay on its element, also after the person moved it (seen in 2.1.356). In a panel a
  button drawn ahead of it moves it to the one before, and on a button, typed characters go to the prompt. Above the
  prompt an arriving button leaves it, but where the button under it goes, the one that takes its place gets it, the
  next reply's Send among them. So the panel's chat is drawn `column-reverse`, the box first; the band lists the strip
  first, for the ring to start on; and `ring.ts` puts the ring back by key. `claude plugin test` raises no move of a
  person's: that one is heard, and the hold above the prompt, are tried in a session.
- Claude Code keeps every `$.ui.log` row and every command's answer in the session's transcript, a file in plain
  text (checked in 2.1.356): none may hold a message's text or an invite code. What a pane draws, and what is typed
  into one, is not kept there.
- `$.fs.write` is not one step for a reader, who can find part of a file: a channel file that cannot be read is not a
  channel gone (`listChannels`). `$.fs.rename` takes no version, so writing beside and renaming would lose what
  `ifVersion` keeps between sessions.
- A plugin's hooks are not run for what its own calls make: Parley's `UserMessage` hook never draws the rows of
  Parley's own prompts (another plugin's hook does). So the frame's first line says who and where.
- An `Input` redrawn with the text so far as its `value` drops characters typed while the drawing was made. The
  panel's box draws one value from when it is made, and a new key where it has to hold another (`run.seeds`).
- A pane scrolled to `end` follows as it grows until the person scrolls, and does not take it up when they come back
  to the end: the `ui.scroll` hook asks again.
- `claude plugin test` carries out no plugin's `$.ui.scroll`: following is tried in a session.
- A Box with `borderStyle: 'quote'` costs a blank row above and below. The chat sets others' words in a column of
  their own instead, so that no wrapped line of theirs can start where Parley's lines start.
- The window's focus is told only to a `Client` surface module (`focus.ts`), and only by a terminal that reports it.
- `$.process.run` takes an argv with no shell, and at its `timeoutMs` kills the child and rejects: an opener that may
  stay as long as the browser is raced, not waited for (`calls.ts`).
- `$.ui.copy` runs `pbcopy` from the PATH on macOS: a test session overwrites the clipboard unless a stand-in is first
  on it, as one for `open` keeps a browser from opening.

## Working on it

- `plugin/.claude-plugin/types/` is written by Claude Code when it loads the plugin from a folder; the typecheck
  needs it.
- A session started with `--plugin-dir` reloads the plugin when a file changes.
- Two identities on one computer: a `PARLEY_HOME` and a project folder each, `PARLEY_RELAY` at `bun run dev`.
- `claude plugin test` refuses a folder Claude Code has not been trusted in, so `test:mod` runs it from a new
  temporary folder.
- `claude plugin test` fills in the plugin's folder as `$.process.open`'s `cwd` when none is given; a real session
  starts the child in the project's folder. Check where a child runs in a real session.
- Run `wrangler` under Node; under Bun its local server does not work.
- A test of a safety rule (pause, repeats, runaway guard, command origin, what only the creator may do) is checked by
  removing the rule and seeing it fail.
- Paused means nothing reaches Claude: `pump` (live.ts) is the one way in, and it reads the channel's file before
  each submit. The invite code is shown in the panel and copied to the clipboard, nowhere else.
- A call's link is held to the invite code's rule: it goes to the browser, the clipboard or the panel.
- A call is announced beside the messages (a `calls` frame, a `calls` field of a poll), never as one: a released
  plugin that opens a sealed message without `text` writes a false "could not be decrypted" row, and one with `text`
  gives it to Claude. Check what released versions do with anything new on the wire.
- `claude plugin test`'s clock does not advance while a press is awaited: where the press waits on the clock, start
  it, advance, then await it.
- Joining a channel is the person's consent to its members' messages reaching Claude. A change that lets a session
  into a channel some other way, or keeps one in after the meaning changes (the channel file's `v`), is a change to
  what the person agreed to.

## Deploy

`bunx @zabaca/zbc apply production`, never `wrangler deploy` by hand. `zbc destroy` would delete every channel and
undelivered message, and so would changing `PARLEY_ID_KEY`, which every channel id is checked against. Durable Object
classes are added under a new migration tag in `wrangler.jsonc` and an applied tag is never edited; Cloudflare cannot
roll the Worker back past one, so a way back keeps the class and its tag. The repository
holds no Cloudflare token, not even encrypted: give the apply one in `CLOUDFLARE_API_TOKEN` at run time, and never
print it or write it to a file. The cloudflare module reads it from there (`deployToken`, our change to zbc's module:
keep it through `zbc update`). The create key is `PARLEY_CREATE_KEY` in the production secrets; read it with
`sops -d --extract '["PARLEY_CREATE_KEY"]' packages/infra/environments/production/secrets.yaml`.
