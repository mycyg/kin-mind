CREATE TABLE archive_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE commands(id TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL);

CREATE TABLE dependencies(record_id TEXT NOT NULL, evidence_id TEXT NOT NULL,
 PRIMARY KEY(record_id,evidence_id));

CREATE TABLE dirty(record_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);

CREATE TABLE evidence(record_id TEXT NOT NULL, source_id TEXT NOT NULL,
 PRIMARY KEY(record_id,source_id));

CREATE TABLE families(id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL,
 state TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL);

CREATE TABLE family_revisions(id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL,
 PRIMARY KEY(id,revision));

CREATE TABLE feedback(id TEXT PRIMARY KEY, record_id TEXT NOT NULL, session TEXT NOT NULL,
 type TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL);

CREATE TABLE job_dependencies(job_id TEXT NOT NULL, dependency_id TEXT NOT NULL,
 PRIMARY KEY(job_id,dependency_id));

CREATE TABLE job_recovery(job_id TEXT NOT NULL, command_id TEXT NOT NULL,
 kind TEXT NOT NULL, target TEXT NOT NULL, prev_state TEXT NOT NULL, prev_error TEXT,
 prev_attempts INTEGER NOT NULL, recovered_at TEXT NOT NULL,
 PRIMARY KEY(job_id,command_id));

CREATE TABLE jobs(id TEXT PRIMARY KEY, kind TEXT NOT NULL, unique_key TEXT UNIQUE NOT NULL,
 payload TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 5,
 available REAL NOT NULL, lease_until REAL, owner TEXT, fence INTEGER NOT NULL DEFAULT 0,
 error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 100);

CREATE TABLE members(family_id TEXT NOT NULL, record_id TEXT NOT NULL, data TEXT NOT NULL,
 PRIMARY KEY(family_id,record_id));

CREATE TABLE meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL);

CREATE TABLE metrics(id INTEGER PRIMARY KEY, name TEXT NOT NULL, value REAL NOT NULL,
 created_at TEXT NOT NULL, data TEXT NOT NULL);

CREATE TABLE mind_action_events(
 id TEXT PRIMARY KEY,scope TEXT NOT NULL,kind TEXT NOT NULL,created_at TEXT NOT NULL,
 state TEXT NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_action_schedule(
 scope TEXT PRIMARY KEY,next_review TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,data TEXT NOT NULL);

CREATE TABLE mind_appraisal_attempts(
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, appraisal_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
 attempt_token TEXT NOT NULL, lane TEXT NOT NULL, stimulus TEXT, outcome TEXT NOT NULL,
 started_at TEXT, finished_at TEXT, data TEXT NOT NULL);

CREATE TABLE mind_appraisal_manifests(
 digest TEXT PRIMARY KEY,scope TEXT NOT NULL,judgment TEXT NOT NULL,lane TEXT NOT NULL,
 built_at TEXT NOT NULL,valid_until TEXT NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_appraisals (
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, state TEXT NOT NULL, available REAL NOT NULL,
 lease REAL NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);

CREATE TABLE mind_archive_memory(
 scope TEXT NOT NULL,kind TEXT NOT NULL,item_id TEXT NOT NULL,item_revision INTEGER NOT NULL,
 state TEXT NOT NULL,attempts INTEGER NOT NULL,next_at REAL NOT NULL,occurred_at TEXT,
 source_id TEXT,updated_at TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,kind,item_id,item_revision));

CREATE TABLE mind_artifact_aliases(
 scope TEXT NOT NULL,fingerprint TEXT NOT NULL,work_id TEXT NOT NULL,
 PRIMARY KEY(scope,fingerprint));

CREATE TABLE mind_companion_changes(
 scope TEXT NOT NULL,command_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,command_id));

CREATE TABLE mind_companion_relations(
 scope TEXT NOT NULL,person_id TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,person_id));

CREATE TABLE mind_companion_sources(
 scope TEXT NOT NULL,source_id TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,source_id));

CREATE TABLE mind_concern_evidence(
 scope TEXT NOT NULL,concern_id TEXT NOT NULL,evidence_key TEXT NOT NULL,
 event_id TEXT NOT NULL,source_id TEXT NOT NULL,
 PRIMARY KEY(scope,concern_id,evidence_key));

