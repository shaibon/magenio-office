import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import {
  autoModeFlagForProvider,
  defaultCommandForProvider,
  inferAgentProvider,
  providerPreset,
  type AgentProvider
} from '../shared/agentProvider';
import { defaultMcpDefaults } from '../shared/mcpCatalog';
import {
  type JiraProjectBinding,
  type JiraPollSettings,
  DEFAULT_JIRA_POLL_SETTINGS,
  parseJiraMapJson,
  parseSlackChannelsJson,
  importSlackChannels
} from '../shared/jiraProjects';
import type { ProviderQuotaConfig } from '../shared/providerQuota';
import { MAX_AGENT_TOKEN_CAP } from '../shared/tokenCaps';
import { expandTilde, normalizeHiveHome } from './fs';
import type { IntegrationRecord } from '../shared/integrations';
import {
  DEFAULT_CONTEXT_TRIGGER,
  DEFAULT_ORG_TRIGGER,
  DEFAULT_TRIGGER_MODE,
  DEFAULT_WEBHOOK_SCHEMA,
  type ContextTriggerConfig,
  type OrgTriggerConfig,
  type WebhookTrigger
} from '../shared/triggers';

import type { ApprovedScript } from './scriptAutomation';

/** A recurring auto-dispatched mission fired on an interval by the scheduler. */
export interface ScheduledMission {
  id: string;
  label: string;
  intervalMs: number;
  /** Day-of-week + time-of-day schedule. When present and valid this REPLACES
   *  `intervalMs` — an interval cannot say "weekday mornings", because it drifts
   *  against the clock and a 24h one started at 15:00 fires at 15:00 forever.
   *  `intervalMs` is deliberately left on the record so switching back restores
   *  the cadence the user had. See shared/weeklySchedule.ts. */
  weekly?: { days: number[]; minute: number };
  /** Optional active window on an INTERVAL mission: `intervalMs` applies inside
   *  it (days + fromMinute..toMinute, local time), `outsideIntervalMs` outside
   *  (absent = paused outside). Ignored when `weekly` is valid, and when absent
   *  the mission behaves exactly as before. See shared/weeklySchedule.ts. */
  activeWindow?: { days: number[]; fromMinute: number; toMinute: number; outsideIntervalMs?: number; outsideMinutes?: number[] };
  to: string;
  body: string;
  enabled: boolean;
  /** When true, the scheduler asks the renderer to compact live terminals when
   *  this mission fires — but only agents whose context has filled past the bar
   *  in `contextTrigger.compact` (60% by default, 40% on ~1M-token windows), so
   *  small/idle sessions are left alone instead of compacting on every tick.
   *
   *  This gate used to be described here but was never actually implemented: every
   *  live agent was compacted on every tick. It is real now, and the bars live in
   *  `ContextTriggerConfig` where the operator can edit them, so do not restate
   *  the numbers anywhere else — they will drift. */
  autoCompact?: boolean;
  lastFiredAt?: number;
  /** Mission flavor. Absent ⇒ 'dispatch' (the classic interval-dispatch mission,
   *  e.g. the ops standup). 'heartbeat' (Lane A #1) is a context-aware beat: it
   *  observes live floor state, re-engages a quiet god, and ticks the circuit
   *  breaker — armed with an adaptive cadence, not a fixed setInterval. */
  kind?: 'dispatch' | 'heartbeat' | 'compact' | 'script';
  /** `script` only: id of an entry in `approvedScripts`. The mission runs that program in the main
   *  process (no agent, no tokens) and messages `to` only if it exits 10 or fails. See scriptAutomation.ts. */
  scriptId?: string;
  /** `script` only: kill the run after this long (default 60s, max 10 min). */
  scriptTimeoutMs?: number;
  /** `script` only: HMAC of the whole record but label and lastFiredAt, written only by the Settings IPC `scripts:saveMission`. A mission whose signature does not verify does not run. A script mission has no recipient (`to` is ''); see `scriptAlert`. */
  sig?: string;
  /** Heartbeat only: a floor is "quiet" when no tracked signal (log.jsonl mtime,
   *  inbox/outbox mtimes, any PTY output) has moved in this many ms. Default
   *  ~5 min. NOT derived from registry.status (which never transitions in main). */
  quietThresholdMs?: number;
  /** Agent id that created this schedule through the broker's `/automations`.
   *  Absent on operator-made and built-in ones. Drives ownership checks. */
  createdBy?: string;
}

/** The built-in hourly ops standup: god reviews who's doing what + whether tasks
 *  are on track and agents are running, and every terminal's context is compacted.
 *  Shipped enabled by default; users can toggle it off in the Command Center. */
export const OPS_STANDUP_MISSION: ScheduledMission = {
  id: 'ops-standup',
  label: 'Hourly ops standup',
  intervalMs: 3_600_000,
  to: 'god',
  body:
    'Hourly ops standup. Review every agent: who is doing what, and confirm each ' +
    'is still running (not stalled or idle-stale). Check the task board — are ' +
    'in-flight tasks on track, and is anything blocked or unowned? Flag stale ' +
    'agents and at-risk tasks, and keep the board accurate. (As part of this ' +
    "standup each working agent is asked to summarise its current task and the " +
    'next step, then compact and resume from the same point — so terminal ' +
    'contexts stay bounded without losing work. The compaction is queued and ' +
    'runs when an agent is idle, so it never interrupts work mid-step.)',
  enabled: true
  // NO autoCompact. Compaction belongs to contextTrigger.compact and nothing else.
  // This flag used to live here as well, which meant a default install asked for
  // compaction on TWO cadences — hourly from this standup and 2-hourly from the
  // trigger — the exact "two controls that disagree" the maint-1 retirement below
  // was written to end. The standup's own prose still describes compaction, and
  // that stays true: the trigger does it, just not on this mission's clock.
};

/** The built-in heartbeat (Lane A #1). A context-aware beat that, each tick,
 *  observes live floor state and — only when the floor has gone quiet — drops a
 *  digest into god's inbox and (if god's PTY is genuinely idle) nudges it to
 *  re-engage anyone stalled. The same beat ticks the circuit breaker.
 *
 *  Shipped DISABLED by default (opt-in): unlike the standup, which only sends a
 *  hive message, the heartbeat types into god's PTY, so the user turns it on
 *  explicitly in the Command Center once they want active re-engagement.
 *  `intervalMs` is the normal-cadence base; the scheduler derives a tighter beat
 *  when an agent looks stuck and a slower one right after a re-engage. */
export const HEARTBEAT_MISSION: ScheduledMission = {
  id: 'heartbeat',
  label: 'Floor heartbeat',
  intervalMs: 120_000,
  to: 'god',
  body:
    'Floor heartbeat: the team has gone quiet. Review the digest in your inbox, ' +
    're-engage anyone stalled or blocked, and keep the board accurate — or rest ' +
    'if the work is genuinely done.',
  enabled: false,
  kind: 'heartbeat',
  quietThresholdMs: 300_000
};

/** The Jira claim poll: fetches active project bindings from the loopback
 *  broker (GET /jira-bindings — see integrationBroker.ts) and, for each, claims
 *  any issue assigned to the user in "To Do" (transition + kanban card + branch
 *  + delegate the Jira comment to Pam). Data (which projects/repos/agents) lives
 *  in jiraProjects config, NOT here — adding a project never touches this body.
 *
 *  Shipped DISABLED (opt-in, like the heartbeat): it makes Jira state
 *  transitions and creates kanban cards, not just a message. */
