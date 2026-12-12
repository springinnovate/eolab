"""Receive a compact Processing request and its input documents in one request."""

import asyncio
from collections.abc import AsyncGenerator, AsyncIterator
from hashlib import sha256
from pathlib import Path
from typing import TypeVar

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

from eolab_app.drawings.models import DrawingFeatureCollection, DrawingName
from eolab_app.polygon_areas import SummaryPolygon
from eolab_app.processing.models import (
    MAX_STAGED_INPUT_BYTES,
    JobInputDocument,
    JobInputReference,
    OpaqueId,
)

RequestBody = TypeVar("RequestBody", bound=BaseModel)


class CapturedPolygonBoundary(BaseModel):
    """A model intersection's selected polygons and optional original layer name.

    Attributes:
        polygons: Selected geometries in source order, including an empty selection.
        name: Drawing name for run history when the submitting source supplies one.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    polygons: tuple[SummaryPolygon, ...]
    name: DrawingName | None = Field(default=None, exclude_if=lambda value: value is None)


async def input_lines(chunks: AsyncIterator[bytes], request_limit: int) -> AsyncGenerator[bytes, None]:
    """Read the request, ordered input IDs and one JSON line per attached source.

    Args:
        chunks: Request body chunks in transport order.
        request_limit: Byte limit for this operation's JSON request.

    Yields:
        A bounded request, its input IDs within 16 KiB and size-checked drawings.

    Raises:
        HTTPException: If a line exceeds its limit before JSON parsing.
    """
    line = bytearray()
    number = 0
    header_limits = (request_limit, 16 * 1024)
    async for chunk in chunks:
        start = 0
        while start < len(chunk):
            newline = chunk.find(b"\n", start)
            end = len(chunk) if newline < 0 else newline
            limit = (
                header_limits[number]
                if number < len(header_limits)
                else MAX_STAGED_INPUT_BYTES
            )
            if len(line) + end - start > limit:
                raise HTTPException(
                    413, f"This submission part exceeds {limit:,} bytes."
                )
            line.extend(memoryview(chunk)[start:end])
            if newline >= 0:
                number += 1
                complete = bytes(line)
                line.clear()
                yield complete
                del complete
            start = end + 1
    if line:
        yield bytes(line)


def prepare_drawing(
    body: bytes, reference: JobInputReference, path: Path
) -> JobInputDocument:
    """Validate and write the submitted features or captured boundary polygons.

    Args:
        body: Original document bytes, excluding the newline delimiter.
        reference: Input identity in the submitted model invocation.
        path: Private file assigned by the request handler.

    Returns:
        The validated source on disk, tied to its original transmitted checksum.

    Raises:
        HTTPException: The checksum, geometry or normalized input size is invalid.
        OSError: The request's temporary directory is unavailable.
    """
    if sha256(body).hexdigest() != reference.sha256:
        raise HTTPException(
            422, "The attached drawing does not match the selected input."
        )
    try:
        if reference.media_type == "application/json":
            document = CapturedPolygonBoundary.model_validate_json(body).model_dump_json().encode("utf-8")
        else:
            document = DrawingFeatureCollection.normalize_document(body).encode("utf-8")
    except ValidationError as error:
        raise HTTPException(
            422,
            error.errors(include_input=False, include_context=False, include_url=False),
        ) from error
    if len(document) > MAX_STAGED_INPUT_BYTES:
        raise HTTPException(413, "The drawing exceeds the private input size limit.")
    path.write_bytes(document)
    return JobInputDocument(reference, path)


class ModelInputStream:
    """Read source files only for private vector inputs declared by this job."""

    def __init__(
        self,
        chunks: AsyncIterator[bytes],
        directory: Path,
        request_limit: int,
    ) -> None:
        """Bind the request stream to its private temporary directory.

        Args:
            chunks: Incoming newline-delimited JSON.
            directory: Directory owned and removed by the HTTP request.
            request_limit: Byte limit for the operation before its attachments.
        """
        self.lines = input_lines(chunks, request_limit)
        self.directory = directory

    async def read_request(self, request_type: type[RequestBody]) -> RequestBody:
        """Validate the job request before reading its input attachments.

        Args:
            request_type: The same request model used without attachments.

        Returns:
            The validated job request from the first line.

        Raises:
            HTTPException: The first line is invalid for this operation.
        """
        try:
            return request_type.model_validate_json(await anext(self.lines, b""))
        except ValidationError as error:
            raise HTTPException(
                422,
                error.errors(
                    include_input=False, include_context=False, include_url=False
                ),
            ) from error

    async def receive_inputs(
        self, references: dict[str, JobInputReference]
    ) -> tuple[JobInputDocument, ...]:
        """Read each declared attachment exactly once after the job is validated.

        Args:
            references: Private sources required by the validated calculation.

        Returns:
            Request-owned files that can be committed with the job.

        Raises:
            HTTPException: Input IDs, source data or the number of attachments are invalid.
        """
        try:
            ids = TypeAdapter(list[OpaqueId]).validate_json(
                await anext(self.lines, b"")
            )
        except ValidationError as error:
            raise HTTPException(
                422, "Choose valid input IDs for the attached drawings."
            ) from error
        if not ids or len(set(ids)) != len(ids) or not references.keys() >= set(ids):
            raise HTTPException(
                422,
                "Each attached drawing must identify a distinct input of this job.",
            )
        documents = []
        for index, key in enumerate(ids):
            body = await anext(self.lines, b"")
            path = self.directory / str(index)
            reference = references[key]
            document = await asyncio.to_thread(prepare_drawing, body, reference, path)
            del body
            documents.append(document)
        if await anext(self.lines, None) is not None:
            raise HTTPException(422, "The submission contains an unexpected drawing.")
        return tuple(documents)
