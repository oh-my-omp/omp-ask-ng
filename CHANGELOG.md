# Changelog

## [Unreleased]

## [0.7.2] - 2026-12-31

### Changed

- Updated the shared copy of `host-stub.ts` to oh-my-omp/shared@c96d107.

### Fixed

- Fixed long ask forms being cut off and unable to scroll in Tern with omp 19.9.0 and later: the questions now scroll above Cancel and Submit, which stay in view.

## [0.7.1] - 2026-12-26

### Changed

- Migrated readability judge (`index.ts`), AFK arbiter (`src/afk-arbiter.ts`), AFK read-only advisors/subagent (`src/read-only-agent.ts`), and side-channel rule designer (`src/rule-agent.ts`) to `oh-my-omp/shared`'s unified `model-policy.ts`, `shared-judge.ts`, `shared-llm.ts`, and `shared-agent.ts` primitives, decoupling AFK advisors completely from external `discuss:*` predefined agent definitions and `task.*` agent override/disable settings ([#103](https://github.com/oh-my-omp/omp-ask-ng/issues/103)).

## [0.7.0] - 2026-12-26

### Breaking Changes

- Required a non-empty `note` on every `evidence_files[]` and `evidence_quotes[]` entry explaining what the excerpt shows and how it supports the decision.

### Added

- Added a Tern-only per-question `Rule` selector (`Answer only` by default / `Add rule`) when running inside Tern's native omp view with the `omp-ask-ng` Tern plugin ready. Choosing `Add rule` returns the main agent's answers immediately without blocking it and launches an independent read-only side-channel agent per flagged question to design a standalone rule file (`<agentDir>/rules/<name>.md` or `.omp/rules/<name>.md`, supporting `alwaysApply`, `rulebook` and history-validated `TTSR`), presented in a vertical accordion review card above the composer with multi-turn revision, save (invalidating caches and live-registering TTSR rules) and dismiss controls.

### Changed

- Extended the readability check into a readability and provenance gate running after evidence loading on every non-refused `ask` call (both the user form and AFK `solver`, `subagent`, `defer` and `proxy` routes): it checks each sentence for complete subject-verb-object structure (`svo`, `path_svo`), verifiable grounding and original-wording fidelity (`ungrounded`, `distorted`), and each resolved evidence entry for readability, explanation and fidelity (`unreadable`, `explained`, `faithful`), removing symbol/term policing and raising the consecutive-rejection pass-through cap to 2.
- Updated `help://ask/routing` and the `ask` parameter descriptions to require verbatim original wording and symbols, complete subject-verb-object sentences, verifiable sources for factual claims and required `note` explanations on evidence entries.
- Updated the `omomp-shared` copies (`host-stub.ts`, `internal-url.ts`, `tool-entry.ts`) and host packages to omp 19.8.14.

## [0.6.2] - 2026-12-23

### Changed

- Updated the shared copy of `tool-entry.ts` to oh-my-omp/shared@cdfac9e.
- Changed the ask tool's model-facing description to a short purpose statement followed by a generated topic index
- Changed the help://ask/routing topic to explain form opening and AFK deferral or advisor decisions

## [0.6.1] - 2026-12-11

### Fixed

- Fixed ask answer notes mapping to a non-string note value

## [0.6.0] - 2026-12-10

### Added

- Launch omp with `--afk-solver <url>` to send every ask of that process to an external HTTP solver, print mode and task subagents included. omp checks `GET /v1/health` before the first turn, and again after `/restart`, and exits with status 1 when the URL is missing, invalid or carries a user name or password, the token cannot be read (an unreadable or empty token file, or an `afk.solverToken` that is not a string), the solver is unreachable or answers with a non-2xx status, or its reply is not `{ "ok": true, "protocolVersion": 1 }`. The check's outcome, never the token, is visible to programs the agent runs in `OMP_ASK_NG_AFK_SOLVER`.
- Set `afk.solverUrl` to send the asks of an `/afk` goal to an external HTTP solver. The solver token comes from `OMP_AFK_SOLVER_TOKEN`, the file named by `OMP_AFK_SOLVER_TOKEN_FILE` or `afk.solverToken`, and is sent only to the solver URL's own origin; when an event stream on another origin refuses the request without it, omp polls the solver instead.
- The solver receives each ask as Markdown with the evidence read from disk and small pictures inlined, and may answer with JSON, an event stream with progress, or `202 Accepted` and a later result; an interrupted ask is cancelled on the solver.

