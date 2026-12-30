# Design

How omp-ask-ng is built. What a user sees and configures is in the [README](../README.md); what ran against it is in [verification](verification.md). Source references of the form `packages/<package>/src/…` point into the oh-my-pi monorepo as published at 19.2.1 (installed under `node_modules/@oh-my-pi/pi-<package>`).

## Why the native ask falls short

The native `ask` takes one HTML `<form>` (`packages/coding-agent/src/tools/ask.ts`) and draws it in every session with a UI: a whole-form dialog where the host has `formDialog`, one prompt per named field elsewhere. What it lacks is not a surface but the content to put on it. Its prompt asks the model for short questions with the context a field needs (`packages/coding-agent/src/prompts/tools/ask.md`), so the reader gets a title, a question and bare option labels: no situation, no cited file lines, no tradeoff per option.

## Division of work

ask-ng owns what the model writes and what the model reads back; the host owns everything the user touches.

| ask-ng | host `ask` |
|---|---|
| the parameter schema and the model-facing description and topics | drawing the form, keys, the Other answer, option notes |
| validation of every question at once | its timeout (`ask.timeout`) and notification (`ask.notify`), off in plan mode |
| the readability check | closing the form when the user sends a message instead, with the answers given so far |
| reading file evidence and demo files from disk | field-by-field prompts where no form dialog exists |
| compiling the batch into one form | the whole transcript card in Tern's omp view, and `/tree` re-answer |
| the result text the model reads, and the transcript card in omp's classic terminal, drawn from `details` | `details: {answers, notes?, timedOut?}` |

```mermaid
flowchart LR
  m[model] --> t["ask (plugin tool)"]
  t --> v{validate}
  v -- invalid --> e[rejection back to model]
  v -- ok --> u{route}
  u -- "failed --afk-solver start, or a bad afk.solverUrl, token or afk.askPolicy" --> z["error result: record a blocker, no form"]
  u -- "human or away without ctx.invokeTool" --> e
  u -- "solver, subagent, away or human" --> b[load evidence and demos]
  b --> r{readability & provenance gate}
  r -- "fails SVO, provenance, fidelity or evidence check" --> e
  r -- "passes, off, no judge or 2 consecutive rejections" --> d{dispatch}
  d -- "--afk-solver, or /afk with afk.solverUrl" --> s["Markdown prompt to the HTTP solver"]
  d -- "/afk with policy subagent" --> sa["Markdown prompt to a read-only subagent"]
  s --> n["free-text reply, marked as not the user's answer"]
  sa --> n
  s -- failure --> z
  sa -- failure --> z
  d -- "no /afk, or /afk with policy defer or proxy" --> p{away policy}
  p -- "defer, first time asked" --> df[postponed, no form]
  p -- "proxy, advisors decide" --> pd[advisor decision, no form]
  p -- "none, defer asked again, or proxy needs the user" --> f[compile form]
  f --> h["ctx.invokeTool({html})"]
  h --> a[host AskToolDetails]
  a --> x[result text rewritten for the model]
```

The entry is the package-root `index.ts`, declared by `omp.extensions` in `package.json`. It registers the tool under the native name `ask`, so the model reads this plugin's description (`src/description.ts`) instead of `prompts/tools/ask.md`, and gives the transcript card the tool's own `renderResult`. A same-named tool that is not the built-in draws the generic card unless it has render hooks; with them Tern's omp view shows the host ask presenter's card, whose body the hooks' nodes replace when they return any (`packages/coding-agent/src/modes/interactive/transcript.tsx#presentCard`, `packages/coding-agent/src/ui/tools/legacy.ts#legacyView`), and omp's classic terminal draws the nodes alone in its custom-tool box, with no head of its own (`packages/coding-agent/src/ui/styles/tools/legacy.ts`). `src/render.ts#renderAskResult` therefore returns nothing in Tern's view (`nativeRendering()`), so the host presenter draws the whole card from `details`, its answer rows included. In the classic terminal it draws the card itself: a head row with a status glyph (a spinner while the result is partial, an error mark for a rejected ask, a warning mark after a timeout), the `Ask` label and the first question with the question count, then each question, its answer or the no-answer line, its option notes and the timeout notice, cut to a few lines unless the card is expanded and left at the head row while the result is partial. Text from the model or the user has control characters removed and tabs expanded; the label, the no-answer line and the timeout notice are translated when the card is drawn. `mergeCallAndResult` makes the call and its result one card in Tern's view, as the host's own ask card is, instead of the call's waiting line over the answers. It declares `approval: "read"` and `concurrency: "exclusive"`, as the native `AskTool` does: the host has one ask slot over the composer, and a second form would take it from the first.