CREATE TABLE mind_contacts(
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL);

CREATE TABLE mind_context_cache(
 id TEXT PRIMARY KEY,scope TEXT NOT NULL,data TEXT NOT NULL,created_at TEXT NOT NULL);

CREATE TABLE mind_context_compactions(
 scope TEXT NOT NULL,session TEXT NOT NULL,epoch TEXT NOT NULL,
 PRIMARY KEY(scope,session,epoch));

CREATE TABLE mind_context_deliveries(
 scope TEXT NOT NULL,session TEXT NOT NULL,epoch TEXT NOT NULL,id TEXT NOT NULL,
 state TEXT NOT NULL,data TEXT NOT NULL,at TEXT NOT NULL,
 PRIMARY KEY(scope,session,epoch,id));

CREATE TABLE mind_context_windows(
 scope TEXT NOT NULL,session TEXT NOT NULL,epoch TEXT NOT NULL,used INTEGER NOT NULL,
 data TEXT NOT NULL,PRIMARY KEY(scope,session));

CREATE TABLE mind_conversation_habits(scope TEXT PRIMARY KEY,revision INTEGER NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_coverage_revisions(
 scope TEXT NOT NULL,unit_id TEXT NOT NULL,version INTEGER NOT NULL,bubble_id TEXT NOT NULL,
 revision INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,unit_id,version,bubble_id,revision));

CREATE TABLE mind_derivative_recovery_runs(
 command_id TEXT PRIMARY KEY,
 manifest_sha256 TEXT NOT NULL,
 selection_digest TEXT NOT NULL,
 embed_limit INTEGER NOT NULL,
 digest_limit INTEGER NOT NULL,
 state TEXT NOT NULL,
 owner TEXT,
 lease_until REAL,
 fence INTEGER NOT NULL DEFAULT 0,
 selected_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 selection TEXT NOT NULL,
 receipt TEXT
);

CREATE TABLE mind_desire_archive(
 scope TEXT NOT NULL,id TEXT NOT NULL,status TEXT NOT NULL,kind TEXT NOT NULL,
 exploration_id TEXT,sharing_revision INTEGER,plan_id TEXT,
 archived_at TEXT NOT NULL,archived_revision INTEGER NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,id));

CREATE TABLE mind_drive_events(
 scope TEXT NOT NULL,event_id TEXT NOT NULL,kind TEXT NOT NULL,at TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,event_id));

CREATE TABLE mind_drive_state(
 scope TEXT PRIMARY KEY,revision INTEGER NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_energy_events(
 scope TEXT NOT NULL,event_id TEXT NOT NULL,kind TEXT NOT NULL,applied_at TEXT NOT NULL,
 delta REAL NOT NULL,config_version INTEGER NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,event_id));

CREATE TABLE mind_energy_state(
 scope TEXT PRIMARY KEY,revision INTEGER NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_event_deferrals(
 scope TEXT NOT NULL,id TEXT NOT NULL,event_id TEXT,reason TEXT NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0,next_at TEXT NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,id));

CREATE TABLE mind_event_dependencies(
 scope TEXT NOT NULL,event_id TEXT NOT NULL,record_id TEXT NOT NULL,revision INTEGER NOT NULL,
 PRIMARY KEY(scope,event_id,record_id));

CREATE TABLE mind_event_digests(
 scope TEXT NOT NULL,event_id TEXT NOT NULL,state TEXT NOT NULL,generation INTEGER NOT NULL,
 revision INTEGER NOT NULL DEFAULT 0,input_hash TEXT NOT NULL DEFAULT '',
 dirty_at TEXT NOT NULL,due_at REAL NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,event_id));

CREATE TABLE mind_event_routes(
 scope TEXT NOT NULL,id TEXT NOT NULL,digest TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,id));

CREATE TABLE mind_event_usage(
 scope TEXT NOT NULL,identifier TEXT NOT NULL,usage_id TEXT NOT NULL,origin TEXT NOT NULL,
 at TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,identifier,usage_id,origin));

CREATE TABLE mind_events(
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, revision INTEGER NOT NULL,
 kind TEXT NOT NULL, occurred_at TEXT NOT NULL, data TEXT NOT NULL,
 UNIQUE(scope,revision));

