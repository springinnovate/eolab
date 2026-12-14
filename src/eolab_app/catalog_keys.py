"""Issue catalog group credentials and exchange them for revocable browser access."""

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from hashlib import sha256
import re
import secrets
from typing import Any
from uuid import UUID, uuid4

import psycopg
from psycopg.rows import dict_row
from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    model_validator,
)

from eolab_app.catalog.folder_access import GroupName

BEGIN = "-----BEGIN EOLAB CATALOG KEY-----"
END = "-----END EOLAB CATALOG KEY-----"
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
SESSION_COOKIE = "__Host-eolab-catalog"
REMEMBER_BROWSER_DAYS = 365


class KeyRequest(BaseModel):
    """Issue a recipient folder access, Ask EOLab access, or both until expiry."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    group_name: GroupName | None = None
    ask_enabled: StrictBool = False
    recipient: str = Field(min_length=1, max_length=180)
    expires_at: AwareDatetime | None = None

    @model_validator(mode="after")
    def require_grant(self) -> "KeyRequest":
        """Return the request with at least one grant, raising ValueError for an empty key."""
        if self.group_name is None and not self.ask_enabled:
            raise ValueError("Choose a folder group or enable Ask EOLab.")
        return self


class KeyRecord(BaseModel):
    """Public-to-administrators inventory for one key, omitting its credential."""

    id: UUID
    group_name: str | None
    ask_enabled: bool
    recipient: str
    issued_at: datetime
    expires_at: datetime | None
    revoked_at: datetime | None
    active: bool


class IssuedKey(BaseModel):
    """Return the copyable key block exactly once, together with its inventory row."""

    key: KeyRecord
    block: str


class BrowserKeyAccess(BaseModel):
    """List this browser's active folder grants and its independent Ask permission."""

    groups: list[str]
    ask_enabled: bool


class CatalogKeyError(Exception):
    """Carry a safe user-facing failure and HTTP status across the storage boundary."""

    def __init__(self, status: int, message: str) -> None:
        """Record the HTTP status and credential-free error message."""
        super().__init__(message)
        self.status = status


def key_digest(token: str) -> bytes:
    """Return the database lookup digest of a random key or browser cookie."""
    return sha256(token.encode("ascii")).digest()


def read_key_block(block: str) -> str:
    """Read the credential between the exact markers of a pasted catalog key.

    Args:
        block: Text from the administrator, including optional descriptive header lines.

    Returns:
        URL-safe random token.

    Raises:
        CatalogKeyError: If the block is incomplete or malformed.
    """
    lines = block.strip().splitlines()
    if (
        len(lines) < 3
        or lines[-3] != BEGIN
        or lines[-1] != END
        or not TOKEN.fullmatch(lines[-2])
        or BEGIN in lines[:-3]
        or END in lines[:-3]
    ):
        raise CatalogKeyError(403, "Paste the complete EOLab catalog key.")
    return lines[-2]


KEY_COLUMNS = """id, group_name, ask_enabled, recipient, issued_at, expires_at, revoked_at,
    (revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS active"""

_LIVE_GRANTS = """
    FROM eolab_access.catalog_sessions s
    JOIN eolab_access.catalog_keys k ON k.id=s.key_id
    WHERE s.session_digest=%s AND s.expires_at>now() AND k.revoked_at IS NULL
    AND (k.expires_at IS NULL OR k.expires_at>now())"""


