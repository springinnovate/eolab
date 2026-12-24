"""Admit file groups at the Catalog boundary before publishing download URLs."""

import asyncio
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from eolab_app.catalog.asset_access import get_asset_source_href
from eolab_app.catalog.shapefile import SHAPEFILE_COMPONENT_TYPES
from eolab_app.mounted_data import COPY_KEY, file_record, mounted_path
from eolab_app.raster.catalog_contract import MOUNTED_GEOTIFF_COLLECTION_ID


@dataclass(frozen=True)
class CatalogCopyFiles:
    """Record the private source files for an enabled Catalog mirror.

    Attributes:
        mount: Scanner's read-only source root.
    """

    mount: Path

    async def finalize(self, item: dict[str, Any]) -> dict[str, Any]:
        """Attach file identities without delaying the scan for a transfer.

        Args:
            item: Admitted Item before its private URLs are replaced.

        Returns:
            The same Item containing server-only copy information.
        """
        await asyncio.to_thread(self._record_files, item)
        return item

    def _record_files(self, item: dict[str, Any]) -> None:
        """Group related assets and keep independent attachments separately usable.

        Args:
            item: Item with format-specific source metadata.
        """
        assets = item["assets"]
        paths = {}
        for key, asset in assets.items():
            if key == "eolab:descriptor-source":
                continue
            if key == "data" and item["collection"] == MOUNTED_GEOTIFF_COLLECTION_ID:
                # GeoTIFF admission records GDAL's file list while the reader is open.
                continue
            href = get_asset_source_href(asset)
            if href and (path := mounted_path(self.mount, href)):
                paths[key] = path

        vector = item["properties"].get("eolab:vector_source", {})
        if vector.get("format") == "shapefile" and "shp" in paths:
            keys = [
                suffix[1:].replace(".", "_") for suffix in SHAPEFILE_COMPONENT_TYPES
                if suffix[1:].replace(".", "_") in paths
            ]
            try:
                record = file_record(paths["shp"], [paths[key] for key in keys])
                for key in keys:
                    assets[key][COPY_KEY] = record
            except (OSError, ValueError):
                # Never admit the remaining components as independent copies.
                pass
            for key in keys:
                paths.pop(key)

        for key, source in paths.items():
            try:
                if key == "eolab:temporal-source":
                    index = source.parent / assets[key]["eolab:observation-catalog"]
                    record = file_record(source, [source, index])
                    record["temporal"] = True
                elif source.suffix.lower() == ".gdb" and source.is_dir():
                    # File geodatabases contain flat tables and indexes. A link
                    # or an unrecognized subdirectory rules out the whole copy.
                    record = file_record(source, list(source.iterdir()))
                else:
                    record = file_record(source, [source])
                assets[key][COPY_KEY] = record
            except (OSError, ValueError):
                # An unavailable optional copy must not withdraw a Catalog item.
                continue