CREATE TABLE mind_events_v1(
 scope TEXT NOT NULL, revision INTEGER NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL,
 occurred_at TEXT NOT NULL, data TEXT NOT NULL, data_sha256 TEXT NOT NULL,
 archived_at TEXT NOT NULL, PRIMARY KEY(scope, revision));

CREATE TABLE mind_evidence_ref_marks(
 scope TEXT NOT NULL,container TEXT NOT NULL,shape TEXT NOT NULL,at TEXT NOT NULL,PRIMARY KEY(scope,container));

CREATE TABLE mind_evidence_ref_originals(
 scope TEXT NOT NULL,container TEXT NOT NULL,entry TEXT NOT NULL,path TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,container,entry,path));

CREATE TABLE mind_exploration_decision_archive(
 scope TEXT NOT NULL,id TEXT NOT NULL,decision TEXT NOT NULL,revision INTEGER NOT NULL,
 updated_at TEXT NOT NULL,archived_at TEXT NOT NULL,archived_revision INTEGER NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,id));

CREATE TABLE mind_foreground_leases(
 scope TEXT NOT NULL,session TEXT NOT NULL,expires_at REAL NOT NULL,
 PRIMARY KEY(scope,session));

CREATE TABLE mind_graph_commands(
 id TEXT NOT NULL,scope TEXT NOT NULL,digest TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,id));

CREATE TABLE mind_graph_edges(
 id TEXT PRIMARY KEY,scope TEXT NOT NULL,subject TEXT NOT NULL,object TEXT NOT NULL,
 predicate TEXT NOT NULL,layer TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_graph_identity(
 scope TEXT NOT NULL,identity TEXT NOT NULL,node_id TEXT NOT NULL,PRIMARY KEY(scope,identity));

CREATE TABLE mind_graph_nodes(
 id TEXT PRIMARY KEY,scope TEXT NOT NULL,kind TEXT NOT NULL,revision INTEGER NOT NULL,
 occurred_at TEXT NOT NULL,updated_at TEXT NOT NULL,state TEXT NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_graph_record_refs(
 scope TEXT NOT NULL,record_id TEXT NOT NULL,node_id TEXT NOT NULL,
 PRIMARY KEY(scope,record_id,node_id));

CREATE TABLE mind_graph_revisions(
 id TEXT NOT NULL,revision INTEGER NOT NULL,kind TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(id,revision));

CREATE VIRTUAL TABLE mind_graph_search USING fts5(id UNINDEXED,tokens);

CREATE TABLE mind_habit_commands(scope TEXT NOT NULL,id TEXT NOT NULL,digest TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,id));

CREATE TABLE mind_habit_revisions(scope TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,revision));

CREATE TABLE mind_interests(scope TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,id));

CREATE TABLE mind_isolation_archive(
 scope TEXT NOT NULL,kind TEXT NOT NULL,identifier TEXT NOT NULL,revision INTEGER NOT NULL,
 rules_version TEXT NOT NULL,archived_at TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,kind,identifier,revision));

CREATE TABLE mind_lifecycle_backfill(
 scope TEXT PRIMARY KEY,cursor TEXT NOT NULL,state TEXT NOT NULL,
 processed INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);

CREATE TABLE mind_lifecycle_runs(
 scope TEXT NOT NULL,kind TEXT NOT NULL,slot TEXT NOT NULL,input_hash TEXT NOT NULL,
 state TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,kind,slot));

CREATE TABLE mind_memory_access(
 scope TEXT NOT NULL,session TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,
 depth TEXT NOT NULL,at TEXT NOT NULL,PRIMARY KEY(scope,session,id,revision,depth));

CREATE TABLE mind_memory_config(scope TEXT PRIMARY KEY,data TEXT NOT NULL);

CREATE TABLE mind_memory_migrations(
 scope TEXT NOT NULL,name TEXT NOT NULL,cursor INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,name));