class CatalogKeyStore:
    """Keep catalog keys and per-browser grants in the instance PostgreSQL database."""

    def __init__(self, conninfo: str = "") -> None:
        """Use the instance PostgreSQL settings or an explicit test connection string."""
        self.conninfo = conninfo

    @contextmanager
    def transaction(self) -> Iterator[psycopg.Cursor[dict[str, Any]]]:
        """Yield a transactional cursor, rolling back failures and hiding connection details."""
        try:
            with psycopg.connect(
                self.conninfo, row_factory=dict_row, connect_timeout=3
            ) as db:
                with db.cursor() as cursor:
                    yield cursor
        except psycopg.Error as error:
            raise CatalogKeyError(
                503, "Catalog access is temporarily unavailable."
            ) from error

    def list_keys(self) -> list[KeyRecord]:
        """Return inventory, newest first, without exposing credential digests or secrets."""
        with self.transaction() as cur:
            cur.execute(
                "SELECT "
                + KEY_COLUMNS
                + " FROM eolab_access.catalog_keys ORDER BY issued_at DESC, id"
            )
            return [KeyRecord.model_validate(row) for row in cur]

    def list_groups(self) -> list[str]:
        """Return the distinct folder groups admitted on catalog items and supporting assets."""
        with self.transaction() as cur:
            cur.execute("""
                SELECT DISTINCT group_name FROM pgstac.items AS i
                CROSS JOIN LATERAL (
                    SELECT i.content->'properties' AS metadata
                    UNION ALL SELECT value FROM jsonb_each(i.content->'assets')
                ) AS sources
                CROSS JOIN LATERAL jsonb_array_elements(sources.metadata->'eolab:access-rules') AS rule
                CROSS JOIN LATERAL jsonb_array_elements_text(rule->'groups') AS names(group_name)
                ORDER BY group_name
            """)
            return [row["group_name"] for row in cur]

    def issue(self, request: KeyRequest) -> IssuedKey:
        """Issue a new group credential, rejecting an expiry in the past."""
        with self.transaction() as cur:
            return self._issue(cur, request)

    def _issue(
        self, cur: psycopg.Cursor[dict[str, Any]], request: KeyRequest
    ) -> IssuedKey:
        """Insert a random key in the current transaction and format its single delivery."""
        token = secrets.token_urlsafe(32)
        cur.execute(
            """INSERT INTO eolab_access.catalog_keys (id, group_name, ask_enabled, recipient, digest, expires_at)
            SELECT %s, %s, %s, %s, %s, %s WHERE %s::timestamptz IS NULL OR %s > now()
            RETURNING """
            + KEY_COLUMNS,
            (
                uuid4(),
                request.group_name,
                request.ask_enabled,
                request.recipient,
                key_digest(token),
                request.expires_at,
                request.expires_at,
                request.expires_at,
            ),
        )
        row = cur.fetchone()
        if row is None:
            raise CatalogKeyError(422, "Choose an expiration in the future.")
        grants = [
            grant
            for grant in (
                request.group_name,
                "Ask EOLab" if request.ask_enabled else None,
            )
            if grant
        ]
        block = (
            f"EOLab access key\nAccess: {', '.join(grants)}\n{BEGIN}\n{token}\n{END}"
        )
        return IssuedKey(key=KeyRecord.model_validate(row), block=block)

    def revoke(self, key_id: UUID) -> None:
        """Revoke a credential and all grants redeemed from it, including active browsers."""
        with self.transaction() as cur:
            cur.execute(
                "UPDATE eolab_access.catalog_keys SET revoked_at=COALESCE(revoked_at,now()) WHERE id=%s",
                (key_id,),
            )
            if not cur.rowcount:
                raise CatalogKeyError(404, "Catalog key not found.")

    def replace(self, key_id: UUID) -> IssuedKey:
        """Atomically revoke an active key and issue its recipient a replacement."""
        with self.transaction() as cur:
            cur.execute(
                """UPDATE eolab_access.catalog_keys SET revoked_at=now()
                WHERE id=%s AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
                RETURNING group_name, ask_enabled, recipient, expires_at""",
                (key_id,),
            )
            row = cur.fetchone()
            if row is None:
                raise CatalogKeyError(
                    409, "Only an active catalog key can be replaced."
                )
            return self._issue(cur, KeyRequest.model_validate(row))

    def active_groups(self, session: str | None) -> frozenset[str]:
        """Read unexpired groups of a browser cookie, honoring key revocation on every call."""
        return frozenset(self.browser_access(session).groups)

    def browser_access(self, session: str | None) -> BrowserKeyAccess:
        """Return current folder and Ask permissions for the supplied browser cookie."""
        if not session or not TOKEN.fullmatch(session):
            return BrowserKeyAccess(groups=[], ask_enabled=False)
        return self._session_access(key_digest(session))

    def groups_for_session_digest(self, digest: bytes) -> frozenset[str]:
        """Return the groups that the recorded session can currently use.

        Args:
            digest: SHA-256 database identity of a previously presented browser cookie.

        Returns:
            Active groups after applying current session expiry and key revocation.
        """
        return frozenset(self._session_access(digest).groups)

    def _session_access(self, digest: bytes) -> BrowserKeyAccess:
        """Read live key grants for the browser identified by its stored cookie digest."""
        with self.transaction() as cur:
            cur.execute(
                "SELECT DISTINCT k.group_name, k.ask_enabled " + _LIVE_GRANTS,
                (digest,),
            )
            grants = cur.fetchall()
        return BrowserKeyAccess(
            groups=sorted(
                {row["group_name"] for row in grants if row["group_name"] is not None}
            ),
            ask_enabled=any(row["ask_enabled"] for row in grants),
        )

    @contextmanager
    def ask_key_transaction(
        self, session: str | None
    ) -> Iterator[tuple[UUID, psycopg.Cursor[dict[str, Any]]] | None]:
        """Lock the oldest live Ask key and its browser grant until accounting finishes.

        Args:
            session: Browser's private catalog cookie.

        Yields:
            The issued key ID and accounting cursor, or None without access.
            Issuance ties break by ID. Reservations for this key serialize
            across browsers. Raising inside the transaction rolls back all charges.

        Raises:
            CatalogKeyError: The access database is unavailable.
        """
        if not session or not TOKEN.fullmatch(session):
            yield None
            return
        with self.transaction() as cur:
            # A lock wait can outlast either expiry. Check the database clock
            # once the rows are locked, since now() stays at transaction start.
            cur.execute(
                f"""WITH locked AS (
                        SELECT k.id, LEAST(s.expires_at, k.expires_at) AS expires_at
                        {_LIVE_GRANTS} AND k.ask_enabled
                        ORDER BY k.issued_at, k.id
                        FOR NO KEY UPDATE OF k FOR SHARE OF s
                    )
                    SELECT id FROM locked WHERE expires_at > clock_timestamp() LIMIT 1""",
                (key_digest(session),),
            )
            row = cur.fetchone()
            yield (row["id"], cur) if row else None

    def redeem(self, block: str, session: str | None) -> tuple[str, str | None]:
        """Remember a live key for this browser.

        Args:
            block: Complete key block pasted by the visitor.
            session: Existing catalog cookie, if present.

        Returns:
            The browser cookie and optional folder group granted by this key.

        Raises:
            CatalogKeyError: If the key is invalid, expired, revoked, or unavailable.
        """
        token = read_key_block(block)
        with self.transaction() as cur:
            cur.execute(
                """SELECT id, group_name FROM eolab_access.catalog_keys WHERE digest=%s
                AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now()) FOR SHARE""",
                (key_digest(token),),
            )
            key = cur.fetchone()
            if key is None:
                raise CatalogKeyError(
                    403, "This catalog key is invalid, expired or revoked."
                )
            cur.execute(
                "DELETE FROM eolab_access.catalog_sessions WHERE expires_at<=now()"
            )
            prior = False
            if session and TOKEN.fullmatch(session):
                cur.execute(
                    "SELECT 1 FROM eolab_access.catalog_sessions WHERE session_digest=%s LIMIT 1",
                    (key_digest(session),),
                )
                prior = cur.fetchone() is not None
            if not prior:
                session = secrets.token_urlsafe(32)
            cur.execute(
                """INSERT INTO eolab_access.catalog_sessions (session_digest,key_id,expires_at)
                VALUES (%s,%s,now()+make_interval(days => %s)) ON CONFLICT (session_digest,key_id)
                DO UPDATE SET expires_at=EXCLUDED.expires_at""",
                (key_digest(session), key["id"], REMEMBER_BROWSER_DAYS),
            )
            return session, key["group_name"]

    def remember_browser(self, session: str) -> bool:
        """Extend live grants when this browser returns to EOLab.

        Args:
            session: Catalog cookie from the returning browser.

        Returns:
            Whether the browser has any live grants to remember for another year.

        Raises:
            CatalogKeyError: If the database is unavailable.
        """
        if not TOKEN.fullmatch(session):
            return False
        with self.transaction() as cur:
            cur.execute(
                """UPDATE eolab_access.catalog_sessions s
                SET expires_at=now()+make_interval(days => %s)
                FROM eolab_access.catalog_keys k
                WHERE s.session_digest=%s AND s.key_id=k.id AND s.expires_at>now()
                AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at>now())""",
                (REMEMBER_BROWSER_DAYS, key_digest(session)),
            )
            return cur.rowcount > 0

    def clear_session(self, session: str | None) -> None:
        """Forget all redeemed groups for one browser without revoking its issued keys."""
        if session and TOKEN.fullmatch(session):
            with self.transaction() as cur:
                cur.execute(
                    "DELETE FROM eolab_access.catalog_sessions WHERE session_digest=%s",
                    (key_digest(session),),
                )
