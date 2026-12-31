# EOLab interaction architecture

This specification defines how EOLab should behave across workflows.
Preserve what people can accomplish and the scientific meaning of the
result. The rules below govern the effects of operations wherever they
are offered. Examples illustrate those effects without requiring a
particular screen, menu or route. Treat conflicting existing behavior as
a discrepancy to report.

**Change only the named state.** Preserve everything else unless an
explicit binding or a loss of eligibility requires a change. Make each
dependency apparent before the action. Someone can inspect April rainfall,
lasso Countries, open March's menu and review an earlier run. Each action
must identify which of these subjects it uses.

## State and authority

Each feature owns its decisions. The browser composition root
connects owners through public operations and supplied state. For example,
navigation owns the visit, map interaction owns the next drag and the
vector owner applies the selection. A view presents their context. It
cannot infer inputs or permission from another feature's controls.

A workflow can span views and a view can serve several workflows. A
control's location, visibility or lifetime cannot decide which tool is
active, whether a draft exists or which sources are eligible. Shared
behavior can have separate implementations. These terms require no new
classes, shared store, command registry or coordinator.

| State | Owner and identity | Lifetime and invalidation |
| --- | --- | --- |
| Workspace | Saved map and workspace owners · map, revision and author or visitor context | Opening or replacing a workspace invalidates old visits, targets and pending navigation. Reset only the advertised scope. |
| Viewport and time | Map and Timeline · geographic view and observation or interval | Pan, zoom, time choice or explicit restore. Preserve geographic context through layout changes. |
| Layout and visits | Workspace navigation · task, subject, place in the task, scroll and return location | Hide retains the visit. Close dismisses the surface. Skip closed or unavailable destinations on Back. |
| Current object | Each collection · its own current Catalog item, layer key or run ID | Activation or explicit restore. Keep the key through refresh, rename and reorder. Clear it on removal. |
| Selected layers | Map layers · temporary set of map copy keys and a range anchor | Scope for removal only. Prune excluded and removed keys. Clear on workspace replacement. Never save or publish membership. |
| Inspection | Inspecting feature · object, feature, sample or run | An inspector that follows a collection tracks its current object. A named detail or result stays bound until changed, closed or invalidated. |
| Feature selection | Vector or drawing owner · layer, source context and exact members | Replace, Add, Remove, Clear or selection Undo. Check compatibility when the source or filter changes. |
| Command target | Invoker then operation owner · action, subject and return control | Capture on invocation or opening. Release on dismissal, transfer to the operation on execution, invalidate on loss of target. |
| Keyboard focus | Active surface · actual control and logical return location | Keyboard or pointer navigation, explicit entry and dismissal. Restore by control and object identity. |
| Map gesture | Map interaction owner or active editor · mode, target and operation | Activate, resume, finish, cancel or lose eligibility. Only one owner receives the next map gesture. |
| Display | Layer stack and renderer · per-copy visibility, order, style and render status | Change per view until removal. A rendering failure affects display only. |
| Analysis inputs | Tool · source roles, inclusion, area, predicate, dates and parameters | Change by input edit or declared live dependency until capture. Submitted values are fixed. |
| Pending edits | Editor · target, baseline, draft, validation and commit policy | Retain through passive navigation until saved, explicitly discarded or no longer permitted. |
| Background work | Processing or the responsible service · session, request ID, then job or run ID | The service determines acceptance, progress and outcome. Retention and access govern recovery. |
| Displayed result | Result owner · sample or run, settings, freshness and presentation | Change on explicit visit or matching update. Label retained older results. Respect expiry and access. |
| Undo | Operation owner · exact change, subject and restoration conditions | Ends on use, invalidation or the owner's deadline. Independent of navigation history. |

**Identity survives presentation.** Catalog identifies a source by
collection, item and applicable asset. Use the owning service's opaque
identifiers for private or temporary sources. Two map copies have distinct
layer keys even with identical names. If a Catalog command affects one
copy, identify that copy before execution. Never use a label, position,
hover state or remaining copy as a substitute for the target key.