CREATE TABLE mind_memory_nodes(
 id TEXT PRIMARY KEY,scope TEXT NOT NULL,kind TEXT NOT NULL,revision INTEGER NOT NULL,
 updated_at TEXT NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_memory_revisions(
 id TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(id,revision));

CREATE VIRTUAL TABLE mind_memory_search USING fts5(id UNINDEXED,tokens);

CREATE TABLE mind_memory_temperature(
 scope TEXT NOT NULL,identifier TEXT NOT NULL,tier TEXT NOT NULL,
 protected INTEGER NOT NULL,updated_at TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,identifier));

CREATE TABLE mind_memory_unorganized(
 scope TEXT NOT NULL,source_id TEXT NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL,
 updated_at TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,source_id));

CREATE TABLE mind_model_leases(
 id TEXT PRIMARY KEY,lane TEXT NOT NULL,expires_at REAL NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_paid_calls(scope TEXT NOT NULL,day TEXT NOT NULL,service TEXT NOT NULL,purpose TEXT NOT NULL,calls INTEGER NOT NULL DEFAULT 0,failures INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(scope,day,service,purpose));

CREATE TABLE mind_plan_history(
 id TEXT NOT NULL,revision INTEGER NOT NULL,command_id TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(id,revision));

CREATE TABLE mind_plan_reviews(
 plan_id TEXT NOT NULL,command_id TEXT NOT NULL,scope TEXT NOT NULL,kind TEXT NOT NULL,
 plan_revision INTEGER NOT NULL,at TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(plan_id,command_id));

CREATE TABLE mind_plan_runs(
 id TEXT PRIMARY KEY,scope TEXT NOT NULL,plan_id TEXT NOT NULL,step_id TEXT NOT NULL,
 actor TEXT NOT NULL,state TEXT NOT NULL,lease_until REAL NOT NULL,owner TEXT NOT NULL,
 fence INTEGER NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_plan_wakeups(
 scope TEXT NOT NULL,plan_id TEXT NOT NULL,key_digest TEXT NOT NULL,reason TEXT NOT NULL,
 at TEXT NOT NULL,event_id TEXT NOT NULL,PRIMARY KEY(scope,plan_id,key_digest));

CREATE TABLE mind_plans(
 id TEXT PRIMARY KEY,scope TEXT NOT NULL,revision INTEGER NOT NULL,status TEXT NOT NULL,
 next_review TEXT,updated_at TEXT NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_private_notes(
 scope TEXT NOT NULL,id TEXT NOT NULL,at TEXT NOT NULL,input_id TEXT,group_id TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,id));

CREATE TABLE mind_procedure_history(
 id TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(id,revision));

CREATE TABLE mind_procedure_trials(
 scope TEXT NOT NULL,id TEXT NOT NULL,procedure_id TEXT NOT NULL,revision INTEGER NOT NULL,
 case_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,id));

CREATE TABLE mind_procedures(
 id TEXT PRIMARY KEY,scope TEXT NOT NULL,revision INTEGER NOT NULL,status TEXT NOT NULL,
 updated_at TEXT NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_recall_observations(
 scope TEXT NOT NULL,id TEXT NOT NULL,at TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,id));

CREATE TABLE mind_recall_quiet(
 scope TEXT NOT NULL,item_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,item_id));

CREATE TABLE mind_recall_vectors(
 scope TEXT NOT NULL,key TEXT NOT NULL,item_id TEXT NOT NULL,at REAL NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(scope,key));

CREATE TABLE mind_recipient_cursors(
 scope TEXT NOT NULL,recipient TEXT NOT NULL,kind TEXT NOT NULL,seq INTEGER NOT NULL DEFAULT 0,
 next_review TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0,minutes INTEGER NOT NULL DEFAULT 60,
 PRIMARY KEY(scope,recipient,kind));

CREATE TABLE mind_reinforcement(
 scope TEXT NOT NULL,identifier TEXT NOT NULL,use_key TEXT NOT NULL,at TEXT NOT NULL,
 origin TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,identifier,use_key));

CREATE TABLE mind_reply_choices(scope TEXT NOT NULL,input_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(scope,input_id));

CREATE TABLE mind_reply_inputs(scope TEXT NOT NULL,id TEXT NOT NULL,source_id TEXT NOT NULL,at TEXT NOT NULL,PRIMARY KEY(scope,id));

CREATE TABLE mind_reply_references(
 scope TEXT NOT NULL,reply_id TEXT NOT NULL,digest TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,reply_id));