**Why `ctx.invokeTool` and not `ctx.ui.formDialog`.** The host's `ask` closes its form when the user sends a message, through the tool call's steering signal, and tells the user so. The extension context passes no steering signal (`packages/coding-agent/src/extensibility/extensions/runner.ts`), so a plugin calling `formDialog` itself would show a form that ignores the message the host says will skip it. Invoking the host's tool also brings its timeout, notification, plan-mode rule and field-by-field fallback without a second copy. `ctx.invokeTool` exists only where the host built its own `ask`, which it does only for sessions that can prompt the user; without it an ask bound for the user form is rejected before the readability check, so print mode never hangs. The solver and subagent routes below never need it; the `defer` and `proxy` policies can still lead to the form and are rejected the same way where it is missing.

## The compiled form

`src/form.ts#compileForm` turns the batch into one `<form>`, a `<fieldset>` per question in the order a reader needs it: the header as the `<legend>`, Where / What / How, the evidence, the diagram, the risks, the question's demo, the option demos, then the question and its radios, each radio carrying its option's tradeoff. The host takes the paragraph right before a radio group as the field's question (`packages/coding-agent/src/tools/html-form/data.ts#fieldQuestions`) and every block above it as the field's context (`#fieldContexts`), so a field-by-field prompt carries the whole brief too.

