"""Exchange admitted catalog identities and revocable session references between Jobs and its caller."""

from base64 import urlsafe_b64decode, urlsafe_b64encode
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from hashlib import sha256
import hmac
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter


class CatalogUse(BaseModel):
    """One operation on a catalog item or a particular asset contributing to a job.

    The Catalog authority sets admin_override only when it approved a disabled
    action for this exact source. It grants no rights to other worker reads and
    is recomputed from current permissions on every new authorization.
    """

    model_config = ConfigDict(frozen=True, extra="forbid")
    collection: str
    item: str
    action: Literal["view", "analyze", "downloads"]
    asset: str | None = None
    admin_override: Literal[True] | None = None

    def with_worker_override(self, admitted: frozenset["CatalogUse"]) -> "CatalogUse":
        """Carry an administrator override only for the exact admitted operation.

        Args:
            admitted: Source operations verified for the current worker.

        Returns:
            This required read with the matching override, if present. The worker
            must still check that the returned read belongs to its admitted set.
        """
        override = self.model_copy(update={"admin_override": True})
        return override if override in admitted else self


class CatalogSubject(BaseModel):
    """Non-redeemable session digests used to recheck a transfer or delegated job."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    catalog: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    map_slug: str | None = Field(
        default=None, max_length=80, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$"
    )
    map_session: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")


CATALOG_USES = TypeAdapter(tuple[CatalogUse, ...])


class JobCatalogAccess(BaseModel):
    """Exact dataset operations and revocable session references for an internal Jobs request."""

    model_config = ConfigDict(frozen=True, extra="forbid")
    subject: CatalogSubject = CatalogSubject()
    inputs: tuple[CatalogUse, ...] = ()
    handoff: bool = False


def _catalog_signature(
    secret: str, method: str, path: str, body: bytes, encoded: str
) -> str:
    """Authenticate the catalog context for exactly these HTTP request bytes and resource."""
    message = "\n".join(("catalog-v1", method, path, sha256(body).hexdigest(), encoded))
    return hmac.digest(secret.encode(), message.encode(), "sha256").hex()


def encode_catalog_request(
    secret: str, method: str, path: str, body: bytes, access: JobCatalogAccess
) -> str:
    """Sign a Jobs request carrying catalog access from the trusted application.

    Args:
        secret: Deployment's private service credential.
        method: HTTP method sent to Jobs.
        path: Exact API path, including a run identifier for a result.
        body: Serialized request bytes.
        access: Original datasets and references to revocable sessions.

    Returns:
        Header value authenticating this request and its catalog context together.
    """

    encoded = urlsafe_b64encode(
        access.model_dump_json(exclude_defaults=True).encode()
    ).decode()
    return encoded + "." + _catalog_signature(secret, method, path, body, encoded)


def read_catalog_request(
    secret: str, method: str, path: str, body: bytes, header: str | None
) -> JobCatalogAccess:
    """Read session references supplied by the trusted app, defaulting direct Jobs callers to public access.

    Args:
        secret: Private service credential shared with the application.
        method: Request method.
        path: Verified Jobs API resource.
        body: Raw request bytes.
        header: Optional signed catalog context.

    Returns:
        Authenticated session references and upstream catalog uses.

    Raises:
        ValueError: A supplied header cannot be verified or decoded.
    """
    if header is None:
        return JobCatalogAccess()
    encoded, _, signature = header.rpartition(".")
    if not secret or not hmac.compare_digest(
        signature.encode(),
        _catalog_signature(secret, method, path, body, encoded).encode(),
    ):
        raise ValueError("Invalid catalog delegation")
    return JobCatalogAccess.model_validate_json(urlsafe_b64decode(encoded))


WorkerAction = Literal["analyze", "view", "downloads"]
current_worker_catalog: ContextVar[
    tuple[WorkerAction, frozenset[CatalogUse]] | None
] = ContextVar("worker_catalog", default=None)


@contextmanager
def worker_catalog_access(
    inputs: tuple[CatalogUse, ...], action: WorkerAction = "analyze"
) -> Iterator[None]:
    """Limit native source access to the datasets and use admitted for this job.

    Args:
        inputs: Server-verified catalog item and asset operations.
        action: Operation performed by the native reader.

    Yields:
        A task-local scope inherited only by this calculation.
    """
    token = current_worker_catalog.set((action, frozenset(inputs)))
    try:
        yield
    finally:
        current_worker_catalog.reset(token)
