# EOLab interface design

EOLab is a scientific map workspace. Keep the map, layer stack and current
task usable together. Before acting, a person should be able to tell **what
will change, which objects it affects, when it takes effect and how to
recover**.

[Implementation boundaries](#implementation-boundaries) ·
[Workspace](#workspace) · [Visual rules](#visual-rules) ·
[Foundational roles](#foundational-roles) · [Compositions](#compositions) ·
[Review](#review)

Apply these rules to every UI change, including published maps, narrow
layouts, dialogs and administration. Use the [UI writing guide](docs/ui-writing-guide.md)
for labels, scientific terms, units and messages. Keep the architecture and
verification requirements in [AGENTS.md](AGENTS.md). Apply the rules within
the approved change. They do not authorize a redesign of adjacent features.

## Implementation boundaries

**A canonical design component describes what a person can expect.**
The names below are vocabulary for design and review. They prescribe no
class names, imports, inheritance hierarchy, framework or count of modules.
Several implementations can satisfy one design rule. A single view can
combine several roles. A native control often meets the whole requirement.

A review can require a visible focus ring and the same effect for the same
command. It cannot infer from a shared design name that two views should
use one renderer. If two interactions have different consequences, make
that difference visible before activation.

### Four cases where the distinction matters

| Design family | Feature example | Keep consistent | Keep with the feature |
| --- | --- | --- | --- |
| `ObjectTree` | `LayerTree` in Map layers | Row geometry, identity cues, focus, disclosure and action placement | Map layer keys, drawing order, visibility, inline rename, style, lasso target, undo and available actions |
| `ObjectTree` | `CatalogTree` or flat Catalog results | The same row conventions wherever the same affordance appears | Catalog identity, search, grouping, paging, access keys, loading, retry, dataset details and Add to map |
| `InspectorPanel` | `LayerInspector` | Named subject, dock placement, heading, sections, focus return and visible apply policy | Style previews, eligible fields, validation, drafts, source reads and recovery when the layer disappears |
| `DataTable` | `StatisticsTable` | Headers, units, alignment, focus, sort cues and access to full values | Statistic definitions, sample identity, missing values, precision, valid comparisons, matrix layout and CSV semantics |

These feature names are examples. They are valid local names. **Keep the
Catalog and layer stack implementations independent.** A Catalog item can
have two map copies with different names, filters and visibility. A rename
belongs to one copy. A search refresh belongs to the Catalog. Neither
operation can safely use a shared row index or display name as identity.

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
2. **Start with the smallest fit.** Prefer native semantics, existing style
   tokens, icons and tested controls. Compose them locally. An icon-only
   or destructive action is still an `ActionButton`.
3. **Share software on evidence.** Before extracting a mechanism, show
   actual callers with the same semantics and a test they can share.
   Compare inputs, outputs, errors, permissions, cancellation, concurrency,
   resource limits, caching, staleness, performance and public contracts
   under the engineering rules. Preserve existing dependency boundaries.
4. **Stop when callers need unrelated policy.** If a helper switches on
   feature names, accepts incompatible flag combinations, or requires
   callbacks to override its own selection, loading or commit model, keep
   those decisions local. A little repeated markup can be the clearer
   design. Reuse proven lower-level mechanisms where their contracts match.
5. **Test the common behavior across implementations.** A shared review
   scenario can enforce consistency without an import. Test feature-specific
   outcomes with the owner. If users need a genuinely different interaction,
   document its distinction and a contrasting example here in the same PR.

The [Catalog result](frontend/src/catalog-result-view.js) and
[Map layers row](frontend/src/map-layers/layer-stack-view.js) illustrate
separate ownership. For a narrower example of reuse, the
[vector filter controls](frontend/src/vector/filter-controls.js) let
people enter conditions across workflows. Each workflow still states
when the filter applies and what it changes.

For example, **More actions**, right-click and Shift+F10 can open the same
`CommandMenu` for a row. `ContextMenu` describes how it was opened. The
owner supplies the commands allowed for that object. A shared menu must
never query sibling components to infer permissions.

## Workspace

In the full desktop map layout, keep the object browser on the left, the
map in the center and the inspector or active task in a stable right dock.
Keep workspace status at the edge. In the same space, tabs switch peer
views and sections reveal detail. Preserve the map center, working extent
where possible, object identity, drafts, scroll and focus when rearranging
panes. On narrow screens, show one pane at a time with a named way back.
Keep the active tool and its target identifiable on the map.

### What changes when someone acts

| Gesture | Effect | What stays independent |
| --- | --- | --- |
| Choose a layer row | Highlight the current layer and show its properties when inspecting. | Map visibility, selected features, tool target and calculation inputs |
| Toggle the eye | Show or hide the named layer. Gray hidden rows and expose visibility in text or an accessible name. | Catalog membership, explicit analysis inclusion and access |
| Check an input | Include it in the named operation. | Display order, visibility and row focus |
| Activate a map tool | Set the next map gesture and show its target. | Other tasks, completed selections and prior results |
| Look at a previous result or change from Summary to Table | Change what is displayed. | Pointer mode, sampling, calculation and submitted inputs |
| Resume a map tool | Restore its valid target, draft and mode through the same transition from every entry point. | Other layers and their settings |
| Open actions on another row | Bind the menu to that row until dismissal. | Current inspection and active task |
| Move a layer | Change drawing order. Restore focus to the moved layer. | Layer identity, visibility, selected features and inputs |

Keep **current object**, **keyboard focus**, **map visibility**, **feature
selection**, **analysis inputs**, **active gesture** and **displayed result**
distinct. Name the target at the point of action. If a tool explicitly uses
**visible rasters**, changing visibility changes that population. Show that
dependency. Visibility alone never authorizes or disqualifies source analysis.

- **Switching tools.** Only one tool owns the next map gesture. Keep an
  unfinished edit recoverable. If switching would lose it, offer a decision
  before switching. Esc dismisses the innermost transient action first.
  With Lasso features active and focus on the map, Esc returns to Pan map
  and keeps the completed selection.
- **Changing scope.** State whether the area follows the map, was captured
  at opening or setup, or becomes fixed on submission. In Download raster,
  Visible map area keeps the view at opening. In a tool that follows the
  map until Run tool, label that timing beside the choice.
- **Changing targets.** Keep edits bound to the named object. If it is
  removed, expires or becomes inaccessible, identify it and offer a valid
  recovery. Never redirect an action to a similarly named copy. A late
  response cannot replace the new target's values.
- **Returning to work.** Back retraces visits. Hide panel preserves work.
  Close dismisses a window. Cancel stops the named action. Undo reverses
  a completed change. State any deadline. Keep refreshes, background runs
  and notifications from stealing focus.

### Choose a surface

| Need | Use |
| --- | --- |
| Work alongside the map, inspect repeatedly or return to a task | A persistent panel with a stable title and a way to reopen it |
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
- **Type and spacing.** Follow the [workspace tokens](frontend/src/style.css).
  Use `--font-sans` with `--font-size-ui` for controls and `--font-size-support`
  for supporting text. Use weight for small headings. Match peer row height,
  padding, icon size and indentation. Reuse existing values before adding
  a new one. Allow text zoom, long names and larger touch targets.
- **States.** Distinguish hover, focus, current row, pressed, checked,
  mixed, hidden, read-only, disabled, busy, invalid and stale. Use
  `--surface-selected` for the current row and `--focus-ring` for keyboard
  focus. A hidden layer can still be current. Pair color with a shape,
  label or state. Keep scientific color scales separate from UI emphasis.
- **Commands.** A filled button marks at most one principal action in
  the current context. Name immediate actions with a verb and target. Append
  an ellipsis when further input or confirmation is required to complete a
  command. Three horizontal dots by themselves mean **More actions**.
  A leading chevron points right when collapsed and down when expanded.
  A trailing down arrow inside a choice field opens its choices.
- **Access.** Provide keyboard access and visible focus. Keep a visible
  route to contextual and drag actions. Use native controls where possible.
  Label icon buttons and give repeated controls a target. Begin accessible
  names with any visible label. Preserve focus through refresh by identity,
  then use the nearest meaningful control if the original is gone.
- **Feedback.** Show loading, empty, no matches, access required, partial,
  stale, failed and ready states distinctly. Explain unavailable actions
  where a person can resolve them. Keep errors near the cause with a next
  step. Identify older results while replacements load. Do not show a
  successful empty result as a failure.

## Foundational roles

These 32 roles describe individual controls, content and layout. A role
can be satisfied by native markup, a local view or a shared implementation.

### Commands and navigation

| Role | Interaction rule |
| --- | --- |
| `ActionButton` | Invoke one named command once. Enter and Space activate it. Prevent duplicate submissions while a nonrepeatable command is pending. |
| `ToggleButton` | Change a persistent on/off state. Expose the pressed state and target. The eye always controls visibility. |
| `MenuButton` | Open a named menu without executing a default item. Expose expanded state and restore focus on dismissal. |
| `CommandMenu` | Capture the invoker's target. Keep equivalent actions, order and shortcuts consistent across invocation methods. Arrows navigate, Enter acts and Esc closes one level. |
| `Link` | Follow a destination. Preserve normal browser navigation, copying and opening in a new tab. |

### Layout and overlays

| Role | Interaction rule |
| --- | --- |
| `Toolbar` | Group related commands in stable order. Name the group and retain keyboard access when space runs out. |
| `Panel` | Host ongoing work without blocking the map. Show a title, scope and way to hide and restore the panel. |
| `ResizeHandle` | Resize a region. Offer keyboard adjustment and visible bounds. Preserve data and focus. |
| `Tabs` | Switch among peer views of the same work. Expose the current tab and associated content. Use explicit activation for expensive switches. |
| `Disclosure` | Expand or collapse a section in place with the heading, Enter or Space. Expose expanded state. Preserve values and enabled state. `ExpandableSection` describes this use. |
| `Dialog` | Name the decision. Move focus inside a modal, contain it there and return it on exit. Esc cancels when cancellation is safe. |
| `Popover` | Show brief, interactive content near its trigger. Keep it in view. Make the effect of dismissal clear and return focus on Esc. |
| `Tooltip` | Explain an existing control or mark on hover and focus. Allow dismissal. Keep actions, required instructions and essential units outside the hint. |

### Fields and choices

| Role | Interaction rule |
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

| Role | Interaction rule |
| --- | --- |
| `ObjectTree` | Browse identifiable objects. Keep current row, focus, expansion and membership separate. For a tree, Up/Down move, Right expands or enters and Left collapses or returns to the parent. Preserve native navigation in flat lists. |
| `ReorderHandle` | Move one item in a meaningful order. Provide Move up and Move down, support cancellation and announce the new position. Avoid ambiguous moves in a filtered projection. |
| `DataTable` | Compare records in aligned columns. Name headers and units, right-align numbers and expose sort state where sortable. Preserve row identity. Make full values and actions keyboard accessible. |
| `PropertyList` | Read named facts about one object. Keep long values available and selectable. Distinguish unavailable values from measured zero. |
| `RichText` | Present structured text with headings, lists, links, tables and code. Wrap long content. Preserve reading position as answers arrive. |

### Feedback

| Role | Interaction rule |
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

| Pattern | Interaction rule |
| --- | --- |
| `InspectorPanel` | Show the current object in Properties. Keep a task's named inputs independent of inspection. Preserve the return path and valid draft. |
| `PropertyEditor` | Group labeled fields for one named target. Distinguish live updates from previews and staged edits. Provide Apply or Save and a way to discard staged edits. |
| `RecordNavigator` | Show position in a named set. Previous and Next preserve its membership, query and order. Distinguish these from Back and Undo. |
| `ImportPreview` | Identify the target, mapping, rejected records and replacement effect. Apply only the reviewed changes. Discard leaves existing data intact. |
| `RunStatus` | Identify the run and stage. Distinguish queued, running, cancelling, cancelled, interrupted, failed, ready and expired. Stopping a status check differs from cancelling a run. |
| `ProvenanceView` | Show submitted settings, original sources and input roles. List each source dataset once without losing its uses. Preserve the run record across layer renames. |
| `AccessEditor` | Name the audience. Distinguish included layers, initial visibility, available tools and editing rights. Keep access keys, map passwords and join codes distinct. |

### Map and analysis inputs

| Pattern | Interaction rule |
| --- | --- |
| `MapViewport` | Show spatial feedback, scale and position for the active gesture. Keep the map usable while inspecting. An unavailable overlay does not invalidate a source calculation. |
| `ToolSelector` | Indicate the active pointer mode, its target and a way out. Choosing an operation such as Add within Lasso features changes how that tool works. |
| `MapToolPrompt` | State the active tool, target, next gesture and exit while needed. Update with the gesture. Keep it clear of the work and driven by the same mode as the selector. |
| `SourcePicker` | Answer “Which dataset or layer?” Distinguish copies, units and eligibility. Preserve an unavailable choice until deliberate replacement. |
| `ScopeEditor` | Answer “Which area or records, and when are they fixed?” Offer supported choices only. Name the source, count and capture timing. Use a task label such as Analysis area. |
| `SelectionSummary` | Name the layer. Separate matches, changes and total selected. A missing outline does not erase membership. |
| `FilterEditor` | Show matching rules, fields, operators and values. State which inputs change and when. Distinguish editing a filter from selecting individual features. |
| `FormulaEditor` | Expose accepted operations, variable bindings and units. Preserve incomplete text, caret and chosen name. Use the feature's expression language and validation. |
| `RangeEditor` | Coordinate exact values and labeled handles. State units, limits and when changes apply. Never clamp a valid typed cutoff to the sampled range. |
| `PeriodEditor` | Distinguish observations, period ends and intervals. Show time zone, endpoints, availability and actual coverage. Keep requested and displayed periods distinguishable. |

### Scientific display

| Pattern | Interaction rule |
| --- | --- |
| `Legend` | Explain symbols, units and class boundaries. Keep zero, NoData, Unmapped values, Other and No value distinct where applicable. Make editing a separate action. |
| `PlotFrame` | Label axes, series and units. Make values available by keyboard as well as pointer. Preserve sample identity, gaps and precision. Separate incompatible units. |
| `Histogram` | Identify sample area, bin edges, counts, exclusions and units. Distinguish zoom, inspecting a bin, changing cutoffs and resampling. |
| `ResultView` | Show the named sample or run, scope, status and presentation. Indicate a previous result during refresh. Reviewing it never activates a map gesture. |

## Review

For the changed interaction, name the design role, feature owner, target,
timing, visible result and recovery. Check the actual screen and relevant
contrasting cases. Document the evidence and any untested cases in the PR.
Use common scenarios to compare independent implementations.

| Try this | Verify |
| --- | --- |
| Add a dataset, duplicate its layer and hide one copy. Refresh the Catalog. | On map still describes membership. The eye shows each copy's visibility. Rename and reorder affect only the intended copy. |
| Inspect layer A while Lasso features targets B. Open actions on C and press Esc. | The menu identifies C and returns focus there. A remains current. The next map gesture still acts on B. |
| Inspect an old histogram while Lasso features is active. Then explicitly resume sampling. | Viewing a result keeps the lasso active. Resuming changes the gesture and identifies the sample target. No silent resampling occurs. |
| Edit the same filter in the map, Data tools and Habitat preparation. | Map changes apply automatically. In Data tools, Apply filter affects the named layer and inputs using it. In Habitat preparation, Use filter affects the next area. |
| Pan after opening a raster download and after selecting a live map extent in a tool. | The download retains its captured area. The live tool follows the map until submission. Both explain their timing. |
| Compare zero, NoData and a long decimal for two observations with the same date. | Summary, plot, table and download agree on measurements, units, identity, inclusion and precision. Full values are available. |
| Select three polygons and compare a histogram with Statistics for each polygon. | The distribution combines the sample per raster. Per-polygon output retains three distinct polygon identities. |
| Refresh, deny access or remove a target during an edit or pending request. | No stale response overwrites a new target. Focus and valid work survive. Recovery explains what remains possible. |

Check keyboard-only use, visible focus, accessible names, long labels,
text zoom and a narrow viewport. Exercise relevant loading, empty, error,
read-only and restricted states. Confirm that alternate ways to invoke
the same operation agree on the target, eligibility, outcome and focus.
Verify actual values, coordinates, units and omissions wherever scientific
results are involved.
