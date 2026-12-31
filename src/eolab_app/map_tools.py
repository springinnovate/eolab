"""Map tools offered by the workbench and their user-facing guidance."""

from eolab_app.tool_directory import RelatedGuidance, Tool

MAP_TOOLS = (
    Tool(
        kind="browser",
        id="histogram-placement",
        name="Raster histogram",
        description="Plot and filter raster values in a sampling box or selected polygons.",
        inputs=("Raster", "Sampling area"),
        outputs=("Histogram", "Statistics"),
        guidance=(
            "Show the rasters you need. For a new sample, choose Sampling box, set "
            "Box width in km and click the map to center it. For polygons already "
            "selected, choose Selected polygons and the Polygon layer if asked. They "
            "form one combined distribution per raster. In 1D, with at least two "
            "rasters in the sample, choose Compare side by side. This keeps the same "
            "sampling box or polygons. Choose a raster for X · Left and another for Y "
            "· Right. Each chart uses its own valid pixels. Choose Back to histogram "
            "to return. For paired values at the same locations, choose 2D if "
            "available. In 2D, Compare side by side shows each axis’s distribution "
            "for those pairs only. On a numeric 1D histogram, bars show the "
            "percentage of sampled pixels in each range. Check isolated bars against "
            "the units and missing data codes before excluding unusual values. Open "
            "Statistics to read Mean. Under Values on each chart, choose All to "
            "include valid zeros. NoData is excluded. Check what zero means. Suppose "
            "the depths are 0, 0, 2, 6 m and zero means dry. With All, the mean is 2 "
            "m across four pixels. With Nonzero, the mean is 4 m across the two wet "
            "pixels. Nonzero also keeps negative values. At least keeps values at or "
            "above the cutoff. At most keeps values at or below it. Check the "
            "included count. These choices change the chart, statistics and "
            "percentiles. Set range… zooms the chart only. Neither zoom nor filtering "
            "creates a map or hides pixels."
        ),
        related=RelatedGuidance(
            model_id="raster-calculator",
            version="1.0.0",
            text="To create a threshold map, enter the expression separately in Raster calculator.",
        ),
    ),
    Tool(
        kind="browser",
        id="point",
        name="Inspect point",
        description="Pick a map location to read available pixel values or feature attributes.",
        inputs=("Map location",),
        outputs=("Pixel values", "Feature attributes"),
        guidance=(
            "Choose Inspect point and click the map where you need a reading. Check "
            "the coordinates, layer name, observation date and units when shown. A "
            "raster reading describes the pixel at the click. A valid zero is a "
            "measurement. No data means a missing value. Outside raster means you "
            "clicked beyond the grid. If several features match, use Next and "
            "Previous to check which feature each set of attributes describes."
        ),
    ),
    Tool(
        kind="browser",
        id="heat-map",
        name="Heat map",
        description="Count the visible rasters that meet their cutoffs at each location.",
        inputs=("Visible rasters", "Cutoffs"),
        outputs=("Count of matching rasters",),
        instruction="Choose Show in Tools, then Heat map to temporarily replace the map display with counts of rasters meeting their cutoffs.",
    ),
    Tool(
        kind="browser",
        id="lasso",
        name="Lasso features",
        description="Open Lasso features, check the target vector layer or drawing, then draw around features on the map. Opening it does not draw a selection.",
        inputs=("Vector layer or drawing", "Lasso outline"),
        outputs=("Selected features",),
    ),
    Tool(
        kind="browser",
        id="raster-statistics",
        name="Raster statistics",
        description="Compare pixel values or area statistics across visible rasters and dates.",
        inputs=("Visible rasters or dates", "Sample area"),
        outputs=("Statistics by raster or date",),
        instruction="Choose Show in Tools, then Raster statistics. Check the sample area because a previous sample may resume.",
    ),
    Tool(
        kind="browser",
        id="vector-statistics",
        name="Vector layer statistics",
        description="Summarize numeric values across a vector layer.",
        inputs=("Vector layer", "Numeric field"),
        outputs=("Whole-layer statistics",),
        instruction="Choose Show in Tools, then Vector layer statistics to read a numeric field across the whole layer, including filtered-out features.",
    ),
)
