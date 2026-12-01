"""Define private HTTP messages exchanged by the Jobs supervisor and scheduler."""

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