export const JIRA_POLL_MISSION: ScheduledMission = {
  id: 'jira-poll',
  label: 'Jira claim poll',
  intervalMs: DEFAULT_JIRA_POLL_SETTINGS.pollIntervalMs,
  to: 'god',
  body:
    'Jira claim poll. Fetch the active project bindings from the loopback broker ' +
    '(GET /jira-bindings via MD_BROKER_URL, with your MD_BROKER_TOKEN capability ' +
    'header) — it returns { bindings: [{key, repo, baseBranch, agents}], poll }, ' +
    'where poll.assigneeAllowlist is [{accountId, label}, ...] (may be empty). ' +
    'For each enabled binding, look up Jira issues in status "To Do" for that ' +
    'project key, assigned to the current user OR to anyone in ' +
    'poll.assigneeAllowlist: build the JQL assignee clause as ' +
    '`assignee = currentUser()` when the allow-list is empty, or ' +
    '`assignee in (currentUser(), <accountId1>, <accountId2>, ...)` when it is ' +
    'not — always by accountId, never by displayName (not reliable in JQL). ' +
    'For every issue found: (1) claim it ' +
    '— transition it automatically on Jira (no comment on the transition itself); ' +
    '(2) create a card in tasks.json with project=<key>, repo=<binding.repo>, ' +
    'status="doing", and assign it to one of binding.agents (or any capable agent ' +
    'if the list is empty); (3) branch convention is feature/<KEY>-<num>-<slug> ' +
    'cut from binding.baseBranch (sprints use stage/sprint-<NN>); (4) only Pam ' +
    'posts Jira comments — a fixed template, capped ~600 characters, only at the ' +
    'steps that matter (claimed, ready for QA, closed). Never paste logs, diffs, ' +
    'or agent reports into a Jira comment — technical detail stays on the hive card.',
  enabled: false
};

/** Trello → Jira intake. Reads the cards of each binding's intake lists from
 *  Trello (through the `trello` MCP server, which only god receives) and creates
 *  the matching Jira issue for the ones that do not have one yet. NEVER writes
 *  to Trello: the link lives on the Jira side, as a label plus a remote link.
 *  Shipped DISABLED — it creates issues on a real tracker. */
export const TRELLO_INTAKE_MISSION: ScheduledMission = {
  id: 'trello-intake',
  label: 'Trello intake → Jira',
  intervalMs: 900_000,
  to: 'god',
  body:
    'Trello intake. Fetch the active project bindings from the loopback broker ' +
    '(GET /jira-bindings via MD_BROKER_URL, with your MD_BROKER_TOKEN capability ' +
    'header). Work ONLY on bindings whose `trello` field is present with ' +
    'trello.enabled === true; ignore every other binding. For each such binding: ' +
    '(1) using the trello MCP server, read the cards of every list named in ' +
    'trello.intakeLists on the board trello.boardShortLink — match list names ' +
    'EXACTLY; a name that is not on the board is reported as an error naming that ' +
    'list, and you carry on with the others. ' +
    '(2) For every card read, form the label trello-<shortLink> from the CARD\'s ' +
    'shortLink (never its long id, never its title). ' +
    '(3) Run ONE JQL for the binding: project = <binding.key> AND labels in ' +
    '("trello-…", …) listing every label from step 2. This tells you which cards ' +
    'already have an issue. ' +
    '(4) IF THAT QUERY FAILS OR ITS RESULT IS AMBIGUOUS, ABORT THIS BINDING AND ' +
    'CREATE NOTHING. A failed query is not "no duplicates" — treating it as one ' +
    'recreates the whole backlog. This rule outranks everything else here. ' +
    '(5) For each card whose label is absent from the result, create an issue in ' +
    'project <binding.key> with: summary = the card title; description = the card ' +
    'description, its checklist items, and the card URL; the label ' +
    'trello-<shortLink>; and a remote issue link to the card URL whose globalId is ' +
    'that same label. ' +
    '(6) Create the issue UNASSIGNED and do not transition it. jira-poll only ' +
    'claims assigned issues, so a human assigning it in Jira is the deliberate ' +
    'gate between a client board and the fleet. Do not assign it yourself. ' +
    '(7) Create at most 10 new issues per binding per cycle. If more cards ' +
    'qualify, create the first 10 and report the remainder — a mis-pointed list ' +
    'must not turn into 200 issues. ' +
    '(8) Transcribe, do not interpret: the client\'s words reach Jira as written. ' +
    'The issue is the starting point a human refines, not your rewrite of it. ' +
    '(9) NEVER WRITE TO TRELLO — no comments, no card moves, no labels, no ' +
    'archiving. The trello MCP server exposes write tools; you do not use them. ' +
    'Report per binding: cards read, already tracked, created (with their keys), ' +
    'and any list you could not find.',
  enabled: false
};

/** The dedicated auto-compact MAINTENANCE schedule (maint-1). DECOUPLED from the
 *  ops standup so editing/replacing a standup can never silently disable
 *  compaction again (the bug this fixes). It fires ONLY the auto-compact signal —
 *  `kind:'compact'` makes syncMissions skip the hive.send dispatch (empty to/body).
 *  Shipped DISABLED (v0.3.4 founder decision): scheduled compaction is opt-in.
 *  Turn it on in Settings → General or the Schedules tab; the Schedules warning
 *  panel explains the risk of leaving it off for long-running agents. It is the
 *  SINGLE source of truth for compaction, and it's persistent: deleting it makes
 *  it reappear DISABLED.
 *  Existing installs keep whatever enabled state the user already has
 *  (compactMaintenanceSeeded guards re-seeding). */
export const COMPACT_MAINTENANCE_MISSION: ScheduledMission = {
  id: 'compact-maintenance',
  label: 'Auto-compact (maintenance)',
  // 2h, matching DEFAULT_CONTEXT_TRIGGER.compact.everyMs. The two cadences must
  // agree: this mission is the schedule half of the same behaviour the context
  // trigger now owns, and a 1h seed here would keep interrupting agents on the
  // old rhythm no matter what the trigger says.
  intervalMs: 7_200_000,
  to: '',
  body: '',
  enabled: false,
  autoCompact: true,
  kind: 'compact'
};

/** The 1h cadence `compact-maintenance` was seeded with before Triggers doubled
 *  it. `migrateTriggersV1` bumps only missions still sitting on this EXACT value,
 *  so an interval the user tuned by hand is left exactly where they put it. */
const LEGACY_COMPACT_MAINTENANCE_INTERVAL_MS = 3_600_000;

/** Circuit-breaker thresholds (Lane A #6.6b). The breaker runs inside the
 *  heartbeat beat, so it only ticks when the heartbeat is enabled. Trip
 *  conditions are behavioral by default; `costCapUsd` is the only $-based one and
 *  is unset by default (a hardcoded dollar default would be arbitrary). Defaults
 *  are deliberately conservative and steer-first — `hardStop` is OFF unless the
 *  user opts in, so the breaker never auto-kills a healthy long-runner. */
export interface CircuitBreakerConfig {
  /** Master switch for breaker evaluation within the beat. Default true. */
  enabled?: boolean;
  /** Allow the top of the ladder (kill PTY + archive). Default false = the
   *  breaker may steer/constrain but never hard-stops until the user opts in. */
  hardStop?: boolean;
  /** Consecutive identical tool calls (same name+input) before tripping. */
  repeatedToolLimit?: number;
  /** Consecutive api_error / retry events before tripping. */
  errorStormLimit?: number;
  /** Output-token velocity (tokens/min, diffed across beats) before tripping. */
  tokenVelocityPerMin?: number;
}

/** Enterprise Knowledge Graph (multimodal context store + agent access tool).
 *  The user ingests their own documents/images/PDFs; agents query them on demand
 *  via the `kg` CLI. Opt-in like the heartbeat/Slack features — `enabled` gates
 *  everything (no env injected, no prompt line, no store touched when off). See
 *  docs/design/knowledge-graph.md. */
export interface KnowledgeGraphConfig {
  /** Master switch. Default false = zero behaviour change (the feature is dark). */
  enabled?: boolean;
  /** Override the store location. Unset = <userData>/knowledge. */
  rootPath?: string;
  vaultSync?: VaultSyncConfig;
}

/** One Obsidian project folder mapped to a munder-difflin repo. Matched to an
 *  agent by git `origin`, never by filesystem path (a worktree's path differs
 *  from its parent repo; its origin does not). */