If the target disappears, stop dependent actions and identify the missing
input where permitted. Offer explicit replacement or recovery. Preserve
unrelated work. Removing a map copy leaves independently captured
inputs usable while their source and access remain valid. Loss of access
must prevent further use or disclosure of protected data.

## Transitions

**Navigate by intent.** Distinguish finding a task, continuing work,
inspecting a result and changing the next map gesture. Allow direct
movement between related objects and tasks. Restoring work depends on
its identity and validity. Never require the original sequence of clicks.
Changing the foreground view alone cannot authorize a command, choose
an input or activate a tool.

| Interaction | Required change | Must remain unchanged |
| --- | --- | --- |
| Focus or expand a row | Focus or disclosure only | Current object, inspection and membership |
| Activate a layer name without modifiers | Make that copy current and select it alone. Update a compatible open inspector. While Lasso is active, change its target and cancel any unfinished stroke on the previous copy. | Open and hidden panels, active tool, visibility, completed feature sets and analysis inputs |
| Modify layer selection | Change membership and focus the endpoint. | Current copy, histogram and comparison subjects, style target, map, feature selection and calculation inputs |
| Open actions on another row | Bind the menu to that row | Current object, inspection, edits, geometry and gesture |
| Toggle visibility or reorder | Update that copy's display or position and any declared live inputs | Map membership, explicit inclusion, selection and source rights |
| Change analysis inclusion | Update that operation's inputs | Visibility, order and other operations |
| Start or resume a map tool | Set the eligible mode, target, operation and next gesture together | Completed selections, prior results and other drafts |
| Finish a lasso | Apply the chosen operation once to that layer on a current, successful response | Other layers' sets, filters and captured inputs. On failure or cancellation keep the prior set. |
| Switch, rearrange, hide or close a view | Change layout or foreground visit | Place in retained work, valid drafts, active gesture, calculations and results |
| View a result or switch between plot and table | Present the named result | Map mode, sample, inputs and execution count |
| Go Back | Return to the previous valid visit. Restore a gesture only if the Back action names it in advance. | Edits, submitted work and Undo history |

**Make a layer current.** Clicking a layer name never opens a tool or
panel. With focus on a name, Up and Down make the adjacent copy current
under the same rule. This applies to every raster, vector and drawing,
including uploaded layers and calculation results.

**Lasso features.** While Lasso is active, the layer name, Up and Down
and the Lasso picker address the same map copy. A raster has no Lasso
target. Wait for a vector layer or drawing before accepting a stroke.
Choosing another copy in the picker releases the single selection made
by plain activation. Preserve explicit Ctrl, Cmd and Shift selections
for removal, even when only one member remains.

Cancel pending reads on a target change. Restore the chosen copy's
completed set for the same source and filter from the shared 20-entry
history. Switching copies adds no entry. Undo, Redo and Clear selection
apply only to that copy. Keep captured samples and drafts unchanged.

**Layer details.** The header button opens the current copy. From
**More actions**, open that row's copy without changing the current layer
or removal selection. While layer details or its source is visible,
activating a different layer name replaces the visit with that copy's
layer details. Cancel the old reads and keep focus on the new name.
Back returns to the latest row. A standalone Catalog visit and a hidden
visit in **Open views** keep their subjects.

An open 1D histogram follows the current raster within the existing
sample. Choosing a vector leaves the histogram on its named raster.
Keep an open overview or comparison in place. Preserve both axes,
ranges, sample, map extent, pinned style target and calculation inputs.
Leave hidden panels hidden. Use explicit commands to open a histogram,
edit a style or view layer details.

Activating the histogram icon beside a layer name locates the existing
plot for that copy. Reveal it within the inspector if needed. Keep focus
on the button and preserve the current layer, selection, sample, axes,
map and layer list position. Leave the other plots and tools in place.

When the raster in a single 1D histogram is hidden, keep the inspector
and sample in place, even if it was the last visible raster. **Show layer**
restores that copy through the same visibility action as its row. Offer
this only for a retained, histogram-eligible copy with visibility off.
Missing bins or a sample outside a visible layer do not imply it is hidden.

