# Running the two EOLab builds

Use this when the slice has a candidate commit. The following example uses the existing Compose files and production frontend build. No extra application entry or development proxy is required.

## Prepare

1. Open two clean checkouts. Pin the baseline to [`e8d7d7c2c6b0af4bdd2cd12b8618f65ccc9ec968`](https://github.com/springinnovate/eolab/commit/e8d7d7c2c6b0af4bdd2cd12b8618f65ccc9ec968) and the candidate to its exact reviewed commit. Record `git rev-parse HEAD` and check `git status --short` in both. Never switch an active data-processing checkout for this test.
2. From each checkout root, copy `.env.example` to its own private file **outside** the checkout. The examples use `../base.env` and `../slice.env`. Supply independent database and GeoServer passwords, a Jobs token and a different scheduler token in each. Follow the requirements in the template. Use no production credentials.
3. Set `EOLAB_SCAN_MOUNT_PATH` to the same absolute host folder containing representative, authorized data in both files. Set identical scan subpaths, display prefix, map center, zoom, worker counts and basemap options. Use the template’s local `SOURCE_COMMIT` fallback for local-only commits. The version stage in `Dockerfile.app` tries to fetch an explicit SHA from GitHub. Record both SHAs separately.
4. Set the following values. Replace any existing entries and add missing ones. Use fresh names if these volumes or ports are already taken. Check that exported shell variables do not override the files.

| Setting | Baseline | Candidate |
| --- | --- | --- |
| `EOLAB_HOST_PORT` | 8000 | 8001 |
| `EOLAB_GEOSERVER_HOST_PORT` | 8081 | 8082 |
| `EOLAB_DATABASE_VOLUME_NAME` | eolab-base-db | eolab-slice-db |
| `EOLAB_GEOSERVER_DATA_VOLUME_NAME` | eolab-base-geo | eolab-slice-geo |
| `EOLAB_PROCESSING_DATA_VOLUME_NAME` | eolab-base-processing | eolab-slice-processing |
| `EOLAB_VECTOR_UPLOAD_DATA_VOLUME_NAME` | eolab-base-uploads | eolab-slice-uploads |
| `EOLAB_HABITAT_CREDENTIALS_VOLUME_NAME` | eolab-base-habitat | eolab-slice-habitat |

The Compose file explicitly names volumes. Project names alone leave them shared. Keep the source bind read-only and all writable stores independent.

## Start

In the **baseline** checkout run these commands.

```sh
docker compose --env-file ../base.env -p eolab-base -f docker-compose.yml -f docker-compose.local.yml config --quiet
docker compose --env-file ../base.env -p eolab-base -f docker-compose.yml -f docker-compose.local.yml up -d --build
```

In the **candidate** checkout run these commands.

```sh
docker compose --env-file ../slice.env -p eolab-slice -f docker-compose.yml -f docker-compose.local.yml config --quiet
docker compose --env-file ../slice.env -p eolab-slice -f docker-compose.yml -f docker-compose.local.yml up -d --build
```

Stop if validation fails. Check `/healthz` on both. Open [baseline](http://127.0.0.1:8000/) and [candidate](http://127.0.0.1:8001/) in separate browser profiles to keep browser ownership and session cookies independent. Use **Catalog & rendering → Scan folders** on each instance. Check matching datasets before comparing. Recreate any private uploads, runs and setups in each environment.

## Repeat the same investigation

- Prepare 48 mapped layers. Use 36 overlapping continuous rasters across three series, four categorical rasters and eight vector references. Include long labels, dates, hidden layers and two independently styled copies of one raster within the count. Record source identity, variable, date, unit, order, visibility and style. Start with three continuous rasters visible, then deliberately cross the 16-raster automatic histogram boundary. Also try 100 layers.
- Keep five activities available through the map, a clicked point, a retained histogram, a Raster statistics result and one unfinished Data tools setup. Record the incomplete formula, named layer, pixel coordinates, box width and zoom. Prepare a completed run to revisit. Maintain the same input membership for like-for-like comparisons.
- Use a small known-value raster alongside real data. Independently record expected values, units and counts for the same sample rule, including zero and NoData. For any sampled distribution record its actual sampling method. Comparing two equally wrong results cannot establish correctness.
- Use two windows to compare the experience. For measurements, give **each** app the full target browser viewport at 100% zoom. Run timed trials serially with the same cache conditions. Record usable map width × height, aspect ratio, covered area, complete rows, group headings, scroll anchor, tool actions, correct readings and time. Preserve both the before and after evidence.

To stop either stack, repeat its Compose command with `stop` in place of `up -d --build`. Keep the isolated volumes for subsequent trials.

**Verification scope.** Both configurations were resolved with test values against the baseline using `docker compose config`. The app and GeoServer loopback ports differed, all five named volumes per instance were disjoint, and all four source mounts per stack were read-only. No services or scientific workloads were launched.
