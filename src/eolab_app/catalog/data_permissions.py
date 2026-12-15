"""Authorize use of an authoritative catalog item or attachment before serving its contents."""

from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, replace
from typing import Any
from urllib.parse import unquote, urlsplit

from pydantic import TypeAdapter, ValidationError
from eolab_jobs_protocol.catalog import (
    CatalogUse,
    CatalogSubject,
    current_worker_catalog,
)

from eolab_app.catalog.asset_access import get_asset_source_href, primary_asset_keys
from eolab_app.catalog.folder_access import (
    Action,
    CLOSED,
    FolderRule,
    PUBLIC_ACCESS_KEY,
    RESTRICTED_DIRECTORY,
    RULES_KEY,
    permits,
)

RULES = TypeAdapter(tuple[FolderRule, ...])
CatalogIdentity = tuple[str, str]
GrantLookup = Callable[
    [CatalogIdentity, Action, tuple[FolderRule, ...], str | None], Awaitable[bool]
]


class CatalogPermissionDenied(Exception):
    """This access context cannot use the selected catalog dataset in the requested way."""


@dataclass(frozen=True)
class CatalogDataRequest:
    """Carry an application's requested use and its current authorization lookup."""

    action: Action | None
    allows: GrantLookup
    subject: CatalogSubject = CatalogSubject()
    observed: set[CatalogUse] | None = None


current_catalog_request: ContextVar[CatalogDataRequest | None] = ContextVar(
    "current_catalog_request", default=None
)


@contextmanager
def catalog_read_scope(action: Action) -> Iterator[None]:
    """Authorize catalog reads for one operation using the requesting session.

    Args:
        action: Provider permission required by the operation.

    Yields:
        The declared use for source reads and their signed worker handoffs.
        A caller outside an HTTP request retains its existing access context.
    """
    context = current_catalog_request.get()
    if context is None:
        yield
        return
    token = current_catalog_request.set(replace(context, action=action))
    try:
        yield
    finally:
        current_catalog_request.reset(token)


def reserved_source(href: str | None) -> bool:
    """Recognize a private mounted URI in catalog records predating admission of guards."""
    if not href:
        return False
    location = urlsplit(href)
    return location.scheme == "file" and RESTRICTED_DIRECTORY in unquote(
        location.path
    ).split("/")


def catalog_rules(
    item: dict[str, Any], asset_key: str | None = None
) -> tuple[FolderRule, ...]:
    """Read admitted permissions, including fail-closed handling for legacy sources.

    Args:
        item: Authoritative internal STAC item, never a browser-submitted document.
        asset_key: Optional supporting asset; otherwise use the primary dataset's policy.

    Returns:
        Rules that must all permit access. An empty tuple means ordinary public data.
        An invalid policy or an unscanned source in the restricted tree is fully locked.
    """
    assets = item.get("assets", {})
    descriptor = assets.get("eolab:descriptor-source", {})
    target = item.get("properties") or {}
    if asset_key is not None:
        target = assets.get(asset_key, {})
    if RULES_KEY in target:
        try:
            rules = RULES.validate_python(target[RULES_KEY], strict=False)
            return rules or (CLOSED,)
        except ValidationError:
            return (CLOSED,)
    if (
        PUBLIC_ACCESS_KEY in target
        or target.get("eolab:access", {}).get("kind") == "guarded"
    ):
        return (CLOSED,)
    if asset_key is not None:
        if reserved_source(get_asset_source_href(target)):
            return (CLOSED,)
        return catalog_rules(item)
    if reserved_source(descriptor.get("href")) or reserved_source(
        descriptor.get("primary_href")
    ):
        return (CLOSED,)
    # Recognize private ordinary sources and legacy multipart records. A guarded
    # attachment on a freshly admitted public primary carries its own policy.
    if any(
        RULES_KEY not in asset and reserved_source(get_asset_source_href(asset))
        for key, asset in assets.items()
        if key != "eolab:descriptor-source"
    ):
        return (CLOSED,)
    return ()


async def require_catalog_use(
    item: dict[str, Any], action: Action | None = None, asset_key: str | None = None
) -> bool:
    """Authorize a source before reading, publishing or delivering cached data.

    Args:
        item: Catalog-owned item, with the collection and item identifiers.
        action: Explicit operation, or the operation supplied at the request boundary.
        asset_key: Selected attachment, when serving original bytes.

    Returns:
        True if a guarded source participated, so the response can be kept private.

    Raises:
        CatalogPermissionDenied: If access is denied. For analysis and downloads,
            tell the requester whether the use is disabled or needs an access key.
    """

    return await _require_use(
        (item["collection"], item["id"]),
        action,
        asset_key,
        catalog_rules(item, asset_key),
        primary=asset_key is not None and asset_key in primary_asset_keys(item),
    )


