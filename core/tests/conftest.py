import os
from pathlib import Path

import pytest

from eventmem.core import retrieval


CACHE_KEYS = ("TIKTOKEN_CACHE_DIR", "DATA_GYM_CACHE_DIR")


@pytest.fixture(scope="session")
def local_encoding_cache():
    repo_cache = Path(__file__).resolve().parents[2] / ".dev" / "tiktoken"
    if any(key in os.environ for key in CACHE_KEYS) or not retrieval._cached(repo_cache):
        yield retrieval.encoding_cache()
        return
    # Keep the verified encoder warm across tests that use the same directory.
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("TIKTOKEN_CACHE_DIR", str(repo_cache))
        retrieval.encoding.cache_clear()
        try:
            yield repo_cache
        finally:
            retrieval.encoding.cache_clear()


@pytest.fixture(autouse=True)
def local_test_memory(tmp_path, monkeypatch, local_encoding_cache):
    monkeypatch.setenv("EVENTMEM_GLOBAL_DIR", str(tmp_path / "global-memory"))
    before = {key: os.environ.get(key) for key in CACHE_KEYS}
    cache = retrieval.encoding_cache()
    if cache != local_encoding_cache:
        retrieval.encoding.cache_clear()
    try:
        yield
    finally:
        changed = retrieval.encoding_cache() != cache or cache != local_encoding_cache
        for key, value in before.items():
            if os.environ.get(key) == value:
                continue
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        if changed:
            retrieval.encoding.cache_clear()