CREATE TABLE mind_runtime_events(
 seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,scope TEXT NOT NULL,
 kind TEXT NOT NULL,occurred_at TEXT NOT NULL,digest TEXT NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_section_refusals(
 scope TEXT NOT NULL, section TEXT NOT NULL, code TEXT NOT NULL, at TEXT NOT NULL,
 PRIMARY KEY(scope,section));

CREATE TABLE mind_semantic_cache(
 id TEXT PRIMARY KEY,generation INTEGER NOT NULL,expires_at REAL NOT NULL,data TEXT NOT NULL);

CREATE TABLE mind_semantic_cursor(
 scope TEXT PRIMARY KEY,seq INTEGER NOT NULL DEFAULT 0,next_review TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 0,data TEXT NOT NULL);

CREATE TABLE mind_semantic_sources(
 scope TEXT NOT NULL,source_id TEXT NOT NULL,event_id TEXT NOT NULL,
 PRIMARY KEY(scope,source_id));

CREATE TABLE mind_share_coverage(
 scope TEXT NOT NULL,recipient TEXT NOT NULL,unit_id TEXT NOT NULL,version INTEGER NOT NULL,
 bubble_id TEXT NOT NULL,share_id TEXT NOT NULL,state TEXT NOT NULL,at TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,recipient,unit_id,version,bubble_id));

CREATE TABLE mind_share_reservations(
 scope TEXT NOT NULL,recipient TEXT NOT NULL,unit_id TEXT NOT NULL,version INTEGER NOT NULL,
 draft_id TEXT NOT NULL,state TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,recipient,unit_id,version));

CREATE TABLE mind_state(
 scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);

CREATE TABLE mind_strength_observations(
 scope TEXT NOT NULL,version TEXT NOT NULL,day TEXT NOT NULL,observed_at TEXT NOT NULL,
 data TEXT NOT NULL,PRIMARY KEY(scope,version,day));

CREATE TABLE mind_trait_dependents(
 scope TEXT NOT NULL, trait_id TEXT NOT NULL, trait_revision INTEGER NOT NULL, kind TEXT NOT NULL,
 dependent_id TEXT NOT NULL, dependent_revision INTEGER, state TEXT NOT NULL, at TEXT NOT NULL,
 PRIMARY KEY(scope,trait_id,kind,dependent_id));

CREATE TABLE mind_trait_history(
 id TEXT NOT NULL, revision INTEGER NOT NULL, command_id TEXT NOT NULL, at TEXT NOT NULL,
 data TEXT NOT NULL, PRIMARY KEY(id,revision));

CREATE TABLE mind_trait_observations(
 seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL,
 trait_id TEXT NOT NULL, class TEXT NOT NULL, polarity TEXT NOT NULL, episode_key TEXT NOT NULL,
 root_key TEXT NOT NULL, at TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL);

CREATE TABLE mind_traits(
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, category TEXT NOT NULL, status TEXT NOT NULL,
 revision INTEGER NOT NULL, updated_at TEXT NOT NULL, data TEXT NOT NULL);

CREATE TABLE outbox(id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, state TEXT NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0, available REAL NOT NULL, lease_until REAL, data TEXT NOT NULL,
 UNIQUE(schedule_id,id));

CREATE TABLE outbox_channel_contracts(
 channel TEXT PRIMARY KEY, verified INTEGER NOT NULL, delivery_id TEXT NOT NULL,
 checked_at TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}');

CREATE TABLE policies(id TEXT PRIMARY KEY, data TEXT NOT NULL);

CREATE TABLE prefetch(scope TEXT NOT NULL, cue TEXT NOT NULL, record_id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(scope,cue,record_id));

CREATE TABLE records(
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL,
 valid_from TEXT NOT NULL, valid_until TEXT, received_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 revision INTEGER NOT NULL, importance REAL NOT NULL, parent_id TEXT,
 data TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);

CREATE TABLE relations(id TEXT PRIMARY KEY, subject TEXT NOT NULL, predicate TEXT NOT NULL,
 object TEXT NOT NULL, scope TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(subject,predicate,object));

