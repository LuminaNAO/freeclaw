# model-badge

Keeps each chat target's avatar showing the badge of the model its session will use
next. Design: [ARCH.md](./ARCH.md) (operator-owned).

**No art is shipped.** Every picture is generated on the host when the extension runs:
a per-target base from built-in parametric motifs (or a configured image generator),
with the model's mark composited on top. Assets are generated when a model or target
appears and pruned when it goes away.

## Layout

```
index.ts                      plugin entry: service, /badge, model_badge tool (+ model_badge_style alias), session_start nudge
openclaw.plugin.json          config schema + uiHints
src/actions.ts                one action dispatcher + authority for /badge and the tool (ARCH §2c.1, §2c.2)
src/commands.ts src/tool.ts   /badge parser and the model_badge agent tool, both thin over actions.ts
src/runtime.ts                wires the core to freeclaw (paths, providers, rasteriser, image backend)
src/core/                     channel-agnostic core (never imports a provider)
  engine.ts                   single writer: lease, desired-state reconcile, debounce, paced queue,
                              rate-limit/captcha/outage pauses, parking, generate/prune lifecycle
  desired.ts                  pure desired state (model → mark, target → base, asset hash)
  motif.ts palette.ts         vector base generator (rings, waves, facets, dots)
  badges.ts color.ts          marks: rules, fallback letters, WCAG contrast guard
  style.ts steering.ts        style rules (style.json), validation, authority, preview/add/remove/reset
  catalog.ts                  model grouping: provider/family resolution and aliases
  adopted.ts                  a group's own artwork, captured once on first sight (ARCH §2c.8)
  marked.ts                   detects our mark in a picture, so marked artwork is never adopted (§2c.9)
  baseart.ts                  BaseArtGenerator: vector, openai-images, command; stored image bases
  cache.ts render.ts          asset cache keyed by generator inputs; rasteriser seam
  provider.ts                 BadgeProvider interface
src/providers/registry.ts     provider registry (config `providers` picks from it)
src/providers/signal/         Signal provider on freeclaw's own Signal client (HTTP + unix socket)
```

## On for new installs only (ARCH §2c.12)

`openclaw onboard` (interactive and `--non-interactive`) writes
`plugins.entries.model-badge: { enabled: true, config: { providers: [...] } }` into a config it is
creating, with `providers` set to the channels onboarding configured that the badge supports
(`signal`; an empty list when none, and the writer stays idle). An existing config is never
changed: re-running onboarding, `doctor` or an upgrade leaves a config without the entry off (the
bundled default). Enable it with `openclaw plugins enable model-badge`.

## Configuration

`plugins.entries.model-badge.config`:

```jsonc
{
  "providers": ["signal"],
  "signal": {
    "accountId": "default", // freeclaw Signal account; the daemon is resolved from it
    "profileSessionKey": null, // optional: the account's own profile avatar follows this session
    "profileBaseImage": null, // optional absolute path to your own profile picture
    "groups": { "mode": "all", "ids": [] }, // all | include | exclude: which groups this agent paints
  },
  "operators": ["<sender id>"],
  "badges": null, // unset = the shipped registry below; a list replaces it entirely
  "targets": {
    "<target id>": { "motif": "waves", "palette": "ocean", "base": "adopt", "publish": "request" },
  }, // base: adopt (default) | generate; publish: request (default) | auto
  "steering": { "allowGroupMembers": true, "rules": [] }, // false: operator-only
  "ask": { "mode": "ask", "expireMs": 604800000 }, // ask | paint | skip (ARCH §2c.14)
  "imageGen": null, // or { "kind": "openai-images", "baseUrl", "model", "apiKey": <SecretRef> }
  // or { "kind": "command", "command": "/abs/path", "args": [] }
  // limits: "maxPerRun": 16, "maxPerDay": 200, "maxAttempts": 10 (defaults, sized for a
  // local generator; lower them for metered backends)
  // "promptWriter": { "enabled": true, "model": null, "timeoutMs": 60000, "memory": true }
  // (inside imageGen; ARCH §2c.11, see "Scenes for new groups")
  // "style": "<style clause>" (inside imageGen; ARCH §2c.13, see "House art style";
  // default the flat vector clause, "" = no style clause)
}
```

