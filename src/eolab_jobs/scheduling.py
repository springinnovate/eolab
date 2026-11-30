"""Scheduling classes, trusted browser context and request admission errors."""

from collections.abc import Callable
from contextvars import ContextVar
from enum import IntEnum
import hmac


class Urgency(IntEnum):
    """Start-opportunity classes in descending order of urgency."""

    INTERACTIVE = 0
    NORMAL = 1
    BACKGROUND = 2


class RequestSchedulerUnavailable(Exception):
    """The shared queue could not authorize or confirm a request's native work."""


class RequestQueueTimeout(Exception):
    """A request's queue deadline elapsed before native execution could begin."""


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
