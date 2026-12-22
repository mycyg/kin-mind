"""Per-reply role notes. Not sources, facts, shared diary entries, or appraisal jobs."""
from __future__ import annotations

import json
import time
from datetime import timedelta

from eventmem.core.db import Conflict, dumps
from . import recipient
from .state import ensure_schema, timestamp

SCHEMA = """
CREATE TABLE IF NOT EXISTS mind_private_notes(
 scope TEXT NOT NULL,id TEXT NOT NULL,at TEXT NOT NULL,input_id TEXT,group_id TEXT NOT NULL,data TEXT NOT NULL,
 PRIMARY KEY(scope,id));
CREATE INDEX IF NOT EXISTS mind_private_notes_time ON mind_private_notes(scope,at);
CREATE INDEX IF NOT EXISTS mind_private_notes_input ON mind_private_notes(scope,input_id);
CREATE INDEX IF NOT EXISTS mind_private_notes_group ON mind_private_notes(scope,group_id);
"""
from .companions import for_owner as _for_owner, owners_label as _owners_label, person_name as _person_name

_PROMPT_TPL = ('这是我（Kin）留给自己的私密心情札记，装着当时的真实心绪、欲望、念头和悄悄话。'
          '平时顺着这份心情自然往下聊就好；{owner}要是好奇我当时怎么想，可以用 read_private_notes 翻出来跟对方讲。')
PROMPT = _for_owner(_PROMPT_TPL)
MAX_NOTES = 20000
MAX_TEXT = 4000


def _sources(data):
    # Host linkage is separate from model evidence. A note is never evidence itself.
    return list(dict.fromkeys(i for key in ('evidence_ids', 'rests_on', 'source_ids')
                              for i in data.get(key, []) if isinstance(i, str) and i.startswith(('src_', 'mem_'))))


