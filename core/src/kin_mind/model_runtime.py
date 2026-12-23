"""Cross-process background capacity, client reuse and explicit unknown usage."""
import atexit
import threading
import weakref
from contextlib import contextmanager
from urllib.parse import urlparse

import httpx

# The ledger, the lanes and the context they travel in live in model_lanes. These names stay
# importable from here, where their callers have always found them.
from .model_lanes import ModelAdmissionWait, background_calls, configure, evaluation_slot, slot  # noqa: F401

_POOLED_CLIENTS = threading.local()
_POOLED_REGISTRY = weakref.WeakSet()
_POOLED_LOCK = threading.Lock()
_MAX_POOLED_PER_THREAD = 16


def _close_all_pooled():
    with _POOLED_LOCK:
        clients = list(_POOLED_REGISTRY)
    for client in clients:
        try:
            if not client.is_closed:
                client.close()
        except Exception:  # noqa: BLE001 - best-effort shutdown cleanup
            pass


atexit.register(_close_all_pooled)


def _pool_key(provider):
    profile = getattr(provider, "wire_profile", None)
    endpoint = (profile.get("endpoint") if isinstance(profile, dict) else None) or getattr(provider, "endpoint", "") or ""
    parsed = urlparse(str(endpoint))
    origin = (parsed.scheme, parsed.netloc) if parsed.scheme and parsed.netloc else str(endpoint)
    verify = getattr(provider, "verify", True)
    return (origin, verify, id(httpx.Client))


def _acquire_client(provider):
    transport = getattr(provider, "transport", None)
    if transport is not None:
        if not hasattr(provider, "_http_clients"):
            provider._http_clients = threading.local()
        clients = provider._http_clients
        client = getattr(clients, "client", None)
        if client is None or client.is_closed or getattr(clients, "transport", None) is not transport:
            client = clients.client = httpx.Client(transport=transport)
            clients.transport = transport
        return client
    pool = getattr(_POOLED_CLIENTS, "by_key", None)
    if pool is None:
        pool = _POOLED_CLIENTS.by_key = {}
    key = _pool_key(provider)
    client = pool.get(key)
    if client is None or client.is_closed:
        while len(pool) >= _MAX_POOLED_PER_THREAD:
            oldest_key, oldest_client = next(iter(pool.items()))
            pool.pop(oldest_key, None)
            try:
                if not oldest_client.is_closed:
                    oldest_client.close()
            except Exception:  # noqa: BLE001
                pass
        client = httpx.Client()
        pool[key] = client
        with _POOLED_LOCK:
            _POOLED_REGISTRY.add(client)
    return client


def verified_decision(receipt):
    """Accept the host-confirmed native profile or a legacy DS high receipt."""
    native = receipt.get("native_receipt")
    if native:
        return bool(native.get("native_turn_id") and native.get("native_session_id") and native.get("verified_at")
                    and all(native.get(k) and native[k] == receipt.get(k) for k in ("provider", "model", "reasoning")))
    return receipt.get("provider") == "deepseek" and receipt.get("reasoning") == "high"


def model_slot(provider, purpose, *, default=None):
    """Delegates to the one admission implementation. `default` is the lane a call site
    declares for itself when nothing above it declared one."""
    return slot(provider, purpose, default=default)


@contextmanager
def request_client(provider, timeout, purpose):
    """Pool clients per thread/origin across DeepSeek.from_engine() calls without sharing mutable timeout."""
    client = _acquire_client(provider)
    client.timeout = httpx.Timeout(timeout)
    with model_slot(provider, purpose):
        try:
            yield client
        except httpx.TimeoutException:
            # What this provider was asked to use, not a fixed label (K2-06).
            provider.failure_receipt = {
                "provider": getattr(provider, "provider_id", None) or "deepseek",
                "model": getattr(provider, "model", None),
                "reasoning": getattr(provider, "effort", None) or getattr(provider, "reasoning", None),
                "purpose": purpose, "usage": None, "usage_status": "unknown", "outcome": "timeout",
            }
            if hasattr(provider, "engine"):
                provider.engine.db.metric("model_timeout", 1, provider.failure_receipt)
            raise


def close_client(provider):
    local = getattr(provider, "_http_clients", None)
    if local is not None and getattr(local, "client", None) is not None:
        local.client.close()
    if getattr(provider, "transport", None) is None:
        pool = getattr(_POOLED_CLIENTS, "by_key", None)
        if isinstance(pool, dict):
            client = pool.pop(_pool_key(provider), None)
            if client is not None and not client.is_closed:
                client.close()


def configure_capacity(engine, limit):
    """One database-wide limit, shared by every process and scope."""
    return configure(engine, limit)
