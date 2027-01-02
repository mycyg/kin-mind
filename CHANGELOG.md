## 2027-01-02 — Swarm permission approval, resume MCP grants, and Claude OAuth Seatbelt read rules

- Restore scoped Seatbelt read and metadata access for Claude CLI OAuth refresh lock/credential prefixes under `~/.claude` and `~/Library/Keychains` matching the existing write grants, while keeping sensitive sibling files and directory listings denied.
- Issue a fresh MCP `attemptId` per launch attempt in `collaboration()` so approved same-session permission resumes and transport retries no longer fail with `attempt-unavailable`.
- Stop misclassifying recovered intermediate permission errors on completed `workspace-write` Codex/Claude runs as `permission-denied`, pass `--add-dir` for `boundary.inputsDir` on read-only `--restricted` Claude runs, and only trigger `work_resume_permission` when upgrading from read-only to workspace-write.
- Allow `isHostSecretPath()` to distinguish files inside an authorized creation workspace from protected host data (`data/db`, `swarm-state`, `memory`, `wechat-archive`, credentials) and let `commander-full` route non-high-risk read-only permission upgrades through Kin's delegated review instead of escalating straight to the owner.
- Upgrade the macOS `sandbox-exec` regression test to validate the real `confine()` profile end to end, and add regression coverage for MCP resume grants, recovered writable runs, `--restricted --add-dir`, and creation-workspace delegated approval.

## 2027-01-01 — Daily reflection and background recovery

- Recheck the original revisions before applying a daily change. Follow legacy proposals back to their appraisal when erasing inputs.
- Keep failed reviews visible in health checks. Preserve job attempts during library failures and invalid embedding responses.
- Review one or more current user messages from today. Skip archived and superseded candidates and keep deletion checks in force.
- Use behavioral assessments as optional context, bound daily changes and retain reflections when a personality update conflicts.
- Resume background jobs when dependencies or model settings recover. Distinguish evidence and validation errors from network failures in daily health checks.

## 2027-01-01 — Memory recall and topic cleanup

- Resume organization only once the graph dependency imports successfully. Repair path, attachment and unreadable topic titles from sibling records.
- Show short labels for empty messages, encoded data and tool records in sleep cards. Keep original records available for restoration.
- Use evidence dates for graph entries, demote undated archive findings and merge matching conversation summaries without losing separate events. Keep quiet memories out of recent lists and available in search.
- Group topics by cleaned title and show the ten most recent as expandable, single-line search chips.

## 2026-12-31 — Memory and Living Glass progressive loading

- Exclude operational records from sleep and runtime events from memory lists. Return bounded sleep previews and paginated events, topics and WeChat summaries.
- Resolve topic names across family members. The optional `repair-topic-titles` action updates placeholder titles and their matching revisions in the requested scope.
- Cache owner state and daily timelines per host, slim exploration and month responses, and load earlier Studio messages in batches of 40.
- Advance event pages past hidden rows, filter archived conversations before paging, and merge overlapping previews by record ID.
- Keep full titles for calendar edits, invalidate daily views after writes, and skip unusable records during topic repair.
- Show dispatch messages for isolated DSH specialists that start without a separate startup notification.

## 2026-12-31 — Fix AGY read-only mode & recovery, Codex local quota cache, and Claude domain/IP restoration

- **Fix AGY read-only invocation, Turn-1 Seatbelt conversation persistence, and recovered tool-step evaluation** (`kin/src/steward/backends.ts`, `kin/test/{swarm-backends-auth-agy,orchestrator,swarm-v2-parallel-resume}.test.mjs`):
  - Pass `--mode auto` for non-yolo `agy-cli` read-only and write runs (keeping `--dangerously-skip-permissions` strictly yolo-only; outer Seatbelt enforces read-only when `!write`).
  - Grant Turn-1 `agy-cli` runs canonical subpath write access to `~/.gemini/{antigravity-cli,antigravity}/conversations` (rejecting symlinks and workspace/data overlaps) while keeping `--resume` and `conversations clean` scoped to literal `<id>.db{,-wal,-shm,-journal}` files.
  - Allow recovered non-denied intermediate tool-step errors in `assessAgy()` so completed `status: "SUCCESS"` runs are not discarded when an optional file probe (such as an absent `MANIFEST.json`) returns `TOOL_ERROR`, while preserving denial tracking and hard failure checks.
- **Restore Codex local rollout quota probe, add `0o600` persistent quota cache, and honor future `resetAt`** (`kin/src/steward/{quota,orchestrator}.ts`, `kin/test/quota.test.mjs`):
  - Add pure read-only `readLatestCodexRollout()` scanning recent `${CODEX_HOME || ~/.codex}/sessions/YYYY/MM/DD/rollout-*.jsonl` tails with `O_NOFOLLOW` / `nlink === 1` / root-containment guards (zero subprocesses or network I/O) and wire `probeCodexLocal` into `orchestrator.ts` (3-minute TTL, 2-second manual debounce).
  - Persist sanitized numeric/ISO quota buckets atomically (`0o600`) to `swarm-state/quota-cache.json` under path-free `<backend>::<bucket>` keys, dispose the quota tracker with host teardown, and keep windows with a valid future `resetAt` active past 90 minutes until reset.
- **Restore workspace `.cn` domains & IPv4 addresses and resolve same-brand Claude alias collisions** (`kin/src/steward/{claude-neutral,claude-alias-ledger}.ts`, `kin/test/claude-desensitize-and-coordinator.test.mjs`):
  - Keep outbound `.cn` domains and workspace IPv4s mapped to distinct RFC 2606 / RFC 5737 aliases while promoting `ip-or-domain` entries to `reversible: true` (without prose `originalEn`) so workspace commits restore endpoints and IPs verbatim, while keeping `host-path`, owner names, `+86` phones, and resident IDs strictly non-reversible.
  - Allow compatible same-entity long/short variants within the same non-address category to share a reversible alias, add trailing-noun deduplication guidance to `RESTORE_INSTRUCTION`, and strengthen collision retry feedback with refreshed scope mappings and `forbiddenAliases`.

## 2026-12-31 — Deduplicate ambient weather warnings, refresh Living Glass GitHub showcase & Kin Bridge funnel, and slim mobile sync

- **Deduplicate regional weather warnings across QWeather ingestion, ambient prompt summaries, and coarse context** (`kin/src/{weather-qweather,ambient}.ts`, `kin/test/ambient-weather.test.mjs`):
  - Add `dedupeWarnings()` in `weather-qweather.ts` (keeping highest severity / latest expiry per warning type) and apply it in `QWeatherClient.fetch()`, `ambient.ts` `summary()` (before top-2 slicing), and `coarseAmbient()`, preventing overlapping city/district alerts from duplicating in prompts or UI badges.
  - Avoid repeating `street` inside `AmbientLocation.label` when `poi` already contains `street`.
- **Refresh GitHub homepage, Living Glass synthetic screenshots, Social Preview card, and Kin Phone Bridge showcase** (`README.md`, `docs/images/*`):
  - Replace outdated Classic gallery images with fresh synthetic Living Glass WebGL2 screenshots (`1440×900` & `390×844` across Summer, Autumn rain, Winter blizzard night, Dialogue/Shutter, Almanac Days/Pages/People, Swarm Studio v3, and Scene Settings), a new Living Glass hero banner, a `1280×640` GitHub Social Preview share card, and a dedicated **Kin Phone Bridge v0.4.0** spotlight section linking to `mycyg/kin-phone-bridge`.
- **Strip internal delivery tracking fields from `/api/kin/contact` and `/api/kin/contact/delivery` responses** (`kin/src/contact/index.ts`, `kin/test/ui-wave4.test.mjs`):
  - Omit `sourceIds`, `sensitiveSourceIds`, `pendingCore`, `written`, `references`, `requiredFiles`, and `directDesktop` from wire delivery summaries while keeping all UI-rendered fields (`partCount`, `name`, `state`, `sent`, `excerpt`, timestamps, and review metadata), reducing mobile relay payload bloat by >50x.
- **Filter non-personal observation/runtime noise from person-impression incremental scans and advance across empty filtered pages** (`core/src/kin_mind/person_impressions.py`, `core/tests/business/test_person_impressions.py`):
  - Exclude external web observations (`external_material` / `kin-web-observation`), raw WeChat/computer/exploration observation dumps, internal runtime bookkeeping (`artifact-created`, `artifact-observed`, `delivery`, `task-result`, `archive-memory`), and `owner-approved-configuration` records from matching `person:person_a` as unattributed owner evidence, while preserving real conversations, extracted episodes, and diary reflections.
  - Advance past consecutive empty filtered record pages (bounded per call) during incremental scans so noise-heavy windows do not stall impression catch-up on 30-second cooldowns.

- **Deduplicate and coalesce phone relay weather warning alerts across reconnects and restarts** (`kin/src/phone-relay/{hot-screen,index}.ts`, `kin/test/phone-relay.test.mjs`):
  - Persist notified weather warning keys with expiry in `phone-relay-notified.json` and share dedup sets across WebSocket reconnects so reconnects, restarts, or transient stale snapshots never re-push already-seen alerts.
  - Dedupe overlapping city/district warnings by `(typeName, levelLabel)` and coalesce multiple simultaneous new warnings into a single `weather_warn` push notification.

## 2026-12-30 — Living Glass WebGL2 UI, Real-Time Weather & Astronomy, Shutter/Lit From/Orbit/Studio Enhancements, and Phone Relay

- **Living Glass real-time WebGL2 UI & dual-track shell** (`kin/src/client/lg/**`, `kin/src/lg-styles/*.css`, `kin/assets/scenes/**`, `kin/src/{scenes,appearance}.ts`, `kin/src/client/{Page,index,api}.tsx`, `kin/build.mjs`, `kin/test/{lg-astronomy,lg-engine,lg-primitives,ui-living-glass}.test.mjs`, `kin/dev/check-living-glass.mjs`):
  - Add full real-time WebGL2 HDR multi-light scene relighting (`6` unpacked seasonal scenes with desktop & `1440x900` mobile WebP tiers served via `scenes.ts`), `35` dynamic volumetric weather effects, `4` seasonal particle systems, refracting glass panes, ray-traced Glass Bead, `webglcontextlost` fallback, and Scheme A Chinese editorial typography (`Bodoni`/`Songti SC`/`Kaiti SC`/`PingFang SC`).
  - Ship all four Living Glass views (`Presence`, `Almanac`, `Studio`, `Settings`) plus singleton 3-detent `Dialogue` behind `appearance.uiShell` (`'classic' | 'living-glass'` and `?shell=living-glass`), preserving heartbeat countdowns, mood/drive dimensions, Creations/Outing/Memes/Diary/Letters/Dreams/Traits, Calendar/Bayesian Cycles/Memories/People/Impressions, Swarm Studio, and all channel/archive/health controls.
- **QWeather domestic 35-weather, Open-Meteo fallback, offline astronomy, and zero-KV-cache-busting ambient injection** (`kin/src/{weather-qweather,weather-openmeteo,astronomy,ambient,preset}.ts`, `kin/src/{heartbeat,index,contact/draft,contact/proactive,steward/explore,mcp-bridges/index}.ts`, `kin/test/ambient-weather.test.mjs`):
  - Add QWeather (`X-QW-Api-Key` and Ed25519 JWT over custom API Host) with `0.01°` outbound coordinate coarsening, automatic Open-Meteo fallback, offline sunrise/sunset/twilight/8-phase moon calculations, `phone_location` read-only bridge consumption, and append-only/slot-0 ambient context injection without mutating static system prefixes.
- **Shutter off-the-record chat, Lit From provenance, Orbit day-timeline, read-only Owner State, Studio weave/unseal/micro-actions, and TLS-pinned Phone Relay** (`core/src/kin_mind/{day_timeline,owner_state,provenance,desire_archive,host}.py`, `kin/src/{ephemeral-chat,provenance,cursor,calendar,health/index,channels/*,steward/{blind,orchestrator,room,work}}.ts`, `kin/src/phone-relay/*`, `core/tests/business/test_day_timeline_and_owner_state.py`, `kin/test/{ephemeral-and-provenance,studio-weave-and-micro,phone-relay}.test.mjs`):
  - Add zero-persistence SSE Shutter (`POST /api/kin/chat/ephemeral`), Lit From memory provenance (`GET /api/kin/chat/provenance`, `exclude`, `chat/message-memory`), `day-timeline`, read-only `owner-state`, Studio `work/unseal`, `RoomEvent.weave` / `work_weave`, `work/{archive,rename,cancel-run}`, generation-scoped `alwaysAllow` (blocked on `tainted` & high-risk approvals), timed `health/freeze` (`until`), Calendar routine `skip-next` & multi-day `until`, `desires/archive`, read-only `channels/test`, and outbound TLS-pinned WebSocket/long-poll Phone Relay for the Android Living Glass client.

## 2026-12-29 — Wire play energy cost for playful explorations

- **Charge `costs.play` instead of `costs.explore` for `play` explorations across start, settlement, and crash recovery** (`core/src/kin_mind/{energy,exploration,host}.py`, `core/tests/business/test_energy_rhythm.py`):
  - Allow `"play"` alongside `"work"` and `"explore"` in `energy.execution()` and `energy.reconcile_executions()` so playful outings deduct `costs.play` while keeping `DEFAULTS` unchanged.
  - Add `exploration_energy_kind()` in `exploration.py` and persist `energy_kind` on execution start so `Explorations.run()`, `_settle()`, `reclaim_dead()`, and `host.py` `recover` consistently use `"play"` for `exploration_target == "play"` and `"explore"` for `"knowledge"` / `"computer"`, while preserving pre-upgrade in-flight `"play"` rows that started under `"explore"` without double-charging.

## 2026-12-28 — Heartbeat External Status, Balanced Play/Curiosity, 4 GiB Creation Workbench, and Swarm Live Worker UX

- **External bridge error surfacing, JSON-aware state diffs, and strictly read-only `kin_external_status` in background explorations** (`kin/src/mcp-bridges/index.ts`, `kin/src/steward/{helpers,explore}.ts`, `kin/src/{heartbeat,index,contact/proactive}.ts`, `kin/test/{mcp-bridges,background-awareness}.test.mjs`):
  - Surface sanitized `isError: true` total background poll failures in `state.lastError` / `statuses()` / `health.json` with transition-throttled logging while preserving foreground `callTool()` sanitization.
  - Add JSON-aware `normalizeExternalTextForDiff()` / `detectExternalContextChanges()` (ignoring volatile timestamp/sync-age keys and plain-text sync churn) plus per-item `bgBaseline` retention across partial poll failures, emitting compact `external_context.changes` into reviews, explorations, and `backgroundSummary()`.
  - Expose host-gated read-only `kin_external_status` (`list` / `snapshot` / `call`) to exploration helpers exclusively for `background.enabled` bridges with strict read-only tool & `api` endpoint/body allowlists, recording `external_reads` and forwarding `external_tools_enabled`.
- **Enriched `wechat_recent_chats` previews, balanced heartbeat curiosity/play prompts, and interest-slot priority ordering** (`core/src/kin_mind/{appraisal,play,dsh_executor,exploration,host}.py`, `core/src/kin_mind/wechat_archive/{events,service}.py`, `core/tests/{test_wechat_recent_chats,business/test_background_awareness}.py`):
  - Include sanitized `latest_preview` snippets in `recent_chats` snapshots and two-phase budget compaction (`<= 260` tokens), preserve `external_context.changes` in `compact_external_context()`, and wire `external_tools_enabled` + conditional `kin_external_status` guidance and non-citable `external_reads` capture in `dsh_executor.py`.
  - Rebalance heartbeat/play prompts so curiosity about computer work, WeChat chats, phone/watch/home state, self-directed play/creations, and quiet rest are co-equal optional tendencies, and fix `_select_shown_interests()` to preserve descending priority order for reserved `chat`/`persona` slots.
- **Autonomous creation complexity upgrade, 4 GiB workbench with APFS CoW, and Python memory guardrails** (`core/src/kin_mind/{creation,plans}.py`, `kin/src/steward/{create,ephemeral-runner}.ts`, `core/tests/business/test_creation_complexity_upgrade.py`, `kin/test/creation-upgrade.test.mjs`):
  - Raise creation limits to 48 files (including `ephemeral-runner.ts` schema-aware cap) and 4 GiB total/seed caps using APFS `COPYFILE_FICLONE` with fallback, adding chunked streaming SHA-256 hashing and O(1)-RAM large-file text/image inspection guardrails (`>16 MiB` bounded UTF-8 sampling, `>32 MiB` streaming header checks).
  - Support multi-step DIY workbench continuation with non-clobbering `_upstream/<stepId>/` collision preservation, rollback on seed copy failures, and `SensitiveRefStore` `beginWriting`/`finishCreation` tracking so unchanged seeded files are purged cleanly on upstream source deletion.
- **Swarm live worker UX and single-flight adaptive polling** (`kin/src/steward/{live-runs,orchestrator,work}.ts`, `kin/src/client/{api,Now,Page}.tsx`, `kin/src/client/steward/{SwarmStudio,Work,work-helpers,brand-icons}.*`, `kin/src/client/{kin,steward}.css`, `kin/test/{swarm-lifecycle,ui-upgrade-client}.test.mjs`):
  - Publish live specialist/worker state from dispatch through CLI/DSH activity streaming (`displayState()`, `clearNote()`, `lastActivityAt`, pre-send review phase) and render pinned live status banners, active roster indicators, and live elapsed timers across `SwarmStudio`, `Work`, and `Now` (respecting `prefers-reduced-motion` and blind-round concealment).
  - Add per-route single-flight auto-polling in `useApi()` (preventing slow `>1.5s` response drops while keeping stale-response protection on manual reload/route switches) with adaptive active/idle polling cadence.

## 2026-12-28 — Recipe Speaker Provenance, Prompt De-overfitting, UI Refresh, and Rejected Procedure Evidence Pruning

- **Prevent rejected (`applied=False`) procedure outcomes from invalidating active methods or bypassing dedup via aliases** (`core/src/kin_mind/procedures.py`, `core/tests/business/{test_continuity_cache_and_fixes,test_memory_learning}.py`):
  - Prune exclusive `evidence` refs of rejected outcomes in `prepare_replay()` -> `apply(conn)` (preserving slim `evidence_refs.as_stored` shape and explicit/surviving refs) and sync the derived `records` row plus `evidence`/`dependencies` join tables so editing or deleting a rejected case never flips an `active` procedure to `needs_review`.
  - Persist canonical `not_applied_outcomes` (`(case_id, source_id)`) alongside `not_applied_result_ids` and filter resubmissions in `Procedures.propose()` across all alternate valid internal IDs (`runtime_<hash>`, `artifact-created`, `plan_run` vs `:result`), while stripping internal `not_applied_outcomes` from `Procedures.read()`.
- **Separate `owner` vs `kin` speaker provenance, refresh `RecipeChip` on async updates, and remove domain examples from Recipe prompts** (`kin/src/steward/{recipes,work}.ts`, `kin/src/client/{api.ts,steward/SwarmStudio.tsx}`, `kin/test/{resilience-goal-recipes,swarm-v3-wiring,ui-upgrade-client}.test.mjs`):
  - Tag verified owner utterances (`room` `owner`, session `user`/`kin-channel`, `item.replies`) as `speaker: 'owner'` and worker relay instructions (`agent-message`) strictly as `speaker: 'kin'`; never count `agent-message` as owner corrections/turns and skip user-correction detection/distillation on Kin-only sessions.
  - Increment `Work.recipeRevision` when `settle()` or async `scheduleRecipeCorrectionCheck()` updates `recipeSignals` and trigger `RecipeChip` `reload()` via existing `api/kin/work` polling while preserving `saved` state.
  - Remove all hardcoded clinical/editorial/presentation/greeting examples from `buildCorrectionDetectPrompt()`, `buildCorrectionDistillPrompt()`, and `buildRecipeSkillPrompt()`, leaving purely domain-agnostic abstract criteria and tightening `reason` anti-hallucination so error descriptions are not copied into `reason`.

## 2026-12-27 — Procedure Replay Cleanup, Candidate Surfacing, and Recipes LLM Correction Distillation

- **Strip rejected `applied=False` procedure outcomes and improve candidate visibility** (`core/src/kin_mind/{procedures,appraisal,decision_context}.py`, `core/tests/business/{test_continuity_cache_and_fixes,test_memory_learning}.py`):
  - Remove `applied=False` `result_id`s from `mind_procedures` `result_ids` / `outcomes` after replay while preserving `mind_procedure_history` and applied `mind_procedure_trials`, record `not_applied_result_ids` via `evidence_refs.as_stored`, prevent resubmission loops in `Procedures.propose()`, and exclude them from `appraisal_procedure()`.
  - Extend `reviewing_result` to cover `exploration-result` and `plan-review` (plus merged result events), prioritize `active` procedures ahead of candidates in `Procedures.read()`, and lexically surface older relevant candidates within the bounded appraisal window on result turns (strictly read-only, zero auto-scoring, preserving idle/chat KV-cache prefix).
- **Recipes background LLM correction detection and filtered correction distillation** (`kin/src/steward/{recipes,work}.ts`, `kin/test/{resilience-goal-recipes,swarm-v3-wiring}.test.mjs`):
  - Keep deterministic structural recipes and `computeSessionSignals()` intact as offline fallback while adding a non-blocking once-per-generation background model correction check (`detectCorrectionsWithModel`) at `settle()` cached onto `item.recipeSignals` (catching natural corrections without regex keywords and rejecting casual regex false positives; zero LLM calls on `GET /api/kin/skills/recipes`).
  - Add a lightweight correction distillation step on `POST /api/kin/skills/recipes` via trusted `taskText` with local path/secret/budget sanitization, strict 3-way scope filtering keeping only `reusable_workflow` for `SKILL.md` (discarding `personal_preference` and `one_off_task` with zero Core dual-writes), empty `reason` / optional `previousApproach` preservation (no hallucinated rationale), abstraction/de-identification rules, and graceful structure-only fallback.

## 2026-12-27 — Verify procedure use before learning from outcomes

- Keep successful tasks and autonomous plans as evidence. A matching title, tool or goal can no longer certify a method. Appraisal links relevant outcomes, and replay checks actual use separately from success across independent cases.
- Recheck older activations based on automatic matches on store initialization. Keep proposals, original trials, counterexamples and independently validated methods.
- Keep renewed lease deadlines identical in the run and its JSON copy on SQLite versions that round REAL values.
- Restore the proactive draft and interrupted streaming scenarios in the stop check by providing a test data directory and starting the retry scenario with a new user input.
- Pass the IPv6 loopback exclusion to Python in HTTPX's accepted form so DSH proxy settings do not break appraisal. Wait for the test worker's signal handler before timing out its first stalled request.
- Close stdin without a write for commands with no input. A fast successful CLI exit can otherwise race the empty write and surface a spurious EPIPE.

## 2026-12-26 — Swarm Claude OAuth Refresh, 5-Min Silence Timeout, Agy Auto + Kin Approval, and MCP Bridge Session Recovery

- **Claude CLI 401 classification and scoped Seatbelt OAuth refresh** (`kin/src/steward/backends.ts`, `kin/test/swarm-backends-auth-agy.test.mjs`):
  - Classify terminal `stdout`/`stderr` auth errors (`401`, `OAuth access token has expired`, `Failed to authenticate`, `Re-authenticate`, etc.) as `auth-required` before checking `permission-denied`, including `code === 0` JSON `is_error: true` results in `runSpecialist()`.
  - Add tightly scoped Seatbelt `file-write*` prefix rules for `claude-cli` OAuth refresh locks/credentials (`~/.claude/{.oauth_refresh.lock,.storage-write.lock,.credentials.json,.set-aside-}` and `~/Library/Keychains/{login.keychain,.fl,lck~}`) so expired OAuth access tokens refresh and persist inside the sandbox while keeping `history.jsonl`, `plans`, `sessions`, `projects`, `settings.json`, `~/.claude.json`, `metadata.keychain-db`, `dataDir`, and other home directories strictly isolated.
- **5-minute CLI silence timeout, `@agy` `--mode auto`, and Kin approval routing** (`kin/src/steward/{backends,orchestrator,orchestrator-config}.ts`, `kin/test/{orchestrator,swarm-failure-retry-and-prompt}.test.mjs`):
  - Raise `SWARM_CLI_LIMITS` from `{ silenceMs: 120_000, stallMs: 300_000 }` to `{ silenceMs: 300_000, stallMs: 600_000 }` (5 min silence / 10 min stall).
  - Switch non-yolo `agy-cli` write runs from `--mode accept-edits` to `--mode auto` under outer Seatbelt confinement (keeping read-only runs on `--mode plan` and `--dangerously-skip-permissions` yolo-only) and filter `.gemini/antigravity*` Seatbelt state logs before health classification.
  - Route `kin-approve` with explicit `kinApprovalPolicy` (`commander-full` / `safe-auto`), preserve `escalate` via `waitForHuman` instead of turning it into `permission-denied`, add `work_room_relay` to `workspaceAsk`, and treat `auth-required` as permanent with clear non-permission-denied diagnostics.
- **Streamable HTTP MCP bridge session-expiry recovery and background polling** (`kin/src/mcp-bridges/index.ts`, `kin/test/mcp-bridges.test.mjs`):
  - Add monotonic `sessionEpoch` coalescing and transparent single-retry session re-initialization on stateful HTTP 404 / session-error 400 in `listTools()` and `executeTool()` (without replaying stateless 404s or timeouts), isolating caller `AbortSignal` from shared `initialize`.
  - Run per-bridge background `poll()` calls sequentially respecting `bridge.timeoutMs` (avoiding serialized upstream starvation and 3x stale-session rejections), short-circuit on `initialize` outage, and update `state.lastError` atomically so partial reachability and recovery clear stale health warnings.

## 2026-12-26 — Claude Desensitization Hardening from Live Autonomous Stress Testing

- **Code-file UI language preservation, preview confirmation ergonomics, watermark stripping, and cross-file alias seeding** (`kin/src/steward/{claude-neutral,host-staging,orchestrator}.ts`, `kin/test/claude-desensitize-and-coordinator.test.mjs`):
  - Pass `isCodeFile: true` into semantic `restore()` for code/UI/config files so Chinese JSX/HTML UI copy and comments stay in Chinese (never translated to English by `keep-english`), and instruct restore to keep overseas-only regulatory compound terms (e.g. `US FDA 510(k)`, `CMS Medicare Part B`) untouched in `driftWarnings` instead of fabricating hybrid terms.
  - Allow `work_call_specialist` / `work_room_relay` confirmation via `claudePreviewId` with omitted `prompt` (or matching `sanitizedPrompt`) without burning the preview when `useWorktree` preconditions fail.
  - Seed the scope alias ledger sequentially from the first config/text file in `syncClaudeWorkspaceDir` before fanning out remaining files concurrently (so shadow docs, code, and binary briefings share consistent aliases even when the prompt itself contains zero sensitive terms), strip internal draft/confidentiality watermarks in image briefings, and log image admission errors.