**Separate navigation from reordering.** Only an explicit reorder
interaction moves a layer. On the reorder handle, Space picks up the
layer, Up and Down move it across rows and group boundaries, Space drops
it and Esc cancels. Preserve the layer's identity, source and calculation
bindings when its order changes.

A hidden layer is still on the map. A missing outline cannot erase a
selection. A filter determines matches. A selection identifies members.
Report matches, changes and total selected separately. If a changed
predicate invalidates a selection, explain it and require a valid choice.
Never widen an empty or invalid selection to the whole layer.

**View result** always preserves the gesture. **Resume sampling** arms the
named sampler and waits for the next gesture. The active mode, target
and exit must be clear wherever the map accepts input. An exclusive mode
must state which gestures it suspends. If a gesture becomes invalid, stop
it, explain why and return to **Pan map** without choosing another target.

### Selecting and removing map layers

- Plain name activation and Up or Down set the current copy, selection
  and anchor together. Tabbing only moves focus. Ctrl (Cmd on Mac) plus
  click or Space toggles the focused copy and anchors the next range there.
  Toggling off the last member leaves an empty selection. Esc clears
  membership and the anchor without changing the current copy.
- Shift+click and Shift+Up or Down replace membership with the inclusive
  range from a fixed anchor. Add Ctrl or Cmd to extend an existing set.
  With no anchor use the listed current copy, then the focused endpoint.
  Recompute ranges in displayed order, skipping headings and Undo cards.
  Search and **Only visible layers** drop excluded members and anchors.
  Clearing a filter never silently reselects them. An unchecked layer
  still counts if listed. Scrolling alone changes nothing.
- **Remove** in the footer targets exactly the listed selection. Plain
  Delete requires focus on a selected name. Ignore repeat, composition,
  handled keys, text editing, dialogs and active reorder gestures. Geometry
  shortcuts belong to the geometry surface. **More actions → Remove from
  map** always targets its own copy. Shared viewers get no removal commands.
- Capture the keys and check the whole set before detaching any copy.
  Reject stale keys and unfinished edits. A drawing requiring a separate
  save or download decision must be handled individually. Explain the
  blocker and keep the entire set intact. Preserve each owner's checks.
- Keep a surviving current copy. If removed, mark the next listed survivor,
  then the previous, or clear current. This fallback never opens or retargets
  an inspector. Leave surviving members selected. Focus the in-place Undo
  for the command, then a neighboring name or the layer heading on expiry.
  A row Undo returns focus to a restored name. Respect subsequent focus moves.
- One command gets one four-second Undo. Retain each copy's identity,
  stack position, visibility, appearance and filters. An Undo started in
  time can finish later. Restore through each source owner, never overwrite
  a re-added copy, report failures and retry only outstanding copies within
  the deadline. Source loss cancels that copy. Workspace replacement
  invalidates all pending restores. Release private copies only when no
  retained layer or recoverable removal still needs them.

## Commands

For each operation, identify the owner, action, valid target, eligibility,
effect, feedback, focus destination and recovery. Route equivalent commands
through the same feature operation regardless of how they were invoked.

1. **Bind the subject.** A row button or right-click uses its own object.
   Shift+F10 uses the focused object. Toolbars and shortcuts use their
   declared scope. Inspectors and dialogs use the named subject. History,
   provenance and AskEO actions use the referenced identity. If ambiguous,
   require a choice. Opening a menu performs no action.
2. **Check availability.** Use the same owner decision on every route.
   Explain recoverable blockers and distinguish pending actions. Omit
   commands outside the audience's rights and block their shortcuts.
   Recheck the original subject, rights and relevant edits at execution,
   including after a wait or confirmation. If the effect changed, ask
   again. Service authorization remains authoritative.
3. **Execute once.** Prevent duplicate activation of a nonrepeatable
   operation on the same subject across surfaces while pending. Leave
   unrelated commands usable. An explicit **Add to map** cannot become
   removal if the dataset appeared during lookup.
