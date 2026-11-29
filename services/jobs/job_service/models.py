"""Requests and responses for queued operations in the standalone Job service."""

from datetime import datetime
from typing import Annotated, Final, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, JsonValue

# Version of this service's HTTP contract, not EOLab's package/build version.
# Bump deliberately when changing the documented Job service API contract.
API_VERSION: Final = "0.2.0"

Priority = Annotated[int, Field(strict=True, ge=-1000, le=1000)]
JobStatus = Literal[
    "queued",
    "running",
    "cancelling",
    "cancelled",
    "succeeded",
    "failed",
    "timed_out",
    "expired",
]


class Contract(BaseModel):
    """Base request and response model that rejects unrecognized JSON fields."""

    model_config = ConfigDict(extra="forbid")


class SubmitJob(Contract):
    """Request to queue an installed operation with fixed inputs and time limits."""

    operation: str = Field(
        pattern=r"^[a-z][a-z0-9_.-]{0,127}$", examples=["diagnostic.v1"]
    )
    inputs: dict[str, JsonValue] = Field(
        examples=[{"mode": "delay", "seconds": 5, "value": "hello"}]
    )
    priority: Priority = Field(
        default=0,
        description="Within this caller's scheduling group and class, higher Jobs priority starts first. Ties use arrival order.",
    )
    executionTimeoutSeconds: int | None = Field(
        default=None, strict=True, gt=0, le=86400
    )
    queueTimeoutSeconds: int | None = Field(default=None, strict=True, gt=0, le=86400)


class UpdateJob(Contract):
    """Only queued priority may change; operation and inputs remain immutable."""

    priority: Priority


class ErrorDetail(Contract):
    """Machine-readable error code and safe human-readable explanation."""

    code: str
    message: str


class ErrorResponse(Contract):
    """HTTP error response containing a code and a human-readable explanation."""

    error: ErrorDetail


class Health(Contract):
    """HTTP readiness and whether Jobs has the credentials to admit shared work."""

    service: Literal["jobs"] = "jobs"
    mode: Literal["ephemeral"] = "ephemeral"
    ready: Literal[True] = True
    acceptsJobs: bool = False
    apiVersion: Literal["0.2.0"] = API_VERSION


class Operation(Contract):
    """Description and JSON schemas of an installed operation."""

    name: str
    description: str
    inputSchema: dict[str, JsonValue]
    resultSchema: dict[str, JsonValue]


class Operations(Contract):
    """Discoverable installed operations."""

    operations: list[Operation] = Field(default_factory=list)


class Progress(Contract):
    """Optional operation-reported progress; fraction is between zero and one."""

    fraction: float | None = Field(default=None, ge=0, le=1, allow_inf_nan=False)
    message: str | None = None


class JobSnapshot(Contract):
    """Authoritative retained state for one caller-owned job."""

    jobId: UUID
    operation: str
    status: JobStatus
    priority: Priority
    submittedAt: datetime
    startedAt: datetime | None = None
    finishedAt: datetime | None = None
    progress: Progress | None = None
    error: ErrorDetail | None = None


class JobPage(Contract):
    """Owned-job page with an opaque continuation cursor."""

    jobs: list[JobSnapshot]
    nextCursor: str | None = None


class Artifact(Contract):
    """File-result metadata reserved in the API; file downloads are unsupported."""

    artifactId: UUID
    filename: str
    mediaType: str
    sizeBytes: int = Field(ge=0)


class JobResult(Contract):
    """A completed operation's JSON value and file-result metadata.

    Installed operations return inline values; artifact download requests
    currently return HTTP 501.
    """

    jobId: UUID
    value: JsonValue = None
    artifacts: list[Artifact] = Field(default_factory=list)
