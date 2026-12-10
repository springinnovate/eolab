"""Request simplified outlines of filtered vector features through Jobs."""

from typing import Any

import httpx2

from eolab_jobs.client import JobFailed, JobsClient
from eolab_app.catalog_selection import VectorSelection
from eolab_app.vector.errors import VectorConflictError
from eolab_app.vector.outline_operation import OutlineResult


class OutlineJobs:
    """Submit map-outline jobs and validate the returned geometry and bounds."""

    def __init__(self, jobs: JobsClient) -> None:
        """Use an authenticated Jobs client for outline requests.

        Args:
            jobs: Operation-independent client with bounded transport/cleanup.
        """
        self.jobs = jobs

    async def __call__(
        self,
        selection: VectorSelection,
        upload_owner: str | None = None,
        read_lease: str | None = None,
        spatial_read: str | None = None,
        *,
        locations_only: bool = False,
    ) -> dict[str, Any]:
        """Create a simplified map outline for a vector feature selection.

        Args:
            selection: Immutable catalog or upload identity and feature filter.
            upload_owner: Server-derived browser identity, kept inside Jobs.
            read_lease: Result-file capability held until native work stops.
            spatial_read: Temporary credential for authorized intersection matches.
            locations_only: Return display locations instead of exporting polygon coordinates.

        Returns:
            Validated GeoJSON FeatureCollection and its WGS 84 bounding box.

        Raises:
            VectorConflictError: If execution or outline result validation fails.
            asyncio.CancelledError: After the client cancels abandoned work.
        """
        try:
            result = await self.jobs.run(
                {
                    "operation": "vector.outline.v1",
                    "inputs": {
                        "selection": selection.model_dump(mode="json", by_alias=True),
                        "uploadOwner": upload_owner,
                        "locationsOnly": locations_only,
                        **({"readLease": read_lease} if read_lease is not None else {}),
                        **(
                            {"spatialRead": spatial_read}
                            if spatial_read is not None
                            else {}
                        ),
                    },
                    "priority": -10,
                    "executionTimeoutSeconds": 15,
                    "queueTimeoutSeconds": 10,
                },
                timeout_seconds=40,
                delete_on_completion=True,
                require_terminal_cleanup=read_lease is not None
                or spatial_read is not None,
            )
            return OutlineResult.model_validate(result.value).model_dump(mode="json")
        except (httpx2.HTTPError, ValueError, JobFailed, TimeoutError) as error:
            raise VectorConflictError(
                "The map outline is unavailable; retry the selection."
            ) from error