- **Nothing is preselected.** The host reports a choice by its label text (`formAnswers`) and its timeout submits the form's current values. A preselected recommendation would come back indistinguishable from the user's choice, so the recommendation is a marker on the option's line and a question still blank when the timeout fires is the model's to decide.
- **An option's tradeoff is on its own row.** Each radio's `<label>` holds the option label in bold with the recommended marker, then on lines of their own the tradeoff, the description, holds-when and cost, so they belong to that option rather than to a list apart from the choices. omp's classic terminal draws the lines under the option's row. Tern's own omp view joins a label's lines into one wrapped run, so each line is one `<em>` of plain text and the plugin's Tern package (`tern/`) sets, in its stylesheet, every part of an option's label text after the option's name as a block under that name. The selector reaches those parts through the host's `data-role` (`omp.ask.options`, `omp.ask.option`, `omp.ask.check`) and their position in the option item, because Tern marks a span's emphasis only with its own `sf-*` classes, which a plugin stylesheet does not select; an inline `<code>` in such a line would split it, so these lines keep backticks as written. When omp loads the extension, `src/tern-setup.ts` finds `tern` on `PATH`, links `tern/` into Tern's plugin directory unless that link is already there (an installed copy of the same id, which `tern plugin link` refuses, is removed first), and reloads the Tern plugin when Tern runs another version; the main session then reports a reload, or a failure that leaves the lines run together. Without `tern` on `PATH` it does nothing, since the ask itself needs no Tern.
- **A long form scrolls over the composer.** omp 19.9.0 and later draw the form in Tern inside the dialog column over the composer (`omp.dock.dialog`), which cuts off what is taller than the pane. The stylesheet limits the form's height there and scrolls its body (`omp.ask.card.body`) above the row with Cancel and Submit. It selects the form only as a child of that column, because older omp draws it in the transcript, which scrolls by itself, and the rule-review card uses the same card roles. Tern 1.0.7 and earlier have no such style for this form; once the Tern in use ships its own ([stencil-hq/tern@b9df8fa](https://github.com/stencil-hq/tern/commit/b9df8fa86ecc924c8b04cae35da8309dde0d452d)), these rules can be deleted.
- **Radio values are the option labels.** The host reports a choice by the whole text of its radio label folded onto one line (`packages/coding-agent/src/tools/html-form/data.ts#formAnswers`), tradeoff lines included. `src/result.ts#labelMap` reads the compiled form back through the host's parser and maps that text to the radio's value, so the model gets its own label back. A label must survive the parser unchanged: one line, single spaces. A label starting with "Other" is refused, because the parser then withholds the host's own free-text answer for that group (`packages/coding-agent/src/tools/html-form/parse.ts`) and a typed answer, reported as `Other: <text>`, would be ambiguous.
- **Evidence is read by ask-ng and explained by the agent.** Every `evidence_files` and `evidence_quotes` entry requires a non-empty `note` explaining what the excerpt shows and how it supports the decision. File evidence is resolved against the session's working directory and read before the readability and provenance gate runs, so both the gate and the reader see the real lines with their numbers rather than code the model typed. Text evidence is a quote ask-ng cannot check on disk, and its head says so.
- **The diagram is text art.** Mermaid is drawn by the host's own renderer (`packages/utils/src/mermaid-ascii.ts#renderMermaidAsciiSafe`) into a `<pre>`, since a form has no diagram element; source the renderer cannot draw is shown as source.
- **Demos are frames or any file.** A frames demo is Markdown the model writes, shown frame by frame in order, each numbered, with Mermaid drawn as text art and other fenced blocks kept as written. A file demo is read when the ask opens (`src/demo.ts`): a file of at most 10 MiB starting with image bytes or `<svg` goes in as an `<img>` with its absolute path, which the host's form loads as a picture (`packages/coding-agent/src/ui/forms/html-form/media.ts`); any other file, such as a video or a recording, goes in as its `file://` URL in plain text with its caption on the same line under its heading, since the form drops links and has no media element; omp's classic terminal shows that line, and Tern plays the file beside the form (below). A file that cannot be read is shown with its path and the reason, and the ask still opens. Option demos sit above the radios because a `<label>` keeps only an image's alt text.
- **Tern plays the file demos.** Tern shows a file in its media viewer (a picture, an SVG, a 3D model, a PDF, a video or audio with its controls, a card for anything else) only for a TSP `media` node, which the host's form never emits: it draws a picture as an `image` node and has no other media node (`packages/coding-agent/src/ui/forms/html-form/html-form.tsx#Block`), so in Tern's own omp view the `file://` line stays text. The Tern package's window half (`tern/window.luau`) watches each omp pane that Tern reports as waiting for input: every half second it reads the form's card (`omp.ask.card`, the last such top-level block of the pane's surface, read on its own so that a long transcript does not use up the read's node budget), takes the `omp.ask.text` lines starting with `file://` from the question the form has open (`omp.ask.open`), each with the heading above it and the caption after ` — `, and opens its host half's `demo` block (`tern/host.luau`) beside the pane, without moving the keyboard from the form, holding one card per demo: the heading, the caption, and a `media` node for its path. The block is not offered in Tern's palette, since it shows only what the window half hands it. The block follows the open question: other demos open it again with them, none close it. It closes when the pane stops waiting for input (submitted, cancelled, timed out, or closed by a message) or ends, and a block the user closed stays closed until the demos change. The line format is this repository's own (`src/form.ts#demoHtml`), read on both sides.

- **Tern-only per-question rule promotion.** When `omp` runs inside a native Tern pane and the `omp-ask-ng` Tern plugin is loaded and ready (`src/tern-setup.ts#isTernRuleEligible`), each question's `<fieldset>` appends one two-option `<select>` (`Answer only` preselected / `Add rule`). Using a preselected `<select>` instead of a lone checkbox avoids the host `HtmlFormModel` auto-checking an unchecked checkbox on `Enter`, keeps timeouts safe, and still gives a one-click pill in the open question. After submission, `src/result.ts#extractRuleSelections` strips the synthetic rule fields from `details` so neither the main agent nor the ask transcript card sees them, returns the answers to the main agent immediately without blocking, and enqueues one independent read-only side-channel agent session (`src/rule-agent.ts`) per flagged question. Each side-channel agent inspects workspace and global rule files, autonomously designs a standalone `rules/<name>.md` (global or project, `alwaysApply`, `rulebook`, or history-validated `ttsr`, never modifying top-level `RULES.md`) via `propose_rule` (`src/rule-spec.ts`), and streams its proposal and multi-turn conversation into a vertical accordion `aboveEditor` widget (`src/rule-review.ts`, `src/rule-review-ui.ts`) modeled on `omp.ask.card` outside and `/omfg` inside until the user saves (invalidating capability caches and live-registering TTSR rules) or dismisses it.