4. **Report the outcome.** Identify the affected object and result, or
   the reason and available recovery. Removing one layer differs from
   deleting its source. For a linked drawing with unsaved changes, row,
   menu and inspector must offer the same protection. Cancelling leaves
   the drawing intact.

## Focus, cancellation and Undo

- One key has one consumer. Respect handled events, text composition,
  editing shortcuts and native controls. Scope shortcuts to the active
  surface, mode and modifiers. Ignore repeat for single actions. A modal
  takes and contains focus and blocks underlying commands and map input.
- Esc acts only on the innermost applicable interaction, even if focus
  stayed on its opener. Close suggestions before their editor. Cancel a
  dialog only when safe. On the map, cancel an unfinished lasso stroke or
  pending selection first. Never let the same key discard other edits or
  cancel a job.
- Show map shortcuts only when the focused surface accepts them. Use the
  same decision for toolbar hints, accessible shortcuts and key handling.
  Backtick switches to Pan map and keeps the last completed selection.
  Esc cancels unfinished work and leaves idle Lasso active.
- Keep focus on an activated row unless entering details. For a new view,
  focus its heading, relevant control or map. A menu takes focus on an
  eligible item. Dismissal returns to the invoker unless a command
  navigates. Hiding a panel with focus inside moves it to the reopen
  control. Preserve focus through refresh and reorder. If the control
  vanished, use a surviving neighbor, then the section heading.
  Background updates cannot move focus.
- Undo reverses the named completed change when the owner still permits
  it. State any deadline. Restore the exact layer or selection in its
  original context. A run deletion uses the service's recovery authority.
  Never offer Undo for permanent deletion. Text Undo stays in the editor.
  If that history is empty, never fall through to another owner's history.
  Reset restores a defined baseline.

## Drafts and scientific inputs

**Protect edits.** Distinguish live changes, reversible previews and
staged edits. Apply or Save commits only the reviewed changes to the
bound target. Discard reverts the preview or draft. Keep incomplete
values, formula text, custom names and the caret through refresh. A
validation failure keeps the draft and identifies the first invalid field.

Protect unsaved work before any command that would replace or destroy
it. Offer to keep editing, discard or save where supported. A cancelled
switch or failed save keeps the original.

Keep one unsubmitted **Data tools** setup per open workspace. Browsing
data, inspecting layers and viewing earlier results leave it intact.
Protect edits before replacing it. This limit applies only to tool
setup. Other editors, open views and submitted runs remain independent.

Reopening the same tool and version resumes the retained draft from any
route, even after leaving setup, unless a different binding was
requested. Compare source, layer key where relevant, scope, predicate
and exact members. Identical counts alone are insufficient. A different
binding or version starts a new setup, as does **Duplicate with changes**.

**Bind each input independently.** State its source, role, scope and capture
time. Invalidate outdated live values as soon as their inputs change.
At submission, resolve and validate the requested values. Block if any
required value is unavailable or still pending.

| Binding | Consequence |
| --- | --- |
| Explicit | A raster checked for analysis remains included when hidden. |
| Live | A tool using visible rasters follows visibility. A live map extent follows pans until Run tool. |
| Captured | A raster download using the visible area at opening keeps those bounds after a pan. A setup opened for selected polygons keeps the chosen IDs across later lassos. |
| Submitted | Freeze the reviewed request, including tool version, source roles, area, predicates, dates, units, formula and parameters. A changed submission gets a new request ID. |

**Different effects need distinct choices.** Editing a live layer filter
changes its matches and inputs that follow it. Staging a filter for the
next calculation leaves that layer unchanged. Neither edits a captured
area. When switching to a polygon layer for sampling, keep the previous
sample until the person chooses the source. Having one eligible layer
does not express intent to resample.

Bind Catalog vector inputs to immutable source and predicate descriptors.
Never substitute display outlines or persist reusable geometry copies.
A visible-only option selects sources in the UI. Analysis and Processing
decide eligibility independently of visibility, rendering and GeoServer.

