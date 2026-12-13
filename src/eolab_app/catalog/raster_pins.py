"""Keep session rasters private and give published copies independent identities."""

import asyncio
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
import re
import shutil
import time
from typing import Any
from uuid import uuid4

import httpx2
from pydantic import BaseModel, ConfigDict, JsonValue, ValidationError

from eolab_app.catalog.asset_access import primary_asset_keys
from eolab_app.catalog.data_permissions import CatalogIdentity, require_catalog_use
from eolab_app.source_files import SourceFileError


class PinRecord(BaseModel):
    """Catalog metadata for a fixed grid, including the datasets governing every read."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    owner: str | None
    expires: float | None
    datasets: tuple[CatalogIdentity, ...]
    metadata: dict[str, JsonValue]


class RasterPinCatalog:
    """Own immutable pin files in an application volume mounted read-only by GeoServer."""

    def __init__(
        self,
        root: Path,
        lookup: Callable[[str, str], Awaitable[dict[str, Any] | None]],
        ttl: int,
    ) -> None:
        """Configure an isolated namespace on the private raster volume.

        Args:
            root: Managed directory outside the scanner and Processing result trees.
            lookup: Authoritative item reader for inherited access checks.
            ttl: Session retention in seconds. Published copies do not expire.
        """
        self.root = root.resolve()
        self.lookup = lookup
        self.ttl = ttl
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
        unavailable = SourceFileError("This pinned layer is unavailable.", 404)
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

    async def resolve(self, identifier: str, owner: str | None) -> Path:
        """Authorize this operation against all original datasets, including cached reads.

        Args:
            identifier: Pin to read.
            owner: Browser session hash.

        Returns:
            Confined numeric raster path.

        Raises:
            SourceFileError: If the pin or its original datasets are unavailable.
            CatalogPermissionDenied: If the current operation is no longer permitted.
        """
        record = await asyncio.to_thread(self.read, identifier, owner)
        for collection, item_id in record.datasets:
            try:
                item = await self.lookup(collection, item_id)
            except (httpx2.HTTPError, ValueError) as error:
                raise SourceFileError("Catalog access is unavailable.", 503) from error
            if not item:
                raise SourceFileError("A pinned layer's source is unavailable.", 404)
            for asset in (None, *primary_asset_keys(item)):
                await require_catalog_use(item, asset_key=asset)
        return self.root / identifier / "data.tif"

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
        """Remove expired session files. Published copies have no expiry.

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
