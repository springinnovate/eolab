# EOLab UI writing guide

Write for someone investigating their data. Give them the words they need
to choose an action, understand what it includes and recognize the result.

Use shared terms for the same concepts across workflows. Examples show
how to name an effect wherever it occurs. They do not require a particular
screen or route. Preserve scientific distinctions when simplifying a label.
Check limits, dates and access promises against the responsible service.

[Voice and names](#voice-and-names) · [Files](#files) ·
[Catalog and map](#catalog-and-map) · [Map tools](#map-tools) ·
[Areas and selections](#areas-and-selections) · [Styles](#styles) ·
[Charts and dates](#charts-and-dates) · [Data tools](#data-tools) ·
[Runs](#runs) · [Drawings and sharing](#drawings-and-sharing) ·
[Access and administration](#access-and-administration) ·
[AskEO](#askeo) · [Feedback](#feedback) · [Review](#review)

## Voice and names

- Write **EOLab** as one word. Capitalize E, O and L. Use **AskEO**
  for the assistant. Carry those names through page titles, messages,
  accessible names, downloaded reports and help.
- Give a published map its author's title. Show a subtitle when the author
  provides one. A title can stand on its own.
- Use sentence case for headings, buttons, menu items and field labels.
  Keep proper names, units and formats recognizable, including **GeoTIFF**,
  **GeoJSON**, **GeoPackage**, **CSV** and **UTC**.
- Name a place or task with a short heading, such as **Map layers** or
  **Raster histogram**. Start an action with a verb, such as **Zoom to layer**.
  Use bare words or phrases for short labels. End full sentences with
  punctuation.
- Let a clear label stand alone. Add a line of help when it explains a
  choice, a consequence or how to interpret a result. Put longer details
  under descriptive headings so people can scan them.
- Use **choose** for a command, **select** for features and **enter** for
  text or a number. Use **click**, **drag** and **press** when the gesture
  matters. “Click the map” tells someone where a sample will come from.
- Use the same words for the same action across the map, dialogs,
  AskEO and help. Translate internal names into the layer, variable,
  date or action the person recognizes. Explain a technical term where it
  changes a choice.
- Use **you** for the person at the map and **your** for things they own,
  as in **Your uploads**. Use the names people gave their maps, layers,
  fields and runs. Keep exact field names and filenames where people need
  to match them to their data. In **Edit units and field names**, for example,
  explain that `field` identifies the original column and `display_name` is
  the label people see.

## Files

**Download** means “put a copy on my device.” **Export** describes the work
of creating data in a particular format. A tool can export a time series to
CSV. Label the action for getting that file **Download**, or **Download CSV**
when the format helps identify it.

| Word | Use it when | Example |
| --- | --- | --- |
| Download | The person gets a file, including one the browser creates on the spot. | **Download**, **Download GeoTIFF**, **Download CSV** |
| Prepare | EOLab starts making a file that will be available later. | **Prepare GeoTIFF** |
| Export | The task is to create data in a specific format, in EOLab or another application. | **Export area statistics over time (CSV)** |
| Save | An edit becomes part of a drawing, scenario or map. Name the audience when it matters. | **Save changes for everyone** |
| Copy | A link, code or value goes to the clipboard. | **Copy join code** |
| Upload | A file comes from the person's device. | **Upload edited CSV** |
| Import | EOLab reads specific content from a file. | **Import categories from CSV** |
| Apply | The previewed changes take effect on the target. | **Apply to this layer** |
| Replace | The new contents take the place of existing ones. | **Replace categories** |

**Downloading a raster**

Name the raster and area for **Download**. Distinguish **Visible map area**,
**Entire raster**, **Sampling box** and **Selected polygons**. Say when
the area was captured, for example “Area visible when you opened download
settings.” Use **Prepare GeoTIFF** to start preparation. Use
**Download GeoTIFF** when the file is ready.
**Recent downloads** lists earlier requests. If the file exceeds 1 GB,
use **Change area** to choose a smaller area.

**Editing field labels**

**Download prefilled CSV** → **Upload edited CSV** → **Preview changes** →
**Apply to this layer**. Give people **Discard preview** while they can still
leave the layer unchanged.

**Downloading a GeoPackage layer**

Use **Download** or, when a filter is active, **Download whole layer**.
Both save one GeoPackage with all the original features and fields.
The file size limit is 1 GB.

## Catalog and map

| Term | What it means |
| --- | --- |
| **Add data** | The starting point for bringing data onto the map. |
| **Catalog** | The collection of available datasets. **Search catalog** finds data. **Find a place** locates a place on the map. |
| **Result** | A match in a search, or the output of a calculation. Use **search results** or **run results** when both are in view. |
| **Dataset** | The data described in the Catalog. Use **Dataset details** for its description, coverage, dates and source. |
| **Source** | The original data behind a layer or calculation. Name the source when origin, resolution or access affects the choice. |
| **Provenance** | How a tool result or saved raster was made. Use this heading in run and layer details. |
| **Source datasets** | The original Catalog datasets used in the calculation, including those used by earlier runs. Use **Add to map** for an available action and **On map** for membership. |
| **Calculation settings** | The inputs and choices recorded for this result, such as a date range, statistic, area or heat map cutoffs. Include units. Identify private uploads here. |
| **Layer** | One entry in **Map layers**, with its own name, visibility, style and filter. Two layers can use the same dataset. |
| **Current layer** | The copy with the current marker in **Map layers**. Use **Make [layer name] current** for its name button. Reserve **Layer details** for the command that opens its information. |
| **Selected layers** | Map copies chosen for removal. Name the count and scope, for example **Remove 3** with the accessible name **Remove 3 selected layers from map**. Distinguish selected layers from selected features and the current layer. |
| **Raster** | A grid of pixels. Name the value and unit a pixel represents. |
| **Vector layer** | A set of features. A **feature** is one point, line or polygon. A **field** holds an attribute such as population. |

- Use **Add to map** for a source layer and **Show on map** for a chosen
  observation or tool result. In the Catalog, **On map** means the layer is
  already in the list, even when hidden. **Show all** and **Hide all**
  change visibility. **Remove from map** takes the layer out of the list.
- **Duplicate layer** makes another map entry. **Rename layer** changes its
  label. **Restore original name** brings the source name back. Name the
  ordering rule in **Sort layers**, as in **Sort by layer type**.
- Distinguish the source from the layer type. Use **From catalog**,
  **Copied from catalog**, **From user upload**, **User drawing**, **Shared drawing**,
  **Result of a run** or **From published map**. A copy of an upload or a run
  result keeps its original source label.
- **Pan map** moves the view. Name the target of a zoom with **Zoom to layer**,
  **Zoom to feature**, **Zoom to selection** or **Zoom to filtered features**.
- Use **Hide panel** when the context identifies the panel. Name the
  destination when bringing work back, for example **Show tools**. Use
  **Panel fading** and **Idle opacity** for settings that control fading.
- Name the destination after **Back**. Use **Close** for a window, **Cancel**
  for abandoning the current action and **Undo** for reversing a completed
  change. Distinguish **Cancel run** from stopping a status check. Name what
  someone can recover and how long the option lasts when it expires.
- Name what gets updated. **Refresh runs** updates run history. **Reload map**
  loads the map again. After a failed request, name what to retry, such as
  **Retry loading dates** or **Retry loading shared layers**.

## Map tools

Use **Tools** to find an operation, **Open views** to return to a named
subject and **View runs** to find submitted calculations and their results.
Identify a view by its subject, such as **April rainfall**, and include
the date, input or run name when needed to tell similar views apart.

Name the task first. Use a short description to explain the gesture, area
or question. **Open** alone is ambiguous when a person could view a result,
resume editing or activate a tool. Use **View result** for inspection,
**Resume tool setup** for editing and **Resume sampling** when the next map
gesture will sample again. Show the available keys beside their tools in
the toolbar. Use **backtick** in prose for the Pan map key and **Esc** for
cancellation or dismissal.

| Tool | Description |
| --- | --- |
| **Inspect point** | Click to read pixel values and find features at that location. |
| **Raster histogram** | Sample a box, selected polygons or a polygon layer. |
| **Lasso features** | Draw around features in one vector layer. |
| **Heat map** | See how many rasters meet their cutoffs at each location. |
| **Raster statistics** | Compare pixel values or area statistics across rasters and dates. |
| **Vector layer statistics** | Summarize a numeric field or analyze filtered features. |

**Pixel picker** follows the pointer. **Inspect point** keeps the clicked
location available for inspection. Use **Next** and **Previous** to move
between features at that location.

Call the tool **Heat map**. Use **Heat map mode** while it changes how the map
works, with **Edit cutoffs** and **Exit heat map** available. Explain a
**match** as a raster meeting its cutoff at that location. **Default cutoff**
sets a common percentile. People can override it for individual rasters.
**Minimum matches** sets the fewest matches to show. Distinguish zero matches
from missing data, which leaves the location unshaded. **Reference layers**
show vector features for context. Only rasters count toward the total.

## Areas and selections

Name the exact area whenever it changes the answer. Use **Drawn polygons**
for shapes someone drew. Keep the same name in setup, results, download
history and accessible names. For example, a captured **Visible map area**
keeps that name after the person moves the map.

| Choice | What the calculation uses |
| --- | --- |
| **Point** | The pixel at a clicked location in each raster. |
| **Sampling box** | The square centered on the clicked location. Give **Box width** in km. |
| **Visible map area** | The area in view. Say when EOLab captures it if the person can move the map afterward. |
| **Entire raster** | The raster's full extent, including the part beyond the screen. |
| **Selected polygons** | The polygons picked or lassoed in the chosen **Polygon layer**. Give the sampled layer's count, as in **Selected polygons (8)**. |
| **Polygon layer** | In **Raster histogram**, choose a layer to sample all polygons that match its active filter or the whole layer when unfiltered. Show **Filtered**, the matching and total counts and the conditions. |
| **Matching features** | The features that meet the layer's filter. |
| **Whole layer** | All features in the layer, including those outside a filter or selection. |

Use **Polygon layer** for drawings too.
When several layers are available, distinguish the total available across
layers from the count used for the chosen layer.

A **filter** sets criteria. A **selection** identifies particular features.
A lasso selects whole features that intersect the enclosed area and pass
the filter.
**Replace**, **Add** and **Remove** change membership. **Undo** restores
the previous selection. **Clear selection** clears the chosen features.
**Clear filter** removes the criteria. Use **Edit filter** for the criteria
and **Zoom to filtered features** for their extent. Distinguish **Apply
filter** to a layer from **Use filter** for the next analysis area. Name
what will change when both are possible.

Name the same layer in the Lasso picker and the map status. Mark its
row with the Lasso icon and the accessible description **Lasso active**.
Keep other layers' selected counts visible while using Lasso. Show the
selected total separately from the matches on the last lasso. For **Add** and **Remove**,
give the number that changed, as in “2 matched · 1 added · 1 already selected.”
Give counts for features fully inside the lasso when available. Use
**Inspect one feature** for a single member, **Analyze selected features**
for the set and **Compare features** for a comparison.

Consider a person who has selected three polygons.
A histogram combines the polygons into one distribution per raster.
**One statistic for the whole area** gives one value.
**Statistics for each polygon** gives each polygon its own result. Carry
that distinction into the table, chart and file.

## Styles

- Use **Layer style** for appearance, **Edit style** to change it and
  **Reset style** to return to the defaults. **Legend** explains the map.
- **Single color** applies one color. **Color field** chooses the attribute
  that drives the colors. Use **Categories** for exact values and
  **Numeric ranges** to group numbers into **classes**. **Continuous** shows
  a gradient.
- **Color palette** names a set of colors. Use **2D** on the histogram tab
  and **Compare in 2D** for a command that opens a **Paired raster histogram**.
  Label the pickers **X axis** and **Y axis**.
  Identify **Horizontal (X)** and **Vertical (Y)** next to the scales.
  **Color combination** names the pairing and **Color key**
  explains how to read it.
- Use **Low**, **Mid** and **High** for histogram percentile ranks and
  **L**, **M** and **H** on their plot markers. Distinguish the percentage
  from the estimated raster value. **Rescale map colors** names the effect
  on the map. **At least** and **At most** both include the cutoff.
- Give **Opacity** as a percentage in controls and validation messages.
  State the scale in file instructions when the CSV uses values from 0 to 1.
- For rasters, use **NoData** for missing data and **Unmapped values** for
  valid pixel values outside the defined categories. For vector layers,
  use **Other** for values outside the listed categories and **No value**
  for a missing field value. Treat zero as a number and transparency as a
  display choice.

## Charts and dates

Use **Summary** for the main result, **Table** for the underlying rows and
**Plot options** for presentation. Name chart choices directly, such as
**Line**, **Points**, **Bars** and **Stacked bars**.

- Identify the layer, variable, statistic, unit and date wherever people
  compare results. A short label like **Rainfall · May 2024 (mm)** works
  when the surrounding panel already identifies the dataset. Keep two
  measurements distinguishable even when they share a date.
- In the **Timeline**, an **Observation** can be a snapshot or a value for a
  period, such as monthly rainfall. A **Time range** covers a series of
  observations. **Statistic per pixel** explains how they become a single map.
  Use **Start (UTC)** and **End (UTC)** for ordinary ranges. When people
  choose observations by their period end times, use **First period end (UTC)**
  and **Last period end (UTC)**. Explain that each period covers the time
  from its start up to, but excluding, its end.
- Use **Save to Map layers** for the chosen date or range. Explain that
  the copy starts hidden and how to show it. With **Remember your workspace**
  on, the copy reopens in this browser for up to a year. Use **Saved · Private**
  for these layers, including heat maps.
- Use the precision the data supports. Include units on axes, table headings
  and inputs. Write **12 mm**, **3.5 km**, **42 ha**, **80%** and
  **95th percentile**. Match the unit to the quantity, such as runoff depth
  in mm and volume in m³.
- Label samples and estimates as such. Give the number of sampled pixels,
  excluded values, incomplete periods or reference area when they change
  how someone reads the result.
- In **Raster statistics**, show what each formula letter represents.
  Explain `mean(a)` as the average of valid pixels in the sample area and
  `pixelValue(a)` as the pixel at the last click. Keep an automatic name
  in step with the formula across the plot, table and CSV. Preserve a
  name the person entered.

## Data tools

Use **Data tools** for the collection, **tool** for the task someone chooses,
**Run tool** to start it and **View runs** for history and results. Use
**model** when explaining a scientific model and its assumptions.

Use a short name for scanning. Where more context is needed, spell out
the calculation or output. Keep the two forms recognizable as the same
task across search, setup, help and history.

| Short name | Calculation or output |
| --- | --- |
| Trace water flow | Upstream and downstream area |
| Sediment delivery (InVEST SDR) | Map erosion and sediment delivery with InVEST SDR |
| Runoff with more forest | Compare storm runoff with a forest scenario |
| Runoff upstream of an outlet | Compare storm runoff upstream of a selected outlet |
| Downstream statistics | Map downstream areas and summarize raster values |
| One statistic for the whole area | Calculate a raster statistic within an area |
| Statistics for each polygon | Calculate raster statistics for each polygon |
| Group polygons by field | Group polygons and calculate field statistics |
| Raster calculator | Raster calculator |
| Clip a raster | Clip a raster to an area |
| Ecosystem condition | Map ecosystem similarity to reference conditions |
| Monthly evapotranspiration | Map monthly actual evapotranspiration |
| Map a statistic for a period | Map a statistic per pixel for a time period |
| Area statistics over time | Export area statistics over time (CSV) |

Explain what goes in, what comes out and what affects interpretation.
For **Raster calculator**, name the output grid and resampling method.
**Ecosystem condition** gives a **similarity score from 0 to 1** relative
to reference conditions. Identify the mask by its purpose and source.

- **Uploaded reference mask** — 1 marks a reference site. Zero and NoData
  exclude a cell.
- **Catalog reference raster** — every valid, finite, nonzero value inside
  the analysis area marks a reference site, including negative values.
- **Output mask** — EOLab calculates scores only where the mask equals 1.

## Runs

A **run** is one execution of a tool with specific inputs. A **result** is
what it produced. A **job** is work in a queue. **All users’ jobs** gives
the scope of a queue count.

| Action | Effect to describe |
| --- | --- |
| **Resume tool setup** | Return to the inputs being edited. |
| **Check run** | Resend the original request. EOLab returns the existing run or starts one if the original request was lost. |
| **Duplicate with changes** | Start a new setup using an earlier run's inputs. |
| **Rename run** | Change the name that identifies this run in history. |
| **Show on map** · **Download** | Display a result as a layer or get its file. |
| **Download definition** · **Download run record** | Get the tool definition or the record of this particular run. |
| **Cancel run** | Request that active work stop. |
| **Keep for at least 7 days from today** | Give the minimum retention period and the day it counts from. |
| **Delete run and results** | Delete one run and its files, including outputs on the map. Offer **Undo** for 4 seconds. |
| **Delete my finished runs** | Explain permanent deletion for this browser session, including results on the map. Active runs continue. |

During setup, **Run name** identifies the run. **Use tool name** fills in
its default name. Tell people when the run name, date and time will also
identify their result files.

Use **Queued**, a named stage or **Running tool…**, then **Ready**.
Distinguish **Cancelling…** from **Cancelled**. Use **Interrupted** for
work that stopped unexpectedly and **Failed** for a reported failure.
Name what expired with **Results expired** or **Download expired**.
Use **Deleted** after removal.

## Drawings and sharing

- Use **New drawing layer** for a personal layer, **Rename layer** for
  changing its label and **Restore original name** for resetting it.
  Keep **Layer name**, **Polygon name** and **Your name** distinct.
- **Edit geometry** starts a new polygon or lets the person select a saved
  polygon to reshape. **View polygons** opens the list of saved polygons.
- Use **Close polygon** for a new outline and **Close and share** for a
  contribution. Explain who can see it before the person closes it.
  **Done drawing** leaves the tool. **Save changes** applies edits to
  an existing polygon.
- **Remove from map** offers **Undo** for 4 seconds and keeps personal drawings
  **on this device**. **Reset map** clears all personal drawings, including those
  off the map. **Undo reset** restores them until you add a layer or leave the page.
  Use **Delete drawing layer** for deleting the saved copy and offer
  **Download** before deletion.
- Use **Download** for a drawing layer, even when a filter is active.
  Explain that the GeoJSON file includes all saved polygons, including
  those hidden by a filter.
- Explain what **Share layer link** allows. For a personal drawing, anyone
  with the link can read all saved polygons, including hidden ones. The
  browser that created the drawing keeps editing rights.
- For a collaborative layer, **Share layer link** is an invitation. People
  can view saved contributions and join to draw. Each contributor edits
  their own polygons. Use **Shared layers**, **Invite contributors** and
  **Copy join code** for collaboration. Label the value **Join code**.
- In **Publish map**, **Publish a new map** creates new links. **Replace an
  existing map** uses its **Private edit link** and keeps its **Shared map link**.
  Name the map and show its fixed URL before **Save changes for everyone**.
  **Visitor access** sets what visitors can use. Give visitors the shared
  link. Explain that anyone with the private link can edit or delete the
  map. Drawings keep their own editing permissions.
- On a published map, **Reset to base map** restores the published view
  for one visitor. Identify layers **Added by you** separately from layers
  marked **Style changed**. Explain which layers leave the map and that
  uploaded files are kept.
- In **Planning**, a **planning tool** defines the available choices.
  An **intervention** is one choice, such as planting trees. A **scenario**
  records which intervention, if any, is assigned to each parcel. Use
  **Save planning tool**, **Open scenario** and **Save intervention**.

## Access and administration

Use **Access key** for permission to use protected data or tools,
**Map password** for a protected map and **Join code** for a shared layer.
Use **Enter access key** to open the form and **Use key** to submit it.
Spell out the full effect of **Forget all access keys in this browser**.

Use **Your uploads** for files the person has supplied. Explain who can see
the data, where it is stored and when it expires. For a GeoPackage layer,
each time someone chooses **Save changes** in **Edit geometry**, EOLab
stores a new private copy of the whole layer on the server for seven days. Only the uploading browser
can access it. Name the object being removed, whether it is a map layer,
an upload or a field.

Give operators the precise operation and target. **Scan folders** checks
configured data folders. Use **Error details** for specific scan failures
and **Download report** for a report file. In diagnostics, name the affected
service, such as GeoServer, and give details an operator can act on.
In **System status**, distinguish the shared **worker slots** used by all
requests from the **Processing workers** reporting their own activity.
**Container memory** includes native calculations. **Heap** refers to
GeoServer’s Java heap. A late report means a reading is missing.
In the map, describe the effect on the named layer and which actions
remain available. For example, distinguish a layer that needs an access
key from one that supports analysis only and one that failed to load.

## AskEO

For a new conversation with access granted, use
**What would you like to map, measure, or compare?** Use
**Enter your question…** in the field and **Send question** on the action.
**Waiting for an answer…** covers the wait until the answer starts.

When a key is required, show “AskEO requires an access key.”
Offer **Enter access key**. If the access check fails, offer **Check access again**.

Lead with the answer or a specific question that clarifies the request.
Name the datasets, area and dates behind a recommendation. Use the same
labels as the map for the next step. If a search comes up empty, say what
you looked for and where, for example “I couldn’t find rainfall data for
that area in 2021.”

Use **Geographic extent** for the outer bounds of a dataset when it has no
reviewed coverage. **Worldwide** describes the bounds and still allows gaps in
the data. Use **Unknown coverage** only when both are missing.

## Feedback

Match the message to the decision someone can make.

| Situation | What to show |
| --- | --- |
| An action has a visible result | Let the new layer, updated count, chart or saved name confirm the action. |
| A task needs an input | State the next useful step. “Add a raster layer, then click the map to sample it.” |
| Someone is waiting | Use one short status such as **Loading results…**. Show measured counts when available. Mark time estimates with **About** or **Within**. |
| A calculation finishes with an empty result | Say what the calculation found, such as “0 features match this filter.” |
| An earlier result is still visible | Identify the result on screen and the change that makes it out of date. |
| Access is required | Name the permission and offer the action. “AskEO requires an access key.” **Enter access key** |
| An action fails | Use **Error** as a heading when needed. Give the cause once and name the affected item. “Observation unavailable. Choose another time or retry loading the layer.” Use **Unknown error** when the cause is unavailable. |
| A specific recovery is available | Name the action and its scope, such as **Check access again** or **Retry failed rasters**. |

## Review

Read the words in the working screen, including the narrow layout. Check
the following before publishing.

- Can someone new tell what will happen from the label alone?
- Can they tell which layer, features, dates, people or files are affected?
- Does each line of help add information that changes a choice or explains
  a result? Does each status tell them something they still need to know?
- Can someone using a keyboard or screen reader identify the same action?
  Start the accessible name with the visible label and add context for
  repeated controls, as in **Edit filter** and **Edit filter for Rainfall**.
  Give icon buttons an action such as **Close AskEO**. Explain the
  effect of a shortcut when it matters. For example, with **Lasso features**
  waiting for the next stroke and focus on the map, **backtick** returns to
  **Pan map** and keeps the last completed selection.
- Do the result, chart, table and downloaded file agree on names, units,
  dates and which data they include?