**Preserve analytical meaning.** Keep each variable bound to its source
through reordering and renaming. Derive provenance from the submitted
settings and actual result. Keep source roles, sample location or bounds,
requested and actual coverage, observation identity, units, precision,
exclusions and aggregation consistent across plots, tables and downloads.
Distinguish same-date measurements and zero from NoData. Three polygons
can yield one combined distribution per raster or three separately
identified statistics. Switching views cannot change the calculation.

### Raster investigation

**Keep sampling rules local to each tool.** In **Raster statistics**,
the visible raster set includes every eligible visible copy. Offer
**Point**, **Sampling box** and **Vector layer**. Keep the chosen area
and its inputs when changing presentations. For example, with 17 eligible
visible rasters, all 17 belong in statistics even when the automatic
histogram overview covers only the first 16 in map order. **Inspect point**
and **Pixel picker** apply their own limits. Moving the pointer leaves
the clicked point intact.

**Keep display choices separate.** Showing a legend leaves layer
visibility and analysis membership unchanged. Zooming a histogram
changes the bins in view while preserving the sample and its denominator.

**Preserve percentile matching when changing palettes.** If matching
is on, the next valid sample updates the range using the chosen
percentiles and the new palette. If it is off, changing palettes leaves
the range fixed. Turning matching off holds the last applied range
through later samples. Entering numeric bounds sets a manual range.

**Compare in 2D** retains a separate range for each paired layer. Use
the first valid paired percentiles to initialize each range. Keep it
with its layer when swapping axes. Disabling matching for one axis
keeps its last applied range and leaves the other axis alone. Leaving
the comparison restores the ordinary layer styles.

## Asynchronous work and recovery

- **Separate acceptance from presentation.** Associate a response with its
  workspace, subject and request. Apply a preview, error or navigation only
  while the initiating view, input revision, intent and access still match.
  Returning to the same layer after another edit is insufficient.
  Cancel obsolete reads when supported. A late recommendation cannot
  replace a newer draft.
- **Preserve accepted work.** Record authorized updates against the original
  job even after navigation. Older status reads cannot overwrite newer
  decisions. Background completion updates status without taking over the
  workspace, changing layers or replacing another result. Leaving a view
  can end a lease. Cancelling a retained run requires a separate command.
- **Recover the original request.** When acceptance is uncertain, retain the
  original request ID and payload within the permitted session. Reconcile
  through the owner's supported recovery path. **Check run** can resend the
  same request and start it if the original never arrived. A status read
  cannot submit work. A definitive rejection permits correction, never a
  silent retry. Checking March's download while viewing April must name
  March and reuse only March's request.
- **Trust the terminal outcome.** Request cancellation for the exact job.
  Show cancelling until confirmed. Completion can win the race. Distinguish
  failure, interruption, cancellation and expiry. Disable file actions
  for expired outputs.
- **Restore only permitted state.** Respect workspace preferences, personal
  drawing storage, visitor boundaries, access and recovery lifetimes. A
  visitor reset cannot change the published map. Reload may reconnect
  eligible work. Never replay an old menu, gesture or focus request. Do
  not assume drafts survive reload or copy credentials into workspace state.

## Worked example

1. Inspect raster A. Start Lasso features on polygon layer B. Open
   and dismiss layer C's menu. Focus returns to C's trigger. A is still
   current and the next drag selects features on B.
2. Open a calculation for two selected polygons. Bind `a` to raster A and
   enter `mean(a)`. Hide A, select another polygon and return to setup.
   The formula still uses A and the two captured polygons.
3. Submit once, start a new setup and return to an older histogram. When
   the run finishes, its record identifies A, the original pair and the
   mean. The histogram, new draft, pointer and focus remain as the user
   left them.

These outcomes apply whether a map, a comparison table or a combined
editor is in the foreground. Moving a formula editor into a table changes
presentation. Rebinding its variable to another layer requires an explicit
input change.
