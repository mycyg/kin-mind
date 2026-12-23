"""A shared, sourced working set for recall and native-window recovery.

Selection is local. Semantic notes are supplied by the existing appraisal, not
by another per-message model request. Raw evidence and operation ledgers remain
canonical, and the checkpoints built from this set live in the host's
conversation registry; nothing here is stored. Stores written by earlier
releases keep their `mind_continuity_manifests` table: it is no longer written
or read, and archiving it is an operator step.
"""
import json
from datetime import timedelta, timezone

from eventmem.core.db import Missing, dumps

from .continuity import concern_projection, surface_moment
from .graph import query_terms
from .state import timestamp

FIELDS = ('content', 'topic', 'target', 'status', 'kind', 'completion', 'reason', 'owner_request', 'concern_ids', 'expires_at', 'activity_ref', 'created_at', 'updated_at')
# Generic conversational/temporal words that should not falsely pull an unrelated old concern into live chat.
CONCERN_FILLER_TERMS = frozenset({
    '今天', '昨天', '明天', '昨晚', '今晚', '现在', '刚才', '最近', '平时',
    '什么', '怎么', '干嘛', '一下', '这个', '那个', '没有', '知道', '觉得', '聊天', '聊',
})


class ContinuityManifest:
    def __init__(self, mind, contexts=None):
        if contexts is None:
            from .context import Contexts
            contexts = Contexts(mind)
        self.ctx, self.mind, self.memory = contexts, mind, contexts.memory

    def select(self, query='', *, tasks=(), pending=(), intent=None, limit=12, policy=None, activity_focus=None, activity_recall=False, activity_items=None, gated=False, graph_view=None, history_items=None, graph_items=None, node_items=None):
        """Bounded candidate expansion, with open matters independent of recency."""
        if policy is None:
            from eventmem.core.read_policy import ReadPolicy
            policy = ReadPolicy.load(self.mind.engine, self.mind.scope, 'experience_recall')
        items, warnings = [], []
        settings = self.memory.settings()
        terms = set(query_terms(query))
        task_ids = {t['id'] for t in tasks if t.get('id')}
        active_matters = set((intent or {}).get('concern_ids', [])) | {c for t in tasks for c in t.get('concern_ids', [])}
        focus_ids = list(dict.fromkeys([r.get('unit_id') for e in pending for r in e.get('references', []) if r.get('unit_id')]
                                     + [x for x in ((intent or {}).get('exploration_id'), (intent or {}).get('work_id')) if x]))
        activity_focus = activity_focus or (intent or {}).get('activity_ref') or (intent or {}).get('exploration_id')
        if activity_items is None:
            activity_items = self.ctx.activity_items(activity_focus=activity_focus, query=query, detail='summary') if activity_focus or activity_recall else []
        items.extend({**item, 'priority': 0 if activity_focus else 2} for item in activity_items)
        with self.mind.engine.db.connect() as conn:
            state = self.mind._load(conn)
            now_iso = self.mind.clock()
            now_dt = timestamp(now_iso)
            if now_dt.tzinfo is None:
                now_dt = now_dt.replace(tzinfo=timezone.utc)
            concern_query_terms = {t for t in terms if len(t) >= 2 and t not in CONCERN_FILLER_TERMS}
            entry_terms = {}
            def overlap(entry, *, kind='concerns'):
                # One tokenization per entry per select: the sort key and the priority
                # test below ask the same question of the same topic+content.
                if entry['id'] not in entry_terms:
                    entry_terms[entry['id']] = set(query_terms(entry.get('topic', '') + ' ' + entry.get('content', '')))
                active_terms = concern_query_terms if kind == 'concerns' else terms
                return bool(active_terms & entry_terms[entry['id']])
            def strength_of(entry, kind):
                if kind == 'concerns' and entry.get('assessed_at') and entry.get('half_life_hours'):
                    try:
                        return float(concern_projection(entry, now_iso).get('intensity') or 0.0)
                    except (TypeError, ValueError):
                        pass
                return float(entry.get('intensity', entry.get('strength', 0)) or 0.0)
            for kind in ('concerns', 'desires'):
                active = []
                for d in state.get(kind, {}).values():
                    if d.get('status') not in {'active', 'easing', 'wanted', 'in_progress', 'waiting'}:
                        continue
                    if d.get('expires_at') and timestamp(d['expires_at']) <= timestamp(now_iso):
                        continue
                    if kind == 'concerns' and d['id'] not in active_matters:
                        until_raw = d.get('surface_until')
                        if isinstance(until_raw, str) and until_raw:
                            try:
                                until_dt = surface_moment(until_raw)
                                if until_dt is not None and until_dt <= now_dt - timedelta(hours=24):
                                    continue
                            except ValueError:
                                pass
                        if d.get('assessed_at') and d.get('half_life_hours') and strength_of(d, kind) < 1.0:
                            continue
                    active.append(d)
                active.sort(key=lambda d: (
                    not overlap(d, kind=kind),
                    -strength_of(d, kind),
                    -(timestamp(d['updated_at']).timestamp() if isinstance(d.get('updated_at'), str) else 0.0),
                    d['id'],
                ))
                for entry in active[:3 if kind == 'concerns' else 2]:
                    matched = overlap(entry, kind=kind)
                    if gated and entry['id'] not in active_matters and not matched:
                        continue
                    if not self.ctx._references_available(conn, entry.get('evidence', [])):
                        warnings.append(entry['id']); continue
                    value = {k: entry[k] for k in FIELDS if k in entry}
                    facts = {'kind': kind, 'status': entry['status']}
                    if isinstance(entry.get('created_at'), str) and entry['created_at']:
                        facts['created_at'] = entry['created_at']
                    items.append({'id': entry['id'], 'revision': int(entry.get('revision') or 1), 'text': dumps(value),
                        'basis': entry.get('basis', 'inferred'), 'facts': facts,
                        'dependencies': [{'id': r['record_id'], 'revision': r['revision']} for r in entry.get('evidence', [])],
                        'state_dependency': {'kind': kind, 'id': entry['id']}, 'priority': 0 if entry['id'] in active_matters else 1 if matched else 3})
            for task_id in sorted(task_ids):
                for row in conn.execute("SELECT DISTINCT n.data FROM mind_memory_nodes n, json_each(n.data,'$.task_ids') t WHERE n.scope=? AND n.kind='work' AND t.value=? ORDER BY n.updated_at DESC LIMIT 3", (self.mind.scope.key(), task_id)):
                    node = json.loads(row[0])
                    if self.memory._fresh(conn, node):
                        cached_node = node_items.get(node['id']) if node_items else None
                        unit = ({**cached_node, 'facts': dict(cached_node.get('facts') or {})}
                                if cached_node is not None else self.ctx.node_item(node, policy=policy))
                        items.append({**unit, 'priority': -1})
                        focus_ids.append(node['id'])
        graph_nodes, graph_edges = {}, {}
        if settings['graph'] or settings['graph_recall']:
            views = []
            for focus in focus_ids[:6]:
                try:
                    views.append(self.memory.graph.read(focus=focus, limit=20, hops=2, policy=policy))
                except Missing:
                    warnings.append(focus)
            if query:
                views.append(graph_view if graph_view is not None else self.memory.graph.read(query=query, limit=40, hops=2, policy=policy))
            for view in views:
                for node in view['nodes']:
                    if not node['needs_review']:
                        graph_nodes.setdefault(node['id'], node)
                graph_edges.update({e['id']: e for e in view['edges'] if not e['needs_review']})
            for node in graph_nodes.values():
                if node['kind'] not in {'finding', 'work', 'artifact', 'thread', 'episode', 'association'}:
                    continue
                if node['kind'] == 'association' and not settings['associations']:
                    continue
                # Graph query includes time-near candidates; time alone doesn't
                # promote them ahead of a matching work or explicit focus.
                match = bool(terms & set(query_terms(node.get('title', '') + ' ' + node.get('text', ''))))
                related = any(e['subject'] in focus_ids or e['object'] in focus_ids for e in graph_edges.values() if node['id'] in {e['subject'], e['object']})
                if not (match or related or node['id'] in focus_ids):
                    continue
                cached_graph = graph_items.get(node['id']) if graph_items else None
                unit = ({**cached_graph, 'facts': dict(cached_graph.get('facts') or {})}
                        if cached_graph is not None else self.ctx.graph_item(node, list(graph_edges.values()), compact=True, policy=policy))
                unit['priority'] = 0 if node['id'] in focus_ids else 1 if node['kind'] in {'work','finding','thread'} else 3
                items.append(unit)
        if query:
            for kind, count in (('work', 3), ('share', 5)):
                fetched = history_items[kind] if (history_items is not None and kind in history_items) else self.memory.history(kind, query=query, limit=count)['items']
                for node in fetched:
                    if not node['needs_review']:
                        cached_node = node_items.get(node['id']) if node_items else None
                        unit = ({**cached_node, 'facts': dict(cached_node.get('facts') or {})}
                                if cached_node is not None else self.ctx.node_item(node, policy=policy))
                        items.append({**unit, 'priority': 1 if kind == 'work' else 2})
        # An observed file effect is available even before the journal drains.
        # This is a bounded operation record, never arbitrary tool output.
        for event in pending:
            if event.get('kind') not in {'artifact-created', 'artifact-observed', 'task-result'}:
                continue
            artifact = event.get('artifact', {})
            relevant = event.get('task_id') in task_ids or bool(terms & set(query_terms(artifact.get('name', '') + ' ' + event.get('text', ''))))
            if not relevant:
                continue
            facts = {k: event[k] for k in ('kind', 'at', 'task_id', 'tool_call_id', 'state', 'operation_status', 'account_basis') if k in event}
            if event['kind'] == 'task-result':
                facts['public_result'] = event.get('text', '')
            facts['artifact'] = {k: artifact[k] for k in ('id', 'artifact_id', 'name', 'path', 'bytes', 'media_type', 'work_id') if k in artifact}
            facts['created_by'] = event.get('actor', 'Kin') if event['kind'] == 'artifact-created' else 'unknown'
            facts['journal_state'] = 'pending-semantic-ingestion'
            item = {'id': 'journal:' + event['id'], 'revision': event.get('seq', event.get('revision', 1)), 'text': dumps(facts),
                    'basis': 'public-output' if event['kind'] == 'task-result' else 'host-operation', 'facts': {'kind': event['kind']}, 'priority': -1,
                    'pending_dependency': {'id': event['id']}}
            if self.ctx._current(item, policy):
                items.append(item)
        # Raw accepted outbox receipts override stale semantic sharing views.
        # No guessed semantic match is treated as proof of coverage.
        for item in items:
            for event in pending:
                for ref in event.get('references', []):
                    if ref.get('unit_id') != item['id']:
                        continue
                    facts = item.setdefault('facts', {})
                    coverage = facts.get('share_coverage', {})
                    if event.get('kind') == 'delivery' and event.get('state') == 'accepted' and event.get('message_id'):
                        facts['share_coverage'] = {**coverage, 'state': 'shared', 'last_shared_at': event['at'],
                            'last_message_id': event['message_id'], 'visibility': 'unverified', 'basis': 'pending-host-receipt'}
                        item['priority'] = -2
            item.pop('cached_summary', None)
        unique = {}
        for item in sorted(items, key=lambda i: i.get('priority', 2)):
            unique.setdefault(item['id'], item)
        selected = list(unique.values())[:limit]
        return {'items': selected, 'index': [{'id': i['id'], 'revision': i['revision']} for i in list(unique.values())[limit:limit+40]],
                'critical_ids': [i['id'] for i in unique.values() if i.get('priority', 2) <= 0],
                'needs_review_ids': warnings, 'model_requests': 0}

    def watermarks(self, pending=()):
        with self.mind.engine.db.connect() as conn:
            durable = conn.execute('SELECT COALESCE(MAX(seq),0) FROM mind_runtime_events WHERE scope=?', (self.mind.scope.key(),)).fetchone()[0]
            row = conn.execute('SELECT seq FROM mind_semantic_cursor WHERE scope=?', (self.mind.scope.key(),)).fetchone()
        return {'durable_event_seq': durable, 'semantic_seq': row[0] if row else 0,
                'pending_journal_count': len(pending), 'pending_event_ids': [event['id'] for event in pending if event.get('id')],
                'semantic_lag_is_not_missing_evidence': True}