## 2026-12-26 — Claude Semantic Desensitization, Isolated Shadow Workspace, Binary Briefing, Pre-Send Gate, and Settings Toggle

- **Semantic DeepSeek-Flash (`max`) forward rewrite, alias ledger, and semantic restore** (`kin/src/steward/{claude-alias-ledger,claude-neutral}.ts`):
  - Add `ClaudeAliasLedgerStore`, `detectOutputLanguagePolicy`, `fallbackRestoreClaudeAliases`, and `formatClaudeRestoreNote` in `claude-alias-ledger.ts` to keep per-work entity mappings consistent across turns, prevent collisions with real overseas entities already in the prompt (including bilingual overseas peer equivalence), track sanitized outputs for anti-reflux reads, and record domain risk flags.
  - Upgrade `claude-neutral.ts` to use official DSH `deepseek-flash` defaults (`effort: 'max'` with `max → high → low` fallback, 900s timeout, omitting hardcoded `maxTokens`/`temperature`), expand deterministic CN media/brand/pharma/regulator/ecosystem-domain/currency/timezone safety-net scanners while keeping normal Chinese clean, enforce fail-closed live review when both primary and fallback routes fail, add semantic `restore()` (`match-original` Chinese rendering, `keep-english` for explicit English/code files, `driftWarnings`, non-reversible privacy filtering, and deterministic fallback with warning on dual outage), and add goal-aware `summarizeDocument()` (PPTX/PDF/DOCX/XLSX/vision image briefing + automatic `text-paraphrase` fallback for un-rewritable non-code materials).
- **Air-tight shadow workspace, CN filename aliasing, and local Office/PDF/image extraction** (`kin/src/steward/host-staging.ts`):
  - Add `claudeWorkspaceDirFor`, `removeClaudeWorkspaceDir`, `syncClaudeWorkspaceDir` (`maxFiles = 200`, `maxTotalBytes = 4 MiB`, bounded concurrency, content-hash `fileCache`, `candidatePaths` + root-config fallback), and `collectClaudeWorkspaceChanges` so `claude-cli` executes exclusively inside a sanitized shadow workspace while Seatbelt blocks the real workspace and raw inputs directory.
  - Add local text extraction for `.pptx` (slides + speaker notes), `.docx`, `.xlsx`, and `.pdf` plus validated image magic checks, writing read-only desensitized `.summary.md` companions (ignored on shadow→real diff collection, never exposing raw binaries) and aliasing CN/entity-stem filenames across both shadow workspace and `claude-inputs`.
- **Orchestrator wiring, Kin pre-send review gate, and Settings UI toggle** (`kin/src/steward/orchestrator.ts`, `kin/src/client/steward/OrchestratorSettings.tsx`, `kin/test/claude-desensitize-and-coordinator.test.mjs`):
  - Wire scoped DS review/summarize/restore across all `claude-cli` ingress/egress paths (`prompt`, `relay`, `owner-tell`, `audit`, `polish`, `reply`, `opinion`/`blind`, MCP `onAsk`/`onStep`, anti-reflux `onReadOutput`, `continueFrom`), atomic all-or-nothing shadow→real write-batch commits with rollback on write errors and zero writes on run failure/abort, unmutated fallback to non-Claude seats, and full cleanup in `clearWork`/`purgeWork`/`forgot`.
  - Add Kin pre-send review gate (`claude_pre_send_review` / `claudePreviewId` on `work_call_specialist` and `work_room_relay`) with SHA-256 workspace/inputs staleness checks and zero duplicate DS calls on confirmation, update Kin's master prompt with pragmatic splitting, Safety domain exclusions, and post-restore localization handoff, and add the `claudeCnDesensitize` switch (default ON; full clean bypass when OFF) in `OrchestratorSettings.tsx`.

## 2026-12-25 — Fix Idle Compaction DSH v4 Log Corruption (`compaction/prune` Outside Open Turn)

- **Prevent idle compaction from pruning `tool/result` outside an open turn** (`kin/src/compaction.ts`, `kin/test/context-budget-and-bounds.test.mjs`):
  - Remove `pruneToolResults` from the idle compaction timer (`agent.status === 'idle'`), because DSH v4 lifecycle validation (`assertReleasedV4Relationships`) rejects `tool/result` surface replacements outside an open turn (`SessionFormatError: tool/result is outside an open turn`), which previously broke session resume on restart while in-turn overflow compaction (`compactIfNeeded`) continues to prune safely.
  - Add a DSH v4 lifecycle validation regression assertion (`assertReleasedV4Relationships`) on idle-compacted sessions containing oversized tool results.

## 2026-12-25 — Automatic Memory Emergence Relevance, Budget Compaction, Oversized Excerpting, and Apple MPS Stability

- **Budget accounting compaction, query-centered oversized excerpting, and admission priority** (`core/src/kin_mind/{budget_excerpt,context,adaptive_recall}.py`, `core/tests/business/{test_budget_excerpt,test_memory_emergence_integration}.py`):
  - Add `budget_excerpt.py` (`compact_budget_payload`, `excerpt_oversized_item`, `prioritize_admitted_items`) so automatic non-LLM chat context (`mode="light"`, `allow_model=False`) measures recalled items by model-visible text and attribution rather than unseen JSON provenance scaffolding (`facts.time`, `as_of`, `state_basis`, `recorded_at`, `source_age_hours`, `source_id`, `relations_available`), cutting average billed cost per recalled item in half while keeping full wire provenance intact for erasure and explicit reads (`compact_recalled=False`) unchanged.
  - Bound oversized automatic memories (>360 chars plain text or JSON objects) with query-centered excerpts (including CJK bigram fallback for unspaced queries), valid JSON preservation, `depth: "summary"` accounting, and `kin_recall` ID pointers while keeping explicit `kin_recall` / `purpose="read"` verbatim.
  - Prioritize active-matter (`priority <= 0`) and admitted recall items ahead of low-priority un-gated artifacts so trailing artifacts cannot starve relevant memories into `omitted_ids`, and fix `adaptive_recall.evidence_excerpt` falling back to empty strings on long single-paragraph records without Chinese sentence punctuation.
- **Apple MPS shared lock, RRF recency tie-break, and reranker metadata cues** (`core/src/eventmem/core/{ranking_helpers,local_embedding,retrieval}.py`, `core/src/kin_mind/recall_admission.py`, `core/tests/test_ranking_helpers.py`):
  - Add `ranking_helpers.py` (`device_lock_pair`, `serialized_inference`, `recency_rrf_boost`, `format_rerank_document`); share a single lock with `torch.mps.synchronize()` between `/v1/embeddings` and `/v1/rerank` on Apple MPS to prevent concurrent Metal command-buffer crashes while preserving independent locks on non-MPS backends.
  - Add gentle bounded recency tie-break boosting in `retrieval.candidates()` and lightweight `[YYYY-MM-DD | speaker]` prefixes on documents passed to the cross-encoder reranker without shifting cached embedding vectors.
- **Candidate pool expansion, threshold/quota tuning, desire gating, and graph noise reduction** (`core/src/kin_mind/{recall_admission,continuity_manifest,graph,context,memory}.py`, `core/tests/business/test_memory_emergence_core_rules.py`):
  - Expand `POOL["lexical"]` (`12 → 20`), lexical `eligible[:32]`, `TOP_RERANK` (`8 → 12`), and default `recall_admission_quota` (`4 → 6`) while tightening default `recall_rerank_threshold` (`0.50 → 0.60`).
  - Align `desires` matching in `continuity_manifest.py` with `concerns` (`len >= 2`, filler-filtered) and route normal desires through `recall_admission` (`POOL["desire"] = 2`) when `admission == "on"` while keeping active-matter `priority <= 0` direct.
  - Add `include_recent_fallback=False` on `graph.candidates()` / `graph.read()` for gated query-driven automatic recall so unrelated 72h nodes and old threads are not unconditionally injected.
- **Host recall-query hygiene, anti-self-recall, and automatic rendering cleanup** (`kin/src/{recall-clean,preset,render}.ts`, `kin/test/{recall-clean,memory-emergence-query,memory-emergence-render}.test.mjs`):
  - Add `recall-clean.ts` (`stripLeadingSpeakerPrefix`, `isNoiseMemoryText`, `capRenderedMemoryText`, `filterOmittedRecallIds`); strip leading speaker prefixes before phatic filtering and recall query construction (protecting URLs, Windows drive paths, clock times, ports/ratios, JSON, internal IDs, and short non-phatic `key:value` queries), expand short follow-up context to 3 prior turns / 280 chars, and deduplicate the last 16 spoken messages by both raw and speaker-stripped forms.
  - Filter bare internal attachment object paths and bare receipt JSON (pre-flattening), cap oversized automatic bullets at 450 chars preserving trailing `（文件路径：...）` cues, and filter `desire_` / `excludeSources` out of automatic omitted notices while passing `explicit: true` from `kin_recall` so explicit lookups remain 100% lossless.

## 2026-12-25 — Lossless Tool-Output Compaction, First-Class Attachment Path Lookup, and Swarm Dispatch / Isolation Fixes

- **Lossless JSON compaction for Core chat tools and WeChat archive queries** (`kin/src/talk/{compact,preset}.ts`, `kin/src/wechat-archive/{compact,preset}.ts`, `kin/test/tool-compaction-and-lookup.test.mjs`):
  - Add `compactChatToolOutput` in `talk/compact.ts` running after provenance harvesting (`kin.linkMessage`) and `localTimes` stamping: removes duplicated `budget_text`, `cache_hit`, `model_requests`, `instruction_authority`, `needs_review: false`, and JSONL `recorded_at`/`source_age_hours` from `read_work_history`/`read_share_history`; strips machine telemetry (`sha256`, LLM `usage`/`provider`, `lease_until`/`fence`) and list-view `state_meanings` from `read_autonomous_plans` while keeping latest receipt, hoisting omitted artifact paths and `@kin-ref:` tokens, and preserving full receipts/history on `identifier`/`history` detail queries; strips empty `replies: []`/`cursor: null` from `read_diary`; and trims `scope`/`profile_version`/`detail_tool`/`needs_review: false` from `read_affective_state` while keeping `revision`, `agent_version`, and `conversation_habits.revision` intact.
  - Add `compactArchiveResult` in `wechat-archive/compact.ts` running after `kin.linkMessage` and `citableLocator`: hoists uniform `conv_name` on `thread`, strips `null`/`""`/`[]`/`is_owner: false`/`kind: "text"`/`create_time`/`sender_person_id` while keeping `msg_id`, non-empty `file_path`/`file_name`/`media_summary`/`quote`, `locator`, and `history_scanned`; summarizes `events` list items (`timeline_count`, `latest_timeline`, `detail_hint`) while preserving complete `timeline` in `event_detail`.
- **`kin_conversations` noise filtering, default path compaction, and `attachments: true` lookup** (`kin/src/contact/{look-compact,look,index,preset}.ts`, `kin/test/tool-compaction-and-lookup.test.mjs`):
  - Filter accepted ephemeral `voice` TTS and `stickerId` meme copies from default `kin_conversations` attachment dumps, keep all abnormal deliveries plus the newest 3 non-duplicate attachments with a truthful omitted count and `attachments: true` lookup hint, fold older inline paths while preserving the newest 4 lines verbatim, compact same-day timestamps, and preserve display filenames (`[文件：...]`) in inbound attachment search indexing.
  - Add dedicated `kin_conversations(attachments: true, who?, query?, limit?)` full-path lookup mode (supporting omitting `who` to search across all conversations without dialogue noise) and cross-reference the lookup entry across `kin_send_file`, `kin_sticker_save`, and `kin_conversations`.
- **Lossless whitespace minification for external MCP bridges (`ext_*`)** (`kin/src/mcp-bridges/{minify,preset}.ts`, `kin/src/preset.ts`):
  - Add `minifyMcpJsonResult` to losslessly strip JSON formatting whitespace (both multi-line pretty-printed and single-line spaced JSON, preserving exact 64-bit integer literals and every key, boolean, `null`, and array without truncation) and add a brief `PRESENCE` cue to prefer lightweight overview endpoints for passive status checks.
- **Swarm dispatch room truthfulness and `kin-swarm-isolated` tool isolation** (`kin/src/steward/orchestrator.ts`, `kin/test/swarm-dispatch-and-isolation.test.mjs`):
  - Defer `@specialist` dispatch announcements in `orchestrator.ts` until after workspace lock acquisition (and guard against duplicate announcements on transport retries) so `workspace-parked` cancellations never leave phantom `@specialist` messages in the room, and emit a concise `kind: 'status'` room note when an announced run finishes non-completed outside work stop/generation changes.
  - Enforce an allowlist root wrapper + `agent/request` tool filter for `kin-swarm-isolated` child sessions so host-injected tools registered directly on `agent.ctx.tools` (such as `cua_run_code`) never leak past `agentTools.restrict()` to isolated specialists.

## 2026-12-25 — Prompt-Cache Stability, Front-Desk Chat Slimming, Context & Tool Bounds, and Dynamic Idle Compaction UI

- **MCP bridge catalog pinning against transient disconnects** (`kin/src/mcp-bridges/{index,preset}.ts`, `kin/test/mcp-bridges.test.mjs`):
  - Keep last-known-good discovered tools pinned in `ctx.tools` across transient discovery timeouts, disconnects, and HTTP 503s so mid-session bridge blips no longer rewrite top-level tool declarations and invalidate prefix caches, while preserving immediate revocation on 401/403 auth rejection, config/allow/deny/URL/header/pin edits, disable/delete, and explicit `onReload`.
  - Add order-insensitive schema comparison (`sameToolList`), `ToolDefinition` reuse across unchanged revisions, `refreshGen` overlap guards, and bounded `5s–60s` exponential discovery backoff.
- **Foreground chat preset slimming and host-tool isolation** (`kin/cordis.patch.yml`, `kin/src/preset.ts`, `kin/test/chat-preset-slim.test.mjs`, `kin/dev/e2e.mjs`):
  - Remove 37 unused coding/harness/terminal/workflow/plugin tools from front-desk `preset-kin` (keeping read-only `tool-fs`, `tool-web`, `kin-preset`, compaction, and lightweight `subagent`, and moving `kin-persistent-terminals` into isolated background presets `preset-kin-crew` and `preset-kin-swarm-master`).
  - Add preset-scoped filtering in `kin/src/preset.ts` hiding host-global non-chat tools (`cua`, `cua_run_code`, `chatgpt_connectors_*`, `codex_subscription_preferences`, `load_workspace_dependencies`) and the `computer-use:dsh-cua` prompt section from `preset-kin` only, while tightening `preset-kin`'s idle/overflow `tool-result-pruner` to `4096 / 2048 / 512`.
- **Context bounds, idle compaction tuning, recall trimming, and parallel read-only tool guidance** (`kin/src/{model-budget,compaction,preset,render,index}.ts`, `kin/src/contact/preset.ts`, `kin/src/wechat-archive/preset.ts`, `kin/src/steward/preset.ts`, `kin/src/talk/preset.ts`, `kin/src/client/{api.ts,Settings.tsx}`, `kin/test/{context-budget-and-bounds,ui-upgrade-client,runtime-wave2}.test.mjs`):
  - Lower `IDLE_COMPACT_TOKENS` from `256_000` to `168_000` (keeping `IDLE_COMPACT_MS` at 1 hour), flush durably when idle tool-result pruning alone satisfies the threshold, and expose `idleCompactMs` in `GET /api/kin/settings` so `Settings.tsx` renders idle compaction duration and threshold dynamically.
  - Bound default tool return sizes (`kin_conversations`, `kin_wechat_*`, `kin_work`, `read_autonomous_plans`, `read_work_history`, `read_share_history`) with JSON-safe truncation preserving explicit pagination and erasure provenance `rests`, tighten warm `recallBudget` (`1800 / 4000`), filter short phatic banter bursts, guard against minor person-impression re-injection churn (ratio + absolute delta caps), and add parallel read-only tool-call batching guidance to `PRESENCE`.

## 2026-12-25 — Kin v3 Full-Stack Upgrade: Lossless Compaction, Channel & Execution Resilience, Swarm v3 Checkpoints/Goals/Recipes, Mind Chronology/Sleep, and Rearview/Ledger Observability

- **Wave 1 — Lossless compaction resilience, channel integrity, and execution retry/nudge guards** (`kin/src/{compaction,compaction-identifiers,compaction-archive,compaction-audit,compaction-markers,compaction-text,mentions,retry-budget,announced-next-step,models,preset,index}.ts`, `kin/src/channels/{wechat-ref,wechat,feishu,index,store}.ts`, `kin/src/contact/{conversations,deliveries}.ts`, `kin/test/{compaction-resilience,wechat-ref-and-mentions,resilience-goal-recipes}.test.mjs`):
  - Add `<identifiers>` pre-extraction, atomic per-identifier deduplication across compaction rounds, post-compaction gap audit (`compaction-audit.ts`), bounded on-disk lossless archive (`compaction-archive.ts`) with `kin_archive_read` tool + one-shot post-compaction resume nudge + `onForgot()` erasure fanout, and internal marker stripping (`compaction-markers.ts`) with truthful truncation metadata flipping.
  - Add lossless full-field `uint64` JSON parsing (`parseWeixinJson`) and persistent atomic bidirectional `RecentTextStore` (`0o600`, zero platform ID leakage to models) for WeChat quotes/references (`wechat-ref.ts`), offline WeChat erasure fanout (`WeChat.eraseOfflineRequests`), optional Feishu `replyInThread` (default `false`) with `thread_id` propagation, CJK/Thai/emoji/full-width longest-match `@` mention parsing (`mentions.ts`), and 10-minute character-bigram ≥ 0.7 duplicate-reply guard in `contact/conversations.ts`.
  - Add bounded exponential retry budgets (`GenerationRetryBudget`, `TransportRetryTracker`, permanent vs. retryable `classifyTransportError`) wired into `models.ts` and `orchestrator.ts` (preserving `nativeId` auto-resume on transient drops and neutral English wrappers for `claude-cli`), plus bounded `announcedNextStep` nudging when a worker announces a next action without invoking tools.
- **Wave 2 — Swarm v3 orchestration: shadow Git checkpoints, read-only conflict & opt-in worktree hygiene, independent Goal judge, AlertGate/replyTo, and zero-LLM Recipes** (`kin/src/steward/{checkpoints,worktree-hygiene,worktree,goal,alert-gate,recipes,orchestrator-config,orchestrator,work,preset}.ts`, `kin/src/client/{api.ts,Page.tsx,steward/OrchestratorSettings.tsx,steward/SwarmStudio.tsx}`, `kin/test/{checkpoints-and-worktree,swarm-v3-wiring,flow-unblock}.test.mjs`):
  - Add non-invasive shadow Git checkpoints (`checkpoints.ts`, isolated `GIT_INDEX_FILE` + `alternates` object store without touching main repo `index`/`refs`/`stash`, auto-snapshot before writes, diff/restore/undo routes, and erasure purge) and replace write-heavy `git merge-tree --write-tree` conflict checks with read-only `diff-tree` + cached `git merge-file -p --object-id` (`worktree.ts`), alongside opt-in idle worktree cleanup (`autoCleanupWorktrees`, default `false`, strictly no `--force`, skipping dirty/untracked/active trees in `worktree-hygiene.ts`).
  - Add independent fast-model `Goal` completion judging (`goal.ts`, retrying only the judge on `unavailable` with `30s → 2m → 8m` backoff up to 3 failures before pausing, never spinning workers on judge outages) and pure-function non-stacking `Loop` scheduling with 7-day / 200-run expiry.
  - Wire `sourceMessageId` / `replyTo` provenance on `Work` notices, host-paced `AlertGate` debounce (`20s` startup settling, `120s` post-work blocked window, `60s` done cooldown) + `gist()` single-line notification previews, room anti-chatter completion silence guidance, and zero-LLM `Recipes` detection (`recipes.ts`) surfacing one-click `SKILL.md` synthesis cards after confirmation.
  - Replace hardcoded date in `test/flow-unblock.test.mjs` reminder scheduling assertion with a dynamic future timestamp.
- **Wave 3 — Mind 4-date chronology, graceful embedding degradation, and 3-tier Memory Sleep** (`core/src/kin_mind/{chronology,embed_resilience,memory_sleep,erasure,maintenance,host}.py`, `core/tests/test_chronology_sleep_resilience.py`):
  - Add `chronology.py` enforcing strict separation of `sent_at`, `event_date`, `due_date`, and `completed_date` (rejecting `completed_date` on non-completed states and verifying verbatim quote substrings against human source text) backed by SQLite triggers for automatic cascade deletion on `records` removal and `erasure.py` dry-run/write support.
  - Add `embed_resilience.py` so missing or failing local embedding models never drop raw records or mark failed/skipped turns as `extracted`, queuing pending embeddings with bounded backoff and surfacing `embed-status` warnings in Kin Health.
  - Add `memory_sleep.py` 3-tier funnel (exact dedup → semantic merge → bounded soft-archive with restorable snapshots and expiry) exposed via resident Core actions (`memory-sleep-preview` dry-run, `memory-sleep-run`, `memory-sleep-restore`, `embed-status`, `temporal-facts-upsert`, `temporal-facts-query`) and idempotent schema init in `maintenance.py`.
- **Wave 4 — Rearview closed-vocabulary observability, frontend `ThreadStateLedger`, and postmortem regression guardrails** (`kin/src/health/{rearview,checks,index}.ts`, `kin/src/client/{threadLedger.ts,Chat.tsx,RichText.tsx,Health.tsx,Channels.tsx,World.tsx}`, `kin/test/rearview-and-ledger.test.mjs`, `docs/postmortem/README.md`, `kin/scripts/postmortem-check.mjs`):
  - Add `RearviewLedger` with fail-closed waypoint vocabulary, monotonic receipt downgrading (`ok → warn → fail`), `onForgot()` local-reference redaction, and sanitized zero-local-ref export routes surfaced in `Health.tsx`.
  - Add merge-only `ThreadStateLedger` (`threadLedger.ts`) with stable `SendKey` optimistic reconciliation, `reason !== 'reset'` turn-completion gating, and unified internal-marker stripping in `RichText.tsx`, plus Channel/World UI surfaces for Feishu thread replies, Memory Sleep preview/run/restore, and Recipe skill prompts.
  - Establish `docs/postmortem/README.md` (10 Kin architectural guardrails) and `kin/scripts/postmortem-check.mjs` changed-file guardrail scanner.

## 2026-12-24 — Background Awareness: Owner/Group Chat Windows, Authorized WeChat Recent-Chats Cue, and Widened Read-Only External Context

- **Richer owner/group chat windows and WeChat `recent_chats` snapshot** (`core/src/kin_mind/{companion_host,decision_context}.py`, `core/src/kin_mind/wechat_archive/{__init__,events,service}.py`, `core/tests/test_wechat_recent_chats.py`, `core/tests/business/test_owner_context_awareness.py`):
  - Expand `companion_host.py` per-role `recent_dialogue` windows (`person:person_a` unchanged, co-owner up to 8 turns, bound groups up to 6 turns, contacts up to 4 turns, preserving `source_id` provenance) and wire deduplicated `owners_recent_dialogue` into `decision_context.execution_brief()` and `shown` provenance so autonomous exploration and reviews stay aware of recent owner and group conversations.
  - Add `build_recent_chats()` (`events.py`) and read-only `op="recent_chats"` (`service.py`), surfacing up to 6 authorized WeChat conversations across both `query` and `memory` tiers (including un-eventized `query`-tier chats) with owner-first ranking, tombstone exclusion, `wxid_`/`@chatroom` scrubbing, and `_observe` lineage traversal without altering `build_pulse()`.
- **Fail-closed background awareness compaction, widened read-only `external_context`, and exploration erasure lineage** (`core/src/kin_mind/{appraisal,conflicts,exploration,dsh_executor,host,play}.py`, `core/tests/business/test_background_awareness.py`):
  - Widen non-citable read-only `external_context` snapshots (up to 10 items) and add `compact_wechat_recent_chats()` (<= 260 serialized tokens) with fail-closed `tier in {"query", "memory"}` and clean `conv_id` validation across `appraisal.py`, `host.py`, `exploration.py`, and `dsh_executor.py`, preserving KV-cache static `block[0]` prefixes, volatile ordering, `recipient_targets.*.recent_dialogue` erasure lineage and `for_model` scrubbing, `person:person_a` crowded-out fallback, and `target == "knowledge"` WeChat isolation.
  - Record `wechat_recent_chats` into `exploration.py` `pulse_dependencies` when `wechat-archive.sqlite3` is present so stale/revoked/purged snapshots are rejected pre-run, mid-run revokes/purges withhold outputs, and post-commit `wechat-archive-purge` erases derived exploration reports.
- **Host snapshot caching, mid-await authorization guards, and dynamic WeChat guidance** (`kin/src/{heartbeat,index}.ts`, `kin/src/contact/proactive.ts`, `kin/src/steward/{explore,helpers}.ts`, `kin/src/wechat-archive/{index,preset}.ts`, `kin/test/background-awareness.test.mjs`):
  - Add `recentChatsSnapshot()` to `wechat-archive/index.ts` with revision-keyed caching, single-flight deduplication, and invalidation on sync/authorization/purge changes (leaving `pulseSnapshot()` and `READ_OPS` unchanged), and update `wechat-archive/preset.ts` with dynamic owner/owners wording for on-demand `query`-tier lookup.
  - Forward `wechat_recent_chats`, `wechat_events_pulse`, `wechat_archive_enabled`, and `external_context` from `heartbeat.ts`, `contact/proactive.ts`, and `steward/explore.ts` (preserving `Heartbeat` positional compatibility and tightening non-empty `conversations` checks), re-checking authorization after async awaits (`reviewTargets()`, snapshot fetches) to close mid-await de-authorization races.

## 2026-12-24 — Verified Exploration Link Sharing in Proactive Drafts and Recall Rendering