async def _require_use(
    identity: CatalogIdentity,
    action: Action | None,
    asset_key: str | None,
    rules: tuple[FolderRule, ...],
    *,
    primary: bool,
) -> bool:
    """Check admitted rules against the current caller and record the source use.

    Args:
        identity: Catalog collection and item.
        action: Requested operation or None to inherit the caller's scope.
        asset_key: File within the item, or None for the dataset itself.
        rules: Effective provider requirements for this dataset or file.
        primary: Whether a file is covered by the layer's view and analysis grants.

    Returns:
        Whether the response needs private cache handling.

    Raises:
        CatalogPermissionDenied: The current session or worker lacks access.
    """
    request = current_catalog_request.get()
    worker = current_worker_catalog.get()
    use = action or (worker[0] if worker else request.action if request else None)
    if worker:
        if use == "shared_maps":
            raise CatalogPermissionDenied(
                "This dataset was not admitted for the calculation."
            )
        required = CatalogUse(
            collection=identity[0], item=identity[1], action=use, asset=asset_key
        )
        admitted = required.with_worker_override(worker[1])
        if admitted not in worker[1]:
            raise CatalogPermissionDenied(
                "This dataset was not admitted for the calculation."
            )
        if any(
            getattr(rule, use) == "disabled"
            and not (admitted.admin_override and rule.admin_group)
            for rule in rules
        ):
            raise CatalogPermissionDenied(
                "The provider has disabled this use of the dataset."
            )
        return bool(rules)
    if (
        request
        and request.observed is not None
        and use in {"analyze", "view", "downloads"}
    ):
        request.observed.add(
            CatalogUse(
                collection=identity[0],
                item=identity[1],
                action=use,
                asset=asset_key,
            )
        )
    if not rules:
        return False
    if use is not None:
        # The published layer grants mapping and analysis of its primary files.
        # Each original download still needs a grant for that specific asset.
        grant_asset = None if primary and use in {"view", "analyze"} else asset_key
        if await _allows_catalog_action(identity, use, rules, grant_asset):
            return True
        if use == "analyze":
            if any(rule.analyze == "disabled" for rule in rules):
                raise CatalogPermissionDenied("Analysis is disabled for this dataset.")
            raise CatalogPermissionDenied("An access key is required for analysis.")
        if use == "downloads":
            if any(rule.downloads == "disabled" for rule in rules):
                raise CatalogPermissionDenied(
                    "Downloads are disabled for this dataset."
                )
            raise CatalogPermissionDenied("An access key is required for downloads.")
    raise CatalogPermissionDenied(
        "Your current access does not allow this use of the dataset."
    )


async def _allows_catalog_action(
    identity: CatalogIdentity,
    action: Action,
    rules: tuple[FolderRule, ...],
    asset_key: str | None,
) -> bool:
    """Check one browser permission without adding it to a calculation's required inputs.

    Args:
        identity: Collection and item that scope any session grant.
        action: Use being considered for this response.
        rules: Effective folder rules for the item or attachment.
        asset_key: Specific attachment for an asset-scoped permission.

    Returns:
        Whether public access or this session permits the action.
    """
    request = current_catalog_request.get()
    return permits(rules, action, frozenset()) or bool(
        request and await request.allows(identity, action, rules, asset_key)
    )


@dataclass(frozen=True)
class CatalogLayerRules:
    """Hold only a dataset's identity and rules for it and its primary files.

    Attributes:
        identity: Catalog collection and item identifier.
        sources: Dataset rules (key None) followed by each primary file's rules.
    """

    identity: CatalogIdentity
    sources: tuple[tuple[str | None, tuple[FolderRule, ...]], ...]

    @classmethod
    def from_item(cls, item: dict[str, Any]) -> "CatalogLayerRules":
        """Extract provider rules without retaining paths or source metadata.

        Args:
            item: Complete, authoritative Catalog item.

        Returns:
            The requirements shared across visitors until the Catalog changes.
        """
        return cls(
            (item["collection"], item["id"]),
            tuple(
                (key, catalog_rules(item, key))
                for key in (None, *primary_asset_keys(item))
            ),
        )

    async def require(self, action: Action) -> bool:
        """Authorize the dataset and every primary file for the current visitor.

        Args:
            action: Operation on the layer or its spatial predicate.

        Returns:
            Whether any guarded source requires private response handling.

        Raises:
            CatalogPermissionDenied: Any required source denies the operation.
        """
        private = False
        for asset, rules in self.sources:
            guarded = await _require_use(
                self.identity, action, asset, rules, primary=asset is not None
            )
            private = private or guarded
        return private

    async def can_download(self) -> bool:
        """Return whether this visitor may download the dataset and all primary files."""
        for asset, rules in self.sources:
            if not await _allows_catalog_action(
                self.identity, "downloads", rules, asset
            ):
                return False
        return True


async def can_download_catalog_source(item: dict[str, Any]) -> bool:
    """Decide whether this browser may receive original data from the layer's primary files.

    Args:
        item: Authoritative catalog item contributing the data being delivered.

    Returns:
        True when both the item and each file making up its primary dataset permit
        downloads. Checking an optional representation adds no required worker grant.
    """
    return await CatalogLayerRules.from_item(item).can_download()


async def catalog_action_choices(
    item: dict[str, Any], rules: tuple[FolderRule, ...], asset_key: str | None = None
) -> dict[str, bool]:
    """Report which operations the current browser may perform.

    Args:
        item: Catalog item whose identity scopes session grants.
        rules: Admitted provider requirements for the requested source.
        asset_key: Supporting file, or None for the primary dataset.

    Returns:
        A permission flag for each of the four catalog actions.
    """
    allowed: dict[str, bool] = {}
    identity = (item["collection"], item["id"])
    actions: tuple[Action, ...] = ("view", "analyze", "downloads", "shared_maps")
    for action in actions:
        allowed[action] = await _allows_catalog_action(
            identity, action, rules, asset_key
        )
    return allowed
