"""Check immutable vector metadata concurrency through authorized source leases."""

import asyncio
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from raster_source_support import LocalReadSlots

from eolab_app.source_files import ResolvedSourceFile, SourceFileError
from eolab_app.vector import artifact_sources
from eolab_app.vector.artifact_sources import (
    ArtifactVectorLayer,
    ArtifactVectorSourceResolver,
)
from tests.test_raster_source_access import FileAuthority, PRIVATE

FIRST = PRIVATE["artifactId"]
SECOND = "c" * 32
METADATA = ("features", {"label": "str"}, 1, (0, 0, 1, 1), "polygon", {})


@pytest.fixture
def metadata_boundary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, request: pytest.FixtureRequest
) -> tuple[ArtifactVectorSourceResolver, FileAuthority, asyncio.Queue[str]]:
    """Compose real renewable leases with two fixture identities for one file.

    Args:
        tmp_path: Private original-file directory; native inspection is controlled.
        monkeypatch: Adapt the existing authority to two published vector identities.
        request: Optional number of workers available to independent native reads.

    Returns:
        Resolver, source authority and a queue recording fully authorized reads.
    """
    path = tmp_path / "result.gpkg"
    path.write_bytes(b"immutable metadata fixture")
    authority = FileAuthority(path, "application/geopackage+sqlite3")
    check = authority.check

    async def check_artifact(owner: str, run: str, file: str) -> None:
        """Authorize either fixture identity through the existing owner/lifetime checks.

        Args:
            owner: Requesting browser identity.
            run: Requested run ID.
            file: Requested immutable artifact ID.

        Raises:
            SourceFileError: If identity, owner or source lifetime rejects access.
        """
        if file not in (FIRST, SECOND):
            raise SourceFileError("Unavailable to this session", 404)
        await check(owner, run, FIRST)

    monkeypatch.setattr(authority, "check", check_artifact)
    files = authority.files()
    authorized: asyncio.Queue[str] = asyncio.Queue()

    async def resolve_before_queue(
        owner: str, run: str, file: str
    ) -> ResolvedSourceFile:
        """Record a cold request's ownership check before it can wait for a worker.

        Args:
            owner: Browser identity.
            run: Run owning the requested file.
            file: Requested artifact identity.

        Returns:
            Authorized original metadata without a read lease.
        """
        source = await authority.resolve(owner, run, file)
        authorized.put_nowait(file)
        return source

    monkeypatch.setattr(files, "resolve", resolve_before_queue)
    slots = LocalReadSlots(getattr(request, "param", 1))
    return ArtifactVectorSourceResolver(files, slots), authority, authorized


async def read_metadata(
    sources: ArtifactVectorSourceResolver, file: str = FIRST, owner: str = "owner"
) -> ArtifactVectorLayer:
    """Return metadata only after the real source scope reauthorizes and releases it.

    Args:
        sources: Resolver using the controlled source authority.
        file: Requested artifact ID.
        owner: Server-derived browser identity.

    Returns:
        Complete immutable layer metadata after successful delivery checks.

    Raises:
        SourceFileError: If source access or native inspection fails.
        asyncio.CancelledError: After a cancelled read releases its source lease.
    """
    async with sources.open_layer(owner, PRIVATE["jobId"], file) as metadata:
        return metadata


