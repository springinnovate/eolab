"""Identify browser catalog and shared-map sessions at the HTTP boundary."""

from hashlib import sha256
import re
from urllib.parse import urlsplit

from fastapi import Request

from eolab_app.catalog_keys import SESSION_COOKIE, TOKEN, key_digest
from eolab_jobs_protocol.catalog import CatalogSubject


def map_session_cookie_name(slug: str) -> str:
    """Return the session-cookie name for the given shared map.

    Args:
        slug: Published map's fixed URL name.

    Returns:
        Host-only cookie name for this map's viewer session.
    """
    return "__Host-eolab-workshop-" + sha256(slug.encode()).hexdigest()[:20]


def catalog_subject(request: Request) -> CatalogSubject:
    """Identify the request's revocable catalog and map sessions for a later data read.

    Args:
        request: Incoming request containing the optional catalog cookie and shared map context.

    Returns:
        Database lookup digests. These values cannot be redeemed as browser credentials.
    """
    session = request.cookies.get(SESSION_COOKIE)
    subject = CatalogSubject(
        catalog=(
            key_digest(session).hex() if session and TOKEN.fullmatch(session) else None
        )
    )
    slug = request.headers.get("x-eolab-workshop") or request.query_params.get(
        "workshop"
    )
    if not slug:
        ref = urlsplit(request.headers.get("referer", ""))
        match = re.fullmatch(r"/maps/([a-z0-9]+(?:-[a-z0-9]+)*)/?", ref.path)
        if ref.netloc != request.url.netloc or not match:
            return subject
        slug = match[1]
    if len(slug) > 80 or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug):
        return subject
    token = request.cookies.get(map_session_cookie_name(slug))
    if not token:
        return subject
    return subject.model_copy(
        update={"map_slug": slug, "map_session": sha256(token.encode()).hexdigest()}
    )