## Result

The host's result keeps its `details` and the image blocks of pasted option notes; `src/result.ts#answeredResult` replaces its first text block with one line per question in input order (`id: label`, `id: "text"`, `id: (no answer)`, `id: (timed out: …)`), then the option notes, and gives the model's option label in place of the shown option text in both the text and `details` (`answers[].answer`, `notes[].option`). `details.timedOut` turns every blank line into "decide it yourself", which is sound only because nothing was preselected. A host error passes through unchanged, and so does a form closed by a message: the host's `ask` throws its own interruption notice carrying the answers given so far (`packages/coding-agent/src/tools/ask.ts`, `abortError`), which never reaches the plugin as a result.

## Unattended asks

Right after validation, `src/afk-route.ts#routeOf` selects the route, refuses invalid solver/policy configurations, checks `ctx.invokeTool` for routes that can open a user form, loads the evidence and demo bundle (`src/afk-prompt.ts#loadAskBundle`), and runs the readability and provenance gate before dispatching. The rows are checked from the top, and the first that matches decides:

| Situation | Route |
|---|---|
| launched with `--afk-solver <url>`, its health check passed and its token can be read at this ask | the external solver, with or without a goal |
| `--afk-solver` given but its health check failed or has not run, or its token cannot be read at this ask | an error result; a failed check has already ended the process |
| no active `/afk` goal | the user form |
| `afk.solverUrl` is not a string | an error result |
| `afk.solverUrl` set | the external solver; an invalid URL, a URL with a user name or password, or a token that cannot be read (an unreadable or empty token file, an `afk.solverToken` that is not a string) is an error result |
| `afk.askPolicy` other than `subagent`, `defer` or `proxy` | an error result |
| `afk.askPolicy` `subagent` (the default) | a read-only subagent |
| `afk.askPolicy` `defer` or `proxy` | the user-form path with that away policy |

