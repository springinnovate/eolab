package org.springinnovate.eolab.geoserver;

import java.io.IOException;
import java.net.URI;
import java.net.URISyntaxException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Locale;
import java.util.Set;
import org.geoserver.rest.RestBaseController;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

/** Expose a private read-only exact-layer probe through authenticated REST. */
@RestController
@RequestMapping(path = RestBaseController.ROOT_PATH + "/eolab/vector-reader-assessments")
public final class VectorReaderAssessmentController {
    private static final Path LOCAL_DATASETS = Path.of("/local-data/datasets");
    private static final Path SCAN_SOURCE_ROOT = Path.of("/scan-source");
    private static final Set<String> SUPPORTED_FORMATS =
            Set.of("shapefile", "geopackage");

    private final VectorReaderAssessmentService assessmentService;

    /** Create the controller over the deployed GeoTools service. */
    public VectorReaderAssessmentController() {
        this.assessmentService = new VectorReaderAssessmentService();
    }

    /**
     * Ask deployed GeoTools to open one exact mounted vector layer.
     *
     * @param sourceUri exact mounted file URI
     * @param sourceFormat explicit supported source format
     * @param layerName exact native layer identity
     * @return stable compatibility result without catalog mutation
     * @throws ResponseStatusException if any source identity field is invalid
     */
    @PostMapping(
            consumes = MediaType.APPLICATION_FORM_URLENCODED_VALUE,
            produces = MediaType.APPLICATION_JSON_VALUE)
    public VectorReaderAssessment assess(
            @RequestParam("sourceUri") String sourceUri,
            @RequestParam("sourceFormat") String sourceFormat,
            @RequestParam("layerName") String layerName) {
        if (sourceUri == null
                || sourceUri.isBlank()
                || !SUPPORTED_FORMATS.contains(sourceFormat)
                || layerName == null
                || layerName.isBlank()) {
            throw invalidSource();
        }
        Path sourcePath = resolveSource(sourceUri, sourceFormat);
        return assessmentService.assess(
                sourceFormat,
                sourcePath,
                layerName);
    }

    /**
     * Recognize only a direct file of an atomically published version.
     *
     * @param requested path supplied to the assessment endpoint
     * @param resolved real path after filesystem resolution
     * @return whether the local source matches its shard without following links
     */
    static boolean isPublishedCopy(Path requested, Path resolved) {
        if (!requested.equals(resolved) || !resolved.startsWith(LOCAL_DATASETS)) {
            return false;
        }
        Path relative = LOCAL_DATASETS.relativize(resolved);
        if (relative.getNameCount() != 3) {
            return false;
        }
        String version = relative.getName(1).toString();
        return version.matches("[a-f0-9]{64}")
                && version.startsWith(relative.getName(0).toString())
                && relative.getName(0).toString().length() == 2;
    }

    /**
     * Confine a vector URI to the scan mount or a published local file set.
     *
     * @param sourceUri candidate file URI
     * @param sourceFormat explicit supported format
     * @return canonical existing file on an approved read-only mount
     * @throws ResponseStatusException if the mounted source contract fails
     */
    private static Path resolveSource(String sourceUri, String sourceFormat) {
        try {
            URI uri = new URI(sourceUri.trim());
            if (!"file".equals(uri.getScheme())) {
                throw invalidSource();
            }
            Path requested = Path.of(uri);
            Path sourcePath = requested.toRealPath();
            String filename = sourcePath.getFileName().toString().toLowerCase(Locale.ROOT);
            boolean validSuffix = "shapefile".equals(sourceFormat)
                    ? filename.endsWith(".shp")
                    : filename.endsWith(".gpkg");
            if (!(isPublishedCopy(requested, sourcePath)
                    || sourcePath.startsWith(SCAN_SOURCE_ROOT.toRealPath()))
                    || !Files.isRegularFile(sourcePath)
                    || !validSuffix) {
                throw invalidSource();
            }
            return sourcePath;
        } catch (IllegalArgumentException | IOException | URISyntaxException error) {
            throw invalidSource(error);
        }
    }

    /**
     * Build the public bad-request response for an invalid vector identity.
     *
     * @return bad-request exception with no filesystem detail
     */
    private static ResponseStatusException invalidSource() {
        return new ResponseStatusException(
                HttpStatus.BAD_REQUEST,
                "Vector assessment requires an exact mounted source layer");
    }

    /**
     * Build the public bad-request response while retaining its internal cause.
     *
     * @param cause URI or filesystem validation failure
     * @return bad-request exception with no filesystem detail
     */
    private static ResponseStatusException invalidSource(Exception cause) {
        return new ResponseStatusException(
                HttpStatus.BAD_REQUEST,
                "Vector assessment requires an exact mounted source layer",
                cause);
    }
}
