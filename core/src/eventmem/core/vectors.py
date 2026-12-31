from __future__ import annotations

import json
import threading

from datetime import timedelta

from .db import Missing, digest, dumps
from .models import now

# How long superseded versions of a vector table are kept after the daily compaction: long
# enough for any search that opened one to have finished, short enough that the manifests,
# one per write, never pile up (DB1-02).
OPTIMIZE_KEEP = timedelta(hours=1)

_locks: dict[str, threading.RLock] = {}
_guard = threading.Lock()
_registered_indexes: set[tuple[str, int, int, str]] = set()


def _db_cache_key(engine, index_id: str):
    try:
        st = engine.db.path.stat()
        return (str(engine.db.path), st.st_ino, st.st_dev, index_id)
    except OSError:
        return None


class VectorIndex:
    def __init__(self, engine, index_id):
        import lancedb

        self.engine = engine
        self.id = index_id
        with engine.db.connect() as conn:
            row = conn.execute(
                "SELECT data FROM vector_indexes WHERE id=?", (index_id,)
            ).fetchone()
            if not row:
                raise Missing("Vector index")
            self.config = json.loads(row[0])
        self.connection = lancedb.connect(str(engine.db.root / "vectors"))
        with _guard:
            self.lock = _locks.setdefault(
                str(engine.db.root) + index_id, threading.RLock()
            )

    @staticmethod
    def register(engine, model, dimensions, preprocessing="text-v1"):
        index_id = "vec_" + digest([model, dimensions, preprocessing])[:24]
        cache_key = _db_cache_key(engine, index_id)
        if cache_key is not None:
            with _guard:
                if cache_key in _registered_indexes:
                    return index_id
        with engine.db.connect() as conn:
            exists = conn.execute("SELECT 1 FROM vector_indexes WHERE id=?", (index_id,)).fetchone()
        if exists:
            if cache_key is not None:
                with _guard:
                    _registered_indexes.add(cache_key)
            return index_id
        config = {
            "id": index_id,
            "model": model,
            "dimensions": dimensions,
            "preprocessing": preprocessing,
            "state": "pending",
            "indexed_at": None,
            "index_type": "IVF_HNSW_SQ",
        }
        with engine.db.connect(write=True) as conn:
            conn.execute(
                "INSERT OR IGNORE INTO vector_indexes VALUES(?,?)",
                (index_id, dumps(config)),
            )
        if cache_key is not None:
            with _guard:
                _registered_indexes.add(cache_key)
        return index_id

    def table(self):
        import pyarrow as pa

        schema = pa.schema(
            [
                pa.field("id", pa.string()),
                pa.field("scope", pa.string()),
                pa.field("revision", pa.int64()),
                pa.field("vector", pa.list_(pa.float32(), self.config["dimensions"])),
            ]
        )
        return self.connection.create_table(self.id, schema=schema, exist_ok=True)

    def upsert(self, rows):
        import numpy as np

        for row in rows:
            vector = np.asarray(row["vector"])
            if (
                vector.shape != (self.config["dimensions"],)
                or not np.isfinite(vector).all()
            ):
                raise ValueError("Embedding dimension mismatch or non-finite vector")
        with self.lock:
            self.table().merge_insert(
                "id"
            ).when_matched_update_all().when_not_matched_insert_all().execute(rows)

    def build(self, partitions=None):
        with self.lock:
            table = self.table()
            count = table.count_rows()
            if count >= 256:
                table.create_index(
                    metric="cosine",
                    index_type="IVF_HNSW_SQ",
                    num_partitions=partitions or max(1, count // 16384),
                    m=32,
                    ef_construction=200,
                    replace=True,
                )
                table.create_scalar_index("scope", replace=True)
            self.config.update(state="ready", indexed_at=now(), rows=count)
            with self.engine.db.connect(write=True) as conn:
                conn.execute(
                    "UPDATE vector_indexes SET data=? WHERE id=?",
                    (dumps(self.config), self.id),
                )
        return self.config

    def search(self, vector, scopes=None, limit=20, exact=False, nprobes=32, ef=256):
        if len(vector) != self.config["dimensions"]:
            raise ValueError("Query vector dimension mismatch")
        table = self.table()
        query = table.search(vector).distance_type("cosine").limit(limit)
        if scopes:
            # Values originate from typed scopes, escaped as SQL literals.
            query = query.where(
                "scope IN ("
                + ",".join("'" + s.replace("'", "''") + "'" for s in scopes)
                + ")",
                prefilter=True,
            )
        if exact:
            query = query.bypass_vector_index()
        else:
            # HNSW must search at least as many candidates as refinement requests.
            refine = 4
            query = query.nprobes(nprobes).ef(max(ef, limit * refine)).refine_factor(refine)
        return query.select(["id", "revision", "scope", "_distance"]).to_list()

    def fetch(self, id_revisions: dict[str, int], *, scope: str | None = None) -> dict[str, list[float]]:
        """Read already-indexed vectors for matching `(id, revision)` pairs from LanceDB."""
        if not id_revisions:
            return {}
        table = self.table()
        ids = list(id_revisions.keys())
        out: dict[str, list[float]] = {}
        for start in range(0, len(ids), 200):
            page = ids[start : start + 200]
            clause = "id IN (" + ",".join("'" + i.replace("'", "''") + "'" for i in page) + ")"
            if scope:
                clause += " AND scope = '" + scope.replace("'", "''") + "'"
            rows = (
                table.search()
                .where(clause)
                .select(["id", "revision", "vector"])
                .limit(max(len(page) * 2, 100))
                .to_list()
            )
            for row in rows:
                rid = row.get("id")
                vec = row.get("vector")
                if rid in id_revisions and row.get("revision") == id_revisions[rid] and vec is not None:
                    out[rid] = list(vec)
        return out

    def purge(self):
        with self.lock:
            with self.engine.db.connect() as conn:
                cfg_row = conn.execute("SELECT data FROM vector_indexes WHERE id=?", (self.id,)).fetchone()
                if cfg_row:
                    self.config = json.loads(cfg_row[0])
                last_rowid = int(self.config.get("purged_tombstone_rowid") or 0)
                max_row = conn.execute("SELECT COALESCE(MAX(rowid), 0) FROM tombstones").fetchone()[0]
                if max_row < last_rowid:
                    last_rowid = 0
                rows = conn.execute(
                    "SELECT rowid, key FROM tombstones WHERE rowid>? ORDER BY rowid",
                    (last_rowid,),
                ).fetchall()
            if not rows:
                return 0
            ids = [r[1] for r in rows]
            new_watermark = rows[-1][0]
            table = self.table()
            for start in range(0, len(ids), 100):
                batch = ids[start : start + 100]
                table.delete(
                    "id IN ("
                    + ",".join("'" + i.replace("'", "''") + "'" for i in batch)
                    + ")"
                )
            from datetime import timedelta

            # The erased rows are gone from the current version above, but an
            # old version still holds their vectors, so the versions have to go
            # too. `optimize` is the call that does it: `cleanup_old_versions`
            # has been deprecated since lancedb 0.21 and routes through
            # `to_lance()`, which needs `pylance` — a package the `vector` extra
            # does not install, so the old call raised ImportError on the first
            # erase that left a tombstone. It also merges small files
            # and folds new rows into the index; neither of those removes a row,
            # and the only rows this drops are the ones deleted just above.
            #
            # `delete_unverified` stays false. It used to be true, and this runs
            # from a background job on a live store, where lancedb says to set it
            # only if no other process can be working on the dataset -- which a
            # background job cannot promise. It is not needed for the erasure
            # either: dropping the old versions is what takes the erased vectors
            # with them, and what the flag would additionally remove is files no
            # manifest references at all, left behind by an interrupted write.
            # Those cost space until a later pass; the flag costs the store.
            table.optimize(
                cleanup_older_than=timedelta(seconds=0), delete_unverified=False
            )
            self.config["purged_tombstone_rowid"] = new_watermark
            with self.engine.db.connect(write=True) as conn:
                conn.execute(
                    "UPDATE vector_indexes SET data=? WHERE id=?",
                    (dumps(self.config), self.id),
                )
            return len(ids)


def optimize_all(engine, *, keep=None):
    """Compact every vector table and drop its versions older than `keep` (OPTIMIZE_KEEP when
    left out). No row of the current data goes: the count before and after is part of the
    answer, and a change is an error. The stored index state is brought up to date with what
    the table holds (DB1-02)."""
    keep = OPTIMIZE_KEEP if keep is None else keep
    with engine.db.connect() as conn:
        indexes = [row[0] for row in conn.execute("SELECT id FROM vector_indexes ORDER BY id")]
    report = []
    for index_id in indexes:
        index = VectorIndex(engine, index_id)
        with index.lock:
            table = index.table()
            versions, rows = len(table.list_versions()), table.count_rows()
            table.optimize(cleanup_older_than=keep, delete_unverified=False)
            after_versions, after_rows = len(table.list_versions()), table.count_rows()
            if after_rows != rows:
                raise RuntimeError("Vector compaction changed the row count")
            try:
                ann = bool(table.list_indices())
            except Exception:  # noqa: BLE001 - the listing is informative only
                ann = None
            if after_rows >= 256 and ann is False:
                index.build()
                table = index.table()
                table.optimize(cleanup_older_than=keep, delete_unverified=False)
                after_versions, after_rows = len(table.list_versions()), table.count_rows()
                if after_rows != rows:
                    raise RuntimeError("Vector compaction changed the row count")
                try:
                    ann = bool(table.list_indices())
                except Exception:  # noqa: BLE001 - the listing is informative only
                    ann = None
            index.config.update(rows=after_rows, optimized_at=now(), ann_index=ann)
            with engine.db.connect(write=True) as conn:
                conn.execute("UPDATE vector_indexes SET data=? WHERE id=?", (dumps(index.config), index_id))
        report.append({"index": index_id, "versions_before": versions, "versions_after": after_versions,
                       "rows_before": rows, "rows_after": after_rows})
    return report
