"""Reuse Catalog provider rules between writes without retaining visitor grants."""

import asyncio
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager, nullcontext
from typing import Any
from weakref import WeakValueDictionary

from eolab_app.catalog.data_permissions import CatalogIdentity, CatalogLayerRules

ItemLookup = Callable[[str, str], Awaitable[dict[str, Any] | None]]


class CatalogRuleCache:
    """Keep bounded per-item rules for one application's Catalog write lifecycle."""

    def __init__(self, lookup: ItemLookup, *, capacity: int = 1024) -> None:
        """Start empty and load missing rules from the authoritative reader.

        Args:
            lookup: Full item reader for cold, evicted or invalidated layers.
            capacity: Maximum number of recently used datasets to retain.
        """
        self._lookup = lookup
        self._capacity = capacity
        self._items: OrderedDict[CatalogIdentity, CatalogLayerRules] = OrderedDict()
        self._locks: WeakValueDictionary[CatalogIdentity, asyncio.Lock] = (
            WeakValueDictionary()
        )
        self._writers = 0
        self._revision = 0

    @property
    def revision(self) -> int:
        """Return the current write boundary to capture before awaiting a STAC read."""
        return self._revision

    @contextmanager
    def writing(self) -> Iterator[None]:
        """Discard existing rules and suspend reuse for overlapping Catalog updates.

        Yields:
            Control to the writer until its writes and cleanup finish. A failed
            scan can still have committed changes, including item deletions.
        """
        self._writers += 1
        self._revision += 1
        self._items.clear()
        try:
            yield
        finally:
            self._writers -= 1
            self._revision += 1

    def remember(self, item: dict[str, Any], revision: int) -> None:
        """Retain provider rules from an existing validated read between writes.

        Args:
            item: Complete Catalog record, including primary asset rules.
            revision: Cache revision captured before starting the read.
        """
        if not self._writers and revision == self._revision:
            self._store(CatalogLayerRules.from_item(item))

    def _store(self, rules: CatalogLayerRules) -> None:
        """Keep the latest rules and evict the least recently used item if needed.

        Args:
            rules: Validated provider rules for a single Catalog identity.
        """
        self._items[rules.identity] = rules
        self._items.move_to_end(rules.identity)
        if len(self._items) > self._capacity:
            self._items.popitem(last=False)

    async def for_layer(self, identity: CatalogIdentity) -> CatalogLayerRules | None:
        """Get current rules, sharing a cold lookup across simultaneous tiles.

        Args:
            identity: Catalog collection and item behind a published layer.

        Returns:
            Rules for a fresh authorization check, or None for a withdrawn item.
            While writes overlap, each request reads the authoritative record.

        Raises:
            Exception: The authoritative lookup failed. Failures are never cached.
        """
        if identity in self._items:
            self._items.move_to_end(identity)
            return self._items[identity]
        # During a scan there is no reusable result to wait for.
        lock = (
            nullcontext()
            if self._writers
            else self._locks.setdefault(identity, asyncio.Lock())
        )
        async with lock:
            while identity not in self._items:
                revision = self._revision
                item = await self._lookup(*identity)
                if revision != self._revision:
                    continue
                if item is None:
                    return None
                rules = CatalogLayerRules.from_item(item)
                if not self._writers:
                    self._store(rules)
                return rules
            return self._items[identity]