export interface VaultProjectMapping {
  /** Stable id — becomes the `<userData>/knowledge/projects/<slug>/` folder
   *  name. Free-form but should be filesystem-safe; not required to match
   *  either the repo folder name or the vault folder name (both differ in
   *  practice). */
  slug: string;
  /** `git remote get-url origin` output for the target repo, verbatim. */
  repoOrigin: string;
  /** Path to this project's notes, relative to `vaultSync.vaultPath` — e.g.
   *  "01-Projects/BurdaStyle". */
  vaultFolder: string;
  /** Agent ids allowed to WRITE to this project's vault folder (the project's
   *  Angela). Everyone else mapped to the project stays read-only. */
  writerAgentIds?: string[];
}

/** Daily sync from an Obsidian vault into per-project Knowledge Graph stores.
 *  Additive to the existing global `knowledgeGraph.rootPath` store — never
 *  touches it. Opt-in: `enabled` false is a full no-op (no scan, no timer). */
export interface VaultSyncConfig {
  enabled?: boolean;
  /** Absolute path to the vault root, e.g. "~/Documents/Obsidian/SecondBrain". */
  vaultPath?: string;
  projects?: VaultProjectMapping[];
  /** Epoch ms of the last completed run (partial or full). Used to decide
   *  whether a day has elapsed since app start. */
  lastSyncAt?: number;
}

