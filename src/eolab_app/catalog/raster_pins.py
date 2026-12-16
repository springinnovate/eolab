"""Keep saved rasters private for up to a year and publish independent copies."""

import asyncio
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
import re
import shutil
import time
from uuid import uuid4

from pydantic import (
    BaseModel,
    ConfigDict,
    FiniteFloat,
    JsonValue,
    TypeAdapter,
    ValidationError,
)

from eolab_app.catalog.data_permissions import CatalogIdentity, CatalogLayerRules
from eolab_app.source_files import SourceFileError

PRIVATE_PIN_LIFETIME_SECONDS = 365 * 86_400
_GRID_BOUNDS = TypeAdapter(tuple[FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat])


class PinRecord(BaseModel):
    """Catalog metadata for a fixed grid, including the datasets governing every read."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    owner: str | None
    expires: float | None
    datasets: tuple[CatalogIdentity, ...]
    metadata: dict[str, JsonValue]

    @property
    def grid_bounds(self) -> tuple[float, float, float, float] | None:
        """Return the verified grid's WGS84 extent when it can be placed on a map.

        Returns:
            West, south, east and north, or None for missing or invalid stored bounds.
        """
        grid = self.metadata.get("grid")
        if not isinstance(grid, dict):
            return None
        try:
            return _GRID_BOUNDS.validate_python(grid.get("bounds"))
        except ValidationError:
            return None


class RasterPinCatalog:
    """Own immutable pin files in an application volume mounted read-only by GeoServer."""

    def __init__(
        self,
        root: Path,
        lookup_rules: (
            Callable[[CatalogIdentity], Awaitable[CatalogLayerRules | None]] | None
        ) = None,
    ) -> None:
        """Configure an isolated namespace on the private raster volume.

        Args:
            root: Managed directory outside the scanner and Processing result trees.
            lookup_rules: Current provider rules for each original dataset.
                Omit for storage operations such as retaining files for a job.
                Resolving a raster for a new read requires this lookup.
        """
        self.root = root.resolve()
        self.lookup_rules = lookup_rules
        self._next_cleanup = 0.0

    def read(self, identifier: str, owner: str | None) -> PinRecord:
        """Read metadata only for an available shared or caller-owned raster.

        Args:
            identifier: Server-issued pin identity.
            owner: Processing session hash, or None for published files only.

        Returns:
            The immutable record, including its original catalog identities.

        Raises:
            SourceFileError: If the pin is missing, invalid, expired or private.
        """
        unavailable = SourceFileError("This saved layer is unavailable.", 404)
        if not re.fullmatch("[0-9a-f]{32}", identifier):
            raise unavailable
        directory = self.root / identifier
        try:
            item = directory / "item.json"
            path = directory / "data.tif"
            if (
                directory.is_symlink()
                or item.is_symlink()
                or path.is_symlink()
                or not path.is_file()
            ):
                raise unavailable
            record = PinRecord.model_validate_json(item.read_bytes())
        except (OSError, ValidationError) as error:
            raise unavailable from error
        if record.owner is not None and (
            owner != record.owner
            or record.expires is None
            or record.expires <= time.time()
        ):
            raise unavailable
        return record

    def remove_private(self, identifier: str, owner: str) -> None:
        """Remove a browser's private raster after its last Undo opportunity ends.

        Args:
            identifier: Server-issued identity of the removed copy.
            owner: Processing cookie hash for the requesting browser.

        Raises:
            SourceFileError: The raster is missing, expired, published or not owned
                by this browser.
            OSError: The storage volume could not remove the raster.
        """
        record = self.read(identifier, owner)
        if record.owner is None:
            raise SourceFileError("This saved layer is unavailable.", 404)
        try:
            shutil.rmtree(self.root / identifier)
        except FileNotFoundError:
            # A concurrent removal or expiry sweep already removed the copy.
            pass

    async def resolve(
        self, identifier: str, owner: str | None
    ) -> tuple[Path, PinRecord]:
        """Return the saved file and its record after checking every original dataset.

        Args:
            identifier: Pin to read.
            owner: Browser session hash.

        Returns:
            Confined numeric raster path and the record authorized for this read.

        Raises:
            SourceFileError: If the pin or its original datasets are unavailable.
            CatalogPermissionDenied: If the current operation is no longer permitted.
        """
        record = await asyncio.to_thread(self.read, identifier, owner)
        if self.lookup_rules is None:
            raise SourceFileError("Catalog access is unavailable.", 503)
        for identity in record.datasets:
            rules = await self.lookup_rules(identity)
            if rules is None:
                raise SourceFileError("A pinned layer's source is unavailable.", 404)
            await rules.require()
        return self.root / identifier / "data.tif", record

    def _retained_directory(self) -> Path:
        """Locate the private link directory, rejecting redirects off the volume.

        Returns:
            Directory reserved for active calculations on the saved raster volume.

        Raises:
            SourceFileError: The directory is a symlink or junction.
        """
        directory = self.root / ".retained"
        if directory.is_symlink() or directory.is_junction():
            raise SourceFileError("Saved raster storage is unavailable.", 503)
        return directory

    def retain_source(self, identifier: str, owner: str) -> str:
        """Keep an authorized saved raster available after removal or expiry.

        Args:
            identifier: Immutable saved raster whose datasets were authorized.
            owner: Processing session hash checked again at retention time.

        Returns:
            Server-only token identifying the hard link until the job stops.

        Raises:
            SourceFileError: The source expired, was removed or could not be linked.
        """
        self.read(identifier, owner)
        directory = self._retained_directory()
        token = uuid4().hex
        try:
            directory.mkdir(exist_ok=True)
            (directory / f"{token}.tif").hardlink_to(
                self.root / identifier / "data.tif"
            )
        except FileNotFoundError as error:
            raise SourceFileError("This saved layer is unavailable.", 404) from error
        except OSError as error:
            raise SourceFileError(
                "Could not keep the saved layer for this calculation. Try again.", 503
            ) from error
        return token

    def get_retained_source(self, token: str) -> Path:
        """Locate the immutable GeoTIFF held for an accepted calculation.

        Args:
            token: Private file token from the active job record.

        Returns:
            Confined hard link independent of the original layer's lifetime.

        Raises:
            SourceFileError: The retained token or file is unavailable.
        """
        unavailable = SourceFileError(
            "This calculation's saved raster is unavailable.", 409
        )
        if not re.fullmatch("[0-9a-f]{32}", token):
            raise unavailable
        path = self._retained_directory() / f"{token}.tif"
        if path.is_symlink() or not path.is_file():
            raise unavailable
        return path

    def remove_unretained_sources(self, active: set[str]) -> None:
        """Release saved raster links after their last reader stops.

        Args:
            active: All retained tokens in unfinished jobs, read under the same
                admission lock used to create and commit new links.

        Raises:
            SourceFileError: The retained raster directory is unavailable.
            OSError: A link could not be removed.
        """
        for path in self._retained_directory().glob("*.tif"):
            if path.stem not in active:
                path.unlink(missing_ok=True)

    @contextmanager
    def stage(self) -> Iterator[Path]:
        """Create a unique staging directory and discard any uncommitted output.

        Yields:
            A directory on the destination filesystem for atomic publication.

        Raises:
            OSError: If the application cannot create or clean the directory.
        """
        directory = self.root / (".pending-" + uuid4().hex)
        directory.mkdir(parents=True)
        try:
            yield directory
        finally:
            if directory.exists():
                shutil.rmtree(directory)

    def admit(self, directory: Path, record: PinRecord) -> str:
        """Install a completed raster and its metadata in one rename.

        Args:
            directory: Staged files produced by the pin writer.
            record: Verified ownership, provenance and expiry.

        Returns:
            New unguessable identity independent of any source file.

        Raises:
            OSError: Storage failure before admission.
        """
        identifier = uuid4().hex
        (directory / "item.json").write_text(record.model_dump_json(), encoding="utf-8")
        directory.rename(self.root / identifier)
        return identifier

    @contextmanager
    def sharing(self, ids: list[str], owner: str | None) -> Iterator[dict[str, str]]:
        """Copy session rasters for a map write and roll back copies if it fails.

        Args:
            ids: Pin identities selected for this revision.
            owner: Author's session hash.

        Yields:
            Input identities mapped to permanent copies. Existing copies are reused.

        Raises:
            SourceFileError: Unknown or foreign pin.
            OSError: The storage volume could not complete the copy.
        """
        copies: dict[str, str] = {}
        try:
            for key in dict.fromkeys(ids):
                record = self.read(key, owner)
                if record.owner is None:
                    copies[key] = key
                    continue
                with self.stage() as directory:
                    shutil.copyfile(
                        self.root / key / "data.tif", directory / "data.tif"
                    )
                    copies[key] = self.admit(
                        directory,
                        record.model_copy(update={"owner": None, "expires": None}),
                    )
            yield copies
        except BaseException:
            for key, value in copies.items():
                if key != value:
                    shutil.rmtree(self.root / value, ignore_errors=True)
            raise

    def available(self, identifier: str) -> bool:
        """Check for a retained file without authorizing a read.

        Args:
            identifier: Validated coverage identity from GeoServer discovery.

        Returns:
            Whether to keep this coverage until the next cleanup.
        """
        return (self.root / identifier / "data.tif").is_file()

    def sweep(self) -> None:
        """Remove expired private files. Published copies have no expiry.

        Raises:
            OSError: Cleanup failed and should be retried.
        """
        if time.monotonic() < self._next_cleanup:
            return
        self._next_cleanup = time.monotonic() + 300
        for item in self.root.glob("[0-9a-f]*/item.json"):
            if item.parent.is_symlink() or item.is_symlink():
                continue
            try:
                record = PinRecord.model_validate_json(item.read_bytes())
                if record.expires is not None and record.expires <= time.time():
                    shutil.rmtree(item.parent)
            except (FileNotFoundError, ValidationError):
                continue