def test_map_fields_bind_new_selections_while_the_worker_is_occupied(
    tmp_path: Path,
) -> None:
    """Apply new filters and calculated fields to a warm original schema without taking a slot.

    Args:
        tmp_path: Private single-layer GeoPackage with measured numeric fields.
    """
    from eolab_app.catalog_selection import (
        ArtifactVectorSelection,
        SelectionUnavailableError,
    )
    from eolab_app.vector.feature_attributes import read_feature_attributes
    from tests.test_vector_uploads import write_layer

    path = tmp_path / "wetlands.gpkg"
    write_layer(path, layer="features")
    authority = FileAuthority(path, "application/geopackage+sqlite3")
    slots = LocalReadSlots(1)
    sources = ArtifactVectorSourceResolver(authority.files(), slots)
    selection = ArtifactVectorSelection(
        **PRIVATE,
        layerName="features",
        filter={"rules": [{"field": "doubled", "operator": "gt", "value": 13}]},
        calculatedFields=[{"name": "doubled", "expression": "'count' * 2"}],
    )

    async def exercise() -> None:
        """Deliver the cached schema with fresh predicates and retain each original read."""
        described = await read_metadata(sources)
        assert described.layer.fields["count"] == "int"
        async with slots.acquire("occupied", None), asyncio.timeout(2):
            async with sources.open_selection("owner", selection) as resolved:
                assert resolved.read_lease in authority.leases
                assert resolved.calculated_fields[0].definition.name == "doubled"
            invalid = ArtifactVectorSelection(
                **PRIVATE,
                layerName="features",
                filter={"rules": [{"field": "missing", "operator": "gt", "value": 1}]},
            )
            with pytest.raises(SelectionUnavailableError, match="missing"):
                async with sources.open_selection("owner", invalid):
                    pytest.fail("The previous request's filter was reused")
        async with sources.open_selection("owner", selection) as resolved:
            result = await read_feature_attributes(resolved, (1,), slots)
            assert result.features[0].properties["doubled"] == 14
        assert not authority.leases

    asyncio.run(exercise())


def test_analysis_reads_requested_layer_from_an_undisplayable_result(
    tmp_path: Path,
) -> None:
    """Read each native schema independently when map metadata rejects the two-layer file.

    Args:
        tmp_path: Private GeoPackage containing unequal schemas and real scalar values.
    """
    from shapely.geometry import box, mapping
    from catalog_selection_support import write_selection
    from eolab_app.catalog_selection import ArtifactVectorSelection
    from eolab_app.vector.feature_attributes import read_feature_attributes
    from tests.test_vector_uploads import write_layer

    path = tmp_path / "multilayer.gpkg"
    write_selection(path, [mapping(box(0, 0, 1, 1))], values=[29])
    write_layer(path, layer="wetlands")
    authority = FileAuthority(path, "application/geopackage+sqlite3")
    slots = LocalReadSlots(1)
    sources = ArtifactVectorSourceResolver(authority.files(), slots)

    async def exercise() -> None:
        """Read both selections and require the original map eligibility decision to persist."""
        for layer, field, value in (
            ("wetlands", "label", "Café wetlands"),
            ("polygons", "selected", 29),
        ):
            selection = ArtifactVectorSelection(
                **PRIVATE,
                layerName=layer,
                filter={"rules": [{"field": field, "operator": "eq", "value": value}]},
            )
            async with sources.open_selection("owner", selection) as resolved:
                result = await read_feature_attributes(resolved, (1,), slots)
                assert result.features[0].properties[field] == value
        with pytest.raises(SourceFileError, match="could not be opened for display"):
            await read_metadata(sources)
        assert not authority.leases
        sources.forget_metadata(PRIVATE["jobId"], FIRST)
        assert sources.list_cached_references() == ()

    asyncio.run(exercise())