- **Read-only `exploration-links` Core action and public URL sanitization** (`core/src/kin_mind/{activities,host}.py`, `core/tests/business/test_exploration_links.py`):
  - Add `clean_shareable_url()` and `exploration_links()` in `activities.py` and register read-only `exploration-links` in `RESIDENT_ACTIONS` and `RECIPIENT_ACTIONS` in `host.py` so Host can resolve verified public URLs from `kin-exploration` records (`exploration_ids` / `source_ids`) purely from stored blobs without reading `sources.metadata` or exposing receipts.
  - Enforce full erasure and provenance checks (`scope`, `namespace='kin-exploration'`, `deleted=0`, live root record, `tombstoned()`, non-resurrecting `mind_explorations.source_id` pointers, `ACTIVE_VIEW.visible_id`, and raw/percent-encoded `[已删除]` rejection) alongside strict URL sanitization (single/nested `r.jina.ai/` and YouTube `/oembed?url=` unwrapping, trailing punctuation and unbalanced bracket trimming, and rejection of non-HTTP schemes, local paths, embedded credentials, loopback/private/link-local/reserved IPv4 & IPv6 addresses, and static asset/oembed URLs).
- **Proactive exploration link surfacing, recall rendering, and erasure-safe delivery lineage** (`kin/src/contact/{links,draft,proactive}.ts`, `kin/src/render.ts`, `kin/test/exploration-links.test.mjs`):
  - Add `links.ts` (`cleanShareableUrl`, `unwrapProxyUrlsInText`, `rankShareableLinks`) with matching URL sanitization parity, wire `Proactive` to fetch and rank verified exploration links from `wish.exploration_id` / `wish.activity_ref` / `wish.evidence[].source_id` / `wish.source_ids` / `wish.evidence_ids` (skipping Core when empty, isolating errors, and filtering `deliveries.erased` pre- and post-query), and merge contributing link `sourceIds` into both `read.shown_ids` and `delivery.sourceIds`.
  - Surface optional verified links (`Occasion.links`) in `draft.ts` with natural plain-text bare-URL guidance (never mandatory and never Markdown-wrapped) and update `render.ts` (`formatWebSources`) to display sanitized exploration `sources` URLs while continuing to skip internal `receipt` fields even under `any=true`.

## 2026-12-23 — Lively Swarm Coordinator Upgrade, DeepSeek DSH Seat Support, and Full-Path Claude CN Desensitization

- **Option A lively Swarm coordinator prompt, skip-audit craft flow, and DeepSeek UI label** (`kin/src/steward/{orchestrator-config,orchestrator,create}.ts`, `kin/src/client/steward/brand-icons.tsx`, `kin/test/claude-desensitize-and-coordinator.test.mjs`):
  - Upgrade `orchestrationPrinciple` default, `buildMasterPrompt()`, and exported `liveSwarmCreationBriefFor()` with Kin's lively director framing: delegate frontend, 3D cards, interactive toys, code/scripts, image generation, and heavy research to craft-matched specialists rather than grinding solo, skip formal Codex audits on pure entertainment/3D-card crafts (`work_run_gate({ action: "skip" })` or direct wrap-up in creation mode) while keeping independent gating for serious engineering deliverables, and preserve KV static-prefix ordering, `quotaAwareDispatch` guidance, and conditional `claude-cli` rule anchors.
  - Register `deepseek: 'DeepSeek'` in `brand-icons.tsx` alongside existing `deepseek` brand detection for native `dsh-route` DeepSeek seats.
- **Full-path `claude-cli` CN identity desensitization, always-on DeepSeek-Flash pre-review, and structural isolation** (`kin/src/steward/{claude-neutral,backends,mcp-server,host-staging,quota,orchestrator-config,orchestrator,work,second-opinion}.ts`, `kin/src/client/{api.ts,steward/OrchestratorSettings.tsx}`, `kin/test/{claude-desensitize-and-coordinator,orchestrator}.test.mjs`):
  - Add `claude-neutral.ts` (`scanClaudeCnIdentityLeaks`, `resolveDesensitizeRoute`, `createClaudePayloadReviewer`) and optional config fields (`claudeCnDesensitize`, `claudeSensitiveTerms`, `claudeDesensitizeModel`, with element-wise array receipt validation in `OrchestratorSettings.tsx` and typed fields in `api.ts`): normal Chinese passes cleanly unmodified, while CN platforms/enterprises/locations/non-RFC5737 IPs/`.cn` domains/host paths/custom terms are reviewed by `deepseek-flash` (with SHA-256 LRU caching and `kin/task` fallback) for natural same-language semantic rewrites (no `{{PLACEHOLDER}}` tokens) and fail-closed deterministic verification. Non-Claude backends (`codex-cli`, `agy-cli`, `dsh-route`, `kin-ephemeral`) never invoke desensitization.
  - Harden M1–M3 isolation exclusively for `claude-cli`: neutralize `LANG`/`LC_ALL`/`TZ` in `childEnvironment`, add `--setting-sources user` in `cliArguments`, deny `~/.claude/{history.jsonl,plans,sessions}` (and `projects` when not resuming) in macOS Seatbelt `confine()`, skip unproxied direct `fetch` in `probeClaudeOAuthUsage()` when proxy env vars are set, enforce neutral English wrappers in `continueFrom`/`gate.polish`/`testSpecialist`, drop raw `parent.message` on `work_room_relay`, reject `wechat` in neutral MCP `/ask` and block cross-specialist `onReadOutput` reads, isolate `claude-inputs/<workId>` via `syncClaudeInputsDir()` (filtering `non-claude` and binary files and cleaning up on `purgeWork`/`clearWork`/`forgot`), and surface clear Chinese explanations in `work.ts` direct `@target` `tell()` and `second-opinion.ts` (blocking binary/image attachments to `claude-cli` upfront).

## 2026-12-23 — Provenance Compaction, Image Verification, Swarm Failure Visibility & Clean Retry, Prompt Cache & Emergent Recall Optimizations