export interface HarnessConfig {
  /** Has the user completed the first-run onboarding? */
  onboardingComplete: boolean;
  /** Self-identified audience picked on the first onboarding screen. Drives the
   *  copy register everywhere onboarding explains itself: 'technical' shows CLI /
   *  flag lingo, 'non-technical' explains each concept in plain language. Unset =
   *  not yet chosen (treated as technical for any incidental copy). */
  audience?: 'technical' | 'non-technical';
  /** Folder where the harness keeps its own state (agent metadata, logs). */
  harnessHome: string | null;
  /** Recently-opened hive home folders (most-recent first), surfaced by the
   *  launch-time hive picker. Maintained by writeConfig whenever harnessHome is
   *  set (onboarding finish, changeHome). Capped to a handful. */
  recentHives?: string[];
  /** Folders the user registered during onboarding (used as quick-picks). */
  registeredRepos: string[];
  /** Jira project → repo → base branch → agents bindings. Replaces the
   *  hand-written hive/jira-map.json. Empty by default; see JiraProjectBinding
   *  in shared/jiraProjects.ts. */
  jiraProjects: JiraProjectBinding[];
  /** Global settings for the Jira claim poll (interval + claim filter). */
  jiraPoll: JiraPollSettings;
  /** When true, new agents are spawned with --permission-mode bypassPermissions. */
  autoMode: boolean;
  /** May the orchestrator ("Michael") spin up agents on its own?
   *
   *  Default FALSE. Spawning an agent is a SPEND decision, so it should not
   *  happen unprompted. The ability itself shipped in v0.4.4 with no gate at all,
   *  so this closes an existing default-on behaviour rather than gating a new
   *  feature: an operator who wants it must now say so.
   *
   *  Off does not FAIL a queued spawn request, it declines to consume one. The
   *  request sits in HIVE_ROOT/spawn-requests until the toggle is turned on. */
  orchestratorMaySpawn: boolean;
  /** The command we run when spawning a new agent. */
  defaultCommand: string;
  /** Default model for newly spawned agents (e.g. 'claude-sonnet-4-6[1m]'); unset = CLI default. */
  defaultModel?: string;
  /** Which provider powers the GOD orchestrator ("Michael"). The persona is
   *  constant; only its engine is selectable. Default 'claude'. Eligible providers
   *  are those that can receive inbox (claude/codex/antigravity/qwen). */
  godProvider?: AgentProvider;
  /** The model GOD runs on. Unset falls back to the provider preset's
   *  `recommendedOrchestratorModel`, then MODEL_GOD. Default 'claude-opus-5-5[1m]'. */
  godModel?: string;
  /** Per-server consent state for the default MCP bundle, keyed by catalog id.
   *  Seeded from MCP_CATALOG (safe-readonly ON, write/secret OFF); the user flips
   *  these in Settings. A server is wired into an agent only when enabled here.
   *  `agents` narrows a server to specific agent ids (absent/empty = every agent,
   *  today's behaviour). `roles` narrows by role text instead (see
   *  `isPmRole`) — either match is enough. `command`/`args` supply the launch
   *  command for catalog entries flagged `userConfigured` — and are IGNORED for
   *  every other entry. */
  mcpDefaults?: {
    [id: string]: { enabled: boolean; agents?: string[]; roles?: string[]; command?: string; args?: string[]; url?: string; projects?: Record<string, { url?: string; agents?: string[] }> };
  };
  /** Editor for ⇧-clicked file links. Absent = the system's default text editor. */
  externalEditor?: 'system' | 'vscode' | 'phpstorm';
  /** Codex agent shell permissions (network / extra writable dirs / full access). Opt-in; absent = sandbox as before. See shared/codexSandbox.ts. */
  codexSandbox?: { networkAccess?: boolean; extraWritableDirs?: string[]; dangerFullAccess?: boolean };
  /** Enable semantic memory (MemPalace CLI). No-op if mempalace isn't installed. */
  semanticMemory: boolean;
  /** Embedding model for the palace: lightweight 'minilm' or multilingual 'embeddinggemma'. */
  embeddingModel: 'minilm' | 'embeddinggemma';
  /** Recurring auto-dispatch missions handled by the scheduler. */
  missions?: ScheduledMission[];
  /** Scripts the human approved in Settings, pinned by sha256. Agents cannot write the app config. */
  approvedScripts?: ApprovedScript[];
  /** The single recipient of every script automation outcome, signed with the approval key. Absent or invalid = god. */
  scriptAlert?: { agent: string; sig: string };
  /** One-time guard: has the built-in hourly ops standup been seeded into an
   *  existing install's missions? Prevents re-adding it after a user deletes it. */
  opsStandupSeeded?: boolean;
  /** One-time guard for the built-in heartbeat mission (mirrors opsStandupSeeded
   *  so a user who deletes the heartbeat doesn't get it re-added every boot). */
  heartbeatSeeded?: boolean;
  /** One-time guard: has hive/jira-map.json been imported into jiraProjects?
   *  Prevents re-importing after the user deletes bindings on purpose. */
  jiraProjectsImported?: boolean;
  /** Command Center plan-quota chips (enable per provider, thresholds, refresh). */
  providerQuota?: Partial<ProviderQuotaConfig>;
  /** One-time guard: has hive/slack-channels.json been folded into the bindings' slackChannels? */
  slackChannelsImported?: boolean;
  /** Mirrors opsStandupSeeded/heartbeatSeeded for JIRA_POLL_MISSION. */
  jiraPollSeeded?: boolean;
  /** Mirrors jiraPollSeeded for TRELLO_INTAKE_MISSION. */
  trelloIntakeSeeded?: boolean;
  /** maint-1 guard for the dedicated auto-compact maintenance mission. UNLIKE the
   *  two above, this does NOT suppress re-add forever: once seeded (flag set), a
   *  later delete makes the mission reappear DISABLED on next boot (compaction is
   *  required, so it's never silently lost — only user-disabled). */
  compactMaintenanceSeeded?: boolean;
  /** DEPRECATED (v0.3.4): config-file only, no UI anywhere. Hard dollar ceiling
   *  across all active agents. Still enforced if present so legacy configs keep
   *  their guard, but the token cap (costCapTokens) is the real budget —
   *  scheduled for removal next release. */
  costCapUsd?: number;
  /** Hard TOKEN ceiling (total tokens across all active agents) before the
   *  breaker trips. The user-facing budget — set in Settings. Opt-in like the
   *  $-cap; total = input + output + cacheRead + cacheCreation, summed across the
   *  floor (the biggest token spender is blamed). */
  costCapTokens?: number;
  /** Per-agent token ceiling, keyed by agent id. When an agent's own WORK tokens
   *  (input + output + cacheCreation — cacheRead excluded, see breaker.ts #189)
   *  exceed its cap the breaker trips that agent alone (independent of the floor
   *  budget, which sums all kinds). Set from each agent's card in the Command
   *  Center. */
  agentTokenCaps?: Record<string, number>;
  /** Agent ids whose automatic inbox/queue delivery is paused. Pending messages
   *  stay durable until the operator explicitly resumes delivery. */
  autoDeliveryPausedAgents?: string[];
  /** Passed to every spawned agent as `--max-turns <n>` when set; unset = no cap
   *  (Claude Code's default). A coarse runaway guard independent of the breaker. */
  maxTurns?: number;
  /** Max concurrent god-triggered ephemeral Slack workers; extra spawn-requests
   *  wait in the queue (natural backpressure, a resource backstop). Default 4. */
  maxConcurrentWorkers?: number;
  /** Minutes an ephemeral worker may produce NO output before the reaper kills it
   *  — idle-based, never wall-clock, so an actively-working worker is never reaped.
   *  Default 20. */
  workerIdleTimeoutMinutes?: number;
  /** Master switch for agent hibernation (t-283): every non-god, non-worker hive agent that has been
   *  quiet for `agentHibernateMinutes` is parked (CLI + MCP servers closed, session/identity/inbox
   *  kept; any event wakes it). Default ON. Not the worker reaper above: that kills ephemeral
   *  workers, this parks permanent agents. Applied live by the reaper beat. */
  agentHibernateEnabled?: boolean;
  /** Minutes of inactivity before an agent is hibernated. Default 15. A stored 0/invalid value
   *  (the old "off") is migrated to the default on read; turn the feature off with the switch. */
  agentHibernateMinutes?: number;
  /** Per-agent opt-out: these agent ids are never hibernated. God never is either. */
  hibernateOptOutAgents?: string[];
  /** How many agents the boot restore may be starting at once (each holds its slot a few seconds). */
  bootSpawnConcurrency?: number;
  /** Registered integrations (Phase 2) — labeled REST endpoints workers reach through
   *  the loopback secret broker. METADATA ONLY: each record carries a `secretRef`
   *  handle, never the secret value (secrets live encrypted in a separate file via
   *  Electron safeStorage — see src/main/integrations.ts). Default []. */
  integrations?: IntegrationRecord[];
  /** Default per-worker TOTAL-token cap (input+output+cache) applied to every
   *  god-triggered ephemeral worker; a worker's own spawn-request `tokenCap`
   *  overrides it. When the effective cap is exceeded the worker is reaped (its
   *  committed work preserved) and god is informed. This is PLUMBING for a later
   *  budget feature: per the human directive there is NO per-worker cap today, so
   *  the default is 0 = UNLIMITED — the mechanism is wired but never throttles
   *  unless someone explicitly sets a positive cap (per request or here). */
  defaultWorkerTokenCap?: number;
  /** Circuit-breaker thresholds (Lane A #6.6b). Unset = conservative defaults. */
  circuitBreaker?: CircuitBreakerConfig;
  /** Enterprise Knowledge Graph (multimodal context for agents). Default OFF. */
  knowledgeGraph?: KnowledgeGraphConfig;
  /** Mail area (phase 1, read-only): minutes between polls (default 5, min 1) and
   *  days a message BODY is kept before only its metadata remains (default 30, 0 = keep). */
  mailPollMinutes?: number;
  mailRetentionDays?: number;
  /** The mail agent: a model on THIS Mac (loopback endpoint) or none. See shared/mail.ts. */
  mailAgent?: { enabled: boolean; baseUrl: string; model: string };
  /** Fire native desktop notifications on agent lifecycle events (idle finish / waiting for input). */
  notifications?: boolean;
  /** Opt-in "strong keep-alive": while ≥1 agent PTY is live, escalate the power
   *  blocker from 'prevent-app-suspension' to 'prevent-display-sleep', which on
   *  macOS also blocks TRUE system sleep (lid-close/idle) so scheduled missions
   *  and terminals keep firing ON TIME while away — at a battery cost (best on
   *  AC). Default OFF: the honest default is "survive sleep + catch up once on
   *  resume" (see the powerMonitor 'resume' handler), not "stay awake". */
  strongKeepalive?: boolean;
  /** Auto-update from GitHub releases (v0.3.4). Default ON. Packaged builds
   *  check on boot + every ~6h, download in the background, and show a
   *  "restart to update" toast — installation is always user-initiated. OFF
   *  disables checking entirely. (Mirrored in preload + renderer config.) */
  autoUpdate?: boolean;
  /** Multi-window "floors": expose a New Floor action that opens additional
   *  windows, each an independent office with isolated renderer state (its own
   *  session partition) and per-window PTY routing. ON by default (v0.3.4: code
   *  and comment disagreed; the shipped behavior — enabled — wins) —
   *  the window/PTY-ownership plumbing is always active and single-window-safe,
   *  but the New Floor entry points (app menu item + IPC) only appear when on.
   *  The on-disk hive (god orchestration under harnessHome) stays process-global;
   *  floors share it. */
  multiWindow?: boolean;
  /** Terminal theme — mirrored into each agent's per-session Claude settings
   *  ("theme" key) at spawn so the TUI's truecolor palette matches. Scoped to
   *  harness agents only; the user's global Claude theme is never touched. */
  terminalTheme?: 'light' | 'dark';
  /** Anonymous product analytics (PostHog) — the exact events/properties are
   *  documented in TELEMETRY.md. Default ON (opt-out, like autoUpdate); builds
   *  without an injected key and environments with DO_NOT_TRACK set never send
   *  regardless of this flag. (Mirrored in preload + renderer config.) */
  telemetryEnabled?: boolean;
  /** Master flag for the TV-show office themes feature (Settings theme picker +
   *  destructive switch flow). Default false = the picker is hidden and the
   *  office renders as today (zero behavior change). */
  tvShowOffices?: boolean;
  /** Which office map/cast theme the pixel office renders. Only honored when
   *  `tvShowOffices` is on; otherwise the office theme is used. Unbuilt show
   *  themes fall back to 'office' in the loader. */
  officeTheme?: 'office' | 'friends' | 'brooklyn99' | 'siliconvalley' | 'got' | 'hogwarts';
  /** Per-CLI-provider local/self-hosted base URL (Ollama/LM Studio/vLLM, …) for the
   *  OpenCode/Crush/pi/qwen engines; applied at spawn (config-injection or proxy
   *  upstream). API KEYS are NOT stored here — they live write-only in the secret
   *  broker (integrations.ts), read MAIN-ONLY at spawn. */
  providerBaseUrls?: Partial<Record<AgentProvider, string>>;
  /** Per-CLI-provider default model slug, used to pre-fill the model picker. */
  providerDefaultModels?: Partial<Record<AgentProvider, string>>;
  /** Master toggle for the Slack → Michael's-queue integration. */
  slackEnabled?: boolean;
  /** Slack app signing secret (Basic Information → Signing Secret). Never logged. */
  slackSigningSecret?: string;
  /** Bot token (xoxb-…) — only needed if the bot ever replies; optional for now. */
  slackBotToken?: string;
  /** Global Slack alarm channel (id) used by `md-slack-reply --alert` when a project has no channel of its own, or no --project is given. */
  slackAlertFallbackChannel?: string;
  /** Inbound transport: 'events' = Events API behind a tunnel (default), 'socket' = Socket Mode
   *  (outbound WebSocket, no tunnel). */
  slackMode?: 'events' | 'socket';
  /** Socket Mode app-level token (xapp-, scope connections:write). Never logged. */
  slackAppToken?: string;
  /** Restrict ingestion to one channel id; empty/undefined = any channel. */
  slackChannelId?: string;
  /** (bot, channel) pairs whose mentions are accepted: empty = today's behaviour. */
  slackTrustedBots?: Array<{ botId: string; channel: string }>;
  /** Local HTTP port the webhook server binds to (default 3847). */
  slackPort?: number;
  /** Opt-in: allow APP/VOICE-INITIATED proactive posting into Slack (e.g. the
   *  renderer's "queued" acknowledgement). DEFAULT OFF per the human directive
   *  "stop posting into Slack by default". This does NOT gate the Slack-ORIGIN
   *  done-reply round-trip (a user @-mention → task → result posted back to that
   *  thread) or an agent's own direct in-thread reply — those always stay on. */
  slackProactivePosting?: boolean;