### Badge registry (shipped default)

With `badges` unset, a fresh install uses the operators' approved registry, shipped as data
(`src/core/registry-defaults.ts`, mirrored as the schema default in `openclaw.plugin.json`).
Patterns are case-insensitive regular expressions tried in order against the full model id
and the part after the provider key; the first match wins.

| Pattern                    | Mark | Colour                       |
| -------------------------- | ---- | ---------------------------- |
| `claude-fable`             | F    | `#FFD700` gold               |
| `gpt-6.*-sol`              | S    | `#F5E9CF` cream              |
| `gpt-5\.6-sol`             | S    | `#F5E9CF` cream              |
| `(?:kimi\|\bk3\b).*\b1m\b` | KH   | `#2E6BD6` dark blue          |
| `kimi\|\bk3\b`             | KL   | `#5DADE2` light blue         |
| `grok-build`               | GB   | `#7F8C8D`, outline `#F5F5F5` |
| `grok-4\.[67]`             | G    | `#000000`, outline `#F5F5F5` |
| `claude-opus`              | O    | `#9B59D0`                    |
| `claude-sonnet`            | SN   | `#E67E22`                    |
| `claude-haiku`             | H    | `#1ABC9C`                    |
| `deepseek-v4.*pro`         | DS   | `#4A6FA5`                    |
| `deepseek.*flash`          | DF   | `#8FB3D9`                    |
| `qwen.*max`                | QM   | `#8A0303` blood red          |
| `qwen`                     | QL   | `#E74C3C` red                |
| `mimo`                     | M    | `#2ECC71` green              |
| `.*`                       | ?    | `#95A5A6` grey (unknown)     |

To override, set `plugins.entries.model-badge.config.badges` to your own ordered list of
`{ "pattern", "letter", "color", "textDark"?, "outline"? }`. The list replaces the
registry (it is not merged), so copy the rows you want to keep; `[]` means no rules (every
model gets a generated fallback mark). A rule whose letter is `?` is the unknown mark.

State lives in `<gateway state dir>/plugins/model-badge/`: `style.json` (shared) and one
directory per provider with `applied.json`, `status.json`, `writer.lease`, `assets/` and
`adopted/` (groups' own artwork, §2c.8), `bases/` (stored image bases plus `generations.json`, the per-target regenerate counter), `scenes/scenes.json` (per-target written scenes, §2c.11), `pictures/pictures.json` (per-target
picture state and answered purpose, §2c.14). The Signal daemon opens avatars by path, so this directory must be readable by
the daemon's user, and the daemon must be local (loopback HTTP or the unix socket).

## When an avatar is written (publication policy)

The engine always works out each target's desired picture. Whether it writes that picture
to the channel is a separate decision, made in `src/core/publication.ts`:

- **An explicit request always publishes, with no opt-in.** These are `/badge repaint`,
  `/badge regenerate`, `/badge restore`, `/badge picture yes` and the matching tool
  actions, from an operator or a permitted group member (§2c.14 permissions are unchanged).
- **Background events only record.** A model switch, a catalogue or `badges` change, a
  style change and the periodic pass update the desired state and status, but write
  nothing. Status shows the target under `notices.withheld` with
  `why: "awaiting-request"`.
- **Opt-in per target.** `targets.<id>.publish: "auto"` lets background events publish
  for that target. The default is `"request"`.
- **Repair.** A target known to have no picture at all (first seen with no avatar) is
  painted automatically.
- **Never `?` over a picture.** If a target's model resolves to the unknown mark and
  the target already shows a picture, nothing is written. This holds even on an explicit
  request. The current picture stays, and the condition is recorded in
  `notices.withheld` (`why: "unknown-model"`) and `notices.unavailableModels`. The `?`
  mark is only painted on a target with no picture.

**Availability.** Available models are read from the live gateway config:

- `models.providers`
- `agents.defaults.model` (primary and fallbacks)
- the keys of `agents.defaults.models`
- the agent's own `agents.list` model

The session store's pins are added too. The generated `models.json` snapshot is only a
fast path for providers it alone knows. If it disagrees with the config, the config
wins. The disagreement is reported in `notices.availability.snapshotDrift` and
`health.modelsSnapshot`; it never causes a repaint.