- **Natural language out and in.** The solver and subagent routes read evidence and demos from disk the way the form does (`src/afk-prompt.ts#loadAskBundle`, which the form path also uses) and write the whole batch as one Markdown prompt (`renderAskPrompt`): brief, evidence lines with their numbers, quoted text, pictures up to 256 KiB as data URIs, frames demos, and each option's tradeoff, holds-when, cost and recommendation. The reader may run on another machine and sees no file system, so the prompt carries the content itself: any other evidence or demo file is named by its path with a note that its content is not included, and no `file://` link is given. The reply is free text and need not name an option. The result puts it under a line saying it is not the user's answer and grants no permission and telling the agent to record each question the reply declines as a blocker and continue with other reachable work, so that instruction does not depend on the solver or subagent writing it; `details.afk` names the source for the card, and inside an active goal it is recorded with the decision kind `solver` or `subagent` for the end report.
- **No fallback.** A solver or subagent failure is an error result that tells the agent to record a blocker and continue; it never opens a form or switches to another route, because an unattended session has nobody to answer a form.
- **Same readability and provenance gate.** Solver, subagent, defer and proxy routes run the same readability, SVO, provenance, original-wording fidelity and evidence-explanation gate as the user form. A gate rejection returns `ask rejected:` to the calling agent so it rewrites the ask without opening a form or calling the solver or subagent; after two consecutive gate rejections the third attempt proceeds to its route so an unattended session cannot loop indefinitely.
- **`--afk-solver`.** The flag is registered with `pi.registerFlag`, so omp parses it instead of refusing it as unknown. omp's parser drops an extension flag that no value follows, so the plugin also looks for the bare flag in `process.argv` before the first `--` and refuses to start when it is there without a value. `src/afk-forced.ts` checks the flag at the main session's `session_start`, which omp emits before the first turn, reads the token and calls `GET /v1/health`. The outcome belongs to the process image, not the session, and every session reads it at each ask. Module state would not reach every task subagent, since an isolated subagent imports the plugin afresh, so the main thread keeps the outcome on `globalThis`, which every module instance on that thread shares. An exec clears it: `/restart` replaces the image under the same process id and environment, so the new image checks again, and a second main session of the same image (a new session in ACP mode) uses the outcome without a second probe. A subagent in a worker thread has its own `globalThis`, so the main session also puts the outcome, without the token, in the `OMP_ASK_NG_AFK_SOLVER` environment variable with its process id, and only worker threads read it: a worker gets a copy of the environment when it starts, after `session_start`. A record with another process id came from a parent omp and is ignored, and without the flag the main session removes the variable. The token is read again from its sources at each ask. A failed check writes the error to stderr and the UI and exits with status 1 through `postmortem.quit`, the host's own cleanup-then-exit path. `ctx.shutdown()` cannot carry the failure: interactive mode quits with status 0 and print mode treats it as a no-op, so the first turn would still run.
- **HTTP client.** `src/afk-solver.ts` only makes outgoing requests. It reads a `200` JSON answer, parses a `200` event stream itself (comments ignored, `status` events passed to the tool's `onUpdate`), and for a stream that ends without a final event, or a `202` without a usable event stream, polls `GET /v1/asks/:id`. A network failure, a `5xx` or a reply that is not JSON counts as a failed poll, a reply showing the ask still pending resets the count, and the fifth failed poll in a row ends the ask with an error; any other `4xx` ends it at once, also when its body breaks off. A pending ask is polled until it ends or the call is aborted, with no overall time limit, since a solver may take hours to decide. A connection that drops while a `200` JSON or `202` reply is read ends the ask with an error; one that drops during an event stream is recovered by polling, and one that drops during a poll counts as a failed poll. A relative `eventsUrl` is resolved against the base URL with a trailing slash, the way a link is: `events/1` lands under the base path and `/events/1` at the server root. The token goes only to the origin of the base URL, so an absolute `eventsUrl` on another origin is requested without it; a 401 or 403 from that origin falls back to polling the base URL like any other unusable event stream, while a 401 or 403 from the base origin ends the ask as rejected credentials. An abort sends `DELETE /v1/asks/:id` with a two-second limit, then aborts the call; the id is the one a `202` reply named, since the events and polls of that ask use it too, and the `askId` before such a reply.
- **Subagent.** `src/afk-subagent.ts` runs one turn of the `afk:subagent` agent (a project agent of that name replaces the bundled definition, as for the advisor roles) through `src/read-only-agent.ts`, the runner the `proxy` advisors also use: read, grep and glob inside the working directory and one final yield of `{ answer }`, accepted only after at least one of them succeeded; `ask` and every writing tool are blocked. Its message is the AFK intent the advisors get (the objective and the segment's human input, marked as evidence) followed by the Markdown prompt. Its instructions have it refuse any question that needs explicit user authorization, credentials or a host change outside the goal and tell the agent to record a blocker and continue; the reply header above repeats that instruction, so it also holds when the subagent leaves it out.

## The rule in an invoked skill

omp renders `/skill:<name>` from a fixed template (`packages/coding-agent/src/prompts/skills/user-invocation.md`): the `IMPORTANT` header, the skill body, the skill directory and the user's words, sent as a custom message with `customType: "skill-prompt"` and `attribution: "user"`. Nothing lets a plugin change the template. A skill that shows how its questions look in the reply sits closer to generation than the tool description, and on kimi it won.

While `ask` is active, a `context` handler (`index.ts`) passes the history to `src/skill-prompt.ts#withSkillAskRule`, which appends one `[IMPORTANT: …]` paragraph to every user-invoked skill prompt, after the whole message, so it is the last thing the model reads before it answers. Messages are copied with object spread, which keeps the symbol-keyed history index omp uses to pair a copy with its persisted message (`extensibility/extensions/runner.ts#emitContext`). Autoloaded skills are not user-attributed and stay as they are.

The change exists only on the way to the model: the session file, `/tree` and transcripts show omp's message. Registering a `context` handler makes omp clone the history before every model call, and omp marks the changed skill message as per-call context, which Anthropic's explicit cache breakpoints skip (`packages/ai/src/providers/anthropic.ts`); the paragraph is the same on every call, so automatic prefix caching still matches it.

## Schema

The model's parameters are a batch of decisions in `questions[]`, a shape of the plugin's own, extended the way `omp-todo-ng` extends `todo`:

| Per question | Added |
|---|---|
| `id`, `question`, `header?`, `options[{label, description?}]`, `recommended?`; not `multi`, since every question takes one answer | `brief {where, what, how, diagram?, risks?}`, inline `evidence_files[]`, `evidence_quotes[]`, `demo_frames[]` / `demo_file`; per option `tradeoff`, `holds_when?`, `cost?`, `demo_frames[]` / `demo_file` |

The parameter definition follows the plugin rule's required shape: one root object, no union of objects at any depth; evidence and demos are inlined on each question and option (`evidence_files`, `evidence_quotes`, `demo_frames`, `demo_file`), and `src/schema.ts#parseParams` maps them into the internal discriminated unions.

The shapes are chosen for strict mode, where the model has to produce every field: omp makes every optional field nullable and drops a null before validation (`packages/ai/src/utils/schema/normalize.ts`, `packages/ai/src/utils/validation.ts`). Each field a `kind` does not use stays optional, and required-with-kind is checked in `parseParams`, not the schema, because two optional fields under an "exactly one" rule once made strict models send both. Every optional string rejects `""`, so an empty placeholder is dropped the way a null is. Line numbers are integers, not a `"41-58"` string. `tryEnforceStrictSchema` must keep the schema strict (`test/schema.test.ts`); a shape it cannot express falls back to non-strict without notice.

omp's parameter check words a rejection as `<path> must be <the field's description> (was …)`, so each field's description opens with the value it expects and then says what the value is for. A description holds at most one " or "; with more, the check rewrites it as a list of alternatives.

Validation runs before any judge or form, checks every question, and returns every problem at once, named by field; it never degrades into a thinner ask.

## Readability check

For every non-refused `ask` (both the user form and AFK solver, subagent, defer and proxy routes), after validation and loading the evidence bundle, `index.ts#screen` reads `readability.judge` and, when it is on and a judge resolves, runs `src/readability.ts#readabilityGate`.

- **One call per question, with resolved evidence.** Each question is judged alone, with its header, brief, risks, resolved evidence (actual file lines read from disk, quoted text and each entry's `note`), options, tradeoffs, `holds_when` and `cost` as shown to the reader. One state for the whole call made the scores follow the index: a question full of unexplained codes scored 0.91 inside its seven-question call and 0.05 alone.
- **Sentences and evidence, chosen by code.** Code splits the prose into sentences (preserving question marks) and inspects every resolved evidence entry, without running symbol-policing checks that pressure models to strip original identifiers. Each sentence is checked for explicit subject-verb-object structure (`svo`), file-name/path used as subject or object (`path_svo`, only when the sentence mentions a file token), ungrounded factual claims (`ungrounded`, on factual fields `where`/`what`/`risks`), and source contradiction/distortion (`distorted`, on factual fields when text/file evidence is attached). Each unreadable file evidence entry fails deterministically; every other evidence entry is checked for whether its `note` explains what the evidence shows and supports (`explained`), and (for file and quoted-text entries) matches the content without distorting it (`faithful`).
- **Zero tolerance.** One failing sentence or evidence entry rejects its question, and one rejected question rejects the call.
- **Concise rejection text and bounded retry.** The model reads its own failing sentences and evidence entries with concise reasons that keep original wording and symbols verbatim. The gate counts trailing consecutive gate rejections in the session's own branch (`consecutiveAskRejections`) and lets the call through unjudged only after `MAX_CONSECUTIVE_REJECTIONS` (2) consecutive rejections, so the first rewrite is still checked while a strict judge cannot trap the session in a loop. An answered ask or any non-gate error resets the count.
- **Which judge.** OMP's own `resolveJudge` over the calling session's settings, registry, ledger and cost gate, found through `AgentRegistry.global()` for the context's `sessionManager`, since the extension context carries no settings. The `judge` role decides; the session model answers only when OMP itself falls back to it.
- **Failure.** A judge that fails or misses its deadline lets the ask through with a warning; the caller's own abort cancels the ask.

`eval/readability.ts` runs the same chain over `eval/readability-labelled.json` (recorded calls with human labels) and prints how many questions the gate rejects, how many labelled `hard` ones it misses and how many labelled `readable` ones it rejects.

## Host constraints behind the known limitations

- **`/tree` re-answer** reopens a persisted `ask` call through the host's own `AskTool` (`packages/coding-agent/src/tools/ask.ts#recoverAskHtml`), not through this plugin. The persisted arguments are the model's `questions[]`, from which the host builds a plain form of questions and labels with the recommended option preselected; the brief, evidence and tradeoffs are not in it, and the answer comes back in the host's own result text.

## Files

```
index.ts            plugin entry: registers ask, validates, routes it to the solver, the subagent or the user form, runs the readability check, compiles the form,
                    invokes the host ask; adds the rule to invoked skills; links the Tern plugin
src/schema.ts       wire and internal zod shapes, entry map, per-question validation
src/brief.ts        evidence: file windows read up to their last line against the working directory, quoted text as lines
src/demo.ts         demos: a file classed as a picture or a file:// link against the working directory, frames as given
src/form.ts         the batch compiled into one HTML form for the host ask
src/result.ts       the host result with the model's answer text and labels, and rejected results
src/render.ts       the transcript card in omp's classic terminal: head row, questions, answers, option notes, timeout notice; nothing in Tern's view
src/settings.ts     the plugin settings (afk.askPolicy, afk.solverUrl, afk.solverToken, readability.judge) and the solver token sources
src/afk-route.ts    who answers an ask: forced solver, configured solver, subagent, away policy or user form
src/afk-forced.ts   the --afk-solver flag, its health check once per process image, the refusal to start, and the outcome kept for every session of that image
src/afk-solver.ts   the HTTP v1 solver client: health, asks as JSON, event stream or 202, polling, cancel
src/afk-prompt.ts   evidence and demos read for an ask, and the batch written as Markdown that needs no file system
src/afk-subagent.ts the implicit read-only subagent that answers an /afk ask in plain language
src/read-only-agent.ts the read-only subagent runner shared by the subagent and the proxy advisors
src/afk-goal.ts     the /afk command, its goal segment, recorded decisions and the end report
src/afk-proxy.ts    the proxy policy: two advisors over up to three rounds, then the arbiter
src/afk-advisor.ts  the discuss:steady and discuss:divergent advisor roles and their report check
src/afk-arbiter.ts  the tool-free arbiter that rules between disagreeing advisors
src/afk-report.ts   the advisor report schema and its evidence check
src/afk-intent.ts   the AFK intent: objective and the segment's human input
src/afk-workspace.ts the workspace limit on read, grep and glob paths
src/readability.ts  the readability and provenance gate: per-question dialog with resolved evidence, sentences, terms and evidence entries, SVO/provenance/fidelity/evidence questions, rejection text, bounded retry and deadline
src/rule-spec.ts    standalone rule proposal schema, validation (always/rulebook/ttsr, global/project), TTSR history validation, persistence and live TTSR registration
src/rule-agent.ts   independent read-only side-channel agent session runner with propose_rule tool and workspace/global-rules read guard
src/rule-review.ts  vertical accordion state machine managing concurrent side-channel rule sessions, per-item chat drafts, save/dismiss and session teardown
src/rule-review-ui.ts reactive pi-tui aboveEditor widget rendering the vertical accordion card with omfg-style candidate preview and multi-turn chat dialog
src/skill-prompt.ts the rule appended to a user-invoked skill prompt on its way to the model
src/tern-setup.ts   links and reloads the package's Tern plugin when omp loads the extension
src/description.ts  model-facing purpose (<100 chars) and topic index, docTopics and registerToolTopics registration
src/topics/         shipped routing.md body
tern/               Tern plugin: the stylesheet putting each line under an option's name on its own line and scrolling a long form in Tern's omp view;
                    window.luau finding the open question's file demos, host.luau's demo block playing them beside the form
omomp-shared/i18n.ts UI labels: live OMOMP_LANG, live LC_* / LANG; protocol fields stay English (copy of shared src/i18n.ts)
omomp-shared/tern-plugin.ts the tern plugin CLI (find, dir, list, link, reload) and manifest reader (copy of shared src/tern-plugin.ts)
eval/               the readability judge over labelled recorded asks (bun run eval:readability)
test/               validation, evidence windows and quoted text, demos and the compiled form read back through the host's form parser,
                    the result text, the transcript card's node tree in both views, the skill rule, the readability check and its setting,
                    the AFK settings and token sources, the route choice, the --afk-solver start and its outcome in a worker thread, the solver
                    protocol against a local HTTP server, the Markdown prompt, the read-only agent's tool gate, the advisor report check (bun test)
```