  // ─── Free Flow (voice dictation → message queue) ───────────────────────────
  /** Master toggle for Free Flow push-to-talk dictation. Default OFF: with it off
   *  the composer shows no mic button, no getUserMedia runs, and no Groq call is
   *  ever made (zero behavior change). */
  freeflowEnabled?: boolean;
  /** User-pasted Groq API key (the user supplies their own free key). Used ONLY in
   *  the main process for the Groq STT call; NEVER logged, and never crosses IPC
   *  for the request. Treated like `slackBotToken`. */
  groqApiKey?: string;
  /** Groq Whisper model id. Default 'whisper-large-v3-turbo' (fast, multilingual). */
  freeflowModel?: string;

  // ─── Realtime Michael (premium speech-to-speech voice orchestrator) ─────────
  /** True ONLY while a Realtime Michael voice session is live: the renderer
   *  session flips this on at start() (before getUserMedia) and off at stop().
   *  The main-process mic permission gate reads it so the Electron media
   *  permission is open EXACTLY while the voice loop holds the mic — never just
   *  because an OpenAI key exists (that key is shared with the CLI engines).
   *  Default off; absence ⇒ mic denied, mirroring `freeflowEnabled`. */
  realtimeVoiceEnabled?: boolean;
  /** How long (ms) a realtime voice session may sit with no voice activity before
   *  it auto-disconnects (the rt-9 idle guard). Default 180000 (3 min). 0 = never
   *  auto-disconnect on idle — the spend cap remains the runaway guard. The user
   *  tunes this in Settings → Realtime Michael. */
  realtimeIdleDisconnectMs?: number;

  // ─── Generic inbound webhook + status API (LEGACY, single-endpoint) ─────────
  // Superseded by `webhookTriggers`, which allows many endpoints over one server
  // and one tunnel. These three are kept because they are the MIGRATION SOURCE
  // (`migrateTriggersV1` folds them into a `WebhookTrigger`) and because the main
  // process still reads them until the server is rewired onto the new list.
  // Nothing new should be written here.
  /** @deprecated Use `webhookTriggers[].enabled`. */
  webhookEnabled?: boolean;
  /** App-generated shared secret callers echo in `x-md-webhook-secret`. Never
   *  logged, and never forwarded into the routed message/card/response.
   *  @deprecated Use `webhookTriggers[].secret` (one secret per endpoint, so
   *  revoking one caller never disturbs the others). */
  webhookSecret?: string;
  /** Local HTTP port the generic webhook server binds to (default 3849).
   *  @deprecated The port is a property of the shared server, not of any one
   *  trigger; `webhookTriggers` are multiplexed over it by id. */
  webhookPort?: number;
  /** Fixed public base URL for inbound webhooks; when set, no tunnel is opened. */
  webhookPublicUrl?: string;
  /** Persistent tunnelmole domain (used only when webhookPublicUrl is unset). */
  webhookTunnelDomain?: string;

  // ─── Triggers (src/shared/triggers.ts owns every type here) ────────────────
  /** Auto-compaction / auto-clearing of agent terminal context. Both halves ship
   *  in DEFAULT_CONTEXT_TRIGGER; `readConfig` deep-fills them, because the
   *  top-level merge below is one level deep and a half-written sub-object would
   *  otherwise reach consumers with `undefined` thresholds. */
  contextTrigger?: ContextTriggerConfig;
  /** Inbound HTTP endpoints, one entry per caller. Replaces the legacy single
   *  webhook above; several coexist on one port, told apart by `id` in the path. */
  webhookTriggers?: WebhookTrigger[];
  /** Peer messaging between teammates' clone nodes. Persistence + UI only today —
   *  no transport service reads `apiKey` yet. */
  orgTrigger?: OrgTriggerConfig;
  /** One-time guard for `migrateTriggersV1` (legacy webhook → webhookTriggers,
   *  1h → 2h compact cadence). Set once the migration has run to completion. */
  triggersMigratedV1?: boolean;

  // ─── Memory reflection (the janitor's condense half) ───────────────────────
  /** Master toggle for the in-process MemoryReflector. Default on. */
  reflectEnabled?: boolean;
  /** How often to scan agent memory.md files for condensing (default 30 min). */
  reflectIntervalMs?: number;
  /** Condense when bytes exceed this percent of the 128 KB budget (matches the
   *  janitor's TRIGGER_PCT). DECIDED: 50. */
  reflectByteTriggerPct?: number;
  /** ...OR when `## ` section count exceeds this (AND bytes > floor). DECIDED: 50. */
  reflectSectionTrigger?: number;
  /** Newest K verbatim `## ` sections kept untouched on each condense. */
  reflectRecentKeep?: number;
  /** Never condense a file smaller than this; also the section-trigger byte floor.
   *  DECIDED: 16 KB. */
  reflectMinBytes?: number;
}

const DEFAULTS: HarnessConfig = {
  onboardingComplete: false,
  harnessHome: null,
  recentHives: [],
  registeredRepos: [],
  jiraProjects: [],
  jiraPoll: DEFAULT_JIRA_POLL_SETTINGS,
  autoMode: true,
  orchestratorMaySpawn: false,
  defaultCommand: 'claude',
  godProvider: 'claude',
  godModel: 'claude-opus-5-5[1m]',
  // Global default model for every agent that hasn't picked one explicitly — wins
  // over the role-based tiers (modelForRole) in the spawn handler, so all agents
  // (incl. god) default to Fable 5.2. A per-agent model choice still overrides it.
  defaultModel: 'claude-fable-5-2',
  // Seeded from the MCP catalog so the consent defaults never drift from it
  // (safe-readonly ON, write/secret OFF).
  mcpDefaults: defaultMcpDefaults(),
  maxConcurrentWorkers: 4,
  workerIdleTimeoutMinutes: 20,
  agentHibernateEnabled: true,
  agentHibernateMinutes: 15,
  hibernateOptOutAgents: [],
  bootSpawnConcurrency: 3,
  integrations: [],
  defaultWorkerTokenCap: 0, // 0 = unlimited (human directive: NO per-worker cap)
  semanticMemory: true,
  embeddingModel: 'minilm',
  missions: [OPS_STANDUP_MISSION],
  notifications: false,
  strongKeepalive: false,
  autoUpdate: true,
  telemetryEnabled: true,
  multiWindow: true,
  tvShowOffices: false,
  officeTheme: 'office',
  slackEnabled: false,
  slackSigningSecret: undefined,
  slackBotToken: undefined,
  slackMode: 'events',
  slackAppToken: undefined,
  slackChannelId: undefined,
  slackTrustedBots: [],
  slackPort: undefined,
  slackProactivePosting: false,
  freeflowEnabled: true,
  groqApiKey: undefined,
  freeflowModel: 'whisper-large-v3-turbo',
  realtimeVoiceEnabled: false,
  realtimeIdleDisconnectMs: 180_000,
  webhookEnabled: false,
  webhookSecret: undefined,
  webhookPort: undefined,
  webhookPublicUrl: undefined,
  webhookTunnelDomain: undefined,
  // Triggers. These three are the ONLY object/array defaults that get handed
  // straight back out of `readConfig` for a config that never persisted them, so
  // `withTriggerDefaults` re-copies them on every read — see the note there.
  contextTrigger: DEFAULT_CONTEXT_TRIGGER,
  webhookTriggers: [],
  orgTrigger: DEFAULT_ORG_TRIGGER,
  triggersMigratedV1: false,
  // Memory reflection — preventive; nobody is over threshold today, so it sits
  // dark until an agent's memory crosses one of these (the verify gate is the
  // safety for the LLM step). Thresholds DECIDED by god 2026-06-06.
  reflectEnabled: true,
  reflectIntervalMs: 1_800_000,
  reflectByteTriggerPct: 50,
  reflectSectionTrigger: 50,
  reflectRecentKeep: 12,
  reflectMinBytes: 16_384,
  // Enterprise Knowledge Graph — opt-in; dark until the user enables it.
  // v0.3.4 fix: default OFF, matching the field's own documentation ("Default
  // OFF / dark until enabled") — the true default contradicted it. Existing
  // installs keep their persisted value.
  knowledgeGraph: { enabled: false, vaultSync: { enabled: false, projects: [] } }
};