CREATE TABLE revisions(
 record_id TEXT NOT NULL, revision INTEGER NOT NULL, changed_at TEXT NOT NULL,
 action TEXT NOT NULL, reason TEXT NOT NULL, data TEXT NOT NULL,
 PRIMARY KEY(record_id,revision));

CREATE TABLE schedules(id TEXT PRIMARY KEY, policy_id TEXT NOT NULL, record_id TEXT NOT NULL,
 due_at TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL);

CREATE VIRTUAL TABLE search USING fts5(id UNINDEXED, tokens, tokenize='unicode61');

CREATE TABLE sessions(id TEXT PRIMARY KEY, scope TEXT NOT NULL, data TEXT NOT NULL);

CREATE TABLE settings(key TEXT PRIMARY KEY, data TEXT NOT NULL);

CREATE TABLE source_evidence_class(
 scope TEXT NOT NULL,source_id TEXT NOT NULL,class TEXT NOT NULL,rule TEXT NOT NULL,
 rules_version TEXT NOT NULL,PRIMARY KEY(scope,source_id));

CREATE TABLE sources(
 id TEXT PRIMARY KEY, namespace TEXT NOT NULL, source_key TEXT NOT NULL, version TEXT NOT NULL,
 scope TEXT NOT NULL, session TEXT NOT NULL, received_at TEXT NOT NULL, occurred_at TEXT NOT NULL,
 hash TEXT NOT NULL, blob TEXT, data TEXT NOT NULL, mechanical TEXT NOT NULL DEFAULT 'pending',
 model TEXT NOT NULL DEFAULT 'not_requested', deleted INTEGER NOT NULL DEFAULT 0,
 UNIQUE(namespace,source_key,version,scope));

CREATE TABLE tombstones(key TEXT PRIMARY KEY, deleted_at TEXT NOT NULL);

CREATE TABLE vector_indexes(id TEXT PRIMARY KEY, data TEXT NOT NULL);

CREATE INDEX dependency_evidence ON dependencies(evidence_id);

CREATE INDEX evidence_source ON evidence(source_id,record_id);

CREATE INDEX job_claim ON jobs(state,available,lease_until);

CREATE INDEX job_priority ON jobs(state,priority,available);

CREATE INDEX job_recent ON jobs(updated_at);

CREATE INDEX job_state_recent ON jobs(state,updated_at);

CREATE INDEX member_record ON members(record_id);

CREATE INDEX metric_name ON metrics(name,id);

CREATE INDEX mind_action_event_recent ON mind_action_events(scope,created_at,id);

CREATE INDEX mind_action_event_state ON mind_action_events(scope,state,created_at);

CREATE INDEX mind_appraisal_attempt_job ON mind_appraisal_attempts(scope,appraisal_id,ordinal);

CREATE INDEX mind_appraisal_manifest_time ON mind_appraisal_manifests(scope,built_at);

CREATE INDEX mind_appraisal_queue ON mind_appraisals(scope,state,available);

CREATE INDEX mind_archive_memory_due ON mind_archive_memory(scope,state,next_at);

CREATE INDEX mind_archive_memory_source ON mind_archive_memory(source_id);

CREATE UNIQUE INDEX mind_contact_active ON mind_contacts(scope,COALESCE(json_extract(data,'$.recipient_person_id'),'person:person_a')) WHERE state IN ('drafting','pending');

CREATE INDEX mind_context_delivery_pending ON mind_context_deliveries(scope,session,state);

CREATE INDEX mind_coverage_recent ON mind_share_coverage(scope,recipient,unit_id,version,at DESC);

CREATE INDEX mind_coverage_share ON mind_share_coverage(scope,share_id);

CREATE INDEX mind_desire_archive_intent
 ON mind_desire_archive(scope,exploration_id,sharing_revision);

CREATE INDEX mind_digest_due ON mind_event_digests(state,due_at);

CREATE INDEX mind_digest_source ON mind_event_dependencies(scope,record_id);

CREATE INDEX mind_energy_recent ON mind_energy_events(scope,applied_at);

CREATE INDEX mind_graph_left ON mind_graph_edges(scope,subject,state);

CREATE INDEX mind_graph_node_scope ON mind_graph_nodes(scope,kind,occurred_at DESC,id);

CREATE INDEX mind_graph_owner ON mind_graph_nodes(scope,kind,json_extract(data,'$.owner_id'),state);