### Changed

- `/afk` asks are now answered by a read-only subagent by default (`afk.askPolicy=subagent`). It reads the project before it replies in plain language and refuses questions that need your explicit authorization instead of opening a form. To keep the previous behavior, set `afk.askPolicy` to `defer`; `proxy` remains available too.
- Solver and subagent asks skip the readability check and never fall back to a form; their replies are labeled by source, tell the agent to record each declined question as a blocker and continue, and are listed in the goal's end report.

## [0.5.1] - 2026-12-08

### Changed

- Documented the `CACHE-PREFIX-EXEMPT` skill-prompt context mutation and added `cache-prefix-exempt-e2e.json` coverage mapping.

### Fixed

- Persist mid-run `/afk` goal completion reports once via `sendMessage(..., { deliverAs: "aside" })` instead of appending on every `context` hook, preserving prompt cache prefixes.

## [0.5.0] - 2026-12-08

### Added

- Start an unattended goal with `/afk <objective>`. Defer questions until asked again, or choose `afk.askPolicy=proxy` for a read-only advisor decision that is never reported as your answer.

### Changed

- Updated the shared copy of `tool-entry.ts` to oh-my-omp/shared@f01c91d.
- Treat blank optional `ask` arguments as omitted; keep blank required arguments refused and reject empty array items with their paths. Do not use empty values to provide required options or brief fields.
- The `ask` card in Tern's omp view is now the host's own ask card, answer rows included; the plugin no longer draws its body there
- The `ask` card in omp's classic terminal now starts with a head row (status, `Ask`, the first question and the question count), folds long answers and notes until expanded, and shows the no-answer and timeout lines in the omomp language
- The Tern stylesheet that puts each option line under the option's name now selects only the host's `data-role` attributes, not Tern's internal `sf-*` classes

### Fixed

- Fixed a rejected `ask` showing in Tern's omp view as an empty card with no reason: the card now shows the rejection text
- Fixed the classic-terminal `ask` head counting the characters of `questions` as questions when the model sent them as a string instead of a list
- Fixed the answer rows on the classic-terminal `ask` card showing a blank where the check mark belongs
- Fixed `evidence_files` showing a picture or other non-text file as 40 numbered lines of raw bytes on the ask card: a picture now appears as the image itself under its path, and any other non-text file—including files ending inside a UTF-8 character or containing an invalid UTF-8 sequence—shows its path with `not a text file` and no lines

## [0.4.1] - 2026-11-26

### Fixed

- Fixed the plugin failing to load on omp 19.2, which moved the HTML form helpers, the skill prompt message type and the Mermaid renderer, and removed the ask result renderer the transcript card used; omp then offered its own `ask` instead. The transcript card again draws each question, answer, option note and the timeout notice, under the host's ask head in Tern's omp view, as one card for the call and its result

## [0.4.0] - 2026-11-23

### Breaking Changes

- Renamed the plugin from `omp-ask-more` to `omp-ask-ng`: install with `omp plugin install https://github.com/oh-my-omp/omp-ask-ng#release`, the package name and plugin settings namespace are `omp-ask-ng` (`omp plugin config set omp-ask-ng …`, `settings["omp-ask-ng"]` in `.omp/plugin-overrides.json`), and the Tern plugin id is `omp-ask-ng`; session data written by earlier versions still loads

## [0.3.1] - 2026-11-22

### Changed