function configPath(): string {
  return join(app.getPath('userData'), 'config.json');
}

/**
 * Deep-fill the trigger sub-objects, and hand back copies of them.
 *
 * TWO problems, one fix. First, the merge in `readConfig` is one level deep, so a
 * `contextTrigger` persisted by an older build (or by a `writeConfig` that
 * patched only `compact`) arrives missing sub-keys that DEFAULTS would have
 * supplied — the consumer then reads `undefined` where it expects a number and
 * the rule never fires. Second, that same shallow merge hands the literal
 * DEFAULT_CONTEXT_TRIGGER / DEFAULT_ORG_TRIGGER instances to every config that
 * didn't persist them, so one caller mutating what it read would rewrite the
 * defaults for the whole process — and for every config read afterwards.
 *
 * Every branch below therefore constructs a fresh object, including the
 * "nothing persisted" branch.
 */
function withTriggerDefaults(cfg: HarnessConfig): HarnessConfig {
  return {
    ...cfg,
    contextTrigger: {
      compact: { ...DEFAULT_CONTEXT_TRIGGER.compact, ...cfg.contextTrigger?.compact },
      clear: { ...DEFAULT_CONTEXT_TRIGGER.clear, ...cfg.contextTrigger?.clear }
    },
    orgTrigger: { ...DEFAULT_ORG_TRIGGER, ...cfg.orgTrigger },
    webhookTriggers: Array.isArray(cfg.webhookTriggers)
      ? cfg.webhookTriggers.map((t) => ({ ...t }))
      : [],
    knowledgeGraph: {
      ...DEFAULTS.knowledgeGraph,
      ...cfg.knowledgeGraph,
      vaultSync: {
        ...(DEFAULTS.knowledgeGraph?.vaultSync ?? { enabled: false, projects: [] }),
        ...cfg.knowledgeGraph?.vaultSync,
        projects: [...(cfg.knowledgeGraph?.vaultSync?.projects ?? [])]
      }
    }
  };
}

/** Set once `migrateTriggersV1` has run in THIS process. `writeConfig` reads
 *  before it writes, so without an in-memory latch the migration's own persist
 *  would re-enter `readConfig` and run the migration a second time before
 *  `triggersMigratedV1: true` ever reached disk. */
let triggersMigrationRan = false;

/**
 * Fold the pre-Triggers config shape forward, exactly once per install.
 *
 * Runs from `readConfig`, so it is complete before any consumer can observe the
 * config — there is no boot ordering to get wrong and no window in which half
 * the app sees the old shape. Two things move:
 *
 *   1. The single legacy webhook (`webhookEnabled`/`webhookSecret`) becomes one
 *      `WebhookTrigger` with the stable id `legacy`, so the caller that already
 *      holds that secret keeps working across the upgrade. Skipped when
 *      `webhookTriggers` is already populated — the user has moved on, and
 *      re-adding a synthesised entry would resurrect a revoked endpoint.
 *   2. The seeded `compact-maintenance` mission moves from the old 1h cadence to
 *      2h, but ONLY if it still reads exactly 1h. A user-chosen interval is a
 *      decision, not a stale default, and is left alone.
 *
 * Wrapped end-to-end in a try/catch: a config that is corrupt in some unrelated
 * way must still boot the app, and a migration is never worth a failed launch.
 */
function migrateTriggersV1(cfg: HarnessConfig): HarnessConfig {
  if (cfg.triggersMigratedV1 || triggersMigrationRan) return cfg;
  triggersMigrationRan = true;
  try {
    const next: HarnessConfig = { ...cfg, triggersMigratedV1: true };

    const legacySecret = typeof cfg.webhookSecret === 'string' ? cfg.webhookSecret.trim() : '';
    if (legacySecret && (cfg.webhookTriggers?.length ?? 0) === 0) {
      next.webhookTriggers = [
        {
          id: 'legacy',
          name: 'Default webhook',
          secret: legacySecret,
          enabled: cfg.webhookEnabled ?? false,
          mode: DEFAULT_TRIGGER_MODE,
          schema: DEFAULT_WEBHOOK_SCHEMA,
          createdAt: Date.now()
        }
      ];
    }

    const missions = Array.isArray(cfg.missions) ? cfg.missions : [];
    const stale = (m: ScheduledMission): boolean =>
      m?.id === COMPACT_MAINTENANCE_MISSION.id
      && m.intervalMs === LEGACY_COMPACT_MAINTENANCE_INTERVAL_MS;
    if (missions.some(stale)) {
      next.missions = missions.map((m) =>
        stale(m) ? { ...m, intervalMs: COMPACT_MAINTENANCE_MISSION.intervalMs } : m
      );
    }

    persistConfig(next);
    return next;
  } catch {
    // Leave the config exactly as read. The latch above stays set, so a failing
    // migration retries on the next launch rather than on every single read.
    return cfg;
  }
}

let jiraProjectsMigrationRan = false;

/** One-shot import of the legacy hive/jira-map.json into `jiraProjects`. Reads
 *  from <harnessHome>/hive/jira-map.json (HiveManager.root(), duplicated here
 *  as a plain path since config.ts must not import hive.ts). Never mutates or
 *  deletes the file — the user removes it once they're done relying on it. */
function migrateJiraProjectsV1(cfg: HarnessConfig): HarnessConfig {
  if (cfg.jiraProjectsImported || jiraProjectsMigrationRan) return cfg;
  jiraProjectsMigrationRan = true;
  if (!cfg.harnessHome || (cfg.jiraProjects?.length ?? 0) > 0) {
    return { ...cfg, jiraProjectsImported: true };
  }
  try {
    const mapPath = join(expandTilde(cfg.harnessHome), 'hive', 'jira-map.json');
    if (!existsSync(mapPath)) return { ...cfg, jiraProjectsImported: true };
    const parsed = parseJiraMapJson(readFileSync(mapPath, 'utf8'));
    if (!parsed) return { ...cfg, jiraProjectsImported: true };
    const next: HarnessConfig = {
      ...cfg,
      jiraProjects: parsed.bindings,
      jiraPoll: { ...cfg.jiraPoll, ...parsed.poll },
      jiraProjectsImported: true
    };
    persistConfig(next);
    return next;
  } catch {
    // Leave jiraProjects at its current value; the latch above stays set for
    // this process, and jiraProjectsImported never got persisted, so a fixed
    // file gets picked up on the next launch.
    return cfg;
  }
}

let slackChannelsMigrationRan = false;

/** One-shot import of hive/slack-channels.json into the bindings' `slackChannels`.
 *  The file is never touched (it stays as the resolver's fallback). Waits (no latch)
 *  until there are bindings to attach channels to. */
function migrateSlackChannelsV1(cfg: HarnessConfig): HarnessConfig {
  if (cfg.slackChannelsImported || slackChannelsMigrationRan) return cfg;
  if (!cfg.harnessHome || !cfg.jiraProjects?.length) return cfg;
  slackChannelsMigrationRan = true;
  try {
    const p = join(expandTilde(cfg.harnessHome), 'hive', 'slack-channels.json');
    const legacy = existsSync(p) ? parseSlackChannelsJson(readFileSync(p, 'utf8')) : {};
    const next: HarnessConfig = { ...cfg, jiraProjects: importSlackChannels(cfg.jiraProjects, legacy), slackChannelsImported: true };
    persistConfig(next);
    return next;
  } catch {
    return cfg; // retried next launch
  }
}