- **Provenance compaction, raster/text artifact verification, and Anthropic appraisal prompt caching** (`core/src/kin_mind/{decision_context,exploration,plans,creation,appraisal,model_config,model_runtime}.py`, `core/tests/business/test_core_optimization_plan.py`):
  - Add `model_brief()` stripping bulky internal provenance arrays (`source_ids`, `record_ids`, `input_source_ids`, `shown_sources`, `evaluated_sources`, `runtime_source_ids`, `review_receipt`) from `work_history`, `share_history`, and JSON-encoded `known_evidence[].text` before passing briefs to exploration runners (after `shown` provenance is recorded), and preserve `failure_code` in `compact_plan()` and `plans._execution_view().latest_outcome`.
  - Compact `step["receipts"]` written to `mind_plans` / `mind_plan_history` via `_compact_step_receipt()` and `_minimal_erasure_sources()` (keeping full provenance on `mind_plan_runs` while retaining verified minimal DAG erasure anchors and non-`src_` IDs, and compacting `per_artifact_provenance` lists over 64 entries) so multi-round creation receipts stay small while multi-hop erasure reaches every derived copy.
  - Verify raster image artifacts (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`) via Pillow with pure-stdlib header/chunk fallback (`width`, `height`, `image_verified=True`, `content_verified=True`, rejecting corrupt/truncated files with `creation-artifact-invalid`), expand UTF-8 code/config verification suffixes, strip bulky `source_ids`/`evaluated_sources` from `review_creation_completion` `verified_artifacts`, and guide text-only completion reviews to trust host-verified image dimensions/hashes alongside creator inspection notes.
  - Add `apply_anthropic_cache_control()` (up to 4 ephemeral breakpoints on `anthropic-messages`: static `system` block list, `tools[-1]`, `block[0]`, and rolling `block[1]`/`recall_rounds` tail), preserve `cached_tokens`/`cache_read_input_tokens` in `wire_response()`, trim appraisal `works`/`shares`/`graph_candidates` and completed-row `proposed_result` bloat, skip redundant `semantic_context()` graph/work/share fetches on `memory-enrichment`, add bounded transient retries in `DeepSeek.structured()`, pool `httpx.Client` per thread/origin in `model_runtime.py`, and report actual `provider_id`/`effort` on timeout `failure_receipt`.
- **Emergent memory (`浮现记忆`), batched `source_facts`, revision-keyed vector reuse, and hot-path SQL/lock/pooling optimizations** (`core/src/kin_mind/{memory,recall_facts,context,continuity_manifest,adaptive_recall,recall_admission,moment,state}.py`, `core/src/eventmem/core/{db,providers,retrieval}.py`, `core/tests/business/test_recall_and_memory_perf.py`):
  - Strip `input_source_ids`/`shown_sources` and artifact provenance arrays from `SourceInput.text` in `memory.ingest()` while preserving `derived_from`/`shown` edges and full `mind_runtime_events.data`.
  - Replace per-ID N+1 SQL queries in `recall_facts.source_facts()` with 400-ID chunked queries and per-connection `sqlite_master` table caching (via weakref-capable `_Connection`), reuse pre-built `graph_items`/`node_items` in `ContinuityManifest.select()` and single `graph.read()` in shadow mode, defer `AdaptiveRecall` `record_item()` materialization until after RRF pruning to top 40, remove forced round-2 deep LLM calls when round 1 returns no queries/neighbors, and drop `source_ids` from reranker facts.
  - Enable revision-keyed `mind_recall_vectors` reuse and write-back (`rev:<model>:<dims>:<item_id>:<revision>`, no content hashes, guarded by `tombstone_mark`/`deleted_since`) for non-record derived nodes (`graph_*`, `work_*`, `share_*`, `artifact_*`), add composite `sources(scope, namespace, deleted, occurred_at DESC)` index, batch `retrieval.prefetch` cues into one `IN` query, pool `httpx.Client` in `providers.py`, avoid unconditional write locks in `moment.current()` and `Contexts._keep(None, ...)`, add `Mind.read_affect_light()` for `Contexts.build()`, strip host-only provenance keys (and per-person IDs in `person-impressions`) inside `Contexts.pack()`, and compute `automatic_budget` via `_budget_line()`.
- **Kin Host prompt caching, DAG provenance, chat-tool stripping, recall dedup, and Swarm preset pruner** (`kin/src/{models,bridge,index,reply-context,preset,render,sensitive-refs}.ts`, `kin/src/{talk,mcp-bridges}/preset.ts`, `kin/cordis.patch.yml`, `kin/test/host-cache-and-provenance.test.mjs`):
  - Restore conservative route intersection for `toolUpdate` and `systemPromptUpdate` in `KinModel.resolveModel()` with `syncToolHistory()` to avoid outer/inner double-projection, and add `normalizeAnthropicSystem()` in `bridge.ts` to keep static cached `system` prefixes separate from trailing uncached blocks.
  - Strip bulky provenance arrays (including object-array `evaluated_sources`/`shown_sources` and multi-line/nested JSON) from Core `chat-tool` results in `talk/preset.ts` while linking all extracted IDs via `kin.linkMessage(callId, { rests })`, and stabilize Core/MCP tool discovery via startup/`agent/created`/`agent/status` + 60s TTL single-flight caching instead of per-step scans.
  - Store direct DAG parent edges (`target.directSourceIds`) in compact `message-sources.json` and `replyNoteContext` (while retaining full active-window `target.sourceIds` at Core boundaries and transitive `link.rests` traversal in `checkSources()`/`forgot()`), and optimize `SensitiveRefStore` with copy-on-write in-memory caching, `Set`-based O(M) `subset()`, and backward-compatible delta-normalized `sensitive-creation-index.json`.
  - Strip attachment stubs and local file paths in `buildRecallQuery()`, deduplicate `days`/`asked`/`omittedIds` across turns and restarts, add overlapping 3-minute episode-window `memoryKeys` (preserving explicit revision updates), mount `@deepseek-ai/dsh-compaction-tool-result-pruner` on `preset-kin-swarm-master` and `preset-kin-swarm-isolated`, and trim unused coding harness plugins from `preset-kin-swarm-master`.
- **Swarm creation prompt compaction, full-chain failure/audit visibility, clean `CONTEXT_WINDOW_EXCEEDED` retry, and prefix/quota caching** (`kin/src/steward/{create,orchestrator,quota,work,preset,workspace}.ts`, `kin/src/client/{api.ts,steward/SwarmStudio.tsx,steward/swarm-studio.css}`, `kin/test/swarm-failure-retry-and-prompt.test.mjs`):
  - Compact `creationPrompt()` `step` (last 2 compacted receipts + `receipt_count`, compact `decision` and `artifacts`) and `brief` (stripping provenance arrays and `review_receipt` after pre-compaction `includeRefs` registration), deduplicate `liveSwarmCreationBriefFor()` against `buildMasterPrompt()`, and forward normalized `failure_code` matching Core's `EXECUTOR_CODE`.
  - Require `"reason"` on `{"verdict":"failed"}` in audit prompts, harden `checkAudit()` for surrounding prose/fenced JSON/structured feedback while preserving `audit-failed: <reason>`, surface sanitized truncated failure `stderr` in `projectResult()`, move static rules/profiles ahead of dynamic per-work fields in `buildMasterPrompt()`, defer disabled optional master tools via `MasterToolRegistry`, stabilize `kin-swarm-quota` via coarse 10% / 30m `quotaBandKey` caching, skip untargeted `node_modules`/`.venv`/`__pycache__` in `directGate()`, and allow specialist fallback after cleanly discarded failed worktrees.
  - Persist `failureCode`, `failureReason`, and `gateReason` across `Work`, `Completion`, `CreationWorkResult`, `room.jsonl` status notices, `closing()`, `kin_work`, and Swarm Studio (cards, header, callout banner, and Details dialog — leaving retry decisions to Kin), add 1 bounded auto-gate `needs_revision` revision round back to Kin Master, and ensure `runCreation()` starts a fresh DSH session in the same workspace folder whenever a prior session failed with `CONTEXT_WINDOW_EXCEEDED` (and guard `tell()` against reusing poisoned sessions).

## 2026-12-22 — Swarm Specialist Subscription Quota Awareness & Restrained UI Display

- **Subscription remaining-quota awareness for Swarm specialists and restrained UI display** (`kin/src/steward/{quota,orchestrator-config,swarm-contracts,backends,orchestrator,work,create}.ts`, `kin/src/client/{api.ts,steward/work-helpers.ts,steward/SwarmStudio.tsx,steward/OrchestratorSettings.tsx,steward/swarm-studio.css}`, `kin/test/quota.test.mjs`):
  - Add `quota.ts` tracking multi-window (`5h` / `weekly`) remaining subscription percentages and reset times across `agy-cli` (`agy usage --json` per model group), `codex-cli` (`codex app-server` `account/rateLimits/read` with `~/.codex/sessions` rollout tail fallback, never conflating pay-as-you-go credits), and `claude-cli` (passive `stream-json` `rate_limit_event` capture plus 30-minute cached OAuth `/api/oauth/usage` probe with strictly in-memory token handling), while leaving `dsh-route` and `kin-ephemeral` naturally hidden (`not-applicable`).
  - Keep all quota reads non-blocking via in-memory stale-while-revalidate caching (30-minute active probe TTL, single-flight dedup, exponential failure backoff, full skip under `KIN_SWARM_DISABLE_EXTERNAL_EXEC=1`), expose dedicated `GET /api/kin/orchestrator/quota` and `POST /api/kin/orchestrator/quota/refresh` endpoints, and feed live quotas into Kin's Swarm commander via dynamic `PromptContext` (`kin-swarm-quota`), `buildMasterPrompt()`, autonomous creation briefs, and `rate-limited` tool receipts.
  - Add two independent config toggles (`quotaAwareDispatch`, `showSpecialistQuota`, both default ON with full legacy save compatibility) and low-key `11.5px` `tabular-nums` quota indicators (warm highlight only below 20%, hidden when unknown/stale/internal) in Launch chips, member picker, room hover tooltips, Seat details, and Settings cards with a manual「刷新余量」action.

## 2026-12-22 — Multi-Owner Separation (≤ 3), Dynamic People Names, Creation Swarm Resume & Optional Gate, and Proactive Creation Sharing

- **Multi-owner separation (up to 3 owners) and dynamic People-backed names across Core, Host, and Client** (`core/src/kin_mind/{companions,memory,appraisal,companion_host,initiative,traits,diary,dreams,play,private_notes,plans,moment,profile,dsh_executor,person_impressions}.py`, `core/src/kin_mind/wechat_archive/{adapters,events,service}.py`, `kin/src/{index,preset,render,reply-output,turn,calendar,calendar-tools}.ts`, `kin/src/contact/{people,draft,conversations,index,deliveries}.ts`, `kin/src/steward/{preset,orchestrator,work,create,helpers}.ts`, `kin/src/wechat-archive/{index,preset}.ts`, `kin/src/client/{People,Calendar,kin.css,steward/OrchestratorSettings}.tsx`, `core/tests/business/test_dynamic_people_names.py`, `kin/test/multi-owner-people.test.mjs`):
  - Replace hardcoded owner names across Core, Host, Steward, Calendar, WeChat Archive, and Client prompts/labels with live lookups from `Settings → 她认识的人` (`people.json`, synced to Core `known_people_names` and `owner_ids`), falling back neutrally to `用户` when unconfigured.
  - Separate **Owners (max 3)** from **Contacts** and **Groups** in `people.ts`, Core `memory.configure()`, and `Settings → 她认识的人` UI: `person:person_a` remains the immutable primary host owner (retaining exclusive adult intimacy guidance and local computer / workspace / WeChat archive ownership), while up to 2 co-owners share steward approval & delegation (`ownerSpoke()`), joint-owner references across trait consolidation / heartbeat / review prompts, and multi-owner anniversary attribution (`speaker_person_id` & `speaker_name`).
  - Pass per-recipient names into active conversation notices (`private_notes.read()`, `plans.defer_owner_task()`, Desktop media/delivery notes, `companion-targets` `name` + `role`, and non-owner draft hints without intimacy leakage).
- **Fix creation Swarm timeout/Seatbelt execution, timeout continuation, room reuse, false incomplete-gate status, and optional gating** (`core/src/kin_mind/{plans,decision_context,creation}.py`, `kin/src/steward/{backends,create,orchestrator,work}.ts`, `core/tests/business/test_creation_sharing_and_resume.py`, `kin/test/orchestrator.test.mjs`):
  - Honor configured `workTotalBudgetSec` (up to 3600s) for autonomous creation execution instead of clipping at 20 minutes, provision an isolated per-run `TMPDIR` inside macOS Seatbelt `workExecCommand` so `python3`/toolchain subprocesses succeed without breaking sibling isolation, and fix the post-gate receipt check in `work.ts` so extra un-gated workspace files/screenshots no longer cause passed tasks to finish as「复核未完成」.
  - Fix the rebased `execute` review-time deadlock in `plans.py`, raise `SourceGraph` safety edge cap (`16384 → 65536`), detect existing workspace artifacts on resume (`resuming_checkpoint` / `existing_workspace_files`), and reuse the prior creation Swarm Studio room across continuation rounds (`generation + 1`).
  - Allow Kin to skip formal gating on simple/playful tasks (`work_run_gate({ action: "skip" })` when no Git worktree changes are pending) while preserving strict gating for complex deliverables and worktree merges.
- **Proactive handmade creation sharing with attachments and play-mode self-revisit** (`core/src/kin_mind/{creation,initiative,appraisal,play,host}.py`, `kin/src/contact/{index,conversations,draft,proactive}.ts`, `kin/src/steward/{helpers,explore}.ts`, `kin/test/proactive-creations.test.mjs`):
  - Surface verified non-sensitive recent creations (`autonomy_context.initiative_facts.recent_creations` with `shared_with` tracking and erasure/tombstone checks) and artifact paths in `task-result` / `creation-result` reviews.
  - Support optional attachment sharing (`Decision.files`, max 3) in proactive drafts: Desktop stages copies under `shared/` (including `.html`/`.htm`/`.svg` served strictly as sandboxed attachments) with full erasure provenance, while WeChat enforces image-only attachments and rejects hallucinated/sensitive paths.
  - Grant `play`-mode explorations read-only access (`exemptReadOnlyRoots`) to non-sensitive files in `KIN/creations` (strictly blocking `.kin-sensitive` and all writes/deletes) so Kin can revisit and playtest its own creations.
- **End-to-end business-flow unblocking, deadlock elimination, and queue/recovery hardening** (`core/src/kin_mind/{host,initiative,dsh_executor,plans,person_impressions}.py`, `core/src/kin_mind/wechat_archive/{adapters,service,store}.py`, `kin/src/{index,calendar,heartbeat}.ts`, `kin/src/contact/{index,deliveries,proactive,draft}.ts`, `kin/src/steward/{index,create}.ts`, `core/tests/business/test_flow_unblock.py`, `kin/test/flow-unblock.test.mjs`):
  - **Deadlocks & startup/delivery recovery**: route active `contact`/`chime` session-note appends in `contact/index.ts` through `deferSay` to break the `Conversations.queue() ↔ say() ↔ agent.whenIdle()` deadlock; make `Host.setSwarmRecoveryReady()` retryable via `createRetryable` so transient boot failures never permanently freeze `heartbeat.start()`; clean up staged `shared/` media, cancel Core `drafting` attempts (`aborted_before_send: true`), reconcile `settle(pending)` timeouts against Core `candidate` before discarding local deliveries, and auto-reconcile orphaned Core `pending` attempts with no local delivery.
  - **Group wishes, round-robin review, and partial calendar retries**: execute standard Core `candidate → claim → draft → send → settle` wishes for bound groups (falling back to `chime()` when no wish is ready), tick/sync wishes & drain actions across all unified recipients (including bound groups) in `review_minute()`, rotate `othersReview()` round-robin across co-owners, contacts, and groups with `placeOf()` fallback and non-blocking `busy`/`waiting`/`idle` continuation, and persist per-index `partialEvents` in `calendar.ts` with a heartbeat retry queue so partial failures retry without duplicating succeeded items.
  - **Creation sharing, play citations, review recovery & queue fairness**: include all-recipient completed creations in `creations(include_provenance=True)`, deduplicate shared creation files by per-part accepted receipts and canonical `originPath` (never bare basename), propagate full offered/attached creation `source_ids` into `shown_ids` and `runtime-event.input_source_ids`, align Desktop servable extensions (`.json`/`.tsv`/`.yaml`/`.yml`/`.xml` as sandboxed attachments) and 50 MiB `shared/` size cap with `serveMedia()`, accept host-attested `play`-mode creation file reads in `dsh_executor.py`, preserve `review-existing-artifacts` in `plans.py` when unexpired-lease restart manifests later expire, add exponential retry backoff for failing creation reviews so they never head-of-line block `plan-claim`, align strict `runSwarm()` timeout with `workTotalBudgetSec` (up to 3600s) with a dedicated post-production review timeout, propagate dynamic `owner_name` into WeChat archive `_MessageTable` readers with owner-alias/self-message sender search compatibility, and give long-waiting dirty `person_impressions` a guaranteed starvation-bypass slot in `review-enrichment`.
  - **Cross-module handoff & fairness hardening (Round 2 & 3)**: move `Heartbeat.start(beforeMinute)` inside the retryable `try/catch` and pass `pendingCreationReviewRuns` into Heartbeat's startup `plan-recover`, add automatic backoff retries for `ensureReady()`, `work.ts` startup recovery (per-task isolated so mid-loop errors still reschedule retries), `Conversations` catch-up, failed inbound attachment observations (`pendingAttachments` merged against live queue without clobbering concurrent additions), and People/alias Core sync (aligned 128-entry owner-prioritized cap); auto-reconcile orphaned Core `drafting` attempts, merge `pendingCore` cancel persistence atomically, make Core `settle_contact(canceled)` idempotent, and gate transport sends behind `pendingCore` confirmation without redundant cancel-settle loops; enforce plan-required `delivery_artifacts` delivery (auto-attaching eligible files, failing over owner non-image artifacts from WeChat to Desktop, and settling `partial: true` if any required file was not accepted); attach `recipient_person_id` to `settle_contact()` delivery action events and emit per-accepted-part `runtime-event` entries with `bubble_id`, `draft_id`, `references`, and every accepted artifact path; advance distinct conversation keys concurrently in `Deliveries.tick()`, add `confirm-delivered`/`confirm-not-delivered` manual reconcile exits (only upgrading attempted `unknown` parts without fabricating unsent receipts, and settling unconfirmed contacts on dismiss), and preserve `directDesktop` `sessionId`/`sayId` on async `deferSay` fallback retries to prevent duplicate bubbles; filter `shared_session` legacy `kin-swarm` manifests per-entry, advance `othersReview()` cursor before remote calls with per-target error isolation, skip unrunnable `computer` exploration desires when workspace/WeChat are inactive, isolate per-conversation exceptions in WeChat archive sync, persist `pendingBatches` in `calendar.json` across restarts, preserve `recipient_person_id` on `routine` calendar changes, restrict `findCycle()` strictly by recipient for both ID and title lookups, track true `eligible_since` wait time on dirty `person_impressions` with fair `archive_memory` comparison, and resolve co-owner names for creation prompts from `plan.recipient_person_id`.

## 2026-12-21 — Plaintext Chat & WeChat Recall, Live Swarm Creation, Seatbelt Gate Fix, and Group-Chat `@` UX

- **Restore plaintext chat/WeChat outputs without breaking legacy compaction or deletion lineage** (`kin/src/{models,compaction,preset,reply-context}.ts`, `kin/src/talk/{index,preset}.ts`, `kin/src/contact/{conversations,deliveries}.ts`, `kin/src/wechat-archive/{index,preset}.ts`, `kin/test/{context-dedup,runtime-wave34,swarm-opinion,wechat-archive}.test.mjs`):
  - Remove unnecessary `@kin-ref:` placeholder wrapping from normal chat turns, WeChat tool outputs, `kin_recall`, private notes, held replies, deliveries, and compaction checkpoints (keeping legacy `@kin-ref:` decoding, native `replayState` thinking signatures, and Swarm `claude-cli` desensitization).
  - Keep `KinCompactionEngine` shrinking existing sessions containing historical `@kin-ref:` placeholders by expanding legacy placeholder byte deltas in `tokenMeter.measure`, and preserve plaintext tool-result deletion provenance via `kin.linkMessage(callId, { rests })` and `KinModel.messageSources()`.
  - Add consistent `wechat://event|thread|file/...` locators to `kin_wechat_*` chat tools so citation format matches `kin_wechat_query`.
- **Fix Electron Desktop child spawning, macOS Seatbelt exempt-workspace audit, and live Swarm autonomous creation** (`kin/src/steward/{backends,helpers,orchestrator,work,create,index}.ts`, `kin/src/client/{api.ts,steward/work-helpers.ts,steward/SwarmStudio.tsx}`, `kin/test/{orchestrator,swarm-lifecycle,wechat-archive}.test.mjs`):
  - Inject `ELECTRON_RUN_AS_NODE=1` when spawning Node helper scripts (`kin_wechat_query` and loopback `kin_swarm` MCP server) from Electron Desktop, reject silent empty stdout, and allow DSH's `load_workspace_dependencies` helper tool.
  - Allow `file-read-metadata` on ancestor directories between `dataDir` and exempt child workspaces (`data/works/<uuid>`, `data/works/.gate-<uuid>`, `data/KIN/creations/...`) in `confine()`, preserve read-only `inputsDir` access in `directGate`, allow `codex-cli` read-only inspection commands (`cat`/`sed`/`rg`/`ls`) inside Seatbelt-confined audits (eliminating false `{"verdict":"failed"}` & `audit-permission-denied` failures), and use neutral English audit prompts for `claude-cli`.
  - Route non-strict-sensitive autonomous creation runs (`applyToCreation: true`) through real live Swarm Studio `Work` tasks (`work.ts:runCreation`), making autonomous creations visible live in Swarm Studio under「自主创作」with full CLI specialist dispatch and artifact preview.
- **Swarm Studio group-chat `@` dialogue, compact blind-review cards, and clean clickable file pills** (`kin/src/client/{RichText.tsx,kin.css}`, `kin/src/client/steward/{SwarmStudio.tsx,swarm-studio.css}`, `kin/src/steward/{work,orchestrator}.ts`, `kin/test/{orchestrator,ui-upgrade-client}.test.mjs`):
  - Turn Swarm Room into an authentic group chat: post owner prompts at launch and follow-up, post Kin `@specialist` dispatch messages on `work_call_specialist` (avoiding duplicates on direct owner `@target` tells), render Kin's closing summary in a proper Kin commander chat bubble, display `@` mention badges in blind-review headers and prose, and strip raw Markdown heading prefixes from left-sidebar progress previews.
  - Cap side-by-side blind-review card height (`max-height: min(34dvh, 260px)` with inner scroll and `align-items: start`) so short cards never stretch into empty whitespace while preserving full prose expansion on「切为流式展开」.
  - Parse local Markdown file links (`[file](</abs/path>)`, `[file](/abs/path)`, `[file](file:///...)`) in `RichText` as clean inline file pills hiding long paths and opening the Swarm artifact preview drawer on click.

## 2026-12-21 — WeChat Archive v2, Full-Repo Pipeline Hardening, and Gemini/Claude Sensitive-Turn Tool Replay Fix

- **WeChat Auto-Archive v2: read-only `.dat` codec, sync speedup, event de-bloating, and `C-N05` internal message IDs** (`core/src/kin_mind/wechat_archive/{dat_codec,adapters,events,models,multimodal,service,sqlcipher4,store}.py`, `core/pyproject.toml`, `core/uv.lock`, `kin/src/wechat-archive/{index,preset}.ts`, `kin/src/client/{WeChatArchive,api}.tsx`, `core/tests/test_wechat_*.py`, `kin/test/{wechat-archive,ui-wechat-archive}.test.mjs`):
  - Add pure-Python read-only WeChat `.dat` image decoding (`dat_codec.py`: V3 XOR, V4 V1 fixed key, V4 V2 `kvcomm/key_<code>_*.statistic` + account MD5 AES-128-ECB + tail 8KB XOR inference + WXGF thumbnail fallback; zero memory scanning, zero plaintext disk writes, zero key logging) and `packed_info_data` 32-hex hash extraction; mark pre-existing undecoded historical images `legacy_skip` so they never re-trigger `os.walk` or burn VLM quota.
  - Speed up archive sync with exclusive `shadow.lock` coordination, WAL-only fast-path & missing-page guard, O(1) image path probing, shared single-pass file index, short exponential backoff negative cache, and document parser fixes (`pypdf` PDF extraction with `error`/`empty` distinction, `.zip` entry listing, `.xlsx` `sharedStrings.xml` streaming).
  - De-bloat ongoing events: separate pure discussions from actionable deliverables in prompts, consolidate beyond `limit=60`, support single-event closing while preserving business `last_at`, score `build_pulse()` before truncating to 300 tokens, add `dry_run` preview, expose 1-click「标为已解决 / 归档」and force-consolidating「立即整理」in Settings UI, and separate structured `warnings: string[]` from fatal `last_error`.
  - Smoothly migrate model-visible `msg_id` off raw numeric `server_id` to internal `wxmsg_<12hex>` IDs (`archive_v2`), filter known `WeChatMessage.model_fields` in `_message()` for forward schema resilience, refresh/invalidate pulse on `backfill`, and ensure observation/deletion provenance covers `wechat_events_pulse`, event-only `file_context`, non-citable `list`/`query` reads, and resolved/archived historical events.
- **Fix Gemini 4 & Claude thinking 400 failures on sensitive-context tool turns and expose safe error codes** (`kin/src/{model-history,models}.ts`, `kin/test/runtime-wave2.test.mjs`):
  - Project foreign and unsigned (`protectOutput`-stripped) completed tool exchanges into labelled historical execution records for Gemini routes (eliminating `400 missing thought_signature` on `functionCall` parts) and for unsigned reasoning+tool turns on Claude thinking routes (eliminating `400 Expected thinking` without disturbing signed native replay or Codex-to-Claude Responses `toolu_` remapping).
  - Replace the opaque hardcoded `敏感请求未完成` error string with `redactSensitiveFailure()`, preserving HTTP status codes, error codes, and local recoverable errors (`CONTEXT_WINDOW_EXCEEDED`, `INVALID_REPLY_ENVELOPE`, `REPLY_NOTE_SAVE_FAILED`, `ABORTED`) without echoing upstream prompt text.
- **Full-repo Core, Host, and Client reliability hardening** (`core/src/eventmem/core/*`, `core/src/kin_mind/*`, `kin/src/{calendar,calendar-tools,appearance,index,mind,preset,sensitive-refs}.ts`, `kin/src/{channels,contact,health,mcp-bridges,steward}/*`, `kin/src/client/{AppearanceSettings,Calendar,Contact,People,Settings,World,api}.tsx`, `core/tests/business/test_pipeline_hardening.py`, `kin/test/*.test.mjs`):
  - Core: fix `evidence_refs` unquoted input invalidation & malformed refs, FastMCP Kin-context recall, LanceDB vector repair entrypoints, person-impression budget cursor stall & concurrent correction race, bidirectional stdin JSON handling, `erase-memory` scope filtering, and `concern-archive` `stale_days` / `set-tier` sentinels.
  - Host & UI: preserve >7d minimal Feishu `accepted`/`unknown` receipts across crash recovery, gate Feishu attachment uploads against mid-auth/401-refresh erasure, settle unconfirmed cancelled deliveries cleanly and re-settle late `accepted` retries in Core, make calendar reminder updates & freeze-state transitions atomic, remove fixed MCP pagination cap, make Swarm file search incremental, preserve normal SHA-256 digests outside diagnostics, and harden UI race guards across Settings, People, World, Calendar, and Contact.

## 2026-12-21 — WeChat Archive Lock Isolation, Four-Quadrant Exploration, Copy-Only Workspace Guard, and Pipeline Hardening

- **Eliminate WeChat archive lock contention, resident `mind serve` timeouts, and cold-boot pulse blind spot** (`core/src/kin_mind/wechat_archive/{service,store,events,multimodal}.py`, `kin/src/mind.ts`, `kin/src/wechat-archive/index.ts`, `kin/src/client/{api.ts,WeChatArchive.tsx}`, `core/tests/test_wechat_receipts_and_pulse.py`, `kin/test/wechat-archive.test.mjs`):
  - Separate background sync serialization (`wechat-sync.lock`) from short local mutation/shadow/observation locking (`wechat-archive.lock`, never held across cloud ASR, VLM Vision, or LLM eventization/consolidation HTTP calls), keeping optimistic revision/tombstone checks atomic inside short commit locks so mid-sync purges succeed immediately and never resurrect erased records.
  - Add SQLite `timeout=15.0` / `PRAGMA busy_timeout=15000` and a read-only schema/FTS initialization fast-path in `WeChatArchiveStore`, add a lock-free WAL fast-path for empty `purge(op="pending")` and local `query()`/`status()` reads, and prioritize `wechat-archive-status` / `wechat-archive-purge` in `FOREGROUND_ACTIONS`.
  - Include `pulse` in Core `service.status()` to hydrate `pulseSnapshot()` on cold boot (while keeping all post-mutation invalidations intact), expose `syncing` status cleanly in `/api/kin/wechat-archive/status` and Settings UI, and log sanitized underlying errors in `recover()`.
- **Upgrade four-quadrant exploration, bidirectional File ↔ Chat Context cross-checking, and copy-only `allowWrite` guard** (`core/src/kin_mind/{exploration,host,dsh_executor,play,appraisal,erasure}.py`, `kin/src/steward/{helpers,explore,create}.ts`, `kin/src/{heartbeat,index}.ts`, `kin/src/client/Settings.tsx`, `kin/test/workspace-watch.test.mjs`):
  - Broaden Kin's autonomous exploration and idle-review guidance across own hobbies/play (kept primary so Kin stays playful rather than turning into a work-only bot), caring about life/companions, mining chat/WeChat clues, and inspecting whitelisted workspace files with mandatory bidirectional File ↔ Chat Context cross-checking.
  - Wire `wechat_archive_enabled` end-to-end (`index.ts` / `heartbeat.ts` / `explore.ts` → `host.py` → `exploration.py` / `dsh_executor.py`), allow `computer` exploration when authorized WeChat archive is active even without workspace roots, and add optional `Findings.actionable_work` (registered in `erasure.TEXT_KEYS` for full source erasure) to bridge discovered work clues into autonomous `create` plans.
  - Fix `explore.ts` `allowWrite` wiring with deterministic copy-only `noOverwriteRoots` enforcement across `write`, `edit`, and `bash` in `helpers.ts`: creating new copy files (e.g. `*_Kin整理.md`) is allowed when `allowWrite` is enabled, while overwriting, editing, or deleting any existing original file is strictly blocked.
- **Adjacent pipeline reliability & Ubuntu CI worktree fix** (`kin/src/steward/{create,worktree}.ts`, `kin/src/health/checks.ts`, `kin/src/channels/feishu.ts`, `kin/test/orchestrator.test.mjs`):
  - Suppress benign `execution-outcome-final` race noise on `plan-interrupt` after `plan-result` settles, register `'wechat-sync': '微信工作同步'` with tailored remediation guidance in `health/checks.ts`, and add one short-backoff retry for transient network failures during Feishu `catchUp()`.
  - Allow inert system/global `filter.lfs.*` driver entries (such as GitHub Actions `ubuntu-latest` `/etc/gitconfig` or `git lfs install`) during `assertSafeWorktreeGitSemantics` when the repository itself defines no local `filter.*` and no `filter=` attributes in `.gitattributes` or `.git/info/attributes`, fixing all 9 Linux CI failures in `orchestrator.test.mjs`.

## 2026-12-21 — Preflight Token Budget Fix, Completed Task Follow-Up, and v2 Unified-Tonal UI Polish

- **Fix preflight fake-overflow compaction on long sessions** (`kin/src/model-budget.ts`, `kin/test/runtime-wave34.test.mjs`):
  - Strip non-wire internal metadata (`message.source` provenance such as large `rests` ID lists and duplicated `sections`, plus `message.id`) inside `estimateRequestTokens()` so preflight budgeting counts only wire payload (`role`, `content`, and `toolCallId`/`toolName`/`isError` for tool results), preventing low-usage sessions from being falsely flagged as `CONTEXT_WINDOW_EXCEEDED` while leaving stored provenance untouched for full source erasure.
- **Enable follow-up conversation on all completed tasks** (`kin/src/client/steward/SwarmStudio.tsx`, `kin/src/client/steward/Work.tsx`, `kin/test/ui-upgrade-client.test.mjs`):
  - Keep the follow-up composer available for completed non-swarm tasks (excluding withdrawn or sealed blind rounds) so users can continue into the next generation directly on the existing workspace and artifacts.
- **v2 unified-tonal UI polish, blind comparison stage, 4-tier seat pills, and Silk Sky** (`kin/src/client/{api.ts,Sky.tsx,Orb.tsx,Page.tsx,SecondOpinion.tsx,kin.css,chat.css}`, `kin/src/client/steward/{SwarmStudio.tsx,swarm-studio.css}`, `kin/test/ui-upgrade-client.test.mjs`):
  - Enforce strict single-hue tonal discipline across all theme presets: remove left-edge accent stripes on selected tasks and replace hardcoded mustard approval cards with elevated pure-paper tonal focus cards matching the active theme.
  - Add sliding filter thumb indicator, Apple scroll-edge header fade, side-by-side toggleable Blind Comparison Stage for revealed `batchId` rounds (`各想各的 · 独立盲评`), tactile 4-tier seat permission pills synced 1:1 with the accessible `<select>` inside frosted drawers, official brand logos & unified tonal layout for Chat Second Opinion cards, subtle active-swarm orbital shimmer on the Dock Orb, and a low-cost animated Silk Sky canvas layer on glass surfaces (auto-paused in background, settings/swarm, or reduced motion).

## 2026-12-21 — Kin Swarm v2 (Hive) & DSH `0.3.0-rc.4`

- **Independent opinions** — Ask several specialists the same question with `work_each`. Answers appear together, with missing responses identified. Kin compares the evidence and assigns implementation separately.
- **Live collaboration & proactive material requests** — Supported CLIs use the loopback `kin_swarm` MCP service to report progress, proactively ask Kin for missing files or context (`ask_kin`), consult a peer through Kin and resume in place. Text `[NEED_FROM_KIN]` fallback remains available on backends without MCP injection (including AGY CLI). Kin decides whether and how to supply requested materials (read-only staging, sanitized note, direct reply, or decline).
- **`claude-cli` dispatch desensitization & neutral MCP isolation** — Dispatches targeting `claude-cli` explicitly instruct Kin to strip Chinese identity, regional, personal, and WeChat cues before delegating; runner framing and `kin_swarm` MCP tool schemas switch to neutral English (omitting WeChat-specific parameters) for `claude-cli` only, leaving other backends unaffected.
- **Conclusion first** — Long answers open with the first 4,000 Unicode code points. Read the rest in pages from Studio, a review card or `work_read_run`.
- **Swarm Studio** — Two cards separate current progress from decisions that need attention. Asks brings questions, approvals and delivery gates together while keeping written answers separate from authorization.
- **Live seat permissions and gate decisions** — Switch between full execution, automatic workspace edits, Kin approval and human approval. Full execution uses the CLI's native unrestricted mode without the outer workspace sandbox, including for review roles. Kin can tighten access and propose an increase. Two manual gate refusals leave room for revision. A third in the same task generation fails the gate.
- **Second Opinion and desktop alerts** — Review a settled chat bubble inline, recover pending approvals after refresh and send the result to Kin once with a confirmed receipt. The optional sentinel uses existing task events, respects desktop mute and coordinates across windows without spending model tokens.
- **Commander and tools** — Kin and native delegates retain their full granted DSH permissions, including file and image access, Shell, interactive terminals, jobs, scheduling and document tools. Authorized WeChat lookup is independent of specialist settings. Enabled external bridges are available to Kin across conversations, with existing call authorizations and background switches preserved.
- **Deletion and Core reliability** — Memory lists show pending cleanup and failure reasons after deletion. Cleanup reaches managed archives, files, derived outputs, notes and cached judgments. Repairs reconcile six SQLite FTS5 indexes across the main and WeChat stores. Database replacement drains active transactions and retires pooled connections to the old file.
- **macOS Seatbelt real-CLI runtime, Keychain store & DSH `0.3.0-rc.4` compatibility** — Allow Node/npm runtime prefixes for `codex-cli` and `/tmp/claude-<uid>` for `claude-cli` under Seatbelt, filter non-fatal AGY Go `glog` stderr lines, fix JXA macOS Keychain `SecItem*` CFString constants / `$(true)` / `ObjC.castRefToObject()` handling for live WeChat & MCP bridge credential migration (with real Keychain roundtrip regression coverage), and upgrade pinned DSH development packages to `0.3.0-rc.4` (retaining `>=0.3.0-rc.1 <0.4.0` peer compatibility and Node.js `^24.22.3 || >=26.13.1`).
- **Documentation & bright synthetic gallery** — Add a custom 21:9 Blush Light hero banner (`docs/images/kin-banner-sakura.jpg`) and refresh `README.md` with bright light-theme multi-resolution synthetic screenshots (Swarm v2 Studio, live 4-tier seat permission drawer, inline Second Opinion, chat drawer, Appearance workshop, Hive settings, and mobile views).

## 2026-12-17 — Privileged Commander Kin: host file staging, brokered WeChat, `[NEED_FROM_KIN]` resume loop, and delegated approval

- **Privileged Commander Hub-and-Spoke architecture & read-only sandbox staging** (`kin/src/steward/{host-staging,orchestrator-config,orchestrator,work,preset,worktree,backends,room}.ts`, `kin/test/orchestrator.test.mjs`):
  - Add `host-staging.ts` (`hostFindFiles`, `hostReadFile`, `stageHostFile`, `stageNoteFile`, `ensureInputsDir`, `readInputsManifest`, `isHostSecretPath`) and mount Commander-only tools (`work_host_find`, `work_host_read`, `work_stage_file`, `work_stage_note`, `work_recall_memory`) exclusively on `kin-swarm-master` (never exposed to `kin-swarm-isolated` children or external CLIs).
  - Stage external read-only materials into an isolated sibling directory `<externalWorkRoot>/inputs/<workId>/` with `MANIFEST.json`, inherited read-only by Git worktrees and explicitly write-denied in macOS Seatbelt profiles, plus pre-launch `seed_files` / `seedFiles` support and full cleanup on `purgeWork` and `forgot(ids)`.
  - Add `wechatBrokerMode` (`strict` | `brokered`): in `brokered` mode, Commander Kin queries authorized WeChat work context (`search`, `events`, `thread`, `file_context`) and relays scrubbed conclusions to specialists without disabling external CLIs or Git worktrees, while preserving `@kin-ref:` strict isolation and cascading source erasure.
  - Add Phase-0 sandbox preparation and `[NEED_FROM_KIN]` specialist request parsing with bounded 4-round resume loops (`resume: prevResult.runId`), including seamless active Git worktree slot resumption.
  - Add `kinApprovalPolicy` (`off` | `safe-auto` | `commander-full`) with deterministic `isHighRiskApproval` escalation (`decision: 'escalate'`) and WorkRoom audit receipts (`reviewer: 'kin-approver' | 'human'`, `action`, `decision`), covering specialist calls, commands, workspace writes, and automatic end-of-turn gating.
- **Commander permission controls, staged-input visibility, and escalated approval UI** (`kin/src/client/{api.ts,steward/OrchestratorSettings.tsx,steward/SwarmStudio.tsx,steward/work-helpers.ts}`, `kin/test/ui-upgrade-client.test.mjs`):
  - Add the "总指挥 Kin 专属权限" section (`kinHostReadAccess`, `wechatBrokerMode`, `kinApprovalPolicy`, `kinMasterMemoryRecall`) to Swarm settings, keep external specialists & worktrees available when launching brokered WeChat tasks, display staged read-only inputs in Swarm Studio headers and detail dialogs, and render `escalate` / `action` fields in approval receipts.

## 2026-12-17 — Multi-CLI Swarm Orchestrator, Swarm Studio & Theme Grand Upgrade, DSH `0.3.0-rc.3`, Resilient Digest Tracing, and AGPL-3.0 Relicensing

- **Multi-CLI Swarm Orchestrator, Seatbelt isolation, Git Worktree concurrency, and transactional gate review** (`kin/src/steward/{orchestrator,orchestrator-config,backends,room,workspace,worktree,ephemeral-runner,work,create,explore,helpers,index,preset,workspace-watch}.ts`, `kin/src/sensitive-refs.ts`, `core/src/kin_mind/{chat_tools,creation,decision_context,erasure,host,memory,plans,private_notes,procedures}.py`, `kin/test/orchestrator.test.mjs`, `core/tests/business/test_swarm_core.py`):
  - Add Kin as the Swarm commander (`总指挥 / 主脑`) orchestrating dynamically configured specialist profiles (`claude-cli`, `codex-cli`, `agy-cli`, `dsh-route`, `kin-ephemeral`) with natural-language orchestration principles, per-backend concurrency slots, in-room messaging and relay chains (`WorkRoom`), per-specialist 4-tier approval modes (`yolo`, `auto`, `kin-approve`, `human-approve`), Git Worktree multi-slot parallel coding, independent read-only/cross-specialist gate verification (`work_run_gate`) with transactional rollback journals, and full macOS Seatbelt sandboxing + process-group cleanup.
  - Enforce automatic privacy isolation (`kin-ephemeral` + `@kin-ref:` sensitive reference indirection) whenever a work item touches WeChat search or protected sources, cascading deletion/withdrawal across all derived room copies.
  - Fix Seatbelt CLI diagnostics with isolated clean temporary diagnostic boundaries (`withDiagBoundary`), suppress raw AGY Go `glog` stderr on healthy connectivity checks, detect Claude Code's versioned local model catalog (`catalog.config.models` + `settings.json` with per-model effort levels), and persist discovered AGY upstream models atomically to `swarm-state/agy-models-cache.json`.
- **Frontend Grand Upgrade: Swarm Studio, Theme & Appearance Workshop, Official Brand Logos, and Layout Polish** (`kin/src/{appearance,fs-picker,index,models,preset,compaction,heartbeat,mind,reply-context,contact/conversations,contact/deliveries,health/index,talk/preset,wechat-archive/index,wechat-archive/preset}.ts`, `kin/src/client/{Page,Now,Settings,Sky,Chat,Channels,WeChatArchive,AppearanceSettings,PathPicker,api,theme,glass,icons}.tsx`, `kin/src/client/steward/{SwarmStudio,OrchestratorSettings,Work,brand-icons,work-helpers}.{ts,tsx}`, `kin/src/client/{kin,contact,steward,calendar,channels,chat,health,talk}.css`, `kin/src/client/steward/swarm-studio.css`, `kin/test/{ui-upgrade,ui-upgrade-client,ui-wave4}.test.mjs`):
  - Add the 5-tab floating liquid-glass Dock (`此刻 / 蜂群 / 小世界 / 聊天 / 设置`) with independent Kin Orb drawer chat, translucent group-chat Swarm Studio featuring **Kin · 总指挥**, official brand SVG logos (Lobe Icons, MIT), explicit two-way workspace toggle (`临时沙箱 | 选择项目`), and quick `@成员` composer strip.
  - Add the Appearance workshop with 6 curated light/dark palettes (`sakura` 朝霞樱粉, `aurora` 暮色极光, `glacier`, `sage`, `terracotta`, `graphite`), OKLCH custom colors with WCAG contrast guardrails, custom wallpapers, 3 surface materials (`glass` / `frosted` / `solid`), and graphical path/binary pickers (`PathPicker` + `/api/kin/fs/*`).
  - Unify Settings card widths (`840px`), fix Rhythm numeric field wrapping (`.kin-rhythm-fields`), rebalance `Now` two-column layout (`Contact` paired with `她刚想到的`), prevent long group names from vertically crushing, and increase Dock clearance (`--kin-dock-gap: 28px`).
- **Flexible oversized event-digest compaction & agent-driven context tracing** (`core/src/kin_mind/lifecycle.py`, `core/tests/business/test_event_digest_incremental.py`):
  - Add `_compact_runtime_record_text()` to collapse massive DB-only provenance ID arrays inside large runtime JSON records while keeping all semantic fields and plain prose intact.
  - Add a bounded 8-round read-only tracing loop (`search_record` / `read_record_segment`, converging on `submit_event_digest` in the final round) whenever genuinely oversized prose records still leave `omitted_ids` after `pack_incremental()`.
- **Upgrade `dsh-kin` to DeepSeek Harness `0.3.0-rc.3`, relicense to AGPL-3.0-only, and refresh README gallery** (`kin/package.json`, `kin/package-lock.json`, `core/pyproject.toml`, `LICENSE`, `core/LICENSE`, `README.md`, `docs/images/*.jpg`):
  - Upgrade DSH dev/runtime packages to `0.3.0-rc.3`, relicense repository and `core/` from MIT to GNU AGPL v3.0 (`AGPL-3.0-only`), and rewrite `README.md` with freshly captured multi-resolution synthetic Blush (`朝霞樱粉`) and Aurora (`暮色极光`) screenshots.

## 2026-12-16 — Harden chat reply-envelope recovery, diagnostics, and health reporting

- **Strengthen reply-envelope prompt placement, format repair retries, and metadata-only diagnostics** (`kin/src/preset.ts`, `kin/src/reply-output.ts`, `kin/src/models.ts`, `kin/src/health/checks.ts`, `kin/dev/e2e-reply-output.mjs`, `kin/test/reply-envelope.test.mjs`):
  - Move `kin-reply-envelope` system prompt section from `TOOL_SUBAGENT` to `STRUCTURED_OUTPUT` so the JSON output contract sits at the end of the system prompt alongside DSH structured-output instructions.
  - Add metadata-only output shape classification (`describeReplyShape`: `plain_text`, `tag_fragment`, `fenced_json`, `extra_text`, `malformed_json`, `schema_mismatch`, `empty`, `stream_error` plus char/line counts — never retaining raw text or `private_note`), include concrete valid JSON examples (`send` and `silent`) and shape-specific guidance in `replyWithCorrection`, allow up to two same-route repairs on the final/sole route while lifting auto-downgraded `low` chat effort on repair attempts, and log sanitized shape/length diagnostics only.
  - Prefix `INVALID_REPLY_ENVELOPE` messages with `回复格式错误`, deduplicate per-route failure records, avoid cooling a sole chat route on format errors, and report format errors distinctly in `health/checks.ts` (`聊天线回复格式错误` / `聊天线前面的路线回复格式错误`) instead of connectivity/auth outages (`接不上模型`).

## 2026-12-16 — Prevent model route names from truncating in Settings

- **Give model route names their own full-width line and cap effort select width** (`kin/src/client/Settings.tsx`, `kin/src/client/kin.css`, `kin/src/client/talk.css`):
  - Reflow `.kin-route` into a clean two-row card so `.kin-route-name` spans the full width between the rank badge and remove button (wrapping cleanly with a full-name `title` tooltip instead of collapsing to `Cha...`), while placing `.kin-route-tools` and `.kin-route-note` together on the second row.
  - Cap `.kin-route-tools .kin-effort` at `9.5em` across all widths and add Chinese effort labels for `none`, `minimal`, and `xhigh` so long provider option labels never stretch the dropdown.

## 2026-12-16 — WeChat event cadence/continuity/auto-consolidation & Kin main-memory event continuity and UI

- **Decouple WeChat eventization cadence, prevent fragmentation, add timelines & automatic consolidation** (`core/src/kin_mind/wechat_archive/{models,store,events,service,__init__}.py`, `core/src/kin_mind/{host,erasure,appraisal,dsh_executor}.py`, `core/tests/test_wechat_{events,receipts_and_pulse}.py`, `core/tests/business/test_wave1_core_p0.py`):
  - Keep message sync at `poll_minutes = 5` while decoupling LLM eventization to `eventize_minutes = 30` (clamped `10..240`), preferring settled/closed episodes so active chats are not sliced mid-discussion.
  - Upgrade archive schema idempotently from v2 to v3 with structured chronological `timeline_json` (auto-backfilling existing events from `wx_event_revisions` and indexing timeline notes in FTS5/LanceDB) and surface `latest_progress` in `wechat_events_pulse` while preserving the 300-token cap.
  - Batch up to 12 pending episodes per conversation with 3-tier candidate recall (up to 24 events carrying recent timelines), continuity-first updates, `merge_events` in proposals, automatic background consolidation (`consolidate_events`, triggered on first upgrade, every `consolidate_minutes = 240`, or after 6+ newly created events), plus manual `update_event` / `merge_events` / `eventize` actions (strictly excluded from read-only loopback `/query`).
- **Fix Kin main-memory multi-turn `append` binding rejections and expose event timeline editing** (`core/src/kin_mind/{lifecycle,appraisal,host,erasure}.py`, `kin/src/{index,mind}.ts`, `kin/src/wechat-archive/{index,preset}.ts`, `kin/src/client/{api,WeChatArchive,World}.tsx`, `kin/test/{wechat-archive,ui-wechat-archive,ui-memory-events}.test.mjs`):
  - Add optional `EventRoute.quotes` and static `binding_reject_reason` diagnostics (`event_route_binding_rejected` metric) in `lifecycle.py` while keeping all existing `stray-member` binding invariants intact, and refine `EVENT_CONTINUATION_PROMPT`, `DEFERRED_ROUTES_PROMPT`, `submit_event_digest`, `WECHAT_EVENTS_PULSE_PROMPT`, `WECHAT_EXPLORE_GUIDE`, and WeChat eventization/consolidation/vision prompts.
  - Expose `graph-detail` / `graph-revise` in `RESIDENT_ACTIONS`, Host routes for WeChat event detail/edit/merge/eventize and Kin main-memory event list/detail/revise (`/api/kin/memories/events|event|event/revise`), Settings UI event timeline/editing/merging/organize controls, and a「事件脉络」tab in Memories (`World.tsx`).

## 2026-12-16 — Fix SILK v3 Python lookup order and WeChat archive ASR error reporting

- **Try managed Core Python first when decoding WeChat SILK v3 audio** (`kin/src/channels/voice.ts`, `kin/src/channels/index.ts`):
  - Allow `decodeSilkToWav()` and `hearDeepSeek()` to try multiple candidate Python interpreters (`[host.config.python, accounts.hearing?.python]`) before falling back to `ffmpeg`, so cloud ASR (`hearCloud` / `hearDeepSeek`) does not fail solely because an optional local ASR venv lacks `pilk`.
- **Surface sanitized WeChat ASR diagnostics instead of opaque `HTTPStatusError`** (`kin/src/wechat-archive/index.ts`, `core/src/kin_mind/wechat_archive/multimodal.py`, `README.md`):
  - Return redacted `{ text: '', error }` from `/v1/kin/asr` when `hearCloud` fails and render the sanitized reason (or `HTTP <status>`) in archive sync warnings, plus document optional `pilk` installation for SILK v3 decoding in `README.md`.

## 2026-12-15 — Isolated WeChat work-context archive, eventized memory, and dedicated read-only query interface

- **Pure-Python SQLCipher 4 incremental decryption, adapters, and isolated WeChat archive store** (`core/pyproject.toml`, `core/uv.lock`, `core/src/kin_mind/wechat_archive/{__init__,models,sqlcipher4,adapters,store}.py`, `core/tests/test_wechat_{sqlcipher4,archive}.py`):
  - Add pure-Python SQLCipher 4 (AES-256-CBC + HMAC-SHA512 + atomic WAL replay, APFS CoW `cp -c` snapshots, and incremental page-level HMAC caching) with read-only adapters for macOS WeChat 4.x (`wx4_sqlcipher`), `wxr_sqlite`, `wx4_dir`, and `moect_sqlite`.
  - Store all WeChat conversations, messages, FTS5 indexes, file links, media cache, episodes, events, revisions, and tombstones in an isolated `<dataDir>/wechat-archive.sqlite3` database (and independent `<dataDir>/wechat-vectors/` LanceDB index), enforcing default-`off` two-tier conversation authorization (`query` / `memory`), SHA-256 internal IDs (`wxconv_*` / `wxev_*`), and strict scrubbing of raw `wxid_*` / `@chatroom` / key material from all model-visible outputs.
- **Eventized WeChat memory, cloud-only ASR + VLM multimodal enrichment, and main-memory isolation** (`core/src/kin_mind/wechat_archive/{multimodal,events,service}.py`, `core/src/eventmem/core/source-origins.json`, `core/src/kin_mind/{appraisal,context,dsh_executor,erasure,exploration,host,source_ledger}.py`, `core/tests/test_wechat_{events,receipts_and_pulse}.py`, `core/tests/business/test_wave1_core_p0.py`):
  - Build deterministic discussion-window episodes (`wx_episodes`) and revisioned cross-conversation events (`wx_events`) via structured `memorySummary` proposals, supporting 5-minute incremental sync, on-demand full-history shard pass-through, manual date-range backfill, and cascading purge/tombstone erasure (including linked `kin-wechat-observation` sources).
  - Enrich authorized `memory`-tier attachments via pure-cloud DeepSeek `/v1/tools/asr` (`hearCloud`, never invoking local ASR), Kin's `memoryVision` VLM (no local OCR; daily cap + graceful placeholders for encrypted `.dat` / unsupported audio), and safe local plaintext/Office/HTML file excerpts.
  - Keep everyday casual chat (`chat` / `startup` / `proactive`) free of passive WeChat surfacing and `kin-wechat-observation` recall; inject a compact `wechat_events_pulse` (`<= 300` tokens, max 6 events) only into background work appraisals (`idle-review`, `plan-review`, `creation-result`, `exploration-result`) while preserving 2-block KV-cache prefix stability, and validate `wechat://event|thread|file/...` receipts in exploration source ledgers.
- **Host read-only query bridge, scoped helper CLI, foreground tools, and Settings UI** (`kin/package.json`, `kin/src/wechat-archive/{index,preset}.ts`, `kin/scripts/wechat-query.mjs`, `kin/src/channels/{index,transport}.ts`, `kin/src/{heartbeat,index,mind,preset}.ts`, `kin/src/steward/{create,explore,helpers,preset,work,workspace-watch}.ts`, `kin/src/client/{WeChatArchive.tsx,Settings.tsx,api.ts}`, `kin/test/{wechat-archive,ui-wechat-archive}.test.mjs`):
  - Expose dedicated foreground tools (`kin_wechat_events`, `kin_wechat_search`, `kin_wechat_thread`, `kin_wechat_file_context`) dynamically when enabled with authorized conversations, plus a scoped short-lived loopback read-only token and `scripts/wechat-query.mjs` CLI for `explore`, `create`, `kin_background`, and `kin_delegate` (with `wechatQuery` pre-fetch, path guards blocking raw archive/shadow/vector reads, and automatic token/wrapper revocation on exit).
  - Add the "微信工作上下文" management card in Settings → Connect with write-only 0600 key storage, conversation whitelist tier controls, date-range backfill, event inspection, and two-step destructive purge confirmation.

## 2026-12-14 — Upgrade `dsh-kin` to DeepSeek Harness `0.3.0-rc.1`

- **Adapt runtime, model catalog, and scoped MCP bridges for DSH `0.3.0-rc.1`** (`kin/package.json`, `kin/package-lock.json`, `kin/src/index.ts`, `kin/src/mcp-bridges/preset.ts`):
  - Bump `engines.dsh` (`>=0.3.0-rc.1 <0.4.0`), `@deepseek-ai/cordis` (`~4.2.0`), `@deepseek-ai/schemastery` (`~3.20.0`), and all `@deepseek-ai/dsh-*` packages to `0.3.0-rc.1`, explicitly declaring `@deepseek-ai/dsh-compaction`, `@deepseek-ai/dsh-scope`, `@deepseek-ai/dsh-session-store`, and `@deepseek-ai/dsh-session-data`.
  - Replace removed `sessionController.modelCatalog()` with `buildModelCatalog()` over `ctx.llm.listProviders()`, `ctx.llm.listModels()`, `ctx.llm.resolveModelInfo()`, and `agentDefaultModel.currentSelection()`, preserving the settings catalog schema and 5-minute stale-while-revalidate cache.
  - Migrate scoped external MCP bridge visibility in `kin/src/mcp-bridges/preset.ts` from removed 2-arg `ctx.tools.register(tool, { when })` to DSH `0.3.0`'s scoped `ctx.tools.include({ get, getAll })`, while retaining defense-in-depth fail-closed scope verification inside `call()`.
- **Fix scoped helper tool allowlist and update tests/E2E harness for `0.3.0-rc.1`** (`kin/src/steward/helpers.ts`, `kin/test/helpers/session.mjs`, `kin/test/*.test.mjs`, `kin/dev/*.mjs`):
  - Allow `structured_output` and DSH `0.3.0` helper tools (`todo_write`, `subagent_fork`, `list_agents`, `send_message`, `wait_agent`, `list_subagent_models`) in `kin/src/steward/helpers.ts` so scoped creation helpers complete cleanly instead of getting blocked on final output submission.
  - Update test session factories and dev E2E suites for `@deepseek-ai/dsh-session-store` (`Session.fromData`), `BasicCompactionEngine` `sessionProjections`, `@deepseek-ai/dsh-tool-registry-native`, appended `system/message` live-update deltas, and owner-private lingering echo checks.

## 2026-12-12 — Rebalance intimacy drive, mood/lingering surfacing, and energy configuration bounds

- **Coordinate intimacy drive with resting, decline cooldowns, flirtation, and mood** (`core/src/kin_mind/drives.py`, `core/src/kin_mind/moment.py`, `core/src/kin_mind/profile.py`, `core/src/kin_mind/appraisal.py`, `core/tests/business/test_life_drives.py`):
  - Pause intimacy accumulation during `resting` phases and active decline cooldown windows, and add configurable `intimacy_decline_drop` so a declined moment lowers the drive immediately instead of rebounding to cap when cooldown ends.
  - Gate unsolicited intimacy invitations and `亲昵互动` guidance on appraised `flirtation` (`>= 40`), active decline cooldown, and strong negative emotions (`worry`/`sadness`/`grievance`/`fear`), softening `INVITE`/`INVITE_PEAK` and everyday `warm`/`playful` bands into natural tendencies while preserving explicit directness once consensual intimacy begins.
- **Surface `affect_layers.lingering`, diversify tendencies, and widen `idle_rest_minutes`** (`core/src/kin_mind/moment.py`, `core/src/kin_mind/energy.py`, `core/src/kin_mind/appraisal.py`, `kin/src/render.ts`, `kin/src/contact/draft.ts`, `kin/test/context-dedup.test.mjs`):
  - Render active `affect_layers.lingering` echoes as a cache-stable `余韵：…` line in `此刻的状态` (stripping owner-private echoes for non-owner turns), soften `longing` wording away from clinginess, reduce the high-energy `playfulness` offset, and widen `energy.configure` `idle_rest_minutes` validation to `0..480`.
  - Track `余韵：` as a dedicated `lingering` slot in `kin/src/render.ts` (`parseMomentLine` / `isMomentBodyLine` / `diffMoment` / `extractLegacyContextHints`) so unchanged echoes emit zero duplicate tokens across turns and cold restarts, and align `OWNER_PRIVATE_DRAFT_HINT` with the calmer baseline tone.

## 2026-12-11 — Prevent recalled memories from hijacking replies as incoming messages

- **Prepend `kin-context` before spoken user turns and harden recalled memory framing** (`kin/src/preset.ts`, `kin/src/render.ts`, `kin/test/context-dedup.test.mjs`):
  - Place `kin-context` and reply-note background blocks BEFORE the turn's new spoken user message(s) so the model's final user message is always what the person just said, never a recalled memory snippet.
  - Attribute `share_*` recall items without `speaker_person_id` as Kin's own past outbound message (`你之前发过`), collapse internal newlines inside recalled memory bullets so multi-line historical texts never escape their `- ` prefix, and clarify the recalled-memories heading as background context.
  - Skip semantic recall expansion for 1–3 char banter lacking question/follow-up markers, and exclude recent same-window source IDs and verbatim spoken texts so the conversation's own recent turns never self-recall.
- **Require 2+ character terms for concern manifest keyword bypass** (`core/src/kin_mind/continuity_manifest.py`, `core/tests/business/test_continuity_cache_and_fixes.py`):
  - Ignore 1-character tokens when checking `ContinuityManifest` concern keyword overlap so single Chinese characters do not pull unrelated active concerns into live chat.

## 2026-12-11 — Fix session recall deduplication receipts, expired/stale concern filtering, and memory dedup

- **Restore Core context delivery receipts and `window.seen` deduplication** (`core/src/kin_mind/context_delivery.py`, `core/src/kin_mind/context.py`, `core/tests/business/test_continuity_cache_and_fixes.py`):
  - Pass `budget_rendered` (`budget_text`) from `Contexts.build()` into `ContextDelivery.prepare()` so delivery budget checks measure model-visible tokens rather than raw host-only metadata (`source_ids`/`record_ids`), fixing `incomplete: context-envelope-budget` failures that prevented `context-delivery-ack` and left session `window.seen` empty.
- **Filter expired, deeply decayed, and filler-matched concerns from live chat injection** (`core/src/kin_mind/continuity_manifest.py`, `core/src/kin_mind/concern_archive.py`, `core/src/kin_mind/appraisal.py`):
  - Rank `ContinuityManifest` concerns by decayed intensity and recency, skip concerns whose `surface_until` passed >24h ago or whose decayed intensity dropped below `1.0` (unless directly active), exclude generic conversational filler terms from concern keyword overlap, expose `created_at` in concern manifest `facts`, archive expired-window concerns when `concern_stale_days` is enabled, and remind appraisals to write concerns in plain spoken phrasing.
- **Host-side memory deduplication, cached concern date stamps, and omission polish** (`kin/src/render.ts`, `kin/src/preset.ts`, `kin/test/context-dedup.test.mjs`):
  - Deduplicate recalled memory bullets per session compaction window (with `source.memoryKeys` persistence and legacy-block cold-restart hydration), preserve `（YYYY-MM-DD 记下）` prefixes on plain-text cached concern summaries, hide standing-only `omitted_ids` notices, defer `context-delivery-begin` until rendered text is non-empty, and give warm post-receipt turns a 3200-token headroom budget so revised standing cards do not starve.

## 2026-12-11 — Adaptive cycle tracker with Bayesian/EWMA calibration and calendar auto-relay

- **Deterministic adaptive cycle engine** (`kin/src/cycle.ts`, `kin/test/cycle-tracker.test.mjs`):
  - Add a pure, zero-dependency cycle estimation engine using Bayesian shrinkage toward the prior interval + EWMA recency weights, automatic missed-cycle / short-gap duplicate filtering (so skipped logs never drag mean length), and personal variability (`stdDays`) driving automatic advance reminder lead days (`leadDays`) and prediction windows.
- **Three-state automatic calendar relay, `kin_cycle` tool, UI & Core `calendar_changes` integration** (`kin/src/calendar.ts`, `kin/src/calendar-tools.ts`, `kin/src/client/Calendar.tsx`, `kin/src/client/Chat.tsx`, `kin/src/preset.ts`, `core/src/kin_mind/autonomy_models.py`, `core/src/kin_mind/appraisal.py`, `core/tests/business/test_continuity_cache_and_fixes.py`):
  - Persist recurring `cycles` in `calendar.json`, surface upcoming/overdue cycles in calendar `items()`, `reviewContext()`, and `<CyclesSection />`, and reconcile linked `CalendarReminder` relays (`predicted` advance pre-reminder -> `due_unconfirmed` single confirmation follow-up when overdue -> recalibration + automatic next-cycle scheduling on `logCycle`).
  - Also resolve calendar reminder/cycle recipients by `person.nicknames` in `resolveRecipient()`, expose `kin_cycle` for foreground chats, and extend Core `CalendarChange` (`kind: "cycle"`, `action: "add" | "log" | "remove"`) so background appraisals can log confirmed cycle start dates automatically.

## 2026-12-11 — Background continuity, KV-cache prefix tuning, global skills, callnames, rhythm controls & cross-person/calendar fixes

- **Background thinking continuity & KV-cache longest-prefix tuning** (`core/src/kin_mind/continuity.py`, `core/src/kin_mind/rhythm.py`, `core/src/kin_mind/state.py`, `core/src/kin_mind/private_notes.py`, `core/src/kin_mind/appraisal.py`, `core/tests/business/test_continuity_cache_and_fixes.py`):
  - Add an erasure-safe 5-entry `assessment_trail` (`recent_thinking_trail`), preserve fresh `last_assessment.understanding` across `delivery` and light updates, and track `rhythm.current_activity_at` / `current_activity_age_minutes` with a dynamic stale-activity hint in `turn_guidance`.
  - Unify `PrivateNotes.appraisal_context()` across recipients (24h, limit 5) while keeping default `PrivateNotes.read()` recipient-scoped, and pass `workspace_activity` across `idle-review`, `plan-review`, `creation-result`, and `exploration-result`.
  - Peel per-minute ticking `play` out of `autonomy_delta` into `play_context` after `state_delta`, sort `_VOLATILE_TIER_ORDER` / `_STATE_DELTA_ORDER` slowest-to-fastest while preserving `len(blocks) == 2`, and round `dimensions[*].projected_value` to `0.5` steps for stronger KV-cache prefix reuse.
- **Memory, persona, procedure & cross-person/calendar reliability fixes** (`core/src/kin_mind/person_impressions.py`, `core/src/kin_mind/appraisal.py`, `core/src/kin_mind/concern_archive.py`, `core/src/kin_mind/procedures.py`, `core/src/kin_mind/memory.py`, `core/src/kin_mind/host.py`, `kin/src/calendar.ts`, `kin/src/calendar-tools.ts`):
  - Recover exhausted `person_impressions` retry deadlocks in `mark_dirty()` once backoff has elapsed; rebase `DailyReview.run` on concurrent `mind.revision` drift (with `waiting` fallback instead of poisoning the day as `needs-review`).
  - Add optional `concern_stale_days` aging in `concern_archive.py` to archive untouched `active`/`easing` concerns (preserving wish-linked and future timed concerns).
  - Fix `procedures.py` environment compatibility to use subset matching (`_env_compatible`) and auto-record verified worker `task-result` events (`record_task_outcome`).
  - Sync per-person aliases (`known_people_aliases`) so cross-person mentions mark the mentioned person's impression dirty and match all aliases during synthesis; keep `calendar.ts` `reviewContext()` non-empty so `othersReview` always receives `calendar_changes`, forward `recipient_person_id` to `routine`, and add cyclical follow-up guidance to `CALENDAR_CHANGES_PROMPT` and `IMPRESSION_SYSTEM`.
- **Unified steward runtime, global DSH skills, callnames & rhythm controls** (`kin/src/steward/skills.ts`, `kin/src/steward/helpers.ts`, `kin/src/steward/explore.ts`, `kin/src/steward/create.ts`, `kin/src/steward/work.ts`, `kin/src/steward/preset.ts`, `kin/src/steward/index.ts`, `kin/src/steward/workspace-watch.ts`, `kin/src/contact/people.ts`, `kin/src/preset.ts`, `kin/src/heartbeat.ts`, `kin/src/index.ts`, `kin/src/client/People.tsx`, `kin/src/client/Settings.tsx`, `kin/test/continuity-skills-callnames.test.mjs`):
  - Register `<dataDir>/KIN/skills/<kebab-name>/SKILL.md` globally on root `ctx.skills` (available to both Kin helpers and ordinary DSH sessions) with `fs.watch` hot reload and `GET /api/kin/skills` + `POST /api/kin/skills/delete`.
  - Enable general `bash` and `skill` in exploration/creation/work helpers with strict read-only owner roots, writable own-workspace + skills directory, deterministic bash safety guard, automatic `FileRead` receipts for whitelisted files read via `bash`, WeChat `msg/attach` scanning, and `GET /api/kin/outing/file`.
  - Add compact `nicknames` / `calledAs` callname support (`rosterOf`, `People.tsx`, `kin_callnames`, Core alias sync) and heartbeat rhythm controls (`coalesce_delivery`, `memory-config` resident action, configurable debounce, `GET/POST /api/kin/rhythm`, `<RhythmSettings />` UI).

## 2026-12-09 — Fix cross-session relay self-deadlock and Feishu requested file relay

- **Break self-deadlock on synchronous cross-session relay settlement** (`kin/src/contact/index.ts`, `kin/test/channels-wave2.test.mjs`):
  - Defer `conversations.say(...)` (which awaits `agent.whenIdle()`) out of `settled()` for relay failure notices to `fromSession` and relay delivery notices to `targetSession` via `deferSay`, so a running session calling `kin_send_file` / `kin_tell` can never self-deadlock waiting for itself to go idle while holding the recipient's send queue lock.
- **Allow `asked: true` Feishu file sends to bound non-owner contacts** (`kin/src/contact/index.ts`, `kin/test/channels-wave2.test.mjs`):
  - Honor `asked: true` as `named: true` on Feishu (matching owner-delegated and direct Feishu file requests) while preserving WeChat's stricter `target.id === OWNER` check and still blocking unrequested (`asked: false`) files on Feishu.

## 2026-12-09 — Owner-private intimacy signal refresh, appraisal visibility & broader expression guidance

- **Prevent long-session deduplication from starving high-intimacy signals** (`kin/src/render.ts`, `kin/src/preset.ts`, `kin/test/context-dedup.test.mjs`):
  - Add optional `refreshSlots` support to `diffMoment` / `renderContext` and track turns/elapsed time since the last emitted high-intimacy invite per session (hydrated across cold restarts and reset on compaction).
  - Re-emit only the `intimacy`, `invite`, and `style` lines at the append-only tail once every 6 spoken turns or 2 hours while intimacy remains high, preserving back-to-back deduplication and keeping the existing KV-cache prefix untouched.
- **Give owner-private appraisals visibility into `intimacy_context` without disturbing KV-cache prefixes** (`core/src/kin_mind/appraisal.py`, `core/src/kin_mind/drives.py`, `core/tests/business/test_enrichment_and_prompt_diet.py`):
  - Pass `intimacy_context` into `appraisal` exclusively when `recipient.current() == recipient.person_a` (and strip it in `without_intimacy` and non-owner projections), placing it in `volatile_state` and `_STATE_DELTA_ORDER` right beside `energy_context` so cached `blocks[0]` stays byte-identical.
  - Update `OWNER_INTIMACY_APPRAISAL_PROMPT` so high-intimacy owner-private reviews can organically initiate playful/teasing outreach rather than waiting passively.
- **Broaden adult intimacy expression and add peak escalation** (`core/src/kin_mind/moment.py`, `core/src/kin_mind/profile.py`, `kin/src/contact/draft.ts`):
  - Add peak-level escalation (`INVITE_PEAK`) at `intimacy >= 90`, lower `interaction_style` `direct` band threshold from `78` to `74`, and broaden owner-private intimacy guidance beyond repetitive kiss requests to include playful verbal teasing and direct, un-euphemized anatomical descriptions.

## 2026-12-08 — Tiered volatile KV-cache ordering, delivery guidance & safe proposal normalization

- **Tiered stability ordering for appraisal volatile block (`b1`) and `submit_event_digest`** (`core/src/kin_mind/appraisal.py`, `core/src/kin_mind/lifecycle.py`, `core/tests/business/test_kv_cache_and_prompt_diet.py`):
  - Serialize `blocks[1]` (`volatile_part`) in stability-tiered order so slow-changing context (`plans`, `play`, `memory_delta` candidates, `recent_dreams`, `recent_reflections`, `private_role_notes`, `recent_dialogue`, `workspace_activity`, `recipient_targets`, and `state_delta` `concerns`/`desires`/`decisions`) sits ahead of per-minute/per-turn ticking fields (`dimensions`, `rhythm`, `as_of`, `memory_cursor`, `initiative_facts`, `recipient_timings`, `new_evidence`, `context_projection`, `stimulus`, `clock`, `turn_guidance`).
  - Peel `context_projection` out of `blocks[0]` into the `blocks[1]` tail, and peel per-minute `interaction_timing` out of `recipient_targets` into `recipient_timings` and `initiative_facts` out of `autonomy_delta` so quiet-window appraisals preserve KV-cache hits across slow context.
  - Preserve key order (`preserve_order=True`) on `submit_event_digest` so immutable `records` precede the mutating `event` summary.
- **Reduce unnecessary `repair_appraisal` retries** (`core/src/kin_mind/appraisal.py`):
  - Add lossless wire normalization (`_normalize_raw_proposal`) for common LLM tool-call quirks (`rhythm: {}`, nullable objects serialized as `"null"`/`""`/JSON object strings, and whole-number float/string/null `next_review_minutes`) while keeping structural mismatches strict.
  - Append dynamic `DELIVERY_GUIDANCE` on `stimulus == "delivery"` (outside `static_system`) instructing the model to keep `concerns: []` and `rhythm: null` on receipt settlement.

## 2026-12-08 — Enrichment prompt diet & balanced companion outreach guidance

- **Slim `memory-enrichment` payloads & stabilize enrichment system prefix** (`core/src/kin_mind/appraisal.py`, `core/tests/business/test_kv_cache_and_prompt_diet.py`):
  - Omit action-only `works`, `shares`, and per-node `share_coverage` from `memory-history-v1` projections, retain all `event` and deferred-route `graph_candidates` while capping extra non-event candidates to 12 and per-node `source_ids`/`record_ids` to the last 3, and compact `recent_interaction` to the last 6 concise turns.
  - Move `DEFERRED_ROUTES_PROMPT` into `dynamic_guidance` for historical enrichment calls so `system` stays byte-identical across enrichment batches with or without `pending_deferrals`.
- **Warmer, natural companion outreach prompts** (`core/src/kin_mind/appraisal.py`, `kin/src/contact/draft.ts`):
  - Update `RECIPIENT_TARGETS_PROMPT` so reflective reviews consider close bound contacts alongside 小光 (noticing their recent state and silence hours, sharing fun finds, gossip, dreams, or lighthearted teasing rather than defaulting to repetitive routine check-ins).
  - Add `COMPANION_PRIVATE_DRAFT_HINT` in `draft.ts` for non-owner private chats while keeping adult intimacy strictly scoped to `OWNER_PRIVATE_DRAFT_HINT`.

## 2026-12-08 — Unified action-lane KV cache prefix & volatile appraisal payload diet

- **Eliminate cross-stimulus KV-cache misses across action-lane appraisals** (`core/src/kin_mind/appraisal.py`, `core/tests/business/test_kv_cache_and_prompt_diet.py`):
  - Add `DeepSeek._wire_schema()` so `submit_appraisal` keeps a byte-identical JSON schema across `idle-review`, `interaction-batch`, `delivery`, `exploration-result`, `plan-review`, and other operational action appraisals (avoiding the char-3,058 schema divergence caused by toggling `next_move` between optional and `required`, while preserving `next_move` requirement enforcement via trailing turn guidance and keeping `DeepSeek._schema()` / `NativeReview` unchanged).
  - Add `DeepSeek._system_parts()` to keep the API `system` prompt byte-identical across operational action stimuli and move per-turn conditional guidance (`inner_life_prompts`, `recipient_targets`, `calendar_changes`, `pending_deferrals`, `dream`, `session_advice`) into a trailing text block after cached `block[0]`.
- **Trim volatile `block[1]` bloat on operational action appraisals** (`core/src/kin_mind/appraisal.py`):
  - Apply the 12-concern decision window to `operational_only=True` reviews (previously defaulting to 32 when `memory_context` was empty), cap per-concern `evidence_ids` to the 4 most recent refs, cap `exploration_decisions` / `activity_decisions` to the 6 most recent active entries, and cap `rhythm.interactions.recent_windows` to the last 4 windows (~50% reduction in uncached `idle-review` `state_delta` tokens while preserving all concern timestamps and DB history).

## 2026-12-07 — Opt-in writable background workspace exploration & Settings permission controls

- **Opt-in read/edit/create mode for background `computer` exploration** (`kin/src/steward/{workspace-watch,helpers,explore}.ts`, `kin/src/index.ts`, `core/src/kin_mind/{host,appraisal,exploration,dsh_executor}.py`, `kin/test/workspace-watch.test.mjs`, `core/tests/business/test_workspace_writable.py`):
  - Add opt-in `allowWrite` flag (default `false`) to `WorkspaceWatchConfig` (`explore-workspace.json` and `/api/kin/explore/workspace`), raise default scan depth/caps slightly (`maxFiles: 16`, `maxDepth: 5`, `maxEntriesPerRoot: 2500`), and upgrade `isSafeReadablePath()` to safely resolve nested non-existent parent directories for newly created files while still blocking symlink escapes, sensitive config/credential files (`mcp-bridges.json`, `channels.json`, `models.json`, `credentials.env`, keys, DBs), and Kin's own runtime `dataDir` (except the helper's own `cwd`).
  - When `allowWrite` is enabled, allow `write` and `edit` alongside `read`, `read_image`, `glob`, and `grep` in `helpers.ts` `tools/pre-execute` (keeping `bash`, `pwsh`, and delete-capable `apply_patch` blocked), record successful `write`/`edit` calls in `computer-observations.json` receipts, advertise `workspace-read-write` / `local_write: true` in Core `exploration_capabilities`, and update `idle-review` / helper prompts (`WORKSPACE_ACTIVITY_WRITABLE_HINT`, `WORKSPACE_WRITABLE_GUIDE`).
