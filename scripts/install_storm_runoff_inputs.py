"""Install versioned soil and land-cover GeoTIFFs in a mounted EOLab catalog."""

import argparse
import hashlib
import os
from pathlib import Path
import shutil
import tempfile
from urllib.request import urlopen

CATALOG_FOLDER = Path("water/curve-number-v1")
DOWNLOAD_ROOT = "https://data.naturalcapitalalliance.stanford.edu/download/global/"
# The catalog derives each raster's identity from its relative path.
DATASETS = (
    (
        "esa-cci-2022-v2.1.1.tif",
        "esa_CCI/ESA-CCI-LULC-300m-P1Y-2022-v2.1.1.tif",
        "622a005ce66894fbaeaa35f638645093a1a93d70d885288fb6467a42ded9dda9",
    ),
    (
        "hysogs250m-undrained.tif",
        "HYSOGs250m/HYSOGs250m_Soil_Groups_reclassified.tif",
        "8003ce88847b7ea7fe89a058544da0fd2d16d26306eb1c734bc3d01c908fb51f",
    ),
)


def install_catalog_inputs(catalog_root: Path) -> None:
    """Download and verify the two inputs into their fixed catalog locations.

    A repeated installation verifies existing files without changing them. Each
    completed download becomes visible at its final name after verification.

    Args:
        catalog_root: Operator's existing directory mounted as the catalog scan source.

    Raises:
        NotADirectoryError: If the supplied catalog root does not exist.
        ValueError: If an existing file or a download differs from its pinned release.
        OSError: If the source cannot be downloaded or the catalog cannot be written.
    """
    if not catalog_root.is_dir():
        raise NotADirectoryError(catalog_root)
    destination = catalog_root / CATALOG_FOLDER
    destination.mkdir(parents=True, exist_ok=True)
    for filename, url_path, expected_hash in DATASETS:
        path = destination / filename
        if path.exists():
            with path.open("rb") as existing:
                if hashlib.file_digest(existing, "sha256").hexdigest() != expected_hash:
                    raise ValueError(
                        f"Existing {filename} differs from the published input release."
                    )
            continue
        with tempfile.NamedTemporaryFile(
            dir=destination, suffix=".part", delete=False
        ) as staging:
            partial = Path(staging.name)
        try:
            with (
                urlopen(DOWNLOAD_ROOT + url_path, timeout=120) as source,
                partial.open("wb") as output,
            ):
                shutil.copyfileobj(source, output, length=1024 * 1024)
            with partial.open("rb") as received:
                if hashlib.file_digest(received, "sha256").hexdigest() != expected_hash:
                    raise ValueError(
                        f"The download of {filename} did not match the pinned SHA-256."
                    )
            # A catalog reader may run as a different unprivileged user.
            os.chmod(partial, 0o644)
            os.link(partial, path)
        except FileExistsError:
            # Another installer has just published the same pinned bytes.
            with path.open("rb") as existing:
                if hashlib.file_digest(existing, "sha256").hexdigest() != expected_hash:
                    raise ValueError(
                        f"Another file already occupies the catalog name {filename}."
                    )
        finally:
            partial.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "catalog_root", type=Path, help="Existing catalog scan-source directory"
    )
    install_catalog_inputs(parser.parse_args().catalog_root)