- Migrated `ask` tool documentation topic pointers from `xd://ask/*` to `help://ask/*` for omp 19.1.0 compatibility
- Updated the shared copy of `tern-plugin.ts` to oh-my-omp/shared@3d09cd4.

## [0.3.0] - 2026-11-22

### Breaking Changes

- Required `kind` on every `demos[]` entry: `file` with `path`, or `frames` with `frames[{body, caption?}]`

### Added

- Added a Tern plugin, shipped in the package, linked into Tern's plugins directory on load after removing any installed copy left under the same id, and reloaded when its version changes, whose stylesheet puts each option's tradeoff, description, holds-when and cost line on its own line under that option's name in Tern's omp view and whose `demo` block plays an open ask form's file demos beside the form in Tern's media viewer
- Added frame-by-frame and file demos to questions, rendering frames in order with captions and files as images or `file://` links
- Added a localized file-not-found notice for unreadable or missing demo files
- Added restoration of the model's option labels in answers, notes, and returned details

### Changed

- Shown option tradeoff, description, holds-when and cost lines as plain text, so backticks in them appear as written rather than as code
- Shown a file demo's caption on the line with its `file://` URL
- Moved each option's tradeoff, description, holds-when, and cost beneath the choice and placed option demos above the radio group
- Accepted any demo file path instead of only image extensions

### Fixed

- Fixed the plugin failing to load on omp 19.1.0, which removed `xd://` tool devices and the export the readability check used to recognize an `ask` sent through one; omp then offered its own `ask` instead

## [0.2.0] - 2026-11-20

### Breaking Changes

- Changed `ask` parameters to a single object containing a `questions[]` list, removing the `preview` option
- Changed `ask` result details from `results` to the host's `details.answers[]` form-answer array
- Removed the plugin's own full-screen answer page (the alternate-screen page and the Tern sheet); every session answers in omp's own `ask` form
- Removed the `timeout`, `returnTimeout`, `onExpiry`, `notify.terminal` and `notify.command` plugin settings and `OMP_ASK_MORE_NOTIFY_COMMAND` in favor of omp's `ask.timeout` and `ask.notify`
- Removed frames and video demos, leaving GIF, PNG, APNG and WebP image files as the only demo kind
- Removed the Tern companion plugin and its stylesheet

### Added

- Added label validation that rejects `ask` option labels which are not single-spaced one-liners

### Changed

- Compiled the whole question batch into one HTML form for the host's native `ask`, carrying each question's brief, file and quoted evidence, diagram as text, risks, option tradeoffs and image demos
- Rewrote the `ask` tool result text as `User answers:` lines in asked order with an appended `Option notes:` section
- Marked the recommended option instead of preselecting it, so the host's timeout submits nothing the user did not choose and every question left blank reaches the model as `(timed out: …)`
- Rejected option labels that start with `Other`, which the form keeps for the user's own answer
- Ran two `ask` calls from one response one after the other
- Rendered `ask` results and their descriptions through the host's ask card renderer so answers display like the built-in `ask`

### Fixed

- Showed `(no answer)` instead of `Cancelled` on answer cards for questions left blank
- Skipped the session judge for non-local agent sessions
- Let the `ask` after a readability rejection through unjudged when the rejected call came through omp's `xd://ask` device, which omp records as a `write`; before, the retry was judged and rejected again

## [0.1.15] - 2026-11-19

### Changed

- Updated the shared copy of `i18n.ts` to oh-my-omp/shared@33dbe00.

## [0.1.14] - 2026-11-15

### Changed

- Ran `notify.command` through omp's built-in POSIX shell so it behaves the same on every platform instead of spawning `sh -c`
- Required `@oh-my-pi/pi-natives` as a peer dependency in place of `@oh-my-pi/pi-utils`

## [0.1.13] - 2026-11-12

### Changed

- The plugin is published from the `release` branch by a daily release run: installs use `omp plugin install https://github.com/oh-my-omp/omp-ask-more#release`, and each release lists its changes in `CHANGELOG.md`.
