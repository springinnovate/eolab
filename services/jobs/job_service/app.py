"""Authenticate callers and expose the in-memory Job service over HTTP."""

import hashlib
import hmac
from contextlib import asynccontextmanager
from collections.abc import AsyncIterator
from typing import Annotated
from uuid import UUID

import httpx2
from fastapi import Depends, FastAPI, Header, Query, Request, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from job_service.configuration import Settings, load_settings
from eolab_jobs_protocol.catalog import (
    CATALOG_USES,
    CatalogUse,
    JobCatalogAccess,
    read_catalog_request,
)
from job_service.manager import JobError, JobManager
from job_service.scheduler import SchedulerClient
from job_service.operations_registry import OPERATIONS
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException
from starlette.middleware.base import RequestResponseEndpoint
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from job_service.models import (
    API_VERSION,
    ErrorResponse,
    Health,
    JobPage,
    JobResult,
    JobSnapshot,
    JobStatus,
    Operations,
    SubmitJob,
    UpdateJob,
)

PREFIX = "/api/jobs"
MAX_REQUEST_BYTES = 65536


def error_response(status: int, code: str, message: str) -> JSONResponse:
    """Build an HTTP error response without including submitted inputs.

    Args:
        status: HTTP status code.
        code: Stable machine-readable error code.
        message: Safe explanation for the caller.

    Returns:
        A JSON error response with caching disabled.
    """
    return JSONResponse(
        {"error": {"code": code, "message": message}},
        status_code=status,
        headers={"Cache-Control": "no-store"},
    )


class RequestSizeLimit:
    """Bound incoming bodies before JSON decoding, including chunked requests."""

    def __init__(self, app: ASGIApp) -> None:
        """Wrap the application.

        Args:
            app: Downstream ASGI application.
        """
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """Admit a bounded HTTP body or return 413 without invoking handlers.

        Args:
            scope: ASGI connection metadata.
            receive: Incoming message receiver.
            send: Outgoing response sender.
        """
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        body = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            chunk = message.get("body", b"")
            if len(body) + len(chunk) > MAX_REQUEST_BYTES:
                await error_response(
                    413, "request_too_large", "Request exceeds 65536 bytes."
                )(scope, receive, send)
                return
            body.extend(chunk)
            if not message.get("more_body", False):
                break
        delivered = False

        async def replay() -> Message:
            """Deliver the admitted body once, then preserve disconnect events.

            Returns:
                The buffered request or a subsequent ASGI message.
            """
            nonlocal delivered
            if not delivered:
                delivered = True
                return {"type": "http.request", "body": bytes(body), "more_body": False}
            return await receive()

        await self.app(scope, replay, send)