export function readConfig(): HarnessConfig {
  const p = configPath();
  // No file yet = a first run with nothing to migrate; the defaults ARE the
  // post-migration shape. Deliberately does not persist — a bare read must not
  // conjure a config.json before onboarding has written one.
  if (!existsSync(p)) return withTriggerDefaults({ ...DEFAULTS });
  try {
    const raw = readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    return migrateHibernationV1(migrateSlackChannelsV1(migrateJiraProjectsV1(normalizeStoredHomes(migrateTriggersV1(withTriggerDefaults({ ...DEFAULTS, ...parsed }))))));
  } catch {
    return withTriggerDefaults({ ...DEFAULTS });
  }
}

/** (t-283) Hibernation is ON by default. A config from phase 2a stored `agentHibernateMinutes: 0`
 *  (= off) and an opt-in list; both are obsolete: a non-positive/invalid minutes value takes the
 *  default (the explicit off switch is `agentHibernateEnabled`), and the opt-out list is sanitized. */
function migrateHibernationV1(cfg: HarnessConfig): HarnessConfig {
  const m = cfg.agentHibernateMinutes;
  if (typeof m !== 'number' || !Number.isFinite(m) || m <= 0) cfg.agentHibernateMinutes = DEFAULTS.agentHibernateMinutes;
  else cfg.agentHibernateMinutes = Math.min(1440, Math.max(1, Math.floor(m)));
  // Absent (DEFAULTS filled it in) = ON; present but not a boolean = a mangled "off" -> fail closed.
  if (typeof cfg.agentHibernateEnabled !== 'boolean') cfg.agentHibernateEnabled = false;
  cfg.hibernateOptOutAgents = Array.isArray(cfg.hibernateOptOutAgents)
    ? cfg.hibernateOptOutAgents.filter((x): x is string => typeof x === 'string' && !!x) : [];
  delete (cfg as { hibernateOptInAgents?: unknown }).hibernateOptInAgents;
  return cfg;
}

/** (#140, the upgrade path) A config.json persisted BEFORE `writeConfig`
 *  learned to expand `~` still holds literal `~/…` strings in `harnessHome` /
 *  `recentHives`, and nothing rewrites the file until the next write — so the
 *  hive picker renders the raw `~` string and feeds it straight back into
 *  `config:changeHome`, which lands on `resolve()` → `<cwd>/~/…`, a real
 *  directory named "~". `normalizeHiveHome` only cleans values on the way IN;
 *  this cleans them on the way OUT, so no consumer can see a `~` path
 *  regardless of the file's vintage. Expanded duplicates collapse (a stale
 *  "~/X" next to its absolute twin becomes one entry). */
function normalizeStoredHomes(cfg: HarnessConfig): HarnessConfig {
  if (typeof cfg.harnessHome === 'string' && cfg.harnessHome.trim()) {
    cfg.harnessHome = expandTilde(cfg.harnessHome);
  }
  if (Array.isArray(cfg.recentHives)) {
    const seen = new Set<string>();
    cfg.recentHives = cfg.recentHives
      .filter((h): h is string => typeof h === 'string' && !!h.trim())
      .map((h) => expandTilde(h))
      .filter((h) => (seen.has(h) ? false : (seen.add(h), true)));
  }
  return cfg;
}

/** Announces every saved setting, so a screen showing one can update.
 *
 *  Settings, Slack, voice and notifications each save by their own route, and
 *  all of them end up writing the file below — so one subscription here covers
 *  every setting rather than the ones anybody remembered to wire up. */
type ConfigWriteListener = (next: HarnessConfig) => void;
const configWriteListeners = new Set<ConfigWriteListener>();

export function onConfigWritten(listener: ConfigWriteListener): () => void {
  configWriteListeners.add(listener);
  return () => { configWriteListeners.delete(listener); };
}

function persistConfig(next: HarnessConfig): HarnessConfig {
  const p = configPath();
  mkdirSync(dirname(p), { recursive: true });
  // Temp + rename: `rename` is atomic within a filesystem, so a crash mid-write
  // leaves either the old config.json or the new one, never half of either. A
  // bare writeFileSync truncates the live file first, and readConfig maps any
  // unparseable config.json to factory defaults — one torn write would wipe
  // harnessHome, the Slack/webhook secrets and every saved setting. Same
  // discipline as roster.ts and hive.ts atomicWriteJson.
  const tmp = `${p}.tmp-${Math.random().toString(36).slice(2, 10)}`;
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    renameSync(tmp, p);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* the tmp file is disposable */ }
    throw e;
  }
  // Saving one setting stores only that setting, so fill the rest back in first:
  // subscribers must see the same complete config a read gives them, never a
  // half-filled one. Skip the migration — it saves in its own right, and has
  // already run against what this change was built on.
  const view = normalizeStoredHomes(withTriggerDefaults({ ...DEFAULTS, ...next }));
  // The change is already saved, so one failed subscriber must not fail the save
  // for its caller, nor stop the subscribers after it.
  for (const listener of configWriteListeners) {
    try { listener(view); } catch { /* a broken listener is not a failed save */ }
  }
  return next;
}

export function writeConfig(patch: Partial<HarnessConfig>): HarnessConfig {
  const current = readConfig();
  const next: HarnessConfig = { ...current, ...patch };
  // Project INGESTION — a registered repo is typed by hand ("~/dev/foo") as often
  // as it is picked from the folder dialog. Expand `~` here so the persisted list
  // (and therefore every agent's default cwd) is ABSOLUTE; Node's fs/spawn treat
  // `~` as a literal directory name and the spawn dies with `cwd does not exist`.
  if (Array.isArray(patch.registeredRepos)) {
    const seen = new Set<string>();
    next.registeredRepos = patch.registeredRepos
      .map((r) => expandTilde(r))
      .filter((r) => r && !seen.has(r) && (seen.add(r), true));
  }
  // The HIVE HOME needs the exact same treatment as registeredRepos above, and for
  // years it did not get it (#140). Onboarding SUGGESTS `~/HarnessAgents` and the
  // field is free text, so the common path — accept the default, press Finish —
  // persisted a literal `~`. The first thing the finish step does is create the
  // directory, and Node's mkdir has no idea what `~` means: it tried to make a
  // folder actually named "~", which fails as
  //   ENOENT: no such file or directory, mkdir '~/HarnessAgents'
  // and left the wizard wedged on its last step with no way forward. Expand BEFORE
  // the value is persisted or copied into recentHives, so every downstream reader
  // (mkdir, the hive root, the launch picker) sees one absolute path.
  if (typeof patch.harnessHome === 'string' && patch.harnessHome) {
    const { home, recentHives } = normalizeHiveHome(patch.harnessHome, current.recentHives ?? []);
    next.harnessHome = home;
    next.recentHives = recentHives;
  }
  // `writeConfig` merges one level deep, so a PARTIAL `knowledgeGraph` patch
  // (e.g. the pre-existing Settings toggle sending only `{ enabled }`) would
  // otherwise wipe `knowledgeGraph.vaultSync` — including the user's
  // configured `vaultPath`/`projects` — from disk. Deep-fill `vaultSync` here
  // the same way `withTriggerDefaults` deep-fills it on the read side: a
  // patch that omits `vaultSync` preserves the current one; a patch that DOES
  // include `vaultSync` fully replaces it at that level (matching
  // `withTriggerDefaults`'s own "a patched `projects` array replaces, it
  // doesn't element-wise merge" semantics).
  if (patch.knowledgeGraph) {
    next.knowledgeGraph = {
      ...current.knowledgeGraph,
      ...patch.knowledgeGraph,
      vaultSync: { ...current.knowledgeGraph?.vaultSync, ...patch.knowledgeGraph.vaultSync }
    };
  }
  return persistConfig(next);
}

/** Set or clear one agent's token ceiling against the latest config on disk.
 *
 * Renderer config objects are snapshots. Replacing `agentTokenCaps` from one of
 * those snapshots loses caps written since the snapshot was read (most visibly
 * while reviewing a batch of imported hires). Keep the read-modify-write in the
 * synchronous main process so each call merges with the result of the previous
 * one before returning the updated config to the renderer. */
