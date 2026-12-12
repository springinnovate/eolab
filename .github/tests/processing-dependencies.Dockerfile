# The cache ends before any application sources or tests are copied.
FROM python:3.12.14-slim-trixie@sha256:78387bc3881b8273120a12ebe6c1ab22b018ccc2c9adf565ae1ac9b536e184ea AS base
WORKDIR /suite
RUN apt-get update && apt-get install -y --no-install-recommends libexpat1 libgdal36=3.10.3+dfsg-1 \
    && rm -rf /var/lib/apt/lists/*

FROM base AS builder
RUN apt-get update && apt-get install -y --no-install-recommends g++ libgdal-dev=3.10.3+dfsg-1
COPY deployment/application-*-requirements.txt /build-inputs/
RUN python -m pip install --no-cache-dir --only-binary=:all: --require-hashes \
        -r /build-inputs/application-build-requirements.txt \
        -r /build-inputs/application-runtime-requirements.txt \
    && python -m pip install --no-cache-dir --no-deps --no-build-isolation \
        --require-hashes -r /build-inputs/application-gdal-requirements.txt \
    && SETUPTOOLS_SCM_PRETEND_VERSION_FOR_ECOSHARD=0.7.0+g6bd106862a2c \
        python -m pip install --no-cache-dir --no-deps --no-build-isolation \
        --require-hashes -r /build-inputs/application-ecoshard-requirements.txt \
    && python -m pip install --no-cache-dir --no-deps --no-build-isolation \
        --require-hashes -r /build-inputs/application-habitat-requirements.txt
COPY deployment/build-beneficiaries.py deployment/beneficiaries-source.json deployment/build-pyflwdir.py /build-inputs/
RUN python /build-inputs/build-pyflwdir.py /model-wheels \
    && python /build-inputs/build-beneficiaries.py --manifest /build-inputs/beneficiaries-source.json --output /model-wheels \
    && python -m pip install --no-deps --no-index /model-wheels/*.whl

FROM base
COPY --from=builder /usr/local/ /usr/local/
RUN python -c "from nhi_terrestrial_integrity_modeling.prepared_runner import run_habitat_condition"
RUN python -m venv --system-site-packages /test-venv \
    && /test-venv/bin/python -m pip install --no-cache-dir 'pytest==8.4.2'