def create_app(
    settings: Settings | None = None,
    *,
    scheduler_transport: httpx2.AsyncBaseTransport | None = None,
) -> FastAPI:
    """Create the HTTP application and manage job execution during its lifetime.

    Args:
        settings: Optional already-validated configuration for an embedded host
            or isolated test. When supplied, environment loading is skipped.
            Uvicorn's no-argument factory path loads the environment once.
        scheduler_transport: Optional transport for the private scheduler in embedded hosts.

    Returns:
        HTTP app with bounded ephemeral job execution and public discovery/docs.

    Raises:
        ValueError: For invalid deployment configuration.
    """
    configuration = settings if settings is not None else load_settings()
    scheduler_http = httpx2.AsyncClient(
        base_url="http://app:8000/_internal/jobs/executor/",
        headers={"Authorization": f"Bearer {configuration.scheduler_token}"},
        timeout=4,
        transport=scheduler_transport,
        trust_env=False,
    )
    async def check_catalog(access: JobCatalogAccess) -> tuple[CatalogUse, ...]:
        """Require the app to authorize the job's original datasets against current policy.

        Args:
            access: Exact original sources and the current caller's session references.

        Returns:
            The source operations authorized for this worker by the Catalog.

        Raises:
            JobError: Source access is denied or the catalog authority is unavailable.
        """
        try:
            response = await scheduler_http.post(
                "http://app:8000/_internal/jobs/catalog-access",
                json=access.model_dump(exclude_defaults=True),
            )
            if response.status_code == 403:
                raise JobError(
                    "forbidden",
                    "Your current access does not allow this use of the dataset.",
                )
            response.raise_for_status()
            return CATALOG_USES.validate_json(response.content)
        except (httpx2.HTTPError, ValueError) as error:
            raise JobError(
                "capacity", "Dataset permissions are unavailable."
            ) from error

    async def catalog_context(request: Request) -> JobCatalogAccess:
        """Read only session references authenticated for this exact Jobs request."""
        try:
            return read_catalog_request(
                configuration.scheduler_token,
                request.method,
                request.url.path,
                await request.body(),
                request.headers.get("X-EOLab-Catalog"),
            )
        except ValueError as error:
            raise HTTPException(403, "Invalid catalog delegation") from error

    manager = JobManager(
        configuration,
        SchedulerClient(scheduler_http) if configuration.scheduler_token else None,
        check_catalog,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        """Own admission and subprocess cleanup for this application instance.

        Args:
            app: Hosting ASGI application.

        Yields:
            Control while the manager is running.
        """
        async with scheduler_http:
            await manager.start()
            try:
                yield
            finally:
                await manager.close()

    app = FastAPI(
        title="Job service",
        version=API_VERSION,
        lifespan=lifespan,
        description="One execution lane with a bounded priority queue shares capacity with Processing. "
        "Jobs and results are in memory and lost on restart. Use Authorize with a configured caller bearer token. "
        "diagnostic.v1 supports normal, delay and exception modes. SSE and artifacts remain unavailable.",
        docs_url=f"{PREFIX}/docs",
        openapi_url=f"{PREFIX}/openapi.json",
        redoc_url=None,
        swagger_ui_oauth2_redirect_url=None,
    )
    app.add_middleware(RequestSizeLimit)
    bearer = HTTPBearer(auto_error=False)

    async def authenticate(
        credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    ) -> str:
        """Resolve a deployment-configured owner, never a submitted identity.

        Args:
            credentials: Parsed bearer header.

        Returns:
            Trusted stable caller name.

        Raises:
            HTTPException: If credentials are absent, invalid or unconfigured.
        """
        if not configuration.callers:
            raise HTTPException(503, "Job callers are not configured")
        if credentials is not None and len(credentials.credentials) <= 256:
            digest = hashlib.sha256(credentials.credentials.encode()).hexdigest()
            for owner, expected in configuration.callers.items():
                if hmac.compare_digest(digest, expected):
                    return owner
        raise HTTPException(
            401,
            "Valid Job service bearer credentials required",
            headers={"WWW-Authenticate": "Bearer"},
        )

    Owner = Annotated[str, Depends(authenticate)]

    @app.exception_handler(JobError)
    async def job_error(request: Request, exc: JobError) -> JSONResponse:
        """Translate domain errors without exposing internal records.

        Args:
            request: Incoming request.
            exc: Safe lifecycle error.

        Returns:
            Structured HTTP failure, including retry advice for full capacity.
        """
        status = {
            "not_found": 404,
            "forbidden": 403,
            "conflict": 409,
            "capacity": 503,
            "invalid_request": 422,
            "request_too_large": 413,
        }[exc.code]
        response = error_response(status, exc.code, str(exc))
        if status == 503:
            response.headers["Retry-After"] = "1"
        return response

    @app.exception_handler(HTTPException)
    async def http_error(request: Request, exc: HTTPException) -> JSONResponse:
        """Normalize routing, authorization and unsupported-hook errors.

        Args:
            request: Incoming request.
            exc: HTTP boundary failure.

        Returns:
            Safe error envelope with protocol headers preserved.
        """
        codes = {
            501: "not_implemented",
            404: "not_found",
            405: "method_not_allowed",
            401: "unauthorized",
            503: "unavailable",
        }
        response = error_response(
            exc.status_code,
            codes.get(exc.status_code, "request_failed"),
            str(exc.detail),
        )
        response.headers.update(exc.headers or {})
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid_request(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        """Report invalid fields without reflecting submitted values.

        Args:
            request: Incoming request.
            exc: Request validation error.

        Returns:
            422 error identifying at most eight fields.
        """
        fields = ", ".join(
            ".".join(map(str, error["loc"])) for error in exc.errors()[:8]
        )
        return error_response(
            422, "invalid_request", f"Invalid request fields: {fields}"
        )

    @app.middleware("http")
    async def no_cache(
        request: Request, call_next: RequestResponseEndpoint
    ) -> Response:
        """Prevent caching owner-scoped state and responses.

        Args:
            request: Incoming request.
            call_next: Starlette's downstream HTTP dispatcher.

        Returns:
            Response with no-store caching policy.
        """
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.get(f"{PREFIX}/health", response_model=Health)
    async def health() -> Health:
        """Report HTTP readiness and whether this supervisor is configured to admit work.

        Returns:
            HTTP readiness remains available without caller or scheduler credentials.
            Admission requires both credentials and a running supervisor.
        """
        return Health(
            acceptsJobs=bool(configuration.callers and configuration.scheduler_token)
            and manager.accepting
        )

    @app.get(f"{PREFIX}/operations", response_model=Operations)
    async def operations() -> Operations:
        """Discover code-installed operation schemas.

        Returns:
            Registered operation descriptions.
        """
        return Operations(
            operations=[operation.describe() for operation in OPERATIONS.values()]
        )

    errors = {code: {"model": ErrorResponse} for code in (401, 404, 409, 413, 422, 503)}

    @app.post(PREFIX, response_model=JobSnapshot, status_code=202, responses=errors)
    async def submit(
        payload: SubmitJob,
        request: Request,
        owner: Owner,
        response: Response,
        idempotency_key: Annotated[
            str,
            Header(
                alias="Idempotency-Key",
                min_length=1,
                max_length=128,
                pattern=r"^[A-Za-z0-9._:-]+$",
            ),
        ],
    ) -> JobSnapshot:
        """Admit a job; repeated keys return the original retained job.

        Args:
            payload: Immutable invocation and timeout/priority settings.
            request: Carries optional scheduling metadata from the trusted feature adapter.
            owner: Authenticated caller.
            response: Response used to publish the status Location.
            idempotency_key: Caller-scoped retry identity.

        Returns:
            Current admitted job snapshot, possibly terminal on a retry.

        Raises:
            JobError: For invalid admission data, conflict or exhausted capacity.
            HTTPException: If a caller supplies untrusted scheduling metadata.
        """
        urgency, group = 1, None
        if (signed := request.headers.get("X-EOLab-Scheduling")) is not None:
            from eolab_jobs.scheduling import verify_scheduling_context

            try:
                urgency, group = verify_scheduling_context(
                    configuration.scheduler_token, idempotency_key, signed
                )
            except ValueError:
                raise HTTPException(403, "Invalid scheduling credentials") from None
        snapshot = await manager.submit(
            owner,
            idempotency_key,
            payload,
            scheduling_group=group,
            urgency=urgency,
            catalog_access=await catalog_context(request),
        )
        response.headers["Location"] = f"{PREFIX}/{snapshot.jobId}"
        return snapshot

    @app.get(PREFIX, response_model=JobPage, responses=errors)
    async def list_jobs(
        owner: Owner,
        status: JobStatus | None = None,
        limit: Annotated[int, Query(ge=1, le=100)] = 20,
        cursor: Annotated[str | None, Query(min_length=1, max_length=512)] = None,
    ) -> JobPage:
        """List only the authenticated caller's retained jobs.

        Args:
            owner: Authenticated caller.
            status: Optional current-state filter.
            limit: Maximum page length.
            cursor: Retained last-seen job identity from the preceding page.

        Returns:
            Bounded admission-order page.

        Raises:
            JobError: For an invalid or expired cursor.
        """
        return manager.list(owner, status, limit, cursor)

    @app.get(f"{PREFIX}/{{job_id}}", response_model=JobSnapshot, responses=errors)
    async def get_job(job_id: UUID, owner: Owner) -> JobSnapshot:
        """Read authoritative owned status.

        Args:
            job_id: Job identity.
            owner: Authenticated caller.

        Returns:
            Current snapshot.

        Raises:
            JobError: If the owned job is unavailable.
        """
        return manager.get(owner, job_id)

    @app.patch(f"{PREFIX}/{{job_id}}", response_model=JobSnapshot, responses=errors)
    async def update_job(job_id: UUID, payload: UpdateJob, owner: Owner) -> JobSnapshot:
        """Change queued priority without preempting running work.

        Args:
            job_id: Job identity.
            payload: New priority.
            owner: Authenticated caller.

        Returns:
            Updated snapshot.

        Raises:
            JobError: If unavailable or no longer queued.
        """
        return await manager.update(owner, job_id, payload.priority)

    @app.post(
        f"{PREFIX}/{{job_id}}/cancel", response_model=JobSnapshot, responses=errors
    )
    async def cancel_job(job_id: UUID, owner: Owner) -> JobSnapshot:
        """Cancel queued work or request hard stopping of the running child.

        Args:
            job_id: Job identity.
            owner: Authenticated caller.

        Returns:
            Current state; cancelling becomes cancelled after child cleanup.

        Raises:
            JobError: If the owned job is unavailable.
        """
        return manager.cancel(owner, job_id)

    @app.get(f"{PREFIX}/{{job_id}}/result", response_model=JobResult, responses=errors)
    async def result(job_id: UUID, owner: Owner, request: Request) -> JobResult:
        """Retrieve owned successful output.

        Args:
            job_id: Job identity.
            owner: Authenticated caller.

        Returns:
            Retained inline JSON result.

        Raises:
            JobError: If unavailable or not succeeded.
        """
        return await manager.result(owner, job_id, await catalog_context(request))

    @app.delete(f"{PREFIX}/{{job_id}}", status_code=204, responses=errors)
    async def delete_job(job_id: UUID, owner: Owner) -> Response:
        """Delete terminal state, result and its idempotency reservation.

        Args:
            job_id: Job identity.
            owner: Authenticated caller.

        Returns:
            Empty 204 response.

        Raises:
            JobError: If unavailable or still active.
        """
        manager.delete(owner, job_id)
        return Response(status_code=204)

    @app.get(
        f"{PREFIX}/{{job_id}}/events",
        responses={**errors, 501: {"model": ErrorResponse}},
    )
    async def events(job_id: UUID, owner: Owner) -> None:
        """Report that event streaming is unsupported; clients can poll job status.

        Args:
            job_id: Job identity.
            owner: Authenticated caller.

        Raises:
            JobError: If the owned job is unavailable.
            HTTPException: 501 for an owned job; no stream is opened.
        """
        manager.get(owner, job_id)
        raise HTTPException(501, "Job events are not implemented; poll job status")

    @app.get(
        f"{PREFIX}/{{job_id}}/artifacts/{{artifact_id}}",
        responses={**errors, 501: {"model": ErrorResponse}},
    )
    async def artifact(job_id: UUID, artifact_id: UUID, owner: Owner) -> None:
        """Report that file downloads are unsupported by this service.

        Args:
            job_id: Job identity.
            artifact_id: Reserved artifact identity.
            owner: Authenticated caller.

        Raises:
            JobError: If the owned job is unavailable.
            HTTPException: 501; diagnostics produce no artifacts.
        """
        manager.get(owner, job_id)
        raise HTTPException(501, "Artifact downloads are not implemented")

    return app