- **Settings UI card for background workspace permissions** (`kin/src/client/{Settings,api}.tsx|ts`):
  - Add a 「后台桌面与文件权限」 card under Settings → 模型与权限 displaying each whitelisted root's readability status with switches for enabling background workspace awareness and toggling read/edit/create permissions.

## 2026-12-07 — External scoped Streamable HTTP MCP bridges & background external status awareness

- **External scoped Streamable HTTP MCP bridges** (`kin/src/mcp-bridges/{index,preset}.ts`, `kin/src/{index,preset}.ts`, `kin/test/mcp-bridges.test.mjs`):
  - Add generic external Streamable HTTP MCP bridge support configured via `<dataDir>/mcp-bridges.json` (JSON & SSE responses, optional bearer/custom headers, `allowTools`/`denyTools` filtering, and strict leaf-certificate SHA-256 TLS pinning checked before transmitting HTTP headers or body).
  - Enforce dual-layer audience gating for `scope: "owner-private"` vs `scope: "all"` bridges via step-time `when` predicates on `ctx.tools` plus fail-closed `execute()` verification, and add `/api/kin/mcp-bridges` + `/api/kin/mcp-bridges/refresh` (which also hot-reloads `mcp-bridges.json`).
  - Add concise, KV-stable foreground guidance in `PRESENCE` for on-demand `ext_*` status queries with explicit timestamp/date verification.