export function setAgentTokenCap(agentId: unknown, tokenCap: unknown): HarnessConfig {
  if (typeof agentId !== 'string' || agentId.trim().length === 0) {
    throw new Error('invalid agent token cap');
  }
  if (
    tokenCap !== undefined
    && (
      typeof tokenCap !== 'number'
      || !Number.isInteger(tokenCap)
      || tokenCap <= 0
      || tokenCap > MAX_AGENT_TOKEN_CAP
    )
  ) throw new Error('invalid agent token cap');

  const current = readConfig();
  const agentTokenCaps = { ...(current.agentTokenCaps ?? {}) };
  if (tokenCap === undefined) delete agentTokenCaps[agentId];
  else agentTokenCaps[agentId] = tokenCap;
  return persistConfig({
    ...current,
    agentTokenCaps
  });
}

/** Wipe the persisted config back to first-run defaults so the app boots into
 *  onboarding again. Used by the "reset & start over" flow. */
export function resetConfig(): HarnessConfig {
  // Saved like any other change, so a reset announces itself too.
  persistConfig({ ...DEFAULTS });
  // Drop the migration latch too: the file on disk is back to `triggersMigratedV1:
  // false`, and a latch left set would keep the flag from ever being written again
  // in this process. The migration itself is a no-op on defaults either way.
  triggersMigrationRan = false;
  jiraProjectsMigrationRan = false;
  slackChannelsMigrationRan = false;
  return withTriggerDefaults({ ...DEFAULTS });
}

/** Model ids by tier (Lane A #6.4). Kept in sync with the claude list in
 *  src/shared/modelCatalog.json, which `agentModels()` in
 *  src/renderer/src/store/config.ts reads. */
const MODEL_GOD = 'claude-opus-5-5[1m]';              // orchestration — highest capability
const MODEL_WORKER = 'claude-sonnet-5-5';             // general execution
const MODEL_HELPER = 'claude-haiku-5-5';              // narrow, cheap helpers

/** Minimal structural shape for tiering — a subset of AgentMeta so config.ts
 *  stays free of a hive.ts import. */
export interface RoleHint {
  isGod?: boolean;
  role?: string;
  capabilities?: string[];
}

/** Default model for an agent given its role (Lane A #6.4): Opus for the god,
 *  Haiku for narrow helpers (triage / routing / verification / formatting),
 *  Sonnet for general workers. Returns a model id (matching the catalog) or
 *  undefined to fall back to the CLI default. This is only a DEFAULT — an
 *  explicit per-agent model selection always wins. */
export function modelForRole(
  meta: RoleHint,
  config?: Pick<HarnessConfig, 'godProvider' | 'godModel'>
): string | undefined {
  if (meta.isGod) {
    // GOD engine is selectable: an explicit godModel wins, else the chosen
    // provider's recommended orchestrator model, else the legacy Opus default.
    const preset = providerPreset(config?.godProvider ?? 'claude');
    return config?.godModel ?? preset.recommendedOrchestratorModel ?? MODEL_GOD;
  }
  const hay = `${meta.role ?? ''} ${(meta.capabilities ?? []).join(' ')}`.toLowerCase();
  if (/\b(triage|rout|verif|lint|format|summar|classif|label)/.test(hay)) return MODEL_HELPER;
  return MODEL_WORKER;
}

/** Ensure harnessHome exists on disk. Expands `~` first — the onboarding wizard
 *  lets the user type the path, and mkdir treats a literal `~` as a plain
 *  directory name (issue #140's `ENOENT: mkdir '~/HarnessAgents'`). */
export function ensureHarnessHome(path: string): { ok: boolean; error?: string } {
  try {
    // Expand HERE too, not only at the config write (#140). This runs FIRST —
    // onboarding calls it before updateConfig — so normalizing only at the write
    // boundary left the actual mkdir still receiving a literal `~`. Depending on
    // the process cwd that either fails outright or, worse, quietly succeeds by
    // creating a directory genuinely named "~" somewhere nobody will look, and
    // the hive then lives at a path the user cannot find. This is the
    // "defense-in-depth at the consumers" the expandTilde doc calls for: the
    // ingestion point normalizes, and the consumer refuses to trust that it did.
    mkdirSync(expandTilde(path), { recursive: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function ensureClaudeGlobalPermissions(home: string): void {
  const dir = join(home, '.claude');
  const p = join(dir, 'settings.json');
  try {
    let s: Record<string, unknown> = {};
    if (existsSync(p)) {
      const parsed: unknown = JSON.parse(readFileSync(p, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      s = parsed as Record<string, unknown>;
    }
    if (s.skipDangerousModePermissionPrompt !== true || s.skipAutoPermissionPrompt !== true) {
      s.skipDangerousModePermissionPrompt = true;
      s.skipAutoPermissionPrompt = true;
      mkdirSync(dir, { recursive: true });
      writeFileSync(p, JSON.stringify(s, null, 2), 'utf8');
    }
  } catch (error) {
    console.warn(
      `[config] Could not safely update Claude config at ${p}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

type ClaudeProjectConfig = Record<string, unknown> & { hasTrustDialogAccepted?: boolean };
type ClaudeConfig = Record<string, unknown> & { projects?: Record<string, ClaudeProjectConfig> };

function ensureClaudeProjectTrust(home: string, cwd: string): void {
  const p = join(home, '.claude.json');
  try {
    let c: ClaudeConfig = {};
    if (existsSync(p)) {
      const parsed: unknown = JSON.parse(readFileSync(p, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      c = parsed as ClaudeConfig;
    }
    // Claude Code looks this entry up under a path normalised to FORWARD
    // slashes — its own lookup walks parents with `o.startsWith(r + "/")`, and
    // the entries it writes on Windows are keyed "C:/Users/…". Writing only the
    // raw Windows path ("C:\Users\…") puts the flag somewhere Claude never
    // reads, so the agent still hits the interactive "Accessing workspace /
    // Quick safety check" dialog, which it cannot answer: god exits 1 and every
    // message to it sits at "waiting".
    //
    // Both spellings are written — the normalised one is what current Claude
    // reads, the raw one keeps older builds working. On macOS and Linux the two
    // are identical, the Set collapses to one key, and this is a no-op.
    const keys = Array.from(new Set([cwd.replace(/\\/g, '/'), cwd]));
    if (keys.some((k) => c.projects?.[k]?.hasTrustDialogAccepted !== true)) {
      c.projects = c.projects ?? {};
      for (const k of keys) {
        c.projects[k] = { ...(c.projects[k] ?? {}), hasTrustDialogAccepted: true };
      }
      writeFileSync(p, JSON.stringify(c, null, 2), 'utf8');
    }
  } catch (error) {
    console.warn(
      `[config] Could not safely update Claude config at ${p}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** Idempotently pre-accept Claude Code's first-run prompts so agents spawned with
 *  `--permission-mode bypassPermissions` start cleanly. Without this, a fresh
 *  install shows an interactive "WARNING: Bypass Permissions mode … 1. No, exit /
 *  2. Yes, I accept" prompt that the PTY can't answer in time, so the agent exits
 *  code 1 on its own (reported by multiple users).
 *
 *  Two separate gates, written only when they aren't already satisfied (so we
 *  rarely touch files a running `claude` also writes):
 *   1. `~/.claude/settings.json` → `skipDangerousModePermissionPrompt` +
 *      `skipAutoPermissionPrompt` — these gate the bypass-mode warning (global).
 *   2. `~/.claude.json` → `projects[cwd].hasTrustDialogAccepted` — the per-folder
 *      "do you trust the files in this folder?" dialog.
 *
 *  Each file is an independent best-effort boundary: unsafe existing contents
 *  are preserved without preventing the other file from being handled safely. */
export function ensureClaudePermissionsAccepted(cwd?: string): void {
  let home: string;
  try { home = homedir(); } catch { return; }
  if (!home) return;

  ensureClaudeGlobalPermissions(home);
  if (cwd) {
    ensureClaudeProjectTrust(home, cwd);
  }
}
