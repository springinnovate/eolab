# EOLab interface design

People need to find data, compare layers, define an analysis and interpret
its results without losing track of the subject. Before acting they should
know **what will change, which objects it affects, when it takes effect
and how to recover**.

[Application model](#application-model) ·
[Information architecture](#information-architecture) ·
[Workspace priorities and information density](#workspace-priorities-and-information-density) ·
[Visual rules](#visual-rules) · [Implementation boundaries](#implementation-boundaries) ·
[Foundational roles](#foundational-roles) · [Compositions](#compositions)

These are design targets for new and redesigned workflows, including
published maps, administration and narrow layouts. The roles describe
controls and combinations without requiring a particular set of screens.
Choose the arrangement that makes the effects in
[UI_ARCHITECTURE.md](UI_ARCHITECTURE.md) easiest to predict. Keep control
meanings consistent. Adapt layout and density to the task, available space
and input method.

## Application model

EOLab is a professional scientific GIS application organized around one
persistent, unified workbench. The map is the default primary working
view. Prefer conventions familiar to users of QGIS, ArcGIS Pro and
desktop IDEs where they fit EOLab's requirements.

Use these distinctions when deciding where something belongs.

- **Workbench and workspace.** The workbench provides the stable application
  structure. The workspace is the context open in it, including the map,
  revision and author or visitor access. Changing views keeps that context.
- **Objects and documents.** Organize objects by their relationships.
  A Catalog source can have several copies in Map layers. A run owns its
  results. A document is the content someone opens or edits as a unit,
  such as a map or tool setup. Its identity and lifetime are independent
  of how it is displayed. Opening it implies no promise of storage.
- **Working view.** Present a named subject in the main working area.
  Views can share the area or use it in full. Identify open views by
  their subjects so people can return directly to a particular one.
- **Panel.** Keep a collection or set of controls within reach alongside
  the work. Provide persistent access to the Catalog where permitted,
  even when its panel is hidden.
- **Inspector.** Show properties and actions for a clearly named object.
  Make clear whether it follows the current item in a collection or
  stays with a particular object.
- **Tool.** Support an operation with its own inputs or map interactions.
  Show its target and what will happen on the next gesture or submission.
- **Command.** Invoke one action on a known target. Opening a tool setup
  and choosing **Run tool** are separate commands.

Discovering data, analyzing measurements, configuring calculations and
reviewing results can be parts of one investigation. An activity alone
does not justify an application mode or top-level destination. For
example, someone can open a dataset from the Catalog panel in a full
view, then browse other sources in the panel without changing the open
dataset, map layers or calculation inputs.

## Information architecture

Organize the workbench around the objects people use. A dataset can
have several observations. A source or observation can have several
independently styled map layers. A tool setup names inputs and scope.
A submitted run owns its settings and outputs. A raster or vector
output can become a layer or a compatible input to another operation.

| Starting point | What belongs here |
| --- | --- |
| **Add data** beside **Map layers** | Browse the Catalog, uploads, drawings and shared layers. Open dataset details independently of adding a layer. |
| **Map layers** and the map | Organize copies, control visibility and inspect a layer. Keep actions for a feature, selection or sample with that subject. Provide a route from a copy to its source or producing run. |
| Top commands and **Tools** | Put frequent actions at the top. Offer a searchable list of available tools without requiring a selection. Include the **Data tools** library for calculations and models. A contextual shortcut opens the same operation with a named target. |
| **Open views** | Return directly to a named subject, including the unfinished setup. Keep the list available on demand. |
| **View runs** | Find submitted work, recover from a failure and revisit settings or outputs even after a result view closes. |
| Map and object commands | Keep publishing with the map, sharing a layer with that layer and saving an edit with its editor. Show the audience, included data and any limits on reopening it. |

Present raster and vector choices by the input the operation needs.
Show where the data came from, including the Catalog, an upload or a
run, when it helps distinguish choices or explains access or expiry.
Keep eligibility with the operation and source owners. Opening a layer
does not extend its lifetime or grant permission to share it.

Keep comparisons with the scientific operation that gives them meaning.
For example, **Compare in 2D** pairs raster cells, **Compare features**
compares selected records and **Raster statistics** can compare
observations over time. Expanding a plot or table keeps its subject,
sample and units. A comparison needs no separate application mode.

Use the same organization for the full application and the permitted
subset in a published map. Keep system status and authenticated site
administration under their existing access rules.

## Workspace priorities and information density

Design for desktop and laptop workspaces, including smaller windows,
split screens, tablets and browser zoom. Phones are outside EOLab’s
design and acceptance scope. Avoid phone-specific layouts, controls
and test requirements. Keep keyboard access, readable text and usable
targets at narrower working widths.

Design for sustained, iterative investigation with dozens of layers,
multiple datasets and several analyses in progress. Allocate space by
how often people interact with something, how long they use it and what
they must see together. Every persistent element must justify the space
it takes from the rest of the workbench.

- **Keep visible together.** During spatial investigation the map and
  layer stack form the primary working surface. Keep both usable at once.
  Show layer identity, visibility, the current copy and the active map
  gesture. Keep the evidence being checked in view for as long as the
  person needs to relate it to the map.
- **Keep within immediate reach.** Make visibility, styling, legends,
  histograms and statistics easy to reach for the intended layer.
  A frequent command can stay available without displaying all its
  settings. Keep unfinished work and available results directly
  reachable by name.
- **Retain while hidden.** State can outlive its screen space. A Catalog
  search, unfinished setup or earlier result need not occupy space while
  someone inspects layers. Follow the
  [interaction rules](UI_ARCHITECTURE.md#state-and-authority) for what
  remains valid and where people return.
- **Give detailed work room deliberately.** A compact histogram can
  support repeated style adjustments. Comparing distributions, reading
  a wide table, editing a complex setup or examining source metadata
  may warrant the main working area. Let people choose that transition
  and return directly to the same investigation.

Keep the map, layer rows and repeated controls spatially stable. Changing
the inspected layer, loading a result or showing a longer name should
not shift, obscure or replace the working surface. Keep the subject,
scope and units legible as the evidence changes.

Evaluate the whole layout at representative window sizes. Account for
the combined width and height of navigation, headings, toolbars, panels,
legends and status information. Measure the unobstructed map and count
fully visible layer rows separately from headings. Check both before
and during inspection. Preserve readable labels, focus and usable targets.

### Desktop workbench regions

Use these default locations during spatial investigation. Show each
region for as long as its contents are needed. A detailed view can
occupy the center when the user opens it.

| Region | Responsibility |
| --- | --- |
| Left | Map layers, temporary Catalog access, and details for the dataset or layer being inspected |
| Center | Geographic investigation |
| Right | Map tools, analysis results, configuration and interpretation |
| Top | Commands and frequently used tools |
| Bottom | Compact status and contextual information |

Keep **Add data** with **Map layers**. Open **Dataset details** beside
the Catalog results and **Layer details** beside the layer list. Reuse
the same pane for a related source. Keep the originating list and its
scroll position available when comparing records. On a narrower display,
give the results and metadata priority over the layer stack and map.

Put the **Layer details** information button beside the **Map layers**
count. Show it as pressed while inspecting a layer or its source. Keep
the names in reach so people can compare copies without reopening the
menu. Keep a histogram visible alongside the documentation when space
permits. Put an unfinished calculator away during inspection so
a temporary change in map width cannot become the area of a new run.
Restore the draft or result on return.

### Acceptance scenario — repeated layer inspection

Open a map with several dozen layers across multiple datasets, a mixture
of visible and hidden copies, several open activities and an unfinished
calculation. Scroll into the stack. Click raster and vector names and use
Up and Down. Check that the current row is clear and the map stays in
place with no tool or panel opening. Open **Layer details** in the
header. Repeat the same steps and check the title, properties, inspected
row and focus at each step. Follow a source, then choose another copy
and check its own layer details appear. Close details and check that
ordinary navigation leaves it closed. Then open a histogram explicitly.
Alternate between nearby rasters over the same area, toggle visibility,
check statistics, adjust one copy's style, pan and zoom, then repeat.

Check that each change is possible with the map and stack in view. The
user should not have to recover a lost row, reposition the map or reopen
the same inspection controls between layers. Check that the evidence
identifies the right layer and area. Open a detailed comparison, return
to the latest map extent and place in the stack, then resume the setup
with its inputs intact.

Check these controls in the affected parts of the workflow. Keep
occasional controls available on demand so they do not take space from
the map and stack throughout the investigation.

| Task | What a person must be able to reach |
| --- | --- |
| Organize layers | Rename, restore the original name, duplicate, remove, Undo, zoom to a layer and sort. Move a layer across groups by dragging or using the keyboard. Omit the numbered position picker. |
| Inspect a location | Read the **Pixel picker** while hovering. Use **Inspect point** to see pixel values and intersecting features, inspect attributes, step through overlaps and zoom to a feature. |
| Choose a histogram area | Show **Sampling box**, **Selected polygons** and **Polygon layer** together as radio choices. Resize the box by slider, exact width or Alt+scroll. Choose the polygon source from a dropdown and see the active filter and count. |
| Inspect distributions | Scan the multi-layer overview, retry a failed layer and inspect a distribution. Show bin width, Linear, Log and Auto scales, range zoom and reset, percentiles and filters. Show one 0–100 scale per continuous distribution or paired axis. Keep Low, Mid and High drag labels separate and stationary as the marks move to their true ranks. Support arrow keys and exact percentage entry. Show estimates in raster units. Group mutually exclusive value filters and bar scales separately. Keep map color rescaling an independent checkbox below each scale. Toggle and copy minimum, mean, median and maximum on the plot. |
| Compare rasters | Reach **Compare in 2D** from the histogram. Read paired bins, marginal distributions and the color key. Identify and swap axes, inspect a map point and expand the comparison. |
| Analyze measurements | Edit formulas and multiple statistics, examine a time series, adjust plot options, rank results, read the underlying table and download CSV. |

In **Map layers**, keep the current marker, selected row treatment and
keyboard focus ring distinguishable when all three coincide. A selection
can span rows while a histogram stays on a different, current raster.
Shade every selected row. Show checkmarks beside selected layer names
only when two or more layers are selected. Keep the right edge for
the layer being inspected, whether or not it is selected.
Use the existing footer for a counted **Remove** command. Keep **Show all**
and **Hide all** scoped to the whole stack. Retain individual removal in
**More actions** and omit a permanent × on desktop rows. Use one compact
Undo for the set. Check the same dense stack before and after selection,
removal and recovery for stable row height, scroll position and map size.

### Hierarchy and placement

Organize work around the object, question and decision. Combine steps
that need the same evidence. Separate actions with different targets,
lifetimes or consequences.

- **Put commands where their scope is clear.** Workspace actions stay in
  stable locations. Put object actions with the object, gesture controls
  near the map and commit actions with the inputs being committed. Keep
  frequent actions visible and keyboard accessible. Group occasional
  commands by purpose. Keep destructive commands distinct from dismissal.
- **Adapt to narrow screens.** Prioritize the working surface, its
  target and a named return path. Keep the active tool within reach.
- **Spend space on distinctions.** Lead with the subject and primary
  value or choice. Show the date, source, filter or count that tells two
  similar objects apart. Put secondary settings and explanations behind
  disclosure. Keep warnings and scope changes visible before commitment.

### Show independent states

| Where | What to make visible |
| --- | --- |
| Map layers | Highlight the current copy. Mark the inspected copy at its right edge while reading its details or source. Inspection alone never changes the current copy or selects a layer for removal. Show a separate focus ring. A crossed eye and accessible name identify a hidden layer. Keep it readable and distinguish it from a disabled action. |
| Catalog | Use **On map** for retained copies. Show how many are visible, for example **2 on map · 1 visible**. Name the copy a command affects. |
| Inspector and task | Identify the inspected object in the heading. Keep the tool target near the map gesture and each input's inclusion and capture timing beside the choice. |
| Results | Show the sample or run, its scope and freshness alongside the presentation choice. Keep units, precision and full values accessible across views. |

### Choose a surface

| Need | Use |
| --- | --- |
| Inspect or edit repeatedly alongside the work | Stable controls for the duration of the inspection, with a named subject and a way to return |
| Compare many values, dates or runs | Give the plot or table room for aligned comparison, with the relevant controls nearby |
| Reveal optional settings under the same heading | An expandable section. Keep independent sections open together. |
| Navigate to deeper details | A named destination with a trailing right chevron and a return action |
| Choose a value | Visible choices for a short set, a dropdown for a finite list or a searchable field for many values |
| Execute one predictable command | A verb-labeled button. Keep frequent actions visible. |
| Offer secondary commands for an object | A visible More actions button and the equivalent contextual menu where supported |
| Edit a few anchored values | A popover with an explicit live or staged effect |
| Resolve a blocking decision or finish a bounded transaction | A dialog with a clear consequence and exit. Keep routine inspection nonmodal. |

## Visual rules

- **Density.** Use aligned rows, split panes, compact toolbars, ruled
  sections and shared label and value columns. Align repeated icons and
  controls even when a row lacks an action. Use indentation for hierarchy.
  Avoid nested cards, decorative gradients, oversized headings and large
  empty margins. Reserve ramps and gradients for data encodings.
- **Desktop dialogs.** Use a compact title row and a ruled action row.
  Keep the target and consequences visible. Give long previews the
  scrolling space between them. Keep the safe exit reachable at zoom.
- **States.** Keep hover, press, current row, checked, mixed, hidden,
  read-only, disabled, pending, invalid and stale distinguishable. Pair
  color with shape, label or state. A persistent selection edge and a
  separate focus ring can coexist. Reserve scientific color scales for
  data. Identify selected features outside the map and on it where possible.
- **Commands.** A filled button marks at most one principal action in
  the current context. Use a verb and target for immediate actions. Append
  an ellipsis to the base label when completion needs further input or
  confirmation. Three horizontal dots alone mean **More actions**.
  A leading chevron points right when collapsed and down when expanded.
  A trailing down arrow inside a choice field opens its choices.
- **Access.** Provide keyboard access and visible focus. Keep a visible
  route to contextual and drag actions. Use native controls where possible.
  Label icon buttons and give repeated controls a target.
- **Feedback.** Show loading, empty, no matches, access required, partial,
  stale, failed and ready states distinctly. Explain unavailable actions
  where a person can resolve them. Keep errors near the cause with a next
  step. Identify older results while replacements load. Do not show a
  successful empty result as a failure.

### Desktop scale

Use these defaults in CSS pixels at normal zoom. Scale text with user
settings. Grow rows and targets for wrapping, zoom and input method.
Use shared styles that achieve these targets. Gain space by removing
redundant controls before reducing type size.

| Element | Default |
| --- | --- |
| Type | System sans, regular 400 and semibold 600. Use tabular numbers for measurements and monospace for expressions. |
| Font size and line height | 13/18 for controls and values, 12/16 for supporting text, 14/20 for section titles, 16/22 for window titles. |
| Spacing | 4 between icon and label, 8 between controls, 12 inset, 16 between sections or per hierarchy level. |
| Rows and targets | 28 minimum for controls and single rows, 44 for two lines. Compact rows may use 24 for fine pointers. Give coarse pointers at least 44 × 44. |
| Icons and edges | 16 px glyphs in full control targets, 1 px separators, 2 px focus rings visible over imagery, square pane edges. |
| Alignment | Align labels and editors across rows. Right-align comparable numbers and put units beside fields or in column headings. |

## Implementation boundaries

Role names describe what a person should recognize. No corresponding
class, module or framework is required. A native control can fulfill a
role. Independent implementations can honor the same design. A shared
surface can present operations from multiple owners without taking over
their policies.

### Four cases where the distinction matters

| Design family | Feature example | Keep consistent | Keep with the feature |
| --- | --- | --- | --- |
| `ObjectTree` | `LayerTree` in Map layers | Row geometry, identity cues, focus, disclosure and action placement | Map layer keys, drawing order, visibility, inline rename, style, lasso target, undo and available actions |
| `ObjectTree` | `CatalogTree` or flat Catalog results | The same row conventions wherever the same affordance appears | Catalog identity, search, grouping, paging, access keys, loading, retry, dataset details and Add to map |
| `InspectorPanel` | `LayerInspector` | Named subject, consistent heading, grouping, focus return and visible apply policy | Style previews, eligible fields, validation, drafts, source reads and recovery when the layer disappears |
| `DataTable` | `StatisticsTable` | Headers, units, alignment, focus, sort cues and access to full values | Statistic definitions, sample identity, missing values, precision, valid comparisons, matrix layout and CSV semantics |

Catalog and layer controls can appear together. Keep their implementations
independent. One dataset can have two map copies with different names,
filters and visibility. Renaming belongs to a copy. Searching belongs to
the Catalog.

A flat list of results with buttons can use ordinary list and button
semantics. A nested collection with tree navigation needs the corresponding
keyboard and accessibility behavior. Hierarchical filtering, lazy loading,
virtualization, multiple selection and drag-and-drop each need a concrete
use case. A layer eye, an analysis checkbox and a permission check do not
belong in every row API.

Likewise, share the inspector frame if its focus and lifecycle agree. Keep
each editor free to use its own controls. A read-only statistics matrix
and an editable classification grid may use different markup and focus
models while their headings, values and units line up the same way.

### Decide what to share

1. **Name the promise.** Identify the target, gesture, result, timing, focus
   destination and recovery. Reuse an existing role when these match.
   A new workflow or noun alone does not justify a new design role.
2. **Start with the smallest fit.** Prefer native semantics and compose
   controls locally. An icon-only or destructive action is still an
   `ActionButton`.
3. **Share software on evidence.** Look for callers with matching
   semantics under the engineering rules. Keep separate implementations
   when sharing requires feature switches, incompatible flags or callbacks
   that override selection, loading or commit policy. A little repeated
   markup can be clearer. Common scenarios can test both implementations.

A `CommandMenu` lists commands. `ContextMenu` describes opening it for
an object, for example with right-click or Shift+F10. Keep a visible
**More actions** route. A group of settings with sliders and editable
fields belongs in a section or popover.

## Foundational roles

These 32 roles describe individual controls, content and layout. A role
can be satisfied by native markup, a local view or a shared implementation.

### Commands and navigation

| Role | Control conventions |
| --- | --- |
| `ActionButton` | Present one command. Enter and Space activate it. Show when the action is pending. |
| `ToggleButton` | Change a persistent on/off state. Expose the pressed state and target. The eye always controls visibility. |
| `MenuButton` | Open a named menu without executing a default item. Expose expanded state. |
| `CommandMenu` | Identify the target. Keep action order and shortcut hints consistent. Arrows navigate and Enter acts. |
| `Link` | Follow a destination. Preserve normal browser navigation, copying and opening in a new tab. |

### Layout and overlays

| Role | Control conventions |
| --- | --- |
| `Toolbar` | Group related commands in stable order. Name the group and retain keyboard access when space runs out. |
| `Panel` | Host ongoing work without blocking the map. Show a title, scope and way to hide and restore the panel. |
| `ResizeHandle` | Resize a region. Offer keyboard adjustment and visible bounds. |
| `Tabs` | Switch among peer views of the same work. Expose the current tab and associated content. Use explicit activation for expensive switches. |
| `Disclosure` | Expand or collapse a section in place with the heading, Enter or Space. Expose expanded state. Preserve values and enabled state. `ExpandableSection` describes this use. |
| `Dialog` | Name the decision and its consequence. Distinguish modal from nonmodal surfaces. Provide a visible safe exit. |
| `Popover` | Show brief, interactive content near its trigger. Keep it in view and make the effect of dismissal clear. |
| `Tooltip` | Explain an existing control or mark on hover and focus. Allow dismissal. Keep actions, required instructions and essential units outside the hint. |

### Fields and choices

| Role | Control conventions |
| --- | --- |
| `Field` | Associate a visible label, unit, help and validation with one editor. Distinguish required, unavailable, read-only and invalid. |
| `TextField` | Edit text without losing the caret or incomplete input on refresh. Respect text shortcuts. Preserve leading zeros in codes. Protect secrets. |
| `NumberField` | Accept a precise scalar in stated units. Permit incomplete entry and validate on commitment. Keep zero distinct from missing. |
| `Slider` | Adjust one bounded value. Provide a label, value and keyboard steps. Say when a preview takes effect. Offer exact entry when precision matters. |
| `Checkbox` | Enable an independent option or include an item. Space toggles it. Mixed means partial membership. |
| `ChoiceGroup` | Choose one mutually exclusive value. Include an explicit default or none choice when valid. Use radio behavior for short sets. |
| `SelectField` | Choose one value from a finite list. Show the current choice. Identify a previous value that has become unavailable until replaced. |
| `ComboBox` | Distinguish typed query, highlighted match and accepted value. Arrows explore, Enter accepts and Esc closes suggestions first. Announce loading and no matches. |
| `DateTimeField` | Enter a date or time. Identify the time zone when relevant. Preserve the intended instant and allow correction. |
| `ColorField` | Choose a color by keyboard or pointer. Identify the target and distinguish color from opacity. Offer exact values where supported. |
| `FileField` | Identify accepted formats and the chosen file. State when upload begins. Selecting a file alone cannot authorize replacement or publication. |

### Objects and data

| Role | Control conventions |
| --- | --- |
| `ObjectTree` | Browse identifiable objects. Keep current row, focus, expansion and membership separate. For a tree, Up/Down move, Right expands or enters and Left collapses or returns to the parent. Preserve native navigation in flat lists. |
| `ReorderHandle` | Provide a visible grip with keyboard reordering. Show the destination, support cancellation and announce the new position. In Map layers use drag and keyboard only for manual moves. In other lists provide Move up and Move down. Avoid ambiguous moves in a filtered projection. |
| `DataTable` | Compare records in aligned columns. Name headers and units, right-align numbers and expose sort state where sortable. Preserve row identity. Make full values and actions keyboard accessible. |
| `PropertyList` | Read named facts about one object. Keep long values available and selectable. Distinguish unavailable values from measured zero. |
| `RichText` | Present structured text with headings, lists, links, tables and code. Wrap long content. Preserve reading position as answers arrive. |

### Feedback

| Role | Control conventions |
| --- | --- |
| `StatusMessage` | State the outcome, cause or next step near its subject. Announce meaningful changes once. Keep blocking errors visible until resolved. |
| `Progress` | Use measured counts when available. Otherwise show the current stage and indeterminate progress. Label estimates. |
| `StatusBar` | Keep workspace facts such as coordinates, selection counts and job status in stable positions. Give actionable details a named route. |

## Compositions

These 21 patterns combine roles for a task. Implement only the parts the
task needs. The feature owns its data, validation, permissions, computation,
resource use, cancellation and recovery. A shared presentation cannot
replace a source, a calculation or a lifecycle contract.

### Inspection and work management

| Pattern | Presentation |
| --- | --- |
| `InspectorPanel` | Present properties for a named object. Keep the subject, return path and edit state visible. |
| `PropertyEditor` | Group labeled fields for one named target. Distinguish live updates from previews and staged edits. Provide Apply or Save and a way to discard staged edits. |
| `RecordNavigator` | Show position in a named set. Previous and Next preserve its membership, query and order. Distinguish these from Back and Undo. |
| `ImportPreview` | Identify the target, mapping, rejected records and replacement effect. Apply only the reviewed changes. Discard leaves existing data intact. |
| `RunStatus` | Identify the run and stage. Distinguish queued, running, cancelling, cancelled, interrupted, failed, ready and expired. Show available recovery actions beside the affected run. |
| `ProvenanceView` | Show submitted settings, original sources and input roles. Group repeated uses under one entry per source dataset. |
| `AccessEditor` | Name the audience. Distinguish included layers, initial visibility, available tools and editing rights. Keep access keys, map passwords and join codes distinct. |

### Map and analysis inputs

| Pattern | Presentation |
| --- | --- |
| `MapViewport` | Show spatial feedback, scale and position for the active gesture. Keep the map usable while inspecting. |
| `ToolSelector` | Indicate the active pointer mode, target and exit. Repeat the Lasso icon beside the current target in Map layers. Keep row shading available for layer selection. Distinguish the tool from a choice within it, such as Add within Lasso features. |
| `MapToolPrompt` | State the active tool, target, next gesture and exit while needed. Update with the gesture. Keep it clear of the work and driven by the same mode as the selector. |
| `SourcePicker` | Answer “Which dataset or layer?” Distinguish copies, units and eligibility. Preserve an unavailable choice until deliberate replacement. |
| `ScopeEditor` | Answer “Which area or records, and when are they fixed?” Offer supported choices only. Name the source, count and capture timing. Use a task label such as Analysis area. |
| `SelectionSummary` | Name the layer. Separate matches, changes and total selected even without a map outline. |
| `FilterEditor` | Show matching rules, fields, operators and values. State which inputs change and when. Distinguish editing a filter from selecting individual features. |
| `FormulaEditor` | Expose accepted operations, variable bindings and units. Preserve incomplete text, caret and chosen name. Use the feature's expression language and validation. |
| `RangeEditor` | Coordinate exact values and labeled handles. State units, limits and when changes apply. Never clamp a valid typed cutoff to the sampled range. |
| `PeriodEditor` | Distinguish observations, period ends and intervals. Show time zone, endpoints, availability and actual coverage. Keep requested and displayed periods distinguishable. |

### Scientific display

| Pattern | Presentation |
| --- | --- |
| `Legend` | Identify the layer and explain its symbols, range, units and class boundaries. Keep zero, NoData, Unmapped values, Other and No value distinct where applicable. Provide a compact key during inspection and an on-demand legend for chosen layers. Keep both readable without opening a style editor. |
| `PlotFrame` | Label axes, series and units. Make values available by keyboard as well as pointer. Preserve sample identity, gaps and precision. Separate incompatible units. |
| `Histogram` | Identify sample area, bin edges, counts, exclusions and units. Match each displayed distribution or axis to its map copy with a common glyph and subtle teal emphasis on hover or keyboard focus. Make the layer glyph a button that briefly outlines its plot and identifies its axis in 2D. Use a steady outline for reduced motion. For a hidden copy, replace the single plot with its name, crossed eye and **Show layer**. Link the message to the row with the same subtle emphasis. Reserve the histogram glyph for plotted data. Keep current and selected layers distinct. Distinguish zoom, inspecting a bin, changing cutoffs and resampling. |
| `ResultView` | Show the named sample or run, scope, status and presentation. Indicate a previous result during refresh. |