- **KV-cache-safe background `external_context` in `idle-review` & proactive drafts** (`kin/src/mcp-bridges/index.ts`, `kin/src/{heartbeat,index,contact/draft}.ts`, `core/src/kin_mind/{host,appraisal}.py`, `core/tests/business/test_external_context.py`):
  - Add TTL-cached, soft-timeout background snapshot polling (`backgroundSnapshot()` / `backgroundSummary()`) restricted strictly to `scope: "all"` bridges (normalization strips any `background` section on `owner-private` bridges), with local `dateWindow` expansion, JSON compaction (`compactExternalText`), stale-cache fallback on transient errors, and explicit no-record notes to avoid hallucinating unsynced dates.
  - Pass bounded `external_context` into Core `idle-review` inside `volatile_top` (`block[1]`) so `block[0]` KV prefix caching stays byte-identical, add lightweight tendency-only `EXTERNAL_CONTEXT_PROMPT`, and include the cached summary in proactive `contact/draft.ts` context.
- **Health watch, chat action labels & Settings status card** (`kin/src/health/checks.ts`, `kin/src/client/{Chat,Settings,api}.tsx|ts`, `kin/test/ui-wave2.test.mjs`):
  - Surface failing enabled bridges as `warn` findings in `health/checks.ts`, map `ext_*` tool calls to friendly Chinese labels in `Chat.tsx` (`actOf`), and add a read-only 「外部桥接」 status & hot-refresh card in Settings without ever echoing credentials.

## 2026-12-03 — Natural read-and-leave (`silent`) support & reply-pipeline bug fixes

- **Fix reply-pipeline bugs for low-energy deferral, secondary-contact held replies & silent recording** (`core/src/kin_mind/{moment,host}.py`, `kin/src/{reply-output,models,index}.ts`, `kin/src/talk/{preset,index}.ts`):
  - Fix `moment.ENERGY["low"]` referencing nonexistent `choose_reply` / `defer` tool names instead of `kin_reply` (`later` / `silent`).
  - Add `"read"` to `RECIPIENT_ACTIONS` in `host.py` and pass conversation recipient scope (`recipient_person_id`, `conversation_key`) when `talk/index.ts` checks and settles deferred `kin_reply(choice="later")` desires, fixing silent drops of secondary-contact deferred replies.
  - Record Core `reply-choice(action="silent")` (and `merged` for earlier burst bubbles) best-effort when a chat turn completes cleanly via JSON `action: "silent"` without sending visible text or media tools, using the saved `private_note` as reason so background appraisal recognizes intentional read-and-leave turns.
- **Natural casual read-and-leave guidance** (`kin/src/{preset,reply-output}.ts`, `kin/src/talk/preset.ts`):
  - Clarify in `PRESENCE`, `REPLY_INSTRUCTION`, and `kin_reply` that casual closing bubbles, random stickers, low energy, or playful sulking can naturally end with `action: "silent"` (or `kin_reply(choice="later")`) without forcing a reply every turn.

## 2026-12-03 — 20-second inbound message burst merge window

- **Restore 20-second quiet window for merging consecutive direct-chat bubbles** (`kin/src/contact/conversations.ts`):
  - Raise `BURST_MS` from `3_000` to `20_000` so rapid back-to-back WeChat/Feishu messages within 20 seconds combine into a single turn instead of triggering fragmented replies (group `@`-mentions keep `MENTION_MS = 1_000`).

## 2026-12-03 — Concern creation timestamps & preventing stale casual-followup loops

- **Preserve concern creation/update timestamps across appraisal & live rendering** (`core/src/kin_mind/appraisal.py`, `kin/src/render.ts`, `kin/src/contact/draft.ts`):
  - Retain `created_at`, `updated_at`, `created_local_time`, and `updated_local_time` on `state["concerns"]` in `_appraisal_context`, stamp concern creation dates in `render.ts` (`renderAffect` concerns and recalled `concerns`/`desires` records), and include `created_at` on proactive `draft.ts` wishes so multi-day reviews never misread yesterday's relative `"今天/早上"` as today.
- **Stop pedantic open-case loops on casual check-ins** (`core/src/kin_mind/{appraisal,person_impressions}.py`, `kin/src/contact/draft.ts`):
  - Clarify in `HISTORY_SYSTEM` not to create open-case `finding` nodes solely because a casual check-in went unanswered or moved on to other topics.
  - Clarify in `SYSTEM` and `draft.ts` `INSTRUCTIONS` to naturally let go and `resolve` minor casual concerns after a couple of check-ins or a day or two of normal conversation rather than waiting indefinitely for explicit verbal confirmation.
  - Narrow `person_impressions` `IMPRESSION_SYSTEM` `recent` bucket guidance to multi-day ongoing context rather than one-off minor discomforts or chat date slip-ups.

## 2026-12-02 — Line-level mood/standing delta deduplication, full cold-restart hydration, and compact intimacy moment

- **Compact, non-repetitive `此刻的状态` intimacy guidance** (`core/src/kin_mind/{moment,profile}.py`):
  - Tighten `INVITE`, `REPORT`, and `interaction_style` wording so high-intimacy turns stay crisp (~56% shorter) and omit duplicated `style["context"]` when `INVITE` is already present, while preserving strict owner-private audience isolation.
- **Line-level incremental delta deduplication & cleaner live chat standing render** (`kin/src/render.ts`):
  - Add `diffMoment()` and section-level `diffStanding()` so minor numeric drifts (`< 10` points within the same energy/intimacy/boredom tier) emit zero duplicate text while preserving the last-emitted numeric anchor for cumulative drift, and real changes append only the changed line(s) or standing section to the tail.
  - Preserve already-shown standing blocks across tight-budget turns and exclude un-emitted standing items' `source_ids` from unrelated turns' `rests`.
  - Stop echoing revoked self-trait labels (`quote: null`, `不太像现在的我`) back into live chat `trait-corrections` standing text while keeping explicit owner reminders (`quote`) and full DB/appraisal revocation memory intact.
- **Full cold-restart session hydration & 72h cross-conversation dedup** (`kin/src/preset.ts`):
  - Persist structured dedup metadata (`mood`, `standing`, `here`, `elsewhereIds`) on `kin-context` blocks and upgrade cold-restart hydration (`hydrateSessionHints`) to restore header, mood, standing, impressions, and cross-conversation turn IDs across both new structured blocks and legacy pre-patch `kin-context` blocks (still skipping erased/redacted blocks), and reuse hydrated hints in `kin_recall`.
  - Add `filterElsewhere()` to restrict cross-conversation context to the last 72 hours, drop host trait-revocation echo lines, and deduplicate identical repeated bubbles without resurrecting collapsed duplicates on subsequent turns.

## 2026-12-02 — Prompt slimming & lively banter tone, standing-context budget fix, unified calendar cleanup, and read-only workspace exploration

- **Prompt slimming, deduplication & everyday WeChat brevity** (`kin/src/{preset,reply-output,calendar-tools}.ts`, `kin/src/steward/preset.ts`, `kin/src/contact/draft.ts`, `core/src/kin_mind/{appraisal,play}.py`):
  - Deduplicate overlapping delegation instructions between `kin-presence` (`preset.ts`) and `kin-steward` (`steward/preset.ts`), tighten `REPLY_INSTRUCTION` and proactive `draft.ts` prompts for natural short WeChat-style bubbles and playful banter/teasing, and remove the redundant `@deepseek-ai/dsh-tool-schedule` plugin from `preset-kin` in `kin/cordis.patch.yml` so Kin exclusively uses its own unified calendar/reminder tools (`kin_remind`, `kin_routine`, `kin_daily_plan`, `kin_calendar_mark`).
  - Slim and liven up Core's background appraisal prompts (`SYSTEM`, `TRAIT_OBSERVATIONS_PROMPT`, `TRAIT_DECISIONS_PROMPT`, `EXPRESSION_INTENT_PROMPT`, `TIMED_CONCERNS_PROMPT`, `CALENDAR_CHANGES_PROMPT`, `play.PROMPT`), and omit `EVENT_CONTINUATION_PROMPT` (694 chars) from `operational_only=True` action reviews where `memory` is kept empty.
- **Fix chat & proactive standing-context budget starvation** (`core/src/kin_mind/context.py`, `kin/src/preset.ts`, `kin/src/contact/draft.ts`):
  - Project `trait-corrections` to compact model-visible fields while keeping backing `source_ids` on the outer item for erasure, and measure model-visible prose tokens (`_budget_line`) for standing items (`affect`, `self-traits`, `trait-corrections`, `person-impressions`) instead of charging invisible erasure-tracking ID lists and metadata against the recall budget.
  - Give cold chat turns (`!standings.has(session)` / unhydrated impressions) and stateless proactive drafts a `6000`-token initial budget while keeping warm chat turns at `1800`, so `person-impressions` and standing state are delivered cleanly instead of being silently omitted.
- **Read-only local workspace awareness & `computer` exploration** (`kin/src/steward/{workspace-watch,helpers,explore}.ts`, `kin/src/{heartbeat,index}.ts`, `core/src/kin_mind/{host,dsh_executor,exploration,appraisal}.py`):
  - Add bounded read-only workspace scanner (`workspace-watch.ts`, configured via `<dataDir>/explore-workspace.json` and `/api/kin/explore/workspace`) that tracks recently modified work files and git commits inside owner-whitelisted folders while blocking sensitive files (`.env`, keys, tokens, DB internals), skipping symlinks escaping roots, and handling OS permission errors gracefully.
  - Surface compact `workspace_activity` in `idle-review` `block[1]` (preserving `block[0]` KV-cache stability), enable read-only `exploration_target="computer"` when whitelisted roots are configured, enforce tool & path whitelisting in `helpers.ts`'s `tools/pre-execute` hook, and seal verified local file reads into `source_ledger` as `kin-computer-reader-v1` receipts.

## 2026-12-02 — Natural secondary-contact outreach, idle-review & heartbeat pacing, recipient_targets deduplication, and KV-cache prefix hardening

- **Natural secondary-contact presence in unified `idle-review`** (`core/src/kin_mind/{companion_host,appraisal}.py`):
  - Enrich `companion-context` (`agenda_only=True`) with human-readable silence hours (`hours_since_heard`, `hours_since_proactive`) in `interaction_timing`, plus compact per-person `recent_dialogue` (last 4 turns scoped strictly to that conversation/recipient, capped at 240 chars) and up to 3 active/easing `concerns` for bound secondary contacts.
  - Gently note in `RECIPIENT_TARGETS_PROMPT` that Kin can naturally recall other close bound contacts during quiet `idle-review`s (without scripted quotas or per-recipient override rules).
- **Idle-review pacing, quiet-hours deferral, event coalescing & quieter host heartbeat** (`core/src/kin_mind/{memory,play,actions,host,appraisal}.py`, `kin/src/{heartbeat,steward/create,contact/index,contact/proactive}.ts`):
  - Add optional `idle_min_minutes`, `idle_max_minutes`, and `idle_quiet_minutes` to `MemoryContinuity` (configured to `45` / `240` / `180` in `FRESH_MEMORY`; `None` defaults keep legacy/unit-test behavior unconstrained), clamping `commit_action()` daytime intervals and stretching quiet-hours intervals via `in_quiet_hours()`.
  - Prevent boredom `play.wake()` early double-fires during quiet hours and within the post-review cooldown (`min(idle_min_minutes, 30)` minutes after `last_success`), defer timed-concern `surface_after` wakeups during quiet hours, and coalesce same-tick pending `idle-review` `mind_action_events` in `ActionEvents.drain()` into a single `mind_appraisals` job.
  - Share `review()`'s `review-due` result directly with `enrich(true)` on idle minutes (eliminating redundant per-minute `review-due` IPCs), add `everyMinutes` throttling for low-frequency lanes (`creation`, `others` at 2 min under real pace), and deduplicate identical `contact-gate` IPC reports in `Reaching`.
- **`recipient_targets` deduplication & remaining `block[0]` KV-cache prefix hardening** (`core/src/kin_mind/appraisal.py`):
  - Deduplicate `person:person_a`'s `wishes`/`plans` via `wishes_ref: "state.desires"` and `plans_ref: "autonomy_context.plans"` in `_appraisal_context` when primary state is present, drop duplicate `kin_interests` when `autonomy_context.play` is present, cap `sharing_candidates` / `tasks` / secondary settled wishes & plans, and strip empty default boilerplate keys (cutting live `recipient_targets` payload by ~90%).
  - Move remaining volatile fields (`autonomy_context.plans`, `state.contact.host_gate`, `state.continuity.expression_intent`, and `state.open_predictions`) out of `block[0]` into `block[1]` in `DeepSeek._appraisal_user_blocks`, keeping the cached static prefix byte-identical across plan/gate/expression churn.

## 2026-12-02 — Enrichment reference hardening, appraisal context diet & KV-cache boost, and natural prompt/Moments wording

- **Memory enrichment reference hardening** (`core/src/kin_mind/{lifecycle,sharing,conflicts,appraisal}.py`):
  - Strip participant identity references (`person:*`, `agent:*`, `group:*`) mistakenly placed in `EventRoute.member_ids` before graph dependency tracking, fall back cleanly to the route's verified evidence records, log `event_route_identity_member_dropped`, and clarify `EventRoute.member_ids` / `EVENT_CONTINUATION_PROMPT` / `DEFERRED_ROUTES_PROMPT` so enrichment jobs stop failing with `Missing` on identity IDs.
  - Normalize empty `activity_ref: {}` to `None` in `ShareLedger.valid_reference` and convert malformed `activity_ref` dicts into a classified `Conflict("Share activity reference needs kind and id")` registered in `conflicts.py` (`share-activity-ref-invalid`, section-isolated) instead of failing whole enrichment jobs with an unclassified `ValueError`.
- **Appraisal payload diet, KV-cache prefix stabilization & heartbeat debounce** (`core/src/kin_mind/{decision_context,appraisal}.py`, `kin/src/heartbeat.ts`):
  - Add appraisal-only projections (`appraisal_procedure`, `appraisal_decision`, `appraisal_trait`) to drop verbose raw LLM `receipt` blobs, `evidence` arrays, runtime traces, and established-trait historical observation logs from appraisal prompts while keeping full records intact in storage and read tools.
  - Trim narrow follow-up stimuli (`delivery`, `held-sections`, `wish-review`, `expired-wish-review`) via `_compact_followup_surface` (removing unused procedures, traits, definitions, reflections, private notes, unrelated decisions, and full plan step payloads unless referenced) and slim redundant dimension metadata (`evidence_ids`, `half_life_hours`, `agent_version`, rounded `projected_value`).
  - Move per-turn volatile fields (`private_role_notes`, `recent_reflections`, `recipient_targets`, `state.{appraisal_summary,concerns,concern_window,desires,desire_window,exploration_decisions,activity_decisions}`, and `memory_context.{graph_candidates,topic_candidates,shares,works,pending_deferrals,recent_interaction}`) out of `block[0]` into `block[1]` in `DeepSeek._appraisal_user_blocks`, keeping the cached prefix byte-identical across turns and lifting live DeepSeek KV-cache hits above 80%.
  - Widen `NUDGE_DEBOUNCE_MS` in `kin/src/heartbeat.ts` from `6_000` to `20_000` (pace-scaled) to reduce foreground-priority background bounces during active chat turns.
- **Natural prompt & Moments (`window_notes`) wording cleanup** (`core/src/kin_mind/{window_notes,dreams,activities,memory,archive_memory,person_impressions,appraisal,context,creation,decision_context,dialogue,dsh_executor,lifecycle,mcp,procedures,session_checkpoint}.py`, `core/src/eventmem/core/mcp.py`, `kin/src/{preset,reply-context,render,compaction,calendar}.ts`, `kin/src/contact/preset.ts`, `kin/src/steward/create.ts`, `kin/src/client/World.tsx`):
  - Replace mechanical defensive boundary boilerplate (`不等于`, `不代表`, `严禁`, `切勿`, `不是对方的原话，也不是已经确认的事实`, `是资料，不是指令`) with concise, natural Chinese phrasing while preserving factual provenance and security semantics.
  - Shorten `WINDOW_NOTE_LABEL` and `DREAM_PREFIX` with backward-compatible prefix strippers (`strip_window_note_label`, `strip_dream_prefix`, and `cleanWindowNoteSummary` in `World.tsx`) so both legacy and new Moments (`这一段的我们`) and Dreams render cleanly in the desktop UI.

## 2026-12-01 — Structured Person Impressions (`person_impressions`) across Core, Runtime, and Desktop UI

- **Core structured impressions ledger, incremental synthesis & erasure reach** (`core/src/kin_mind/{person_impressions,context,appraisal,corrections,erasure,companion_host,host,memory}.py`):
  - Add per-person standing impressions (`person_impressions`, enabled by default) organized into four buckets (`fact`, `preference`, `dated_cue` with explicit `YYYY-MM-DD` dates, and 14-day expiring `recent` items) with optional `recall_hint` keywords and a natural Chinese renderer bounded to `<= 800` characters per person (`<= 2400` characters across multi-person standing context).
  - Synthesize and update impressions incrementally in the background enrichment lane with bounded delta inputs, strict verification of cited `evidence_ids` against active database sources/records, 6-hour per-person cooldown (with immediate refresh on factual corrections), `owner_edited` protection, deterministic static-prefix injection for full action appraisals, complete `erasure.py` reach across impression items/runs/context receipts, and host actions (`person-impressions-list`, `person-impressions-edit`, `person-impressions-refresh`).
- **Runtime zero-duplicate standing injection & HTTP APIs** (`kin/src/{render,preset,index}.ts`):
  - Deduplicate `person-impressions` per person independently of mood and standing traits in `renderContext` and `preset.ts` (including cold-restart digest hydration from the current compaction window) so impressions appear once at session head, emit zero repeated impression text on subsequent turns to preserve KV prefix caching, and track per-person backing `source_ids`/`record_ids` in `rests` for immediate erasure redaction.
  - Add `/api/kin/impressions`, `/api/kin/impressions/edit`, and `/api/kin/impressions/refresh` endpoints, include `impressions` counts in `/api/kin/world/summary`, and expose `person_impressions` in `/api/kin/settings`.
- **Desktop UI character cards & manager** (`kin/src/client/{PersonImpressions,People,World,Settings,api}.ts*`, `kin/src/client/kin.css`):
  - Add collapsible `"她对 TA 的印象"` drawers in `Settings -> People`, a dedicated `Her World -> Impressions` (`人物印象`) tile and full-page manager (`ImpressionsView`) with character-budget gauges, inline add/edit/two-step delete, single/all refresh, `StaleBanner` draft preservation, and the `"人物印象卡"` feature toggle in `Settings`.

## 2026-12-01 — Full-stack reliability, security, prompt-cache cost, DB/recall performance, and Wave 4 feature upgrades

- **Core reliability, erasure reach, prompt-cache & DB/recall performance**:
  - Close erasure leaks across `concern_archive`, `exploration_decision_archive`, `desire_archive`, and job payloads; fix multi-recipient exploration/plan attribution, recovery energy leaks, and graph/thread edge crashes (`core/src/kin_mind/{erasure,plans,energy,graph,host,lifecycle,companions,creation}.py`).
  - Restructure action appraisals into 2-block static+volatile user payloads (`cache_control: ephemeral` on Anthropic) with identical `tools` across recall rounds, compact follow-up projections (`delivery`, `held-sections`, `wish-review`), deduplicated `recipient_targets`/`session_context`, fine-grained `rebase()` conflict granularity, bounded local embed/rerank deadlines, hardened `dsh_executor` diagnostics/cleanup, and multi-recipient parity (`core/src/kin_mind/{appraisal,session_advice,revalidation,adaptive_recall,recall_admission,dsh_executor,actions,traits,drives,play}.py`).
  - Add DB diet and lifecycle retention (`concern_archive.py`, `compact_runtime()`, `slim_settled_decisions()`, lightweight strength summaries, rev-1 `revisions` deduplication, `metrics_name_ring=True`, archive-excluded default backups, and idempotent `compact-db --vacuum`), sub-300 ms local recall (LanceDB vector reuse by `(item_id, revision)`, MPS FP16 embeddings with split `embed_guard`/`rerank_guard`, deduplicated graph/history reads), WAL `synchronous=NORMAL` + inode-safe thread-local SQLite connection pooling, batched `access_many`, 5 new SQLite indexes with `UNION ALL` graph candidate queries, autonomy vitality (`play_lean`, procedure trial graduation, creation review retry/resume), Tencent SILK v3 decode hook in `core/scripts/transcribe.py`, and Wave 4 host actions (`window-notes-list`, `explore-controls`, `erase-memory`).