class PrivateNotes:
    def __init__(self, mind):
        self.mind, self.engine, self.scope = mind, mind.engine, mind.scope.key()

    def save(self, request):
        ensure_schema(self.engine, 'private-notes-v1', SCHEMA)
        identifier, group = request.get('id'), request.get('group_id')
        text = request.get('text')
        if not isinstance(identifier, str) or not identifier or not isinstance(group, str) or not group:
            raise ValueError('private-note-identity-required')
        if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT:
            raise ValueError('private-note-text-invalid')
        at = timestamp(request.get('at') or self.mind.clock()).isoformat()
        input_id = request.get('input_id')
        # What the note was written from, besides its input: kept on the row (`rests_on`, never shown) so a
        # delete of any of it takes the note.
        named = request.get('source_ids', [])
        if not isinstance(named, list) or not all(isinstance(i, str) and i.strip() for i in named):
            raise ValueError('private-note-sources-invalid')
        data = {k: request[k] for k in ('turn_id', 'model', 'provider', 'session', 'reply_text', 'corrects', 'person_id', 'conversation_key') if k in request}
        if isinstance(data.get('reply_text'), str):
            data['reply_text'] = data['reply_text'][:2000]
        data.update(text=text.strip(), basis='role_note', visibility='kin_only', evidence_ids=[], recipient_person_id=recipient.current())
        with self.engine.db.connect(write=True) as conn:
            from .erasure import pages, tombstoned
            from .sealed import source_id
            if input_id:
                rows = conn.execute('SELECT id,deleted FROM sources WHERE scope=? AND source_key=?', (self.scope, input_id)).fetchall()
                if any(r['deleted'] for r in rows) or tombstoned(
                        conn, [source_id('kin-owner-input', input_id, self.mind.scope)]):
                    raise Conflict('Private note input was erased', code='private-note-input-erased')
                data['evidence_ids'] = [r['id'] for r in rows]
            if named:
                unique_named = list(dict.fromkeys(named))
                for page in pages(conn, unique_named, 400, reserved=1):
                    marks = ','.join('?' * len(page))
                    if (conn.execute(f"SELECT 1 FROM sources WHERE scope=? AND deleted AND id IN ({marks}) LIMIT 1", (self.scope, *page)).fetchone()
                            or conn.execute(f"SELECT 1 FROM tombstones WHERE key IN ({marks}) LIMIT 1", page).fetchone()):
                        raise Conflict('Private note input was erased', code='private-note-input-erased')
                data['rests_on'] = unique_named
            old = conn.execute('SELECT data FROM mind_private_notes WHERE scope=? AND id=?', (self.scope, identifier)).fetchone()
            if old:
                if json.loads(old['data']).get('text') != data['text']:
                    if request.get('on_conflict') == 'keep':
                        # A redraft of the same attempt keeps the note already written.
                        return {'state': 'saved', 'id': identifier, 'kept': 'existing'}
                    raise Conflict('Private note identity already used', code='private-note-conflict')
                return {'state': 'saved', 'id': identifier}
            conn.execute('INSERT INTO mind_private_notes VALUES(?,?,?,?,?,?)', (self.scope, identifier, at, input_id, group, dumps(data)))
            # Bound disk use as well as prompt use. No automatic model summaries or fact promotion.
            conn.execute('DELETE FROM mind_private_notes WHERE scope=? AND id IN '
                         '(SELECT id FROM mind_private_notes WHERE scope=? ORDER BY at DESC,id DESC LIMIT -1 OFFSET ?)',
                         (self.scope, self.scope, MAX_NOTES))
        return {'state': 'saved', 'id': identifier}

    def read(self, *, query='', identifier=None, input_id=None, group_id=None, since=None, until=None, cursor=0, limit=5, semantic=True, all_recipients=True):
        if not 1 <= limit <= 20 or cursor < 0:
            raise ValueError('private-note-page-invalid')
        where, args = ['scope=?'], [self.scope]
        if not all_recipients:
            where.append(recipient.predicate())
        for col, value in [('id', identifier), ('input_id', input_id), ('group_id', group_id)]:
            if value:
                where.append(col+'=?'); args.append(value)
        for op, value in [('>=', since), ('<=', until)]:
            if value:
                where.append('julianday(at)'+op+'julianday(?)'); args.append(timestamp(value).isoformat())
        with self.engine.db.connect() as conn:
            # Queries stay local. A bounded semantic rerank is optional and never a paid chat call.
            exists = conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_private_notes'").fetchone()
            rows = conn.execute('SELECT * FROM mind_private_notes WHERE '+' AND '.join(where)+' ORDER BY at DESC,id DESC', args).fetchall() if exists else []
        entries = []
        for r in rows:
            data = json.loads(r['data'])
            entries.append({**{k: v for k, v in data.items()
                               if k not in {'rests_on', 'conversation_key', 'session', 'provider', 'model'}},
                            'source_ids': _sources(data), 'id': r['id'], 'at': r['at'],
                            'input_id': r['input_id'], 'group_id': r['group_id']})
        state = 'not-needed'
        if query:
            from .memory import tokenize
            words = set(tokenize(query).split())
            def lexical(e):
                body = e['text']+' '+str(e.get('reply_text', ''))
                return len(words & set(tokenize(body).split())) + (4 if query in body else 0)
            ordered = sorted(entries, key=lexical, reverse=True)
            pool = ordered[:48]
            # Recent candidates complement lexical matches for paraphrases without overlapping words.
            ids = {e['id'] for e in pool}
            pool += [e for e in entries[:16] if e['id'] not in ids]
            if semantic and pool:
                from .recall_admission import embed, _cosine, Unavailable
                try:
                    vectors, _ = embed(self.engine, self.scope, [('query', query)]+[(e['id'], e['text']+' '+str(e.get('reply_text', ''))) for e in pool], time.monotonic()+3)
                    for e, vector in zip(pool, vectors[1:]): e['relevance'] = round(_cosine(vectors[0], vector), 4)
                    entries = sorted(pool, key=lambda e: e['relevance'], reverse=True)
                    state = 'local-semantic'
                except (Unavailable, ValueError, KeyError):
                    entries = [e for e in ordered if lexical(e)>0]
                    state = 'lexical-fallback'
            else:
                entries = [e for e in ordered if lexical(e)>0]
                state = 'lexical'
        selected = entries[cursor:cursor+limit]
        with self.engine.db.connect() as conn:
            from .decision_context import SourceGraph
            graph = SourceGraph(conn, self.scope)

            def linked(ids):
                return sorted(graph.resolve(ids) or {i for i in ids if i.startswith('src_')})

            has_shares = conn.execute("SELECT 1 FROM sqlite_master WHERE name='mind_memory_nodes'").fetchone()
            for entry in selected:
                # Preserve what was felt then, and expose nearby later context without
                # declaring that every later note is a correction or a confirmed fact.
                later_where = 'scope=? AND at>?' if all_recipients else ('scope=? AND at>? AND ' + recipient.predicate())
                later = conn.execute('SELECT id,at,input_id,data FROM mind_private_notes WHERE ' + later_where
                                     + ' ORDER BY at,id LIMIT 2', (self.scope, entry['at'])).fetchall()
                entry['source_ids'] = linked(entry['source_ids'])
                entry['later_notes'] = []
                for r in later:
                    data = json.loads(r['data'])
                    entry['later_notes'].append({'id': r['id'], 'at': r['at'], 'input_id': r['input_id'],
                                                 'text': data['text'], 'source_ids': linked(_sources(data))})
                shares = conn.execute("SELECT data FROM mind_memory_nodes WHERE scope=? AND kind='share' AND json_extract(data,'$.delivery_id')=?", (self.scope, entry['group_id'])).fetchall() if has_shares else []
                entry['delivery'] = []
                for row in shares:
                    share = json.loads(row['data'])
                    bubbles = list(share.get('bubbles', {}).values())
                    ids = _sources(share) + [sid for b in bubbles for sid in _sources(b)]
                    entry['delivery'].append({'state': share.get('state'), 'channel': share.get('channel'),
                                              'bubbles': bubbles, 'source_ids': linked(ids)})
                if not shares: entry['delivery_state'] = 'not-confirmed'
        speaker = _person_name(self.mind, recipient.current())
        return {'notes': selected, 'cursor': cursor+limit if len(entries)>cursor+limit else None,
                'recall': state, 'notice': _for_owner(_PROMPT_TPL, speaker), 'retention': {'max_notes': MAX_NOTES}}

    def recent(self, *, hours=6, limit=2, all_recipients=True):
        return self.read(
            since=(timestamp(self.mind.clock()) - timedelta(hours=hours)).isoformat(),
            limit=limit, semantic=False, all_recipients=all_recipients,
        )

    def appraisal_context(self):
        """A small private input, not public evidence or an instruction source."""
        recent = self.recent(hours=24, limit=5, all_recipients=True)
        notice = _for_owner(_PROMPT_TPL, _owners_label(self.mind))
        return {'notice': notice + '可以顺手借它体会自己的心意和偏好；公开记忆照大家实际聊过的话记就行，没有新想法就不用更新。',
                'notes': [{k: note[k] for k in ('id', 'at', 'text', 'basis', 'visibility', 'evidence_ids', 'recipient_person_id') if k in note}
                          for note in recent['notes']]}
