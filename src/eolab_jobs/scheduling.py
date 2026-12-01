"""Define interactive request slots, scheduling classes and trusted browser scheduling groups."""

from collections.abc import Callable
from contextlib import AbstractAsyncContextManager
from contextvars import ContextVar
from enum import IntEnum
import hmac
from typing import Protocol
from uuid import UUID

from pydantic import AwareDatetime, BaseModel


class UnconfirmedAdmission(BaseModel, frozen=True):
    """Identify a Jobs ticket to withdraw even if its admission is still in transit.

    Attributes:
        job_id: Original opaque identifier the supervisor will never offer for execution.
        operation: Installed operation named in that admission.
        expires_at: Original deadline after which the ticket cannot be claimed.
    """

    job_id: UUID
    operation: str
    expires_at: AwareDatetime


class Urgency(IntEnum):
    """Start-opportunity classes in descending order of urgency."""

    INTERACTIVE = 0
    NORMAL = 1
    BACKGROUND = 2


class RequestSchedulerUnavailable(Exception):
    """The shared queue could not authorize or confirm a request's native work."""


class RequestQueueTimeout(Exception):
    """A request's queue deadline elapsed before native execution could begin."""


class RequestQueueFull(Exception):
    """The request could not start immediately and its operation's waiting queue is full."""


class RequestSlots(Protocol):
    """Shared worker capacity for native work that runs in the application.

    Attributes:
        worker_count: Total execution slots shared across executors.
    """

    worker_count: int

    def acquire(
        self,
        operation: str,
        wait_seconds: float | None,
        *,
        max_waiting: int | None = None,
        urgency: Urgency = Urgency.INTERACTIVE,
        scheduling_group: str | None = None,
    ) -> AbstractAsyncContextManager[None]:
        """Claim one worker slot and hold it through native exit and cleanup.

        Args:
            operation: Trusted installed operation requesting a start.
            wait_seconds: Maximum queue wait, or None to wait until cancelled.
            max_waiting: Maximum queued app requests for this operation. Zero permits
                immediate starts only. None leaves the waiting limit to the caller.
            urgency: Start class chosen by the trusted application caller.
            scheduling_group: Explicit system group for background work. When omitted,
                use the browser group or the application's service identity.

        Returns:
            A context permitting one native operation while its claim is held.

        Raises:
            RequestQueueFull: If this request would exceed the waiting limit.
            RequestQueueTimeout: If the deadline expires before a start.
            RequestSchedulerUnavailable: If capacity or completion cannot be confirmed.
        """
        ...


# The HTTP composition root supplies this identity only during a browser request.
# Other callers retain the scheduling group of their authenticated service or owner.
request_scheduling_group: ContextVar[Callable[[], str] | None] = ContextVar(
    "request_scheduling_group", default=None
)


def sign_scheduling_context(
    secret: str, key: str, urgency: Urgency, group: str | None
) -> str:
    """Sign an adapter's class and optional browser group for one Jobs submission.

    Args:
        secret: Private scheduler credential shared by the app and supervisor.
        key: Caller idempotency key, also used on admission retries.
        urgency: Class chosen by the trusted feature adapter.
        group: Browser scheduling group, or None for the authenticated service.

    Returns:
        Private header value carrying the class, group and proof of origin.
    """
    context = f"{int(urgency)}.{group or ''}"
    signature = hmac.digest(secret.encode(), f"{key}\n{context}".encode(), "sha256")
    return f"{context}.{signature.hex()}"


def verify_scheduling_context(
    secret: str, key: str, signed: str
) -> tuple[Urgency, str | None]:
    """Read a scheduling header only after verifying its signature for this submission.

    Args:
        secret: Deployment's private scheduler credential.
        key: Idempotency identity from the authenticated submission.
        signed: Private header supplied to the Jobs service.

    Returns:
        Trusted urgency and optional browser group.

    Raises:
        ValueError: If the header cannot be authenticated or decoded.
    """
    context, _, signature = signed.rpartition(".")
    expected = hmac.digest(secret.encode(), f"{key}\n{context}".encode(), "sha256")
    if not secret or not hmac.compare_digest(
        expected.hex().encode(), signature.encode()
    ):
        raise ValueError("Invalid scheduling signature")
    urgency, group = context.split(".", 1)
    return Urgency(int(urgency)), group or None
