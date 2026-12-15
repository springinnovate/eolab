"""Identify the catalog permissions required to read a calculation or its saved result."""

from collections.abc import Awaitable, Callable, Iterable, Iterator
from contextlib import contextmanager
from typing import Any

from eolab_jobs_protocol.catalog import JobCatalogAccess, encode_catalog_request

from eolab_app.catalog.asset_access import primary_asset_keys
from eolab_app.catalog.data_permissions import (
    CatalogDataRequest,
    CatalogIdentity,
    CatalogPermissionDenied,
    CatalogSubject,
    CatalogUse,
    GrantLookup,
    catalog_rules,
    current_catalog_request,
    require_catalog_use,
)
from eolab_app.catalog.folder_access import Action, FolderRule

CatalogLookup = Callable[[str, str], Awaitable[dict[str, Any] | None]]


def sign_catalog_request(
    secret: str, method: str, path: str, body: bytes, *, handoff: bool = True
) -> dict[str, str]:
    """Attach the app's catalog session and verified upstream reads to an internal request.

    Args:
        secret: Private service credential shared only with the Jobs supervisor.
        method: HTTP method sent to Jobs.
        path: Fixed Jobs API path, including a job identifier for a result.
        body: Exact request bytes.
        handoff: True only for an app-owned adapter that has authorized any private source leases.

    Returns:
        Private signed header, omitted when the client has no application request or signing credential.
    """

    request = current_catalog_request.get()
    if not secret or not request:
        return {}
    access = JobCatalogAccess(
        subject=request.subject,
        inputs=tuple(request.observed or ()) if handoff else (),
        handoff=handoff,
    )
    return {
        "X-EOLab-Catalog": encode_catalog_request(secret, method, path, body, access)
    }


SubjectGrants = Callable[[CatalogSubject], GrantLookup]


def current_catalog_subject() -> CatalogSubject:
    """Return non-redeemable session references for the current data request or an anonymous subject."""
    request = current_catalog_request.get()
    return request.subject if request else CatalogSubject()


@contextmanager
def recorded_catalog_session(
    subject: CatalogSubject, grants: SubjectGrants | None
) -> Iterator[None]:
    """Check delegated reads as the originating session, including revocation since admission.

    Args:
        subject: Hashed references recorded when issuing the delegation.
        grants: Current entitlement checker. Without it only public uses can succeed.

    Yields:
        A context isolated from the internal transport's own credentials.
    """

    async def anonymous(
        identity: CatalogIdentity,
        action: Action,
        rules: tuple[FolderRule, ...],
        asset: str | None,
    ) -> bool:
        """Decline a guarded use when the service has no session authority."""
        return False

    context = CatalogDataRequest(
        None, grants(subject) if grants else anonymous, subject
    )
    token = current_catalog_request.set(context)
    try:
        yield
    finally:
        current_catalog_request.reset(token)


class CatalogInputUnavailable(CatalogPermissionDenied):
    """The catalog no longer has an item or asset needed by a calculation."""


async def check_catalog_inputs(
    inputs: Iterable[CatalogUse], lookup: CatalogLookup
) -> tuple[CatalogUse, ...]:
    """Check the current requesting session against the catalog record for each job input.

    Args:
        inputs: Item identities and required uses recorded by the admitting operation.
        lookup: Authoritative internal catalog lookup by collection and item ID.

    Returns:
        Exact item and primary file permissions for the worker. Any override
        comes from this check, even when reauthorizing a previously admitted job.

    Raises:
        CatalogInputUnavailable: A required dataset or file was withdrawn.
        CatalogPermissionDenied: Access was denied for the named dataset.
    """

    items: dict[CatalogIdentity, dict[str, Any]] = {}
    checked: dict[CatalogUse, CatalogUse] = {}
    for use in inputs:
        identity = (use.collection, use.item)
        if identity not in items:
            item = await lookup(*identity)
            if item is None:
                raise CatalogInputUnavailable(
                    "A dataset used by this calculation is unavailable."
                )
            items[identity] = item
        if use.asset and use.asset not in items[identity].get("assets", {}):
            raise CatalogInputUnavailable(
                "An input file used by this calculation is unavailable."
            )
        keys = (
            (use.asset,) if use.asset else (None, *primary_asset_keys(items[identity]))
        )
        for key in keys:
            required = use.model_copy(update={"asset": key, "admin_override": None})
            if required not in checked:
                try:
                    guarded = await require_catalog_use(
                        items[identity], required.action, key
                    )
                except CatalogPermissionDenied as error:
                    properties = items[identity].get("properties") or {}
                    title = properties.get("title") or use.item
                    raise CatalogPermissionDenied(f"{title} · {error}") from error
                override = guarded and any(
                    getattr(rule, required.action) == "disabled"
                    for rule in catalog_rules(items[identity], key)
                )
                checked[required] = (
                    required.model_copy(update={"admin_override": True})
                    if override
                    else required
                )
    return tuple(checked.values())