def test_cached_metadata_does_not_wait_for_unrelated_cold_scan(
    metadata_boundary: tuple[
        ArtifactVectorSourceResolver, FileAuthority, asyncio.Queue[str]
    ],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Deliver a warm artifact while another artifact's native metadata read is paused.

    Args:
        metadata_boundary: Real resolver and leases with observable source admission.
        monkeypatch: Pause only the second native metadata invocation.
    """
    sources, authority, authorized = metadata_boundary

    async def exercise() -> None:
        """Require warm delivery before releasing the unrelated native read."""
        entered, release = asyncio.Event(), asyncio.Event()
        calls = 0

        async def scan(
            target: Callable[..., None],
            arguments: tuple[Any, ...],
            timeout_seconds: float | None,
        ) -> tuple[Any, ...]:
            """Hold the second native scan while retaining its original file.

            Args:
                target: Existing metadata inspection function.
                arguments: Original retained file path.
                timeout_seconds: Existing native deadline.

            Returns:
                Ordinary metadata after the controlled scan finishes.
            """
            nonlocal calls
            assert target is artifact_sources.read_artifact_vector_metadata
            assert arguments == (authority.path,) and timeout_seconds == 60
            calls += 1
            if calls == 2:
                entered.set()
                await release.wait()
            return METADATA

        monkeypatch.setattr(artifact_sources, "run_bounded_process", scan)
        cached = await read_metadata(sources)
        assert await authorized.get() == FIRST
        cold = asyncio.create_task(read_metadata(sources, SECOND))
        warm: asyncio.Task[ArtifactVectorLayer] | None = None
        try:
            await asyncio.wait_for(entered.wait(), 5)
            assert await authorized.get() == SECOND
            warm = asyncio.create_task(read_metadata(sources))
            assert await asyncio.wait_for(asyncio.shield(warm), 1) is cached
            assert not cold.done() and not release.is_set()
            assert len(authority.leases) == 1 and calls == 2
        finally:
            release.set()
            tasks = [cold] if warm is None else [cold, warm]
            await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 5)
        assert not authority.leases

    asyncio.run(exercise())


@pytest.mark.parametrize(
    ("metadata_boundary", "second_file", "active"),
    [(1, FIRST, 1), (1, SECOND, 1), (2, FIRST, 1), (2, SECOND, 2)],
    indirect=["metadata_boundary"],
)
def test_cold_metadata_shares_same_file_and_uses_available_workers(
    metadata_boundary: tuple[
        ArtifactVectorSourceResolver, FileAuthority, asyncio.Queue[str]
    ],
    monkeypatch: pytest.MonkeyPatch,
    second_file: str,
    active: int,
) -> None:
    """Coalesce one file while allowing separate files to use spare workers.

    Args:
        metadata_boundary: Real resolver and observable authorized source scopes.
        monkeypatch: Pause native scans at their existing execution boundary.
        second_file: Same or distinct identity requested by the second browser read.
        active: Expected number of concurrent native inspections before releasing either.
    """
    sources, authority, authorized = metadata_boundary

    async def exercise() -> None:
        """Observe both admissions while the original native readers still hold their files."""
        entered, second_entered, release = (asyncio.Event() for _ in range(3))
        calls = 0

        async def scan(
            target: Callable[..., None],
            arguments: tuple[Any, ...],
            timeout_seconds: float | None,
        ) -> tuple[Any, ...]:
            """Count native scans and retain each until the test releases it.

            Args:
                target: Existing native metadata reader.
                arguments: Retained original-file arguments.
                timeout_seconds: Existing native deadline.

            Returns:
                One immutable metadata result per admitted native scan.
            """
            nonlocal calls
            calls += 1
            if calls == 1:
                entered.set()
            else:
                second_entered.set()
            await release.wait()
            return METADATA

        monkeypatch.setattr(artifact_sources, "run_bounded_process", scan)
        first = asyncio.create_task(read_metadata(sources))
        second: asyncio.Task[ArtifactVectorLayer] | None = None
        try:
            assert await asyncio.wait_for(authorized.get(), 5) == FIRST
            await asyncio.wait_for(entered.wait(), 5)
            second = asyncio.create_task(read_metadata(sources, second_file))
            assert await asyncio.wait_for(authorized.get(), 5) == second_file
            if active == 2:
                await asyncio.wait_for(second_entered.wait(), 5)
            assert calls == active and not first.done() and not second.done()
            assert len(authority.leases) == active
            release.set()
            first_result, second_result = await asyncio.wait_for(
                asyncio.gather(first, second), 5
            )
            assert calls == (1 if second_file == FIRST else 2)
            assert (first_result is second_result) == (second_file == FIRST)
        finally:
            release.set()
            tasks = [first] if second is None else [first, second]
            await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 5)
        assert not authority.leases

    asyncio.run(exercise())


def test_cached_metadata_preserves_authorization_delivery_and_expiry_cleanup(
    metadata_boundary: tuple[
        ArtifactVectorSourceResolver, FileAuthority, asyncio.Queue[str]
    ],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep cached values behind source access checks and explicit lifetime eviction.

    Args:
        metadata_boundary: Real resolver with controlled ownership and expiry.
        monkeypatch: Replace the native read with fixed immutable metadata.
    """
    sources, authority, _ = metadata_boundary
    calls = 0

    async def scan(
        target: Callable[..., None],
        arguments: tuple[Any, ...],
        timeout_seconds: float | None,
    ) -> tuple[Any, ...]:
        """Count native cache fills without changing source authorization.

        Args:
            target: Existing native metadata reader.
            arguments: Retained original-file arguments.
            timeout_seconds: Existing native deadline.

        Returns:
            Immutable source metadata.
        """
        nonlocal calls
        calls += 1
        return METADATA

    monkeypatch.setattr(artifact_sources, "run_bounded_process", scan)

    async def exercise() -> None:
        """Reject foreign and expired hits, recheck delivery and evict expired metadata."""
        cached = await read_metadata(sources)
        assert await read_metadata(sources) is cached
        for file, owner in ((FIRST, "foreign"), ("d" * 32, "owner")):
            with pytest.raises(SourceFileError) as denied:
                await read_metadata(sources, file, owner)
            assert denied.value.status == 404
        with monkeypatch.context() as patch:
            patch.setattr(authority, "media_type", "image/tiff")
            with pytest.raises(SourceFileError, match="not a supported vector") as mime:
                await read_metadata(sources)
            assert mime.value.status == 422
        with pytest.raises(SourceFileError, match="expired"):
            async with sources.open_layer("owner", PRIVATE["jobId"], FIRST) as result:
                assert result is cached and authority.leases
                authority.ready = False
        with pytest.raises(SourceFileError, match="expired"):
            await read_metadata(sources)
        assert calls == 1 and not authority.leases
        assert sources.list_cached_references() == ((PRIVATE["jobId"], FIRST),)
        sources.forget_metadata(PRIVATE["jobId"], FIRST)
        assert sources.list_cached_references() == ()

    asyncio.run(exercise())


@pytest.mark.parametrize("cancelled_read", ["waiting", "running"])
def test_cancelled_metadata_reads_release_leases_after_native_exit(
    metadata_boundary: tuple[
        ArtifactVectorSourceResolver, FileAuthority, asyncio.Queue[str]
    ],
    monkeypatch: pytest.MonkeyPatch,
    cancelled_read: str,
) -> None:
    """Cancel queued or active scans without releasing native capacity or leases early.

    Args:
        metadata_boundary: Real resolver and observable renewable source leases.
        monkeypatch: Hold the native execution boundary through cancellation cleanup.
        cancelled_read: Whether to cancel the queued request or the running scan.
    """
    sources, authority, authorized = metadata_boundary

    async def exercise() -> None:
        """Keep a source retained until its controlled native cancellation has finished."""
        entered, release, stopping, stopped = (asyncio.Event() for _ in range(4))
        calls = 0

        async def scan(
            target: Callable[..., None],
            arguments: tuple[Any, ...],
            timeout_seconds: float | None,
        ) -> tuple[Any, ...]:
            """Retain the first scan's native work until explicit completion or exit.

            Args:
                target: Existing native metadata reader.
                arguments: Retained original-file arguments.
                timeout_seconds: Existing native deadline.

            Returns:
                Immutable metadata after ordinary completion.

            Raises:
                asyncio.CancelledError: After the controlled native reader exits.
            """
            nonlocal calls
            calls += 1
            if calls == 1:
                entered.set()
                try:
                    await release.wait()
                except asyncio.CancelledError:
                    stopping.set()
                    await stopped.wait()
                    raise
            return METADATA

        monkeypatch.setattr(artifact_sources, "run_bounded_process", scan)
        first = asyncio.create_task(read_metadata(sources))
        second: asyncio.Task[ArtifactVectorLayer] | None = None
        try:
            assert await asyncio.wait_for(authorized.get(), 5) == FIRST
            await asyncio.wait_for(entered.wait(), 5)
            second = asyncio.create_task(read_metadata(sources, SECOND))
            assert await asyncio.wait_for(authorized.get(), 5) == SECOND
            cancelled = second if cancelled_read == "waiting" else first
            cancelled.cancel()
            if cancelled_read == "running":
                await asyncio.wait_for(stopping.wait(), 5)
                assert len(authority.leases) == 1 and calls == 1
                assert not first.done() and not second.done()
                stopped.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(cancelled, 5)
            if cancelled_read == "waiting":
                assert len(authority.leases) == 1 and calls == 1
                assert not first.done()
                release.set()
                await asyncio.wait_for(first, 5)
                remaining_file = FIRST
            else:
                await asyncio.wait_for(second, 5)
                assert calls == 2
                remaining_file = SECOND
            assert sources.list_cached_references() == (
                (PRIVATE["jobId"], remaining_file),
            )
        finally:
            release.set()
            stopped.set()
            tasks = [first] if second is None else [first, second]
            await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 5)
        assert not authority.leases

    asyncio.run(exercise())