**Assets.** At startup (process start or writer-lease takeover), the engine compares the
full required set against the cache:

- required set: every live target × every mark of every available model, plus `?`
- generates assets for newly available models
- prunes assets for models that are gone, after `timing.pruneGraceMs`; an asset a target
  shows is never pruned
- reports what changed in `cache.sweep` (`added`, `removed`)

This is the only full sweep. Every other trigger only builds the one asset each target's
desired state needs, which also repairs a missing asset.

**Pacing.** Requested writes are spaced `timing.queueSpacingMs` apart. Across all targets
there are at most `limits.writeBudget` writes (default 10) per `timing.writeWindowMs`
(default 10 min). A target is written at most once per `timing.targetCooldownMs` (default
2 min). Requests inside a target's cooldown coalesce into one write of its latest
desired state.

## Triggers (ARCH §5.2)

The set is closed. Which ones come from plugin events and which from the watcher:

| Trigger                 | Source                                                                                                                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| startup                 | the plugin service start (`registerService`)                                                                                                                                                              |
| periodic reconcile      | the engine's own timer (`timing.reconcileIntervalMs`)                                                                                                                                                     |
| session model change    | **store watcher** — freeclaw emits no plugin event for `/model`, `sessions.patch` or override resets, so the sessions store is `stat`ed every `timing.watchMs` and the per-session override pair compared |
| models-available change | **store watcher** — no plugin event exists; the agent's `models.json` is watched the same way                                                                                                             |
| target created          | plugin event `session_start` (early nudge) confirmed by the watcher; groups that never get a session are found by the provider listing at startup/periodic                                                |
| group named / renamed   | plugin event `group_memory_created` (group-memory ARCH §8): records the group's name and asks the agent for its scene (§2c.11)                                                                            |
| target removed          | provider listing at startup/periodic, or a `not-found` answer to a write                                                                                                                                  |
| input change            | **watcher** — gateway config (default model, this plugin's config) and `style.json`                                                                                                                       |

## Image first (ARCH §2c.4)

With `imageGen` configured every base is an image from the generator, the profile included
(portrait-safe prompt, unless `signal.profileBaseImage` is set). A failed probe does not pin
the extension to vector: it is retried with backoff on each pass (health `imageGen:
retrying`) and bases upgrade as soon as it answers, without a restart. A target whose image
is not ready (cap reached, queued, failing) keeps the avatar it has; only a target with no
avatar of ours gets a vector base, upgraded when its image exists. Without `imageGen`, vector
art is the base generator (health `imageGen: unconfigured`).

`regenerate` bumps the target's generation counter; the image seed is
`sha256(provider:target:generation)`, so the same style gives a new picture. The old base is
pruned once the new one is applied. A style change keeps the counter (same seed, new prompt).

## A group's own artwork is kept (ARCH §2c.8)

The first time a group target is seen, the avatar it already shows is read once (Signal:
`getAvatar`). If it is not one of ours (every asset we render carries a PNG text stamp), it
is captured — format-guarded, kept whole — as the group's **adopted base**, and the model
mark is composited on top of it once, in the corner mark position (ARCH §2c.9). An adopted
base is drawn **full-frame**: it fills the whole square, with no inset frame, no blurred
background and no darkening (a non-square source is centre-cropped, after the format guard).
Artwork that already carries our mark — our PNG stamp, our mark found at its corner position
in the decoded picture, or a target we have already painted — is never adopted (recorded as
`none: "ours"`); it keeps the base we last applied or gets a generated one, never a mark on a
mark. The adopted layout tag is `full-v1` (was `contain-v1`), so adopted targets repaint once
after an upgrade and then stay put. No image is generated for it. A target is never
painted before this check. Restyling (motif, palette, prompt) keeps an adopted base; only
`regenerate` replaces it, and `restore` puts it back (the bytes stay in `adopted/`). Both
follow the §2c.2 authority. `targets.<id>.base: generate` turns adoption off for a target;
`adopt` is the default. A target with no avatar, or one showing our own mark, gets a
generated base.

## Scenes for new groups (ARCH §2c.11)

When group memory creates a group's folder (or the group is renamed) it fires the
`group_memory_created` plugin hook. The badge keeps the name and asks the agent to write the
group's scene: one short run through the plugin runtime (`runtime.subagent.run`) in its own
throwaway session, deleted afterwards. The writer's only inputs are the group name and the
top few snippets of the agent's own memory search for it (memory files only; no chat
messages, member names or numbers). It returns one concrete scene of at most 40 words.