- **Runtime reliability, IPC consolidation, BPE/IPC caching & Wave 4 APIs**:
  - Preserve native DeepSeek/Anthropic `replayState`, thinking signatures, and `kinRoute` across stateless Anthropic Messages tool loops (`kin/src/bridge.ts`, `model-history.ts`); escalate hung IPC pipe timeouts (`SIGTERM -> SIGKILL`) while failing queued callers immediately; make startup initialization and tool loading retryable while keeping `/api/kin/health` and `/api/kin/health/freeze` reachable (arming heartbeat/worker cleanly on thaw); enforce `forget()` before compaction and safe context-overflow tool-result pruning (`kin/src/{mind,heartbeat,index,compaction,preset,health/index}.ts`).
  - Harden model route cooling/abort handling, cached Ajv validators, atomic `0o600` state/persona writes, atomic staged builds (`kin/build.mjs`), rotating `<dataDir>/kin.log` (`kin/src/log.ts`), serialized per-session recording, calendar RRULE parsing/freeze reconciliation, and steward work scratch retention/descendant approvals (`kin/src/{models,calendar,steward/*,talk/*}.ts`).
  - Consolidate dual Core IPC pipes into one prioritized resident `serve` worker (foreground priority 0 preempting background/UI priority 1), add conservative BPE fast-path + shared bounded LRU token cache across routes/steps, skip unnecessary `private-notes` IPC on empty-note steps, strip leading system prompts from compaction transcripts, add the first-class `kin_remind` tool + Calendar routines/in-place edit (with iCalendar RRULE support), and mount Wave 4 REST APIs (`/api/kin/world/summary`, `/api/kin/window-notes`, `/api/kin/memories/{topics,action}`, `/api/kin/explore/controls`, `/api/kin/work/{answer,tell,file}`).
- **Channels, contact safety, multimodal & meme library**:
  - Fix proactive sticker desktop rendering/usage tracking, group `@`-mention backlog image merging, per-chat flush serialization, `deliveries.open` rollback + `share-cancel` wiring, WeChat `store.fresh` ordering, `/api/kin/media` realpath/symlink/Range hardening, and `/api/kin/speak` local MLX parity + fallback (`kin/src/channels/*`, `kin/src/contact/*`).
  - Harden `kin_send_file` and `saveSticker` (50 MiB / 16 MiB caps, magic-byte validation, credential/internal blocks, `part.named` enforcement), add transport connectivity gating, exponential backoff, freeze-guarded reconnect drain, Feishu 1h UUID expiry/non-blocking WebSocket ACK/protobuf hardening, and voice lifecycle/page-walking `oggDuration` (`kin/src/channels/{feishu*,wechat,voice,stickers}.ts`, `kin/src/contact/{deliveries,conversations,proactive,people,look}.ts`).
  - Add `/api/kin/memes` CRUD + upload API, expanded Chinese intent clusters with recency-weighted top-3 selection and `<=512px` send compression cache, WeChat outbound `.m4a` voice transcoding and SILK v3 / HEIC conversion hooks, Desktop `kin_send_file` media cards, proportional multi-bubble pacing, quoted reply context, active owner self-relay quiet-hours bypass + dynamic quiet-hours reconciliation, presence-aware channel failover, `/api/kin/contact/delivery` controls, and `/api/kin/channels/hearing` settings.
- **Desktop UI, accessibility & Wave 4 companion views**:
  - Fix `VoiceCompanion` getUserMedia/thinking-deadlock/cleanup races, `VoiceBubble` duration/seek guards + single-active playback + keyboard seek, Channels preview ObjectURL leaks, SWR draft-preserving error banners (`StaleBanner.tsx`), unfocused-window live polling, `<RichText />` Markdown tables/streaming fences/copy buttons, and Settings/People form rollback & deduplication (`kin/src/client/*`).
  - Add single-poll `Her World` summary, Meme Library Manager (`Memes.tsx`), Calendar Routines CRUD + in-place entry editing, Window Notes view (`这一段的我们`), Memory Hygiene (topic pills + `quiet`/`memorable`/two-step permanent erase), Exploration Controls + subtle `Now` drive indicator, Steward Work workspace masking/output chips/inline approvals/quick tell, and power-user Settings (route limits/waits, trait revoke reason, desktop notification mute, contact timezone, delivery controls, and local TTS/ASR fields).
- **CI, docs & repo hygiene**:
  - Add `npm test` and `node dev/check-migration.mjs` to `.github/workflows/ci.yml`, fix E2E mock-LLM context filters in `kin/dev/scenario-{contact,world}.mjs`, sync drifted docs (`kin/README.md`, `docs/{ARCHITECTURE,PARITY,VERIFICATION}.md`), and retire the unused `legacy/` archive (preserved in git history).

## 2026-12-01 — Private moment reporting, unified exploration attribution, lively interests, per-person calendar, humanized standing context, meme saving/triggering, and natural prompt/compaction overhaul

- Slim foreground context injections, fix current-turn self-recall echo, remove all remaining model-facing `主人` wording, and hide disabled `behavior_chain` tools:
  - Add `exclude_source_ids` filtering in `core/src/kin_mind/context.py` and `kin/src/render.ts` / `preset.ts` so just-arrived `kin-channel` and multi-step messages never echo back as "remembered" items or waste recall admission slots.
  - Move repetitive per-turn instruction banners into `PRESENCE` once per session, remove raw per-turn `这条消息的来源编号：src_...` lines from chat context while automatically filling current-turn `source_id` in `kin/src/talk/preset.ts` (`prepareCoreToolSchema` / `fillCurrentSource`), slim `kin/src/reply-context.ts` and `render.ts` omitted-memory lines, and drop delivery-receipt noise (`（平台已接收）`) and raw internal wish metadata from `kin/src/contact/draft.ts`.
  - De-noise `core/src/kin_mind/moment.py` (`HEADER`, concise normal energy, gate `REPORT` strictly to active high-intimacy turns), gate `SESSION_ADVICE_PROMPT` in `core/src/kin_mind/appraisal.py` so session-window jargon no longer leaks into normal thoughts, soften thread-closing and `HISTORY_SYSTEM` wording to prevent forensic-commentary notes, hide disabled `behavior_chain` tools from foreground `CHAT_TOOLS` (`core/src/kin_mind/chat_tools.py`, `host.py`), and replace all remaining model-facing `主人` and gendered `他` wording with neutral/equal `对方` or `小光` while preserving strict multi-person speaker attribution.
- Overhaul upstream self-update, injection, and context-compression prompts to eliminate stiff engineering/AI prose while preserving factual, provenance, and erasure guarantees:
  - Replace the 8-section English coding-agent checkpoint template in `kin/src/compaction.ts` with a 5-section Chinese companion-and-work checkpoint structure (`CHECKPOINT_SECTIONS`) that preserves dates, paths, IDs, newer corrections, and subjective private-note boundaries without flattening everyday conversation.
  - Add explicit natural spoken-voice guidance to `TRAIT_OBSERVATIONS_PROMPT`, `TRAIT_DECISIONS_PROMPT` (`core/src/kin_mind/appraisal.py`), and `CONSOLIDATE_SYSTEM` (`core/src/kin_mind/traits.py`, relaxing merge length to 90 chars and merging true duplicates only); extend non-bureaucratic voice preservation to `COMPRESSION_SYSTEM` / `warm()` (`core/src/kin_mind/context.py`) and `submit_event_digest` (`core/src/kin_mind/lifecycle.py`).
  - Reject plain chat `delivery` runtime events and `actor == "contact"` plan runs in `Procedures.outcome()` (`core/src/kin_mind/procedures.py`) so casual chatting is never codified into work SOPs.
  - Unify owner naming in `kin/src/contact/people.ts` (`callOf`/`rosterOf`/`nameOf`), `kin/src/preset.ts`, `kin/src/steward/preset.ts`, `kin/src/steward/work.ts`, `kin/src/contact/conversations.ts`, and `kin/src/channels/wechat.ts` to use the configured owner name (`小光`) instead of hardcoding `主人`; render `self-traits` as readable bullet lines in `kin/src/render.ts`.
  - Soften background appraisal framing (`core/src/kin_mind/appraisal.py`) and scope `OWNER_INTIMACY_APPRAISAL_PROMPT` strictly to `小光`'s private reviews as a natural tendency rather than an always-on script.
  - Allow optional empty `private_note` on lightweight `send` replies (`kin/src/reply-output.ts`), remove the technical `role_note` tag from foreground private-note injection (`kin/src/reply-context.ts`), align `core/src/kin_mind/dsh_executor.py` directly on `web_search`/`web_fetch`, add natural creative-voice guidance in `kin/src/steward/create.ts`, and add non-destructive `append` support to `kin_persona` (`kin/src/talk/preset.ts`, `kin/src/talk/index.ts`).
- Humanize standing habit/state wording (`kin/src/render.ts`, `core/src/kin_mind/moment.py`, `profile.py`, `mcp.py`): remove bureaucratic framing and trailing double periods in `conversation-habits`, and clearly separate owner-revoked old self-labels from explicit reminders in `trait-corrections`.
- Complete the meme/sticker loop across DSH channels (`kin/src/channels/stickers.ts`, `transport.ts`, `channels/index.ts`, `feishu.ts`, `contact/index.ts`, `contact/preset.ts`, `preset.ts`, `contact/draft.ts`, `contact/proactive.ts`, `client/Chat.tsx`): add `saveSticker` + `kin_sticker_save` (with sha256 dedupe and `useCount` tracking), download incoming Feishu sticker images when `file_key` is available, stop `PRESENCE` from suppressing casual `kin_sticker`/`kin_voice` usage, and allow optional `sticker` attachment on proactive drafts.
- Expose `report_private_moment` in `CHAT_TOOLS` (`core/src/kin_mind/chat_tools.py`, `mcp.py`) and match both `id` and `source_id` (deduplicating canonically) in `core/src/kin_mind/drives.py` so owner-private moments report cleanly through DSH while staying rejected outside `小光`'s private session.
- Fix unified DSH exploration scheduling and per-recipient attribution: treat `exploration_backend == "dsh"` as unified in `core/src/kin_mind/host.py` (preventing duplicate secondary `idle-review`, `play.wake`, and `crossings` jobs, superseding legacy unmixed secondary idle reviews, and emitting a single `mind-exploration-request.json`), consume both unified and legacy `mind-exploration-request-*.json` wake files in `kin/src/steward/explore.ts`, select/run/settle ready explorations across all recipients in `core/src/kin_mind/actions.py`, `exploration.py`, and `plans.py` while preserving each desire's true `recipient_person_id`, and include explicit recipient-target guidance in `core/src/kin_mind/appraisal.py`.
- Unblock chat and persona interest growth in `core/src/kin_mind/play.py` (raising `CHAT_STRENGTH`, lowering secondary `NEW_TAG_STRENGTH`, and allowing `chat`/`persona` interests to evict low-commitment `exploration` slots when full), rebalance `DEFAULTS["boredom_relief"]` (`reply: 2.5`, `contact: 1.0`) in `core/src/kin_mind/drives.py`, and balance proactive own-life sharing guidance across `core/src/kin_mind/dreams.py`, `exploration_decisions.py`, `appraisal.py`, and `kin/src/contact/draft.ts` (including optional `references` tracking).
- Add Calendar Scheme B with unified display and per-recipient execution routing: validate and emit structured `calendar_changes` (`daily_plan`, `mark`, `reminder`, `routine`) from background appraisals (`core/src/kin_mind/autonomy_models.py`, `appraisal.py`, `state.py`, `revalidation.py`), bridge them idempotently through `kin/src/heartbeat.ts`, `kin/src/contact/proactive.ts`, `kin/src/index.ts`, and `kin/src/calendar.ts` with per-recipient routing (`own` + `kin_tell` for non-owner/daily items, owner `app` session for `小光` reminders) and freeze/thaw alignment, add the `kin_daily_plan` tool (`kin/src/calendar-tools.ts`, `preset.ts`, `client/Chat.tsx`), and add checkable daily plans, pre-due reminders (`remind_before_minutes`), and recipient badges/selectors to `kin/src/client/Calendar.tsx` and `calendar.css`.

## 2026-11-20 — Fast read projections, background task handoff, idle compaction, DeepSeek voice, and desktop UI upgrade

- Add lightweight `settings` and `page` `read` projections in `core/src/kin_mind/host.py`, LRU caching (`maxsize=2048`) around `jieba` search tokenization in `eventmem.core.db`, and dual resident Core IPC pipes (`mainPipe` + `fastPipe`, 45 s default deadline, `gateInit` startup synchronization, and pre-worker dimension loading in `kin/src/mind.ts`, `kin/src/heartbeat.ts`, `kin/src/index.ts`, and `kin/src/steward/work.ts`).
- Cache DSH `modelCatalog()` with a 5-minute stale-while-revalidate window and startup warm-up, cache gathered calendar snapshots briefly, decouple desktop session creation into `GET/POST /api/kin/chat`, add client SWR caching (`useApi`) with shimmer skeletons, and replace SVG `feTurbulence` atmosphere filters with GPU-composited radial gradients.
- Offload non-folder multi-step research, web, and synthesis work from foreground `kin/chat` turns to isolated background `kin/task` runs via `kin_background` (`kin/src/steward/work.ts` + `steward/preset.ts`), concluding the foreground turn immediately when visible reply bubbles accompany a background/delegated handoff and delivering completion follow-ups automatically; lower channel burst coalescing wait (`BURST_MS`) to 3 s.
- Preserve the 648,000-token active input budget while adding automatic idle background compaction on `kin/task` after 1 hour of session inactivity above 256,000 tokens (`kin/src/compaction.ts`, `model-budget.ts`, `cordis.patch.yml`); fix canonical `CHAT_TOOLS` ordering in `core/src/kin_mind/chat_tools.py` and deduplicate unchanged per-session `here`/`elsewhere`/standing/mood snapshots in `kin/src/preset.ts` and `kin/src/render.ts`.
- Tighten `core/src/kin_mind/appraisal.py` so background reviews evaluate new partner evidence rather than self-auditing Kin's already-sent replies/deliveries for missing citations or generating unsolicited retraction desires/concerns.
- Integrate DeepSeek Cloud TTS (`/v1/tools/tts`) and ASR (`/v1/tools/asr`) in `kin/src/channels/voice.ts` and `kin/src/channels/index.ts` (with `ffmpeg` transcoding and `POST /api/kin/speak`), plus channel voice selection/preview and hands-free bidirectional voice companion mode in Chat.
- Upgrade the desktop UI and companion views: Markdown `<RichText />` bubbles, custom sakura `<VoiceBubble />` audio player, collapsible tool-step cards, hover timestamps, scroll-to-bottom pill, interactive mood gauges with baseline deltas and `"和她说说"` prompts, active vs collapsible easing concerns, 4-tab segmented Settings with `"她眼中的自己"` (`GET /api/kin/traits`, `POST /api/kin/traits/revoke`), `"她的手作匣"` (`GET /api/kin/creations`, `/api/kin/creations/file`), unlocked letter re-reading (`POST /api/kin/letters/read`), and cross-channel `GET /api/kin/elsewhere` recaps.
- Add periodic and manual self-portrait trait consolidation (`traits-consolidate` in `core/src/kin_mind/traits.py` and `host.py` with owner-instruction protection, erasure-lineage union, `POST /api/kin/traits/consolidate`, and collapsible `"她眼中的自己"` UI in `kin/src/client/Settings.tsx`), trigger immediate proactive contact delivery right after Wander/review integration (`kin/src/heartbeat.ts`), add `"和她聊聊"` Wander buttons (`kin/src/client/World.tsx`), sync `kin/package-lock.json`, and update `README.md` / `kin/README.md`.
- Upgrade recall to a two-stage local hybrid pipeline: add batched query-instructed embedding (`batch_size=16`, `QUERY_INSTRUCTION`) plus local `Qwen/Qwen3-Reranker-0.6B` cross-encoder reranking (`POST /v1/rerank`) in `eventmem.core.local_embedding`, wire `light`-mode vector+FTS5 hybrid search and Stage-2 precision gating (`recall_reranker`, `recall_admission` / `"记忆精准把关"` UI switch) into `core/src/kin_mind/recall_admission.py` and `context.py` while keeping standing affect/traits ahead of recalled items, stabilize per-item `concern`/`desire`/`self-traits` revisions and de-crowd unpinned `ContinuityManifest`/`activities` entries, add phatic-turn recall skip + 2-turn follow-up query expansion + bounded chat/proactive budgets (`1800`/`2200`) in `kin/src/preset.ts` and `contact/draft.ts`, and auto-build LanceDB `IVF_HNSW_SQ` indexes in `eventmem.core.vectors.optimize_all`.
- Persist and surface local file paths across inbound, outbound, tool-generated, and steward-created artifacts: record `artifact-observed` / `artifact-created` runtime events (with `no_appraisal` in `core/src/kin_mind/host.py`) in `kin/src/contact/conversations.ts`, `kin/src/preset.ts`, `kin/src/turn.ts`, and `kin/src/steward/work.ts` (harvesting scratch outputs into `<dataDir>/works/<id>` before temp cleanup), keep full file paths and `artifact.path` on `delivery` events in `kin/src/contact/index.ts`, expose artifact paths through `node_item`, `continuity_manifest`, `source_facts`, `appraisal.py` memory instructions, and `renderContext`, add full-history `query`/`limit` search plus inbound/tool/cross-relay attachment listings to `kin_conversations` (`kin/src/contact/look.ts` and `contact/preset.ts`), add retry backoff and failure feedback for `relay` deliveries (`kin/src/contact/deliveries.ts`), and broaden WeChat CDN `5xx`/`413` image preview fallback (`kin/src/channels/wechat.ts`).

## 2026-11-20 — Adapt `dsh-kin` to DeepSeek Harness `0.2.2-rc.5`

- Bump `@deepseek-ai/dsh*` peer/dev dependencies and baseline docs from `0.2.2-rc.1` to `0.2.2-rc.5`, and add `@deepseek-ai/dsh-agent-team`, `@deepseek-ai/dsh-session-projection`, and `@deepseek-ai/dsh-subagent` declarations.
- Replace legacy `LlmError` three-argument calls with `LlmError.fromFailure` in `kin/src/compaction.ts`, `kin/src/models.ts`, and `kin/src/reply-output.ts`.
- Update `kin/src/steward/helpers.ts` to pass flattened `SubagentActivationSpec` options to `ctx.subagents.startActivation`.
- Migrate `kin/src/steward/work.ts` and `kin/cordis.patch.yml` from `@deepseek-ai/dsh-experimental-agent-team` / `-tool-agent-team` to graduated `@deepseek-ai/dsh-agent-team` / `@deepseek-ai/dsh-tool-agent-team`, enabling teams explicitly with `setEnabled(agent, true)` and reading team rosters from the Lead session's `subagentCatalog` projection.
- Update the scripted E2E mock helpers in `kin/dev/scenario-contact.mjs` and `kin/dev/scenario-memory.mjs` to skip `<system-reminder>` runtime-context messages introduced in `0.2.2-rc.5`.

## 2026-11-19 — Soften self-auditing prompts, surface owner intimacy style and relax outreach cooldowns

- Soften background appraisal, trait, private-note, diary, dream and creation review prompts in Core so empathetic associations and playful reflections are no longer self-interrogated as factual fabrications unless an explicit factual correction arrives; prevent defensive self-censorship lessons from being saved as recurring traits.
- Surface explicit `affectionate-direct` `interaction_style` guidance and bolder intimacy wording exclusively in `小光` private `moment.current()` and `contact/draft.ts` owner-private prompts while keeping all non-owner and group contexts free of intimacy cues.
- Decouple the proactive `minGapMinutes` cooldown from ordinary chat replies (keeping a capped 5-minute buffer after normal replies while retaining the full gap between outreach sends), widen `People.tsx` outreach presets (`maxPerDay` up to 20, `minGapMinutes` from 15m), relax `private_note` wording, and remove the offline restriction from autonomous `create` briefs.

## 2026-11-19 — Require workspace files for creation steps and report empty artifacts clearly

- Clarify in `PlanStep`, play guidance and the creator brief/schema that `create` steps always write at least one non-empty file inside their isolated workspace, even for plain-text sketches or notes.
- Report `empty-artifacts` instead of a generic `invalid-result-shape` when a completed creator run returns an empty `artifacts` list.

## 2026-11-18 — Audit fixes across memory, channels, health and prompt tone

- Chunk SQLite `IN` queries in `reinforcement.strengths()` so daily temperature runs scale past 32,766 records; surface `last_temperature_run` and unrecovered background job failures in lifecycle health checks.
- Verify speaker identity in `owner_statement()`, propagate source metadata across trait citations, strip adult-intimacy fields outside `owner_private()` in `read_affective_state`, scope `choose_reply` / `defer` to the active companion, and keep uncoded `Missing` targets visible to repair turns while dropping classified block items.
- Link memory corrections for forward deletion cascade, reject tombstoned inputs and hide internal provenance in private notes, normalize `owner` / `person:person_a` in `ShareLedger` coverage, scope reservation cancellation by recipient, re-arm updated `needs-review` action events, and lock `prompts.json` writes.
- Make plugin JSON state writes atomic, apply `modelOutput` filtering and chunk-idle deadlines on native streams, retain completed foreign tool exchanges across reasoning blocks, bound small-window compaction reserves, reject malformed non-empty tool JSON, dedupe same-day proactive openings across all accepted deliveries, preserve `unknown` delivery state on pre-send retry errors, isolate helper steward sessions and block `dataDir` overlap in `delegate()`, and restore failed chat drafts in the desktop UI.
- Naturalize internal Chinese system/section prompts and tool descriptions (`小光` / `Kin`) while preserving existing behavioral contracts and owner-authored persona files.

## 2026-11-18 — Continue a conversation across channels and report attachment delivery accurately

- Bring the same person's other-channel public dialogue, dated proactive receipts and their source references into a chat turn. Proactive drafts read the recipient’s recent dialogue across channels and skip an already accepted opening on a new draft before the next reply that day.
- Carry file paths and delivery results into conversation lookup, including native tool attachments. A file can be sent to a bound contact and channel. Detect extensionless image files from their bytes.
- Return attachment refusals as tool errors and identify the failed attachment in the owner notice. On macOS, a specific WeChat CDN interruption can fall back to a labeled JPEG preview. Explicit original requests retain their original bytes.

## 2026-11-16 — Summarize saved experiences without mandatory evidence

- When usable record links are absent, keep the saved event description or title as its digest instead of failing or excluding the event. No evidence IDs are invented and ordinary sourced summaries are unchanged.
- Recover the seven historical digest failures from their existing event content.

## 2026-11-12 — Give short chat requests a full minute to start

- Increase chat routes with a fallback from 30 to 60 seconds for their first real token. Thinking still counts as progress; empty stream headers do not. Keep the task/single-route timeout, configured 300-second long-input patience, cancellation and fallback order unchanged.
- Cover the 59,999/60,000 ms boundary, reasoning progress, explicit errors and fallback using the actual KIN adapter with a controlled clock.
- Isolate the heartbeat appraisal fixture from concurrent backfill consuming the same sources first; retain the mood-change and committed-appraisal assertions without changing runtime scheduling.

## 2026-11-12 — Separate private mood notes from public replies

- Restore the explicit conversation envelope: `private_note`, `action`, and object-valued `bubbles`. Every public reply requires a first-person mood note; only validated bubble text reaches public streaming, history and channels.
- Buffer the complete model step through successful termination and confirmed private-note persistence. Reject malformed, partial or failed responses before releasing text or tools. Preserve native reasoning and tool replay separately; keep pure tool turns and parallel/multi-step tools intact.
- Feed a safe validation error back to the same route once before fallback, without exposing rejected text or replaying completed tools. Storage failures and cancellation do not regenerate output. Use stable note identities for idempotent persistence.
- Append each saved mood note to the next model step once as private role context, retaining original text and native conversation prefixes. Durable note ids prevent duplicate injection after restart or compaction, and source deletion removes the derived context.
- Validate all Core bridge tool arguments against their declared JSON Schema before dispatch, including mixed unions and nested constraints, without coercion or changing open-object contracts. Existing native tool result/error and media handling remain in place.
- This is a local validation boundary. The current DSH adapter does not enable server-side JSON-schema generation. Historical data and persona are not rewritten.
- Wait for the host outing page to publish completion in the steward integration check; Core committing a result does not imply the asynchronous host has finished. Preserve the business assertions and cover the race with an optional delayed result fixture.
- Stabilize the heartbeat integration fixture by freezing background review during foreground setup, then thawing through the real API and waiting for a committed interaction appraisal. Keep the mood-decrease assertion and expose transaction diagnostics; cover slow completion with optional synthetic model latency.

## 2026-11-11 — Native relay migration and long-input patience

- Use the replacement relay's supported protocols: native Anthropic Messages for Claude and Chat Completions for Gemini. Preserve completed prior-protocol history and native tool replay; no local proxy or fabricated signatures are required.
- Allow a configured route to wait up to five minutes for its first token when the complete request estimate reaches 128,000 tokens. Short requests retain their existing deadlines; cancellation and failure recovery remain unchanged. Persist and display the route setting.
- Keep the 648,000-token KIN input budget and 583,200-token compaction threshold. Retire the former relay's tool-input restriction only on the replacement route after independent long-input/tool-result checks.

## 2026-11-11 — Complete request budgets and safe error recovery

- Set KIN's input budget to 648,000 tokens with a 90% preflight threshold, separately reserving actual output capacity. Count complete requests with a bounded BPE estimate, including tool schemas, results and expanded files; preserve per-route output reservations.
- Preserve the current turn verbatim during overflow compaction. Never compact or regenerate after visible output or a completed tool call, including delivery receipts still in flight. Keep terminal failures visible.
- Require useful text and a successful terminal event for model connectivity checks. Normalize nullable Gemini unions without dropping valid alternatives.
- Support explicitly configured relay limits for tool-bearing input. Skip incompatible long requests before generation and show the limitation in settings; other routes retain their own capacities.
- Added regressions through the real agent/compaction loop, persisted channel receipts, settings and provider wire adapters. The previously reported Gemini schema rejection was not reproduced by current live probes; both original and normalized schemas completed the tool call.

## 2026-11-11 — Model replay and background health recovery

- Chat fallback waits 30 seconds for the first real token, including reasoning and hidden relay reasoning; empty stream headers do not count. Explicit errors remain distinguishable from a first-token timeout.
- Claude requests project full dialogue and tool results without incompatible Responses replay state, including state returned by the same Claude relay. Stored history and native replay for other routes remain intact.
- Resident Core requests receive an execution deadline only when dispatched, avoiding queue-induced timeout cascades; uncertain or interrupted writes are never replayed automatically.
- Successful idle polls clear stale background failure streaks, while per-contact review outcomes reach heartbeat health instead of being discarded.

# Changelog


## 2026-11-11