CREATE INDEX mind_graph_ref_node ON mind_graph_record_refs(scope,node_id);

CREATE INDEX mind_graph_right ON mind_graph_edges(scope,object,state);

CREATE INDEX mind_history ON mind_events(scope,revision DESC);

CREATE INDEX mind_human_interactions ON sources(scope,occurred_at,id)
 WHERE deleted=0 AND (namespace IN ('kin-owner-input','kin-companion-input') OR substr(namespace,1,5)='host:')
 AND json_extract(data,'$.authority')='explicit'
 AND json_extract(data,'$.metadata.role')='user'
 AND json_extract(data,'$.metadata.host_event')='message';

CREATE INDEX mind_memory_node_scope ON mind_memory_nodes(scope,kind,updated_at);

CREATE INDEX mind_model_lane ON mind_model_leases(lane,expires_at);

CREATE INDEX mind_owner_interactions ON sources(scope,occurred_at,id)
 WHERE deleted=0 AND (namespace='kin-owner-input' OR substr(namespace,1,5)='host:')
 AND json_extract(data,'$.authority')='explicit'
 AND json_extract(data,'$.metadata.role')='user'
 AND json_extract(data,'$.metadata.host_event')='message';

CREATE INDEX mind_plan_due ON mind_plans(scope,status,next_review);

CREATE INDEX mind_plan_executor ON mind_plan_runs(scope,actor,state);

CREATE INDEX mind_plan_history_command ON mind_plan_history(command_id);

CREATE INDEX mind_plan_review_time ON mind_plan_reviews(scope,plan_id,at);

CREATE INDEX mind_plan_wish_sync ON mind_plans(scope,status,json_extract(data,'$.wish_sync'));

CREATE INDEX mind_private_notes_group ON mind_private_notes(scope,group_id);

CREATE INDEX mind_private_notes_input ON mind_private_notes(scope,input_id);

CREATE INDEX mind_private_notes_time ON mind_private_notes(scope,at);

CREATE INDEX mind_recall_observations_at ON mind_recall_observations(scope,at);

CREATE INDEX mind_recall_vectors_at ON mind_recall_vectors(scope,at);

CREATE INDEX mind_recall_vectors_item ON mind_recall_vectors(item_id);

CREATE INDEX mind_reinforcement_time ON mind_reinforcement(scope,identifier,at);

CREATE INDEX mind_reply_body ON mind_reply_references(scope,digest);

CREATE INDEX mind_runtime_scope ON mind_runtime_events(scope,seq);

CREATE INDEX mind_runtime_time ON mind_runtime_events(scope,julianday(occurred_at),seq);

CREATE INDEX mind_source_versions ON sources(namespace,source_key,scope,received_at)
 WHERE deleted=0;

CREATE UNIQUE INDEX mind_trait_episode
 ON mind_trait_observations(trait_id,episode_key,polarity);

CREATE INDEX mind_trait_evidence ON mind_trait_observations(scope,trait_id,state);

CREATE INDEX mind_trait_status ON mind_traits(scope,status,updated_at);

CREATE INDEX mind_usage_latest ON mind_event_usage(scope,identifier,at);

CREATE INDEX record_constraints ON records(scope) WHERE deleted=0 AND status='active' AND json_extract(data,'$.attributes.constraint')=1;

CREATE INDEX record_parent ON records(parent_id);

CREATE INDEX record_scope ON records(scope,deleted,status,kind,updated_at DESC,id);

CREATE INDEX record_self_knowledge ON records(scope,json_extract(data,'$.attributes.self_knowledge.entry')) WHERE deleted=0;

CREATE INDEX record_startup ON records(scope,(CASE kind WHEN 'checkpoint' THEN 0 WHEN 'commitment' THEN 1 WHEN 'preference' THEN 2 ELSE 3 END),importance DESC,updated_at DESC) WHERE deleted=0 AND status='active';

CREATE INDEX relation_object ON relations(object);

CREATE INDEX relation_subject ON relations(subject);

CREATE INDEX revision_time ON revisions(changed_at, record_id);

CREATE INDEX schedule_due ON schedules(state,due_at);

CREATE INDEX source_scope ON sources(scope, received_at);