The writer is asked for a scene for a flat vector illustration (objects and a setting, no
lighting, camera or photo words). What it returns is checked: one line, ≤ 40 words, no quotes,
none of the §2c.10 banned words, none of the photo words (`photo`, `photograph`,
`photorealistic`, `realistic`, `3d`, `render`, `cinematic`, `bokeh`, `lens`; §2c.13), no
id-like digit runs, no proper noun taken from the group name. A rejected, failed or timed
out answer (default 60 s) falls back to the §2c.10 motif scene. The accepted scene is wrapped
in the same full-bleed template. A member's steering `prompt` still overrides it.

Boundary: the writer runs inside the same agent, so it only sees that agent's memory, and it
is skipped (motif scene) unless `imageGen` is a local command or an `openai-images` URL on
loopback or a private address, so names and memory never leave the box in a prompt.

The writer is not called for a group on its own adopted artwork (§2c.8), and the outcome is
cached per target, keyed by (name, generation), in `scenes/scenes.json`: the same inputs
never call it twice. A rename or a `regenerate` makes new inputs. Scenes are never logged;
`/badge status` shows the scene and where it came from.

`imageGen.promptWriter`: `enabled` (default true), `model` (`provider/model`, default the
agent's default model), `timeoutMs` (default 60000), `memory` (default true; false sends the
name only).

## Ask before painting a group we know nothing about (ARCH §2c.14)

A group first seen with **no avatar** is only painted when it is known what it is for:

- **Purpose known → painted, no question.** Group memory knows the purpose (the group's
  `meta.json` description or an edited context file; `resolveGroupPurpose`, group-memory
  ARCH §9). That text is the scene writer's first snippet, ahead of memory search, with the
  same validation and the same private-backend boundary. `targets.<id>.base: generate` also
  paints without a question.
- **Purpose unknown → `picture: pending`.** Nothing is painted (not even vector) and the
  extension sends nothing. Each pass and each group-memory event re-reads the purpose; the
  moment it is known the group is painted.
- **The agent asks, once, in its own reply.** On the agent's next turn in that group's own
  session (`before_prompt_build`, that session only; never a direct chat or another group)
  it is told to ask, in one short line, whether the members want a group picture and what
  the group is for. The extension never posts and never starts a turn.
- **Delivery** is known from the `message_sent` plugin hook only: Signal's reply path fires
  it after each send with the turn's `sessionKey`. The first successful send of that session
  after the ask was given marks the group `asked`; a failed or silent turn leaves it
  `pending` and the line is carried again next turn. An ask sent with the `message` tool does
  not count.
- **The answer.** While `asked`, the agent's turns in that group carry one line: if a member
  answered, call `model_badge` action `picture` (`decision: "yes" | "no"`, `purpose?`) and
  record the purpose in group memory. `yes` → `accepted`, painted with the purpose (one
  sentence, at most 300 characters, kept in `pictures/pictures.json`, never logged) as the
  writer's first snippet. `no` → `declined`: never painted, never asked again. No answer
  within `ask.expireMs` (default 7 days) → `declined (no-answer)`. Once asked, only an answer
  (or a `regenerate`) paints.
