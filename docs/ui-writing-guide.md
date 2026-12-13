# EOLab UI writing guide

Write for someone with a map open and a question about their data. Give them
the words they need to choose an action, understand what it includes and
recognize the result.

[Voice and names](#voice-and-names) · [Files](#files) ·
[Catalog and map](#catalog-and-map) · [Map tools](#map-tools) ·
[Areas and selections](#areas-and-selections) · [Styles](#styles) ·
[Charts and dates](#charts-and-dates) · [Data tools](#data-tools) ·
[Runs](#runs) · [Drawings and sharing](#drawings-and-sharing) ·
[Access and administration](#access-and-administration) ·
[Ask EOLab](#ask-eolab) · [Feedback](#feedback) · [Review](#review)

## Voice and names

- Write **EOLab** as one word. Capitalize E, O and L. Use **Ask EOLab**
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
  Ask EOLab and help. Translate internal names into the layer, variable,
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
| Download | The person gets a file, including one the browser creates on the spot. | **Download raster**, **Download polygons**, **Download CSV** |
| Prepare | EOLab starts making a file that will be available later. | **Prepare GeoTIFF** |
| Export | The task is to create data in a specific format, in EOLab or another application. | **Export area statistics over time (CSV)** |
| Save | An edit becomes part of a drawing, scenario or map. Name the audience when it matters. | **Save changes for everyone** |
| Copy | A link, code or value goes to the clipboard. | **Copy join code** |
| Upload | A file comes from the person's device. | **Upload edited CSV** |
| Import | EOLab reads specific content from a file. | **Import categories from CSV** |
| Apply | The previewed changes take effect on the target. | **Apply to this layer** |
| Replace | The new contents take the place of existing ones. | **Replace categories** |

**Downloading a raster**

Use **Download raster** in the tools list. In a raster's layer menu, the
layer supplies the context for **Download**. In the download window,
**Visible map area** means the area in view when it opened. **Entire raster** covers
the full extent at the original resolution. Use **Prepare GeoTIFF** to start
the work and **Download GeoTIFF** when the file is ready.

**Editing field labels**

**Download prefilled CSV** → **Upload edited CSV** → **Preview changes** →
**Apply to this layer**. Give people **Discard preview** while they can still
leave the layer unchanged.

## Catalog and map

| Term | What it means |
| --- | --- |
| **Add data** | The starting point for bringing data onto the map. |
| **Catalog** | The collection of available datasets. **Search catalog** finds data. **Find a place** locates a place on the map. |
| **Result** | A match in a search, or the output of a calculation. Use **search results** or **run results** when both are in view. |
| **Dataset** | The data described in the Catalog. Use **Dataset details** for its description, coverage, dates and source. |
| **Source** | The original data behind a layer or calculation. Name the source when origin, resolution or access affects the choice. |
| **Layer** | One entry in **Map layers**, with its own name, visibility, style and filter. Two layers can use the same dataset. |
| **Raster** | A grid of pixels. Name the value and unit a pixel represents. |
| **Vector layer** | A set of features. A **feature** is one point, line or polygon. A **field** holds an attribute such as population. |

- **Add to map** adds a layer. **On map** means the layer is already in the list,
  even when hidden. **Show on map** displays a chosen observation or result.
  **Show all** and **Hide all** change visibility. **Remove from map**
  takes the layer out of the list.
- **Duplicate layer** makes another map entry. **Rename layer** changes its
  label. **Restore original name** brings the source name back. Name the
  ordering rule in **Sort layers**, as in **Sort by layer type**.
- **Pan map** moves the view. Name the target of a zoom with **Zoom to layer**,
  **Zoom to feature**, **Zoom to selection** or **Zoom to filtered features**.
- Use **Hide panel** on either open panel. Give the way back a destination,
  **Show map panel** or **Show tools**. Use **Panel fading** for the setting
  and **Idle opacity** for the amount that stays visible.
- **Back** returns to the previous task. **Close** dismisses a window.
  **Cancel** stops the current action. **Undo** reverses a completed change.
  Say what someone can recover and how long the option lasts when it expires.
- Name what gets updated. **Refresh results** repeats the search.
  **Refresh dates** checks which observations are available for a dataset.
  **Refresh list** updates **Shared layers**. **Refresh runs** updates run
  history. **Reload map** loads the map again.

## Map tools

In **Choose a tool**, name the task first. Use the short description to
explain the gesture, the area or the question it answers.

| Tool | Description |
| --- | --- |
| **Inspect point** | Click to read pixel values and find features at that location. |
| **Raster histogram** | Sample around a clicked location or inside selected polygons. |
| **Lasso features** | Draw around features in one vector layer. |
| **Heat map** | See where important features overlap across layers. |
| **Raster statistics** | Compare pixel values or area statistics across rasters and dates. |
| **Vector layer statistics** | Summarize a numeric field or analyze filtered features. |

**Pixel picker** follows the pointer. **Inspect point** keeps the clicked
location available for inspection. Use **Next** and **Previous** to move
between features at that location.

Call the tool **Heat map**. Use **Heat map mode** while it changes how the map
works, with **Edit cutoffs** and **Exit heat map** available. Explain a
**match** as a raster meeting its cutoff at that location. **Default cutoff**
sets a percentile for each raster. **Minimum matches** sets how many rasters
must qualify for a location to be shaded. Distinguish zero matches from
missing data, which leaves the location unshaded.

## Areas and selections

Name the exact area whenever it changes the answer. Use **Drawn polygons**
for shapes someone drew and **Combined polygon area** when several polygons
form one analysis area.

| Choice | What the calculation uses |
| --- | --- |
| **Point** | The pixel at a clicked location in each raster. |
| **Sampling box** | The square centered on the clicked location. Give **Box width** in km. |
| **Visible map area** | The area in view. Say when EOLab captures it if the person can move the map afterward. |
| **Entire raster** | The raster's full extent, including the part beyond the screen. |
| **Selected polygons** | The chosen shapes in the named **Polygon layer**. Show the count when known, as in **Selected polygons (8)**. |
| **Matching features** | The features that meet the layer's filter. |
| **Whole layer** | All features in the layer, including those outside a filter or selection. |

A **filter** sets criteria. A **selection** identifies particular features.
A lasso selects whole features that intersect the outline and pass the filter.
**Replace**, **Add** and **Remove** change membership. **Undo** restores
the previous selection. **Clear selection** clears the chosen features.
**Clear filter** removes the criteria. In **Filtered layers**, use
**Edit filter** for the criteria and **Zoom to filtered features** for their extent.

Use **Lasso active** to mark the target layer. Show the total selected
separately from how many fell inside or crossed the last outline. Use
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
- **Color palette** names a set of colors. Use **Compare in 2D** to open a
  **Paired raster histogram**. Label each raster **Horizontal (X)** or
  **Vertical (Y)**. **Color combination** names the pairing and **Color key**
  explains how to read it.
- Give **Opacity** as a percentage in controls and validation messages.
  State the scale in file instructions when the CSV uses values from 0 to 1.
- Use **NoData** for missing raster data, **Unmapped values** for valid
  values outside the defined categories and **No value** for a missing
  field value. Treat zero as a number and transparency as a display choice.

## Charts and dates

Use **Summary** for the main result, **Table** for the underlying rows and
**Plot options** for presentation. Name chart choices directly, such as
**Line**, **Points**, **Bars** and **Stacked bars**.

- Identify the layer, variable, statistic, unit and date wherever people
  compare results. A short label like **Rainfall · May 2024 (mm)** works
  when the surrounding panel already identifies the dataset. Keep two
  measurements distinguishable even when they share a date.
- In the **Timeline**, an **Observation** is one measurement at a date or
  time. A **Time range** covers a period. **Statistic per pixel** explains
  how observations become a single map. Label time boundaries **Start (UTC)**
  and **End (UTC)** when the inputs use UTC.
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

Give each tool a short name people can scan. Use the setup title to spell
out the calculation or output. Keep these pairs together when writing help
or linking to a tool.

| In Data tools | In setup |
| --- | --- |
| Trace water flow | Upstream and downstream area |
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
For example, **Ecosystem condition** gives a **similarity score from 0 to 1**
relative to reference conditions. For a reference-site mask, say that 1
includes a cell and 0 and NoData exclude it. For **Raster calculator**, say
which output grid and resampling method the calculation uses.

## Runs

A **run** is one execution of a tool with specific inputs. A **result** is
what it produced. A **job** is work in a queue. **All users’ jobs** gives
the scope of a queue count.

| Action | Effect to describe |
| --- | --- |
| **Resume tool setup** | Return to the inputs being edited. |
| **Check run** | Find out whether a request with those inputs started when confirmation was interrupted. |
| **Duplicate with changes** | Start a new setup using an earlier run's inputs. |
| **Rename run** | Change the name that identifies this run in history. |
| **Show on map** · **Download** | Display a result as a layer or get its file. |
| **Download definition** · **Download run record** | Get the tool definition or the record of this particular run. |
| **Cancel run** | Request that active work stop. |
| **Keep for at least 7 days from today** | Give the minimum retention period and the day it counts from. |
| **Delete run and results** | Name both the history entry and the files being deleted. |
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

- Use **New drawing layer** to start a drawing and **Add polygon** for
  each shape. Distinguish unfinished edits from saved polygons. Say
  **on this device** when that is where the copy lives. Offer
  **Download polygons** before someone removes their only copy.
- Name the scope of **Download polygons** and **Share layer link** for a
  drawing. Both include all saved polygons, including those hidden by a
  filter. A download gives the person a GeoJSON file. A layer link gives
  anyone with the link read access. The browser that created the saved
  drawing keeps editing rights.
- Use **Shared layers** for collaboration. **Invite contributors** and
  **Copy join code** help people join a layer. Label the value **Join code**.
  Explain that contributors can see everyone's saved polygons and edit their own.
- **Publish map** creates a map for visitors. **Visitor access** sets what
  they can use. Give visitors the **Shared map link**. Explain who can edit
  with the **Private edit link** and who will see changes before the editor
  chooses **Save changes for everyone**.
- In **Planning**, a **planning tool** defines the choices, a **scenario**
  groups proposed changes and an **intervention** records a change to a
  parcel. Use **Save planning tool**, **Open scenario** and **Save intervention**.

## Access and administration

Use **Access key** for permission to use protected data or tools,
**Map password** for a protected map and **Join code** for a shared layer.
Use **Enter access key** to open the form and **Use key** to submit it.
Spell out the full effect of **Forget all access keys in this browser**.

Use **Your uploads** for files the person has supplied. Explain who can see
the data, where it is stored and when it expires. For example, **Edit geometry**
changes a copy. **Save changes** keeps it in this browser's private uploads
for seven days. Name the object being removed, whether it is a map layer,
an upload or a field.

Give operators the precise operation and target. **Scan folders** checks
configured data folders. Use **Error details** for specific scan failures
and **Download report** for a report file. In diagnostics, name the affected
service, such as GeoServer, and give details an operator can act on.
In the map, describe the effect on the named layer and which actions
remain available. For example, distinguish a layer that needs an access
key from one that supports analysis only and one that failed to load.

## Ask EOLab

Open with **What would you like to map, measure, or compare?** Use
**Enter your question…** in the field and **Send question** on the action.
**Waiting for an answer…** covers the wait until the answer starts.

Lead with the answer or a specific question that clarifies the request.
Name the datasets, area and dates behind a recommendation. Use the same
labels as the map for the next step. If a search comes up empty, say what
you looked for and where, for example “I couldn’t find rainfall data for
that area in 2021.”

## Feedback

Match the message to the decision someone can make.

| Situation | What to show |
| --- | --- |
| An action has a visible result | Let the new layer, updated count, chart or saved name confirm the action. |
| A task needs an input | State the next useful step. “Add a raster layer, then click the map to sample it.” |
| Someone is waiting | Use one short status such as **Loading results…**. Show measured counts when available. Mark time estimates with **About** or **Within**. |
| A calculation finishes with an empty result | Say what the calculation found, such as “0 features match this filter.” |
| An earlier result is still visible | Identify the result on screen and the change that makes it out of date. |
| Access is required | Name the permission and offer the action. “Ask EOLab requires an access key.” **Enter access key** |
| An action fails | Use **Error** as a heading when needed. Give the cause once and name the affected item. “Observation unavailable. Choose another time or use Refresh dates.” Use **Unknown error** when the cause is unavailable. |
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
  Give icon buttons an action such as **Close Ask EOLab**. Explain the
  effect of a shortcut when it matters. For example, **Esc** returns to
  **Pan map** and keeps the last completed selection.
- Do the result, chart, table and downloaded file agree on names, units,
  dates and which data they include?