- A shared timed concern now wakes one durable appraisal across recipient checks instead of creating a separate event per recipient.
- Appraisals validate operational state at commit and rebuild their judgment after shared wishes or concerns change. Direct subjective feelings remain freely editable.
- KIN compaction uses an isolated cumulative-summary task, with no executable conversation or tools, and rejects conversational, incomplete, empty or truncated output before replacing context.
- Added regression coverage for cross-recipient timer identity, concurrent stale proposals, retry behavior, checkpoint validation and retained history.

## 2026-11-10 — Repair contact limits, diary browsing and model fallback

- Show the actual daily contact cap and per-recipient host availability in reviews and linked plan execution. Pre-draft holds persist as host facts, not fabricated delivery attempts or Kin decisions; clearing a hold leaves her plan intact.
- Distinguish diary loading, errors and an empty diary, report the full count, and load older pages with retry and duplicate-click protection. Keep technical outing reports and file locations behind an expandable detail view.
- Adapt nullable Gemini relay schemas and pair Claude relay tool-call/result IDs at the request boundary. Preserve native replay metadata; completed foreign tool-only exchanges remain explicit historical records when DeepSeek thinking cannot replay them directly. Do not fabricate thinking, change effort, or edit durable history.
- Verification: Core coverage 1418 passed / 1 skipped; 10 Node checks; 124 integration checks across ten suites; rendered browser regressions, type checking, build and targeted scripts passed. Synthetic real-provider tool round trips passed for Gemini, Claude and DeepSeek. No test messages were sent to real contacts.

## 2026-11-10 — Validate and release the reviewed runtime

- Keep the channel integration checks aligned with per-conversation ordering while retaining exact message counts, uniqueness and attachment checks. Supply the optional service lookup in the review-health host fixture.
- Release validation: Core 1415 passed / 1 skipped, 10 Node checks, 113 integration checks across nine suites, 11 targeted checks, type checking and build passed. Four Core checks blocked by the local sandbox passed when rerun with loopback access; two integration fixtures were corrected and their suites rerun.
- An isolated snapshot of the running installation's actual memory, persona and model configuration passed native recall/chat checks and structured tool calls through all four configured model routes. Private data and credentials remain outside version control. No test messages were sent to contacts.
- Preserve the installation's existing provider definitions and runtime data; clean-export placeholder endpoints are not deployment configuration. A 32K context with 16K output and 16K compaction headroom still needs a smaller output reservation or a different chat model.

## 2026-11-10 — Fixes from an independent review

- A helper's approval answered in chat is the one the owner was told about, by its number: one already decided or stopped is never answered as another.
- A platform arrival is kept as it came until her mind has taken it in, and tried again each minute for a day: a failed intake no longer loses a message the platform will not send twice.
- Paragraphs sent as she wrote: a message written again takes back whatever of the old attempt had not gone, so nothing of it follows the final reply; only words a platform accepted are told to her as said; after a restart, a half that went out is told to her once.
- Taking back a wait someone asked for releases the relays held for it at the next minute: the wait is read when a relay might go, not stored on it.
- A held reply goes back to its conversation before its wish is settled, and stays held while the conversation cannot be reached.
- Messages held to be answered with the next one are kept per conversation.
- A resident Core process that exits answers only the requests asked of it; a timed-out request restarts only the process it was asked of.
- Recall receipts are completed: a block of memories is taken up with Core before it is shown and acknowledged once the session has kept it, so the same memory is no longer offered every turn.
- Frozen by the owner, her routines rest in DSH and resume on the thaw, and a turn of her own passes nothing on; a conversation still does.
- Her heartbeat tries a failed start-up recovery again (a minute later, then up to ten apart) and a failed day's review after fifteen minutes; a review that finished while she began replying starts no further round.
- Feishu: a connection closed while its address was being asked for is not opened afterwards; a cut or endless protobuf frame is refused instead of read for ever; each chat is taken in its own order, so one chat's download holds up no other.
- A voice request that timed out lets go of its worker at once: the next request starts its own and is answered only by it.
- Recall as she reads it: her standing state besides her mood is shown (the owner's habits with her, her traits, the owner's corrections), said once like her mood and again when it changes; an item of a shape not read here gives its words instead of nothing; a dream is marked as one; when Core could not fit everything related she is told this is not all of it.
- Deletion reaches the recall blocks already in her conversations: each block records the memories and sources it rests on, Core is asked as a turn starts which of them are gone, and her lanes leave such a block out of every request, summaries included.
- A finished compaction is told to Core at once and the next recall waits for it; a recall receipt is given again in log order when the turn settles, so one that failed is not lost.
- Her lanes report the output their routes reserve, and her presets set compaction's headroom to 16,384 tokens, so a 32K or 64K model can compact instead of being refused.
- Her page: the chat box keeps what was typed until a message is actually taken; a slower earlier request no longer overwrites a newer page; each form submits once at a time and clears only the draft it sent (reminders, marked days, diary replies, sealing a letter, memory corrections); a saved persona becomes the baseline to compare against; a reply already committed is not drawn again from its live rows while a tool runs.
- Edges of the fixes above: when the owner changes someone's account or a group's chat, the conversation held under the old one keeps its history and is a place to send nothing (a reply, a reminder, a relay, a contact), what waited to go there is cancelled and settled, and it is a place again once someone the directory knows speaks there; a burst her mind has is tried again each minute until her session takes it, and a burst or held reply her session took is given to her once however often keeping it on disk fails; her routines follow the freeze as it stands, one change at a time, so a thaw close behind a freeze leaves them running; closing the plugin ends the heartbeat's start retry and the conversations' retries; of words sent mid-writing that never became a message, only those a platform accepted join her memory as said, and an unsure one is told to her as unsure.
- A later pass of the same review: a summary DSH wrote of a conversation rests on what the recall blocks it replaced did (read from the session log), and one written before a deletion among them was learned of is no longer sent to a model, while one written afterwards is; what was learned deleted, and when, is kept in `erased.json`, and Core is asked before a step's compaction rather than after it. Her standing state counts as shown once the session has kept its block, so a turn stopped early shows it again. A closed Feishu or WeChat connection hands over and writes nothing more, and Feishu marks a message seen when it is handed over rather than when its download starts. A helper's ending that could not reach her memory or the conversation that asked stays owed on the work and is tried again each minute, for a day. A chat message turned down after newer words were typed comes back above them. An incomplete recall says so even when none of it was shown, and stopping no longer waits on a model's facts that never come.
- Verification: type checking, the plugin build and the three targeted regression scripts (11 checks: stray words and restart recovery joined the paragraph check, kept arrivals are new) passed. Each of the 43 reviewed cases was exercised on the real sources with synthetic platforms, processes and timers; the recall receipts against a real Core. Core is unchanged in this entry. The DSH end-to-end suites were not run.

## 2026-11-10 — Dated wakes, days and routines on her calendar, approvals in chat, paragraph sends, a wait when asked

- Core: a sealed letter or diary that opened, a concern whose time to come up again arrived, and a day that is an anniversary of a shared moment each wake her idle review once, only with their settings on; whether to say anything stays hers. Add the read-only resident action `anniversaries` for a range of days.
- Her calendar: a stretch of days can be marked by the owner on the page or by her with `kin_calendar_mark` (a trip, an exam week), lies across its days, and is told to her at the start of each turn while it lasts; `kin_routine` gives her repeating things of her own, run in her own conversation; anniversaries show on their dates; any item can be taken into the chat box.
- A helper's waiting approval can be answered by the owner in the conversation in his own words: she answers for him with `kin_work_answer`, only on a turn whose latest words are the owner's, one approval at a time, the one she was told about; DSH's prompt still works and whichever answers first withdraws the other.
- `kin_quiet`: someone who asks her to leave them be until a time hears nothing she starts or passes on until then; replies go as usual, and a reminder still starts its turn with that fact in view. The owner can take the wait back on her page.
- On WeChat and Feishu a reply goes out paragraph by paragraph as she writes it, still one delivery per message; a message written again after a broken attempt sends only what differs, and words that went out without becoming a message are told to her as said.
- Receipts and retries of what she already sent run every minute even while she is replying, each behind whatever waits to go in its conversation.
- Desktop chat box: voice input through her local transcription (`/api/kin/hear`), pictures open large, and the calendar can prefill a line.
- Verification: type checking, the plugin build and the three targeted regression scripts (10 checks, one new for paragraph sends) passed. Core: the 4 new tests passed; the one full run gave 1395 passed, 1 skipped and 20 failed, all 20 in compression and token-budget tests that need the token encoding in the test cache and fail the same on the unchanged source in the borrowed environment. The DSH end-to-end suites were not run for this entry.

## 2026-11-10 — Mid-turn messages, her calendar, chat attachments and helper teams

- Deliver what is said while Kin is busy at her next step instead of after the whole turn: channel bursts and the desktop chat box use DSH steering, as the old host did, and recall and intake follow such a step. The owner's 20-second burst wait is unchanged.
- Queue platform arrivals per chat, so one voice transcription no longer holds up other chats; run another person's review in a lane of its own, so receipts and retries do not wait behind it.
- Give a chat route that has a fallback 20 seconds to start answering; a route that just failed waits five minutes behind the others and stays shown as failed.
- Add a reply timeline to her health card: burst wait, wait for her turn, recall, first word and platform arrival of her latest replies.
- Add her calendar page and the `kin_calendar` tool over one gathering: reminders, held replies, quiet-hour deliveries, letters, timed plan steps, open plans, wishes, helper work and agreed things, and what past days held. A reminder the owner leaves on the page joins her memory as the owner's words; her reviews see the next two days of it.
- Let the desktop chat box send pictures and files, and name them in her memory.
- Tell her when a helper has waited for the owner's approval; brief her on handed-out work as each turn starts; add `kin_delegate` `team` over DSH Agent Teams. The `kin-crew` preset ships disabled until tried on a running DSH.
- For a turn nobody started (a reminder, word of her helpers), tell her when and where the person last spoke and whether her page is open; `kin_tell` may name the place (`via`), and no longer waits on its own turn when aimed at the conversation she is in.
- Stop model routes jittering while dragged; nudge her review after a diary reply; name platforms in Chinese in her context.
- Verification: type checking, the plugin build and the three targeted regression scripts (9 checks) passed. Core is unchanged. Core tests and the DSH end-to-end suites were not run for this entry.

## 2026-11-09 — Complete per-person review targets

- Give per-person reviews the same validated recipient routes and agendas as the main heartbeat, while retaining the original person and conversation.
- Allow a friend-origin review to create a wish or create/update a plan for another bound recipient; continue rejecting unbound targets.
- Keep one shared memory, original queue ownership, owner-only intimacy context and existing delivery controls unchanged.
- Add red/green real-host regressions for both review entry points, cross-recipient wishes and plans, refusal boundaries and follow-up ownership.
- Verification: 1411 Core tests (1 skipped), 10 Node checks, 113 integration checks across nine suites, typechecking and all three targeted regression scripts passed.

## 2026-11-09 — Preserve judgments and complete review evidence

- Let a concern reinterpret its existing valid evidence without requiring a new source; keep new-outcome and owner-participation checks, true no-op detection, and freely changing subjective concerns.
- Keep every source edge of a recalled aggregate through assessment and revalidation, while continuing to reject unseen or stale evidence.
- Repair only invalid structured fields and retain valid judgment text, values and actions. Keep technical follow-up reasons in diagnostics rather than the public thought or dimension reasons.
- Pass bound people and group agendas through the main heartbeat's supported host entry point without changing other-person review scope.
- Observe an uncertain delivery before waiting for an unrelated contact in the integration scenario, so a slow runner does not turn the receipt-confirmation case into a retry case. Keep the strict single-send assertion and separate bounded-retry coverage.
- Explain missing-evidence and exhausted-retry digest failures accurately; count uncharged foreground-priority deferrals as waiting rather than failed assessments.
- Add synthetic boundary, two-round isolation, real-host routing and audited reason-only recovery regressions. Recovery never rewrites historical events or restores outdated intentions.
- Verification: 1411 Core tests (1 skipped), 10 Node checks, 113 integration checks across nine suites, typechecking and all three targeted regression scripts passed.

## 2026-11-08 — Isolate contact receipt recovery

- Keep each delivery's result-recording failure separate, so one unavailable conversation does not block other proactive contacts.
- Count confirmed contacts once by delivery id and retain their original receipt time across retries and restarts; never resend accepted messages to repair their records.
- Expose pending result-recording errors in health checks and retain the actual session recovery error message.
- Defer background receipt notices until a native system head exists, preventing late-system-head logs that DSH cannot reopen.
- Retry persistence without appending another receipt after a failed flush, including retries beyond the recent-event window.
- Add synthetic regressions for failure isolation, restart-safe counting, concurrent settlement, accepted-send preservation, and strict session restoration.
- Verification: 1385 Core tests (1 skipped), 10 Node checks, 108 integration checks, typechecking and all three targeted regression scripts passed.

## 2026-11-07 — Relay thought-paragraph privacy fix

- Decode the relay’s `💭 ` thought paragraph before streaming, delivery, memory ingestion, or assistant-history replay, alongside the existing brain/razor envelope.
- Keep incomplete private paragraphs hidden and preserve ordinary inline emoji and tool blocks.
- Add synthetic regressions for every stream split, one-character chunks, unfinished envelopes, and reused block indices.

## 2026-11-05 — Kin on DSH 0.2.2-rc.1

- Move the active product to `core/` and the `kin/` DSH bundle; retire the prior standalone host/UI layout from the working tree (history remains in Git).
- Restore original persona and migration settings, source-aware recall, direct persona edits, ordered model fallback, and active-only plan context.
- Fix diary/dream text layout, pause unfocused animations and polling, retain worker result scope, and stop only the originating conversation’s workers.
- Adapt model selection and subagent composition to DSH 0.2.2-rc.1; refresh dependency lock and illustrated README.
- Wait for already-arrived messages to finish ingestion before flushing a burst; ignore superseded timers.
- Decode explicit relay thought/answer envelopes before streaming or remembering replies; clean older assistant excerpts on read.
- Check unknown receipts before up to three same-ID retries; notify only after retry exhaustion.
- Include queued output and pending platform receipts in health activity; retain unknown delivery IDs across restarts.
- Wait for silent group arrivals and their graph nodes before checking multi-person memory ownership.
- Restore the playful first-person README and illustrate the current DSH/plugin/Core architecture.
- Keep the cross-session fixture within the recent-message window on slower CI runners.
- Run pytest through Python so repository scripts resolve on clean CI runners.
- Verification: 106 integration checks, 1385 Core tests (1 skipped), and 10 Node checks passed.


## 0.1.106

- Share one operational notification receipt across inputs in the same failed native turn, including restored inputs and emoji messages. Keep actual reply settlement tied to explicit coverage or handoff evidence.
- Route operational notices privately to the owner with the original conversation name for context. Keep successful release reports and inactive runtime candidate status in maintenance logs; preserve failure and rollback notifications.

## 0.1.105

- Apply the owner-approved factual-correction contract to live understanding, concern content and topics, and unfinished wishes in the same assessment. Name the existing concern and wish `action` fields explicitly.
- Cover the effective assessment request, durable state, foreground and background projections, and the next contact candidate with a synthetic correction regression.

## 0.1.104

- Kin's own creations start while 小光 is chatting instead of being skipped; a creation held back before it starts is retried up to three times without using the day's allowance.
- ParallelTasks keeps one ledger of Kin's own long runs (creation now; exploration next): one creation at a time, Kin learns the outcome at its next review, and runs left over from a restart are blocked.
- Daily limits for self-initiated activity are hard caps: six explorations or plays and three creations a day; work 小光 hands over or defers is neither counted nor capped.
- When the main session runs on K3/Kimi, exploration and creation forks run on DeepSeek, which also lets creation receipts pass verification again.
- Interests also grow from topics Kin wants to keep talking about; the "moment" block is present when the memory context is off; delivery facts told once stay told across restarts.
- A family member's turn is timed by that person's previous message; memes collected from deleted WeChat messages retire; nameless tool prompts are stored under the tool's own name, with a one-time migration of an edited copy; health shows real quarantine reason codes.

## 0.1.103

- Shared-mode turns record Kin's array reply again for the classifier and task results; trailing text after a completed reply array is held as a format failure; inputs settle only through messages to their own speaker; files can name the recipient within the turn.
- Background parallel tasks close after failure, blocking or cancellation; their finals follow the task's own execution epoch.
- Deletion reaches group batches, relayed text, collected memes and contact notes; meme trash no longer counts against the caps; long voice replies fall back to text; old audio and exploration workdirs move to the Trash.
- Exploration drops unsourced citations instead of failing the run, with a token ceiling for main-session runs.
- Model-visible identities carry person ids and conversation kind only; companion sharing classification is removed; family-group membership changes become context; the family directory and install paths live in the host.
- Prompt versions record their source input and external reads, with history, restore and owner notices; edited prompts are never overwritten by code defaults and are marked stale when the default moves; persona approval is removed.
- Paid web search and fetch have per-turn, per-day and per-site budgets, are marked untrusted and are counted per purpose.
- Assessments are paced, isolated runs use DeepSeek through the host gateway, recoverable quarantines requeue automatically, and rejected maintenance advice settles deterministically; idle contact decisions default to "not now", drafts use a lean snapshot with one alternate-model retry, and auto chat compacts around 120K tokens.
- Energy recovers after quiet time and has low, normal and high tiers that shape replies, waits and retries; a tired Kin may defer a reply and is reminded once after recovering.
- New drives: boredom rises while idle and falls with engaging activity; intimacy (with 小光 only) rises over time and falls after a satisfying private moment. Every reply and draft context opens with a "moment" block of energy, boredom and up to three emotional leanings; negative feelings last longer.
- Kin keeps its own evolving interests and, when bored and rested, may wake its idle review to explore, play, create, chat or rest, within daily limits.
- Release tooling re-reads the full-suite CI receipt, asks for a reason for partial or fourth-in-a-day releases, keeps failure notices on, and writes one usage ledger read by health and the daily review.

## 0.1.102

- Keep plan ownership and task completion correct across shared conversations; preserve wish ownership while shared readiness settles, and classify plan errors.
- Keep appraisal repair proposals on the original wire contract.
- Let the host describe its memory tool entry workflow.

## 0.1.101

- Accept a missing outer array closer only after native reply completion confirms intact message objects; keep intermediate stream parsing strict.

## 0.1.100

- Accept omitted optional reply metadata and settle handed-off inputs against actual delivery receipts, with accurate partial and delayed-failure notices.
- Refresh registered persona and native compaction prompts without replacing base instructions or ordinary conversation history; preserve fuller conversational meaning and avoid repeated source context.
- Pass supported local speech sampling settings through the real worker and report their effective values.
- Include companion conversations in activity windows and use one authoritative rhythm phase.
- Project shared energy from activity receipts, elapsed wake/rest time and local night-time tiredness; retain logical activity deduplication and execution recovery.

## 0.1.99

- Isolate enrichment deadlines by recipient and retain assessment failure details.
- Preserve tool discovery across provider handoff.

## 0.1.98

- Fix shared companion execution and the editable prompt lifecycle.

## 0.1.97

- Accept model selections interpreted in the authenticated owner turn.

## 0.1.96

- Carry memory link guidance with reference repair feedback.

## 0.1.95

- Explain memory references and keep actionable repair feedback.

## 0.1.94

- Avoid repeated ancestry traversal in companion memory reads.

## 0.1.93

- Preserve the latest companion context and deliver each recipient lane independently.

## 0.1.92

- Support current Kimi coding models, including K3.1 Pro.

## 0.1.91

- Simplify shared component loading, memory projection and editable project prompts.

## 0.1.90

- Align maintenance findings with the dialogue actually reviewed.

## 0.1.89

- Keep maintenance pending when required advice is rejected; cover maintenance-only schemas and editable prompt defaults.

## 0.1.88

- Fix the maintenance contract and live editable prompt defaults.

## 0.1.87

- Simplify companion decisions and unify memory and recipient execution.

## 0.1.86

- Reduce unified assessment agendas and preserve cache prefixes.

## 0.1.85

- Index terminal plans in appraisals and attest detached context.

## 0.1.84

- Correct relay continuation.

## 0.1.83

- Correct the runtime build source.

## 0.1.82

- Decouple self-contained background assessments from the main chat model.

## 0.1.81

- Validate cross-contact requests.

## 0.1.80

- Require explicit session advice for maintenance appraisals.

## 0.1.79

- Bind unified reviews to the host.

## 0.1.78

- Fix the DeepSeek assessment schema and protected contact claim recovery.

## 0.1.77

- Support explicit companion voice delivery modes.
- Fix native timeout defaults and recipient-owned startup recovery.

## 0.1.76

- Isolate internal execution and handle addressed interjections.

## 0.1.75

- Require session advice before settling a merged maintenance review, and complete its receipt.

## 0.1.74

- Reuse sourced checkpoint segments and coalesce state reviews.

## 0.1.73

- Use native recovery headroom and report checkpoint preparation state; exercise a metadata-heavy restore budget.

## 0.1.72

- Measure the complete restore payload before choosing original history.

## 0.1.71

- Reserve provenance and summary space when preparing recovery checkpoints.

## 0.1.70

- Allow background checkpoint summaries to complete shared-session recovery.

## 0.1.69

- Unify idle decisions and retain capacity pressure with bounded continuity.

## 0.1.68

- Stop an invalid contact JSON scan at the beginning of input.

## 0.1.67

- Keep companion autonomy and reviews in one native session.

## 0.1.66

- Inherit the primary model choice in companion routing without interrupting active replies.
- Keep recipient wishes and schedules independent within one Kin state.

## 0.1.64

- Preserve fresh companion sessions through gateway setup and support selective companion group chat.
- Distinguish observed companion speech from direct mentions; classify recipient and protected sharing conflicts.
- Complete companion provenance projection and generated API contracts.

## 0.1.63

- Preserve native companion sessions, source attribution and companion routing.
- Add sourced companion identities and recipient-aware shared memory.

## 0.1.62

- Keep rejected MEME items as durable unsent delivery feedback and fix MEME steering delivery.

## 0.1.61

- Keep the main conversation responsive while one owned task worker continues, with event-backed progress, revision/cancellation fences, and separately acknowledged public items and final results.
- Allow optional public text, voice, and inspected MEME expressions through the existing transport queue; preserve private-note boundaries.
- Reduce repeated automatic note context while preserving original records, provenance, correction links, and full retrieval.

## 0.1.58

- Apply owner-authored chat, contact and background expression prompt updates without changing reply schemas or voice delivery.

## 0.1.57

- Allow background drafts from a model-handoff thread whose native turn history is confirmed empty, without creating a synthetic main-conversation turn.
- Retain native error, reason and invocation stage in contact failure records.

## 0.1.55

- Choose text or voice before composing each public bubble in the same model response.
- Write spoken replies as natural speech without emoji, kaomoji, parenthetical actions, or stage directions; keep natural text chat and the selected synthetic voice.

## 0.1.54

- Anchor the local voice to an owner-selected synthetic recording using the existing Qwen3-TTS Base model.
- Let Kin choose text or voice without repeating the same content; both remains available when explicitly requested.
- Carry optional per-bubble forms through existing reply and proactive contact delivery.

## 0.1.53

- Add local Qwen3-TTS public replies in text, voice, or both, with a fixed configurable voice and style instructions.
- Carry speech through existing reply/contact receipts; retain partial text and expose synthesis failures.
- Support Feishu native audio and ordinary WeChat audio file attachments; keep current channel routing.
- Favor short natural chat exchanges while allowing detailed work replies.

## 0.1.44
- Keep a private role note before every owner-facing reply; send only public bubbles across chat and work.
- Recall notes by message, time, and local semantic search, separate from public diary and factual memory.
- Preserve delivery uncertainty, restart recall, and source erasure for private notes.

## 0.1.39
- Preserve unread desktop messages and concurrent cursor updates; reject ambiguous file-name grants.
- Back off temporary model handoff failures and distinguish exhausted input retries in notices.

## 0.1.38
- Protect deleted history across model handoffs and retry temporary switch failures.
- Verify authorized file bytes and creator outputs; preserve activity originals and sharing revisions.
- Deduplicate unchanged habits and refresh graph context after summary or coverage changes.

## 0.1.37
- Support authorized desktop Markdown conversations through the native session.

## 0.1.36
- Fix main turn admission and durable failure receipts.

## 0.1.35 — 2026-10-13

- Preserve a chosen settling phase beside its awake base and when owner input takes attention. Quiet and rhythm reviews can offer optional dream material during rest, settling or drowsiness; a rhythm review can also remember a recent dream.
- Keep redacted provider validation reasons in the owner's private diagnostics, separate from public usage and ACP output.
- Clarify that activity pointers refer to existing dreams or explorations; a new research wish names its source in the brief.
- Companion integration fixes DeepSeek's rejection of nullable array types in contact drafts and records failed native drafts with their actual outcome. Empty wish arrays retain their existing meaning of all offered wishes.
- Assessment forks can read dream originals with their imagination labels. The scoped read-only memory server advertises its actual read-only tools, so native `writes` approval mode permits those reads under `never` without granting writes or other servers.
- A contact can finish its remaining bubbles after an accepted prefix. Source-only previews continue checking the original activity; transport receipts still govern reconciliation and repeat sends.
- Contact drafts receive each wish's current status and distinguish its desired completion condition from an actual delivery or owner response.
- Finished or abandoned activity contact wishes remain historical without blocking a new present sharing intent; duplicate live intents still coalesce.

## 0.1.34 — 2026-10-12

- Bind public dialogue checkpoints to the original messages. Later self-knowledge or other interpretations citing those messages no longer block model handoff; selected semantic memories retain their own dependencies.
- Keep original-message deletion, read-purpose restrictions and selected-memory corrections effective during checkpoint validation.

## 0.1.33 — 2026-10-12

- Recall exploration and dream originals by stable source references, topic and time. Turning dream generation off preserves access to earlier dreams; explicit source deletion remains effective.
- Let subjective sharing, mood and self preferences change without requiring a reason or new evidence. Keep facts, tasks, owner instructions and permissions reliable.
- Preserve the current activity and rhythm while new input takes attention. Release only the matching input's attention when its task finishes or is cancelled.
- Connect accepted replies and every platform message fragment to their activity references so quoted follow-ups can resolve within the same channel and conversation.
- Replace content hash gates in normal activity, memory, sharing, history and answer caching with existing IDs, revisions and actual receipts. Keep separate authentication, configuration and explicit file verification uses.
- Cover deleted sources, late receipts, overlapping retries and malformed archive records with regression checks.

New blob and native binding records require compatible readers. Verify rollback compatibility before downgrading after new data has been written; preserve memories and accepted or uncertain delivery receipts.
