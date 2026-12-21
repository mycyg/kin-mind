"""Purge references from retired judgment-cache tables in older databases.

No request path creates, reads or accepts cached judgments. Cleanup remains so
deleting an old source also removes its words from legacy cached results.
"""

from .erasure import pages


def invalidate(conn, identifiers, *, write=True):
    """Count each existing judgment once, even when several dependencies match."""
    wanted = sorted({i for i in identifiers if isinstance(i, str) and i})
    tables = {row[0] for row in conn.execute(
        "SELECT name FROM sqlite_master WHERE name IN ('mind_judgment_cache','mind_judgment_cache_deps')")}
    if not wanted or "mind_judgment_cache_deps" not in tables:
        return 0
    tokens = set()
    for page in pages(conn, wanted):
        marks = ",".join("?" * len(page))
        tokens.update(row[0] for row in conn.execute(
            f"SELECT DISTINCT token FROM mind_judgment_cache_deps WHERE dependency IN ({marks})", page))
    count = 0
    for page in pages(conn, list(tokens)):
        where = " WHERE token IN (" + ",".join("?" * len(page)) + ")"
        if "mind_judgment_cache" in tables:
            if write:
                count += conn.execute("DELETE FROM mind_judgment_cache" + where, page).rowcount
            else:
                count += conn.execute("SELECT count(*) FROM mind_judgment_cache" + where, page).fetchone()[0]
        if write:
            conn.execute("DELETE FROM mind_judgment_cache_deps" + where, page)
    return count
