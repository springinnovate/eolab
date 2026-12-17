# EOLab interface design

Design EOLab as one scientific GIS workspace. People need to find data,
compare layers, define an analysis and interpret its results without
losing track of the subject. Before acting they should know **what will
change, which objects it affects, when it takes effect and how to recover**.

[Workspace](#workspace) · [Visual rules](#visual-rules) ·
[Implementation boundaries](#implementation-boundaries) ·
[Foundational roles](#foundational-roles) · [Compositions](#compositions)

These are design targets for new and redesigned workflows, including
published maps, administration and narrow layouts. The roles describe
controls and combinations without requiring a particular set of screens.
Choose the arrangement that makes the effects in
[UI_ARCHITECTURE.md](UI_ARCHITECTURE.md) easiest to predict. Keep control
meanings consistent. Adapt layout and density to the task, available space
and input method.

## Workspace

Organize work around the object, question and decision. Combine steps
that need the same evidence. Separate actions with different targets,
lifetimes or consequences. A workflow can move between surfaces, share
one with another task or lose a redundant navigation step entirely.

### Hierarchy and placement

- **Give the evidence room.** For repeated map inspection, consider an
  object browser on the left, the map in the center and a stable inspector
  on the right. For comparing runs, a wide plot or table can take the
  main area. Keep source, scope, units and a direct return to the map in
  reach. Adapt the arrangement as available space changes.
- **Put commands where their scope is clear.** Workspace actions stay in
  stable locations. Put object actions with the object, gesture controls
  near the map and commit actions with the inputs being committed. Keep
  frequent actions visible and keyboard accessible. Group occasional
  commands by purpose. Keep destructive commands distinct from dismissal.
- **Keep related work reachable.** Offer direct access to the active tool,
  unfinished work and results. A person comparing samples should be able
  to change the inspected layer without reopening a tool directory.
  On narrow screens prioritize the working surface, its target and a
  named return path.
- **Spend space on distinctions.** Lead with the subject and primary
  value or choice. Show the date, source, filter or count that tells two
  similar objects apart. Put secondary settings and explanations behind
  disclosure. Keep warnings and scope changes visible before commitment.

### Show independent states

| Where | What to make visible |
| --- | --- |
| Map layers | Highlight the current copy. Show a separate focus ring. A crossed eye and accessible name identify a hidden layer. Keep it readable and distinguish it from a disabled action. |
| Catalog | Use **On map** for retained copies. Show how many are visible, for example **2 on map · 1 visible**. Name the copy a command affects. |
| Inspector and task | Identify the inspected object in the heading. Keep the tool target near the map gesture and each input's inclusion and capture timing beside the choice. |
| Results | Show the sample or run, its scope and freshness alongside the presentation choice. Keep units, precision and full values accessible across views. |

### Choose a surface

| Need | Use |
| --- | --- |
| Inspect or edit repeatedly alongside the work | A persistent region with a stable subject and a way to return |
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
| `ReorderHandle` | Move one item in a meaningful order. Provide Move up and Move down, support cancellation and announce the new position. Avoid ambiguous moves in a filtered projection. |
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
| `ToolSelector` | Indicate the active pointer mode, target and exit. Distinguish the tool from a choice within it, such as Add within Lasso features. |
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
| `Legend` | Explain symbols, units and class boundaries. Keep zero, NoData, Unmapped values, Other and No value distinct where applicable. Make editing a separate action. |
| `PlotFrame` | Label axes, series and units. Make values available by keyboard as well as pointer. Preserve sample identity, gaps and precision. Separate incompatible units. |
| `Histogram` | Identify sample area, bin edges, counts, exclusions and units. Distinguish zoom, inspecting a bin, changing cutoffs and resampling. |
| `ResultView` | Show the named sample or run, scope, status and presentation. Indicate a previous result during refresh. |
