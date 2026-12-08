"""Persist and verify the layer permissions and password for one published workshop revision."""

from dataclasses import dataclass
from hashlib import pbkdf2_hmac
import secrets
from typing import Literal

from pydantic import TypeAdapter
from typing_extensions import TypedDict

ParticipantUse = Literal["view", "analyze", "downloads"]


class WorkshopLayerGrant(TypedDict):
    """A publisher's allowed uses of one catalog layer and its source attachments."""

    collection: str
    item: str
    actions: list[ParticipantUse]
    groups: list[str]
    assets: list[str]


STORED_WORKSHOP_GRANT = TypeAdapter(WorkshopLayerGrant)


@dataclass(frozen=True)
class WorkshopPublication:
    """Private per-dataset decisions stored atomically with one reviewed map revision."""

    grants: list[WorkshopLayerGrant]
    verifier: str | None


def password_verifier(password: str, salt: str | None = None) -> str:
    """Derive the salted password verifier stored with a workshop map.

    Args:
        password: Password submitted by a publisher or participant.
        salt: Stored hexadecimal salt when verifying an existing password.
            Omit it to generate a fresh salt at publication or rotation.

    Returns:
        The hexadecimal salt and PBKDF2-HMAC-SHA256 digest separated by a dot.
    """
    salt = salt or secrets.token_hex(16)
    digest = pbkdf2_hmac(
        "sha256", password.encode(), bytes.fromhex(salt), 600_000
    ).hex()
    return salt + "." + digest