- **Who:** a member for their own group, operators anywhere (an operator can declare a new
  group's purpose before it is first seen). A `regenerate` on a pending, asked or declined
  group counts as `yes`.
- `/badge status` shows `Picture: pending | asked | accepted | declined (reason)`.

`ask.mode`: `ask` (default), `paint` (paint from the name alone, no question: the behaviour
before this section), `skip` (unknown-purpose groups are never painted and never asked).
`ask.expireMs`: default 604800000.

Untouched: the profile, groups on their own artwork (§2c.8), groups not selected
(`<provider>.groups`) and targets painted or adopted before this section. In `ask` mode a
group where the agent never gets a turn and that has no group memory stays unpainted.

## House art style (ARCH §2c.13)

Every generated base (group and profile; motif, written scene and steered prompt alike) is
asked for a flat 2D picture, not a photograph. After the scene and the full-bleed clause, both
prompt templates end with the style clause

> Clean modern flat vector illustration, simple bold shapes, smooth gradients, limited calm
> palette, minimal elegant composition, crisp edges, not a photograph, not 3D, no realistic
> textures

followed by the no-marks clause (no text, letters, numbers, people, faces or logos). A member's
steering `prompt` still leads the prompt and the style clause is appended after it, so a
member who asks for another look ("watercolour ocean") gets it first. Adopted artwork (§2c.8)
is never generated, so it is untouched.

`imageGen.style` replaces the clause for an install. It gets the same banned-word check as the
prompts (§2c.10) when the config is read; a value containing one is a config error and the
house clause stays. An empty string adds no style clause at all.

The prompt tag is `scene-v2` (was `scene-v1`), so every generated base is made again once
after the upgrade; written scenes are kept and wrapped in the new template, not rewritten.

## Which groups (operator addendum, §2c target selection)

Every member of a Signal group shares the group avatar, so two agents running model-badge in
the same group overwrite each other. `signal.groups` picks the groups this agent drives:
`{ "mode": "all" }` (default), `{ "mode": "include", "ids": [...] }` or
`{ "mode": "exclude", "ids": [...] }` (group ids as `listGroups` reports them, any case).
A group that is not driven is skipped entirely: its avatar is never read or captured
(§2c.8), no base is generated for it and it is never painted; repaint/regenerate/restore on
it say so. The setting is read live, so excluding a group stops writes to it without a
restart; its stored state is kept in case it is included again.

## Talking to the agent, and commands (ARCH §2c.1, §2c.2)

Everything is reachable by asking the agent. The tool `model_badge` has the actions
`status | style.list | style.preview | style.add | style.remove | style.reset | repaint |
regenerate | restore | audit | inventory | purge | picture`; `model_badge_style` is an alias that also takes the old short
style actions. `/badge` is the same set as a convenience:

`/badge status [all|<target>] | repaint [this|<target>|profile] | regenerate [this|<target>|profile] |
restore [this|<target>] | audit | inventory [export <dir>] | purge confirm | picture yes|no [this|<target>] [purpose] | style list | style preview <json> | style add <json> | style remove <id…> | style reset`

Both go through one dispatcher, and authority is checked there on the authenticated sender
id the gateway passes in, never on tool arguments. Operators (`operators`) may do
everything. Group members (with `steering.allowGroupMembers`, on by default) may act on the
group they are asking from: style rules with that group's `targetId`, repaint, regenerate,
restore, picture, status and audit of that group. Global rules, other groups, the profile, `status all`,
`style reset` and `purge` are operator-only. A refusal says why and who can.

### Inventory (salvage, read-only)

`/badge inventory` (tool: `action: "inventory"`) lists every target with:

- what it is assigned to show now: mark, model and the composite's path under `assets/`
- its base: source (`adopted`, `image`, `file` or `vector`), sha and the base file's path
  under `adopted/` or `bases/`
- its captured own artwork, if any

`/badge inventory export <absolute dir>` (tool: `exportDir`) copies each target's
assigned composite (`<target>.png`) and base (`<target>.base.img|png`) into
`<dir>/<provider>/`, along with an `inventory.json` of the listing.

It never writes anywhere else. It does not touch the engine's state, cache or the
channel, and it refuses to overwrite an existing file or to export into the plugin's own
state directory.

Use it to take a baseline copy of today's badges before changing the badge system.
It is operator-only because it lists every target.

## Rasteriser

`rsvg-convert` (librsvg) if present, else ImageMagick `magick`. With neither, health shows
`renderer-missing` and the writer stays idle.

## Tests

`pnpm test:extensions extensions/model-badge`. The core suite runs against the Signal
provider and a fake second provider. The real-render tests use the host's rasteriser;
on a host without one they are skipped with the explicit reason
`renderer unavailable: neither rsvg-convert nor magick is on PATH`, which CI reports as a
skipped test — install librsvg to run them.
