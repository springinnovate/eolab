# EOLab engineering instructions

These instructions are mandatory for repository work. The task prompt defines
the requested outcome; these instructions govern investigation,
implementation, verification, and GitHub workflow.

## Draft-stage compatibility

While EOLab is in draft, add or retain backward compatibility only when the
user explicitly requests it for the change. When retiring a feature or model
version, remove its obsolete entry points, implementation, fields, checks,
serialization paths, tests and examples. This includes menu exceptions, shims,
aliases, migrations and rerun paths kept solely for old clients or saved runs.
Report which calls or workflows will stop working in the issue and pull request.

## Operating modes

Every task must be performed in exactly one of these modes.

### Audit mode

Audit mode is read-only with respect to repository files and history unless the
task explicitly authorizes creation of a report document or GitHub issue.

In audit mode:

- Do not edit source, tests, documentation, configuration, dependencies, or
  generated files.
- Do not create a branch, commit, or pull request.
- Do not reformat files.
- Record the exact baseline branch and commit SHA.
- Inspect current open issues and pull requests before classifying a finding.
- Identify overlapping, prerequisite, or superseding work.
- Inspect implementations, imports, call sites, tests, documentation, public
  contracts, deployment configuration, and relevant history.
- Architecture documentation and tests are evidence, not substitutes for
  inspecting the current implementation.
- Existing architecture may be questioned. Describe a proposed architectural
  redirection as an option or issue, but do not implement it.
- Distinguish demonstrated debt from preferences, stylistic alternatives, and
  speculative redesigns.
- Report intentional duplication, validation, polling, or locality as
  "no change recommended" when the evidence supports it.

### Remediation mode

Remediation mode implements one approved, bounded issue.

In remediation mode:

- Treat the current architecture and the approved issue as acceptance criteria.
  For UI work, preserve engineering boundaries and use the UI specifications
  to determine the intended presentation and behavior.
- Do not broaden the issue into a repository-wide cleanup.
- Do not perform adjacent findings merely because the same files are open.
- Do not change an existing architectural boundary unless the issue explicitly
  approves that architectural change.
- Make the smallest coherent change that resolves the identified root cause.

Do not mix audit and remediation in one task or pull request.

## Before editing

Before changing any file:

1. Inspect the actual implementations, imports, call sites, tests, public
   contracts, architecture documentation, and relevant open work.

2. Identify:
    - the component that owns the behavior;
    - higher-level components that use it;
    - its existing lower-level dependencies;
    - its peer components;
    - every dependency relationship the proposed change would add, remove, or
      redirect.

3. Write a short architecture-impact statement using:
    - **Used by** for higher-level consumers;
    - **Depends on** for lower-level providers;
    - **Coordinates with** for peers.

4. State:
    - the owner;
    - all architectural components expected to change;
    - added, removed, and redirected dependency edges;
    - whether a component would acquire knowledge of a sibling;
    - public-contract changes;
    - remaining coupling or compromise.

5. Do not edit until that statement has been written.

If there is no clear existing owner, the proposed change reverses a dependency,
or the requested behavior conflicts with an established boundary, stop
implementation and present an architectural option. Do not silently put the
behavior into the nearest controller, route, viewer, service, or utility module.

## Required dependency boundaries

- Client components may depend on API clients. Backend services must not know
  about browser components.

- The browser composition root may coordinate catalog selection, the map,
  analysis controls, style controls, rendering controllers, catalog-vector selections,
  and Processing. Sibling components must not import, call, authorize, pause,
  or inspect one another's implementation state.

- Do not create another top-level browser coordinator merely to reduce the size
  of the existing composition root.

- The catalog is the authority for persistent source identity. Browser and
  public API requests must use catalog collection, item, asset, or opaque
  lifecycle identifiers. Never accept or publish arbitrary filesystem paths.

- Catalog selection, pixel analysis, statistical analysis, Processing
  calculations, and raster rendering are separate capabilities. They may be
  coordinated by composition and may share neutral source-reading mechanisms,
  but one capability must not use another capability's implementation state as
  an authorization or availability condition.

- Raster analysis and raster rendering are sibling subsystems:
    - pixel picking and statistics must not depend on GeoServer, WMS
      publication, rendering eligibility, renderer state, map visibility, or
      detail previews;
    - raster rendering must not own pixel picking, statistics, histograms, polygon
      analysis, or Processing calculations;
    - styling may consume analysis results only through an explicit result
      contract or the browser composition layer.

- Normal WMS rendering may depend on GeoServer.

- Detail-only rendering may depend on the bounded Rasterio/GDAL reading core.

- Raster analysis and Processing may depend on appropriate neutral bounded
  reading contracts without depending on rendering implementation state.

- Shared raster modules may contain only neutral source, grid, window,
  bounded-read, cache, coalescing, cancellation, and related source-lifecycle
  mechanisms. They must not contain UI, rendering-selection, styling,
  histogram-presentation, feature-specific workflow, or GeoServer policy.

- Catalog-vector analysis selections must use immutable, path-free source and
  predicate descriptors. Read original sources through neutral bounded contracts;
  do not persist filtered vector copies or reusable geometry snapshots.
  Processing may prepare exact polygons and temporary raster masks for a single
  calculation. Processing owns their cleanup;
  they must not become catalog sources or be shared across jobs.
  Optional display outlines must not authorize or gate analysis.

- Infrastructure components must not import or call application-level
  services.

- Lower-level source readers, caches, storage adapters, execution mechanisms,
  and contracts must not know which feature, route, or UI invoked them.

- Catalog search and raster pixel/statistics APIs must continue to work when
  the map viewer is removed or GeoServer is unavailable.

## Dependency budget

For an ordinary remediation:

- New cross-subsystem dependency edges: zero unless explicitly approved in the
  issue and architecture-impact statement.
- New top-level services or coordinators: zero unless no existing component
  legitimately owns the behavior and an architectural option has been
  approved.
- New public contracts: zero unless required by external behavior approved in
  the issue.
- Shared-module additions: only neutral mechanisms needed by at least two
  callers with the same semantics.
- New dependencies or build tools: zero unless separately justified and
  approved.

## Technical-debt evidence requirements

A finding must identify concrete paths, symbols, call sites, contracts, and
observable consequences. Similar naming, file size, or code shape alone is not
evidence of technical debt.

For every proposed consolidation, compare:

- accepted inputs;
- returned values;
- errors and exceptions;
- authorization and ownership;
- lifecycle and cancellation;
- resource limits;
- concurrency behavior;
- caching and staleness;
- performance characteristics;
- public and test contracts.

Do not consolidate code unless those semantics genuinely match.

Do not create a generic shared abstraction merely because two implementations
look similar. Prefer domain-local helpers when sharing would introduce
cross-component knowledge, weaken ownership, or create a less precise contract.

Classify apparent duplicates before recommending removal:

- active duplicate implementation;
- compatibility alias;
- public re-export;
- migration or wire-schema version;
- domain-specific value type;
- test fixture or fake;
- generated definition;
- dead or unreachable definition;
- stale documentation only.

Prove that a definition is unused before removing it. Search static imports,
dynamic registration, string-based dispatch, configuration, templates,
serialization, tests, migration code, and public exports.

Large files are investigation targets, not automatic refactoring findings.
Recommend extraction only when the file contains demonstrably distinct
ownership or dependency responsibilities.

## Programming-by-contract and validation

Admitted source datasets and published outputs are immutable for the lifetime
of an EOLab instance. Validate them at admission or publication, then trust that
contract. Do not add runtime hashing, filesystem fingerprint comparisons or
before/after mutation checks for those datasets. Preserve source identity,
authorization, path confinement, actual read errors, output publication integrity,
expiry, cleanup and cancellation.

Temporal datasets (#812–#819) use the agreed update → refresh → calculate
workflow: operators may add or replace observations between calculations and
keep the files unchanged while calculations use them. Partial months are valid.
Explicit refresh updates admitted availability and affected caches while keeping
the logical dataset identity. Completed run outputs remain immutable. Trust this
operating contract; do not add mutation probes, source version pinning, historical
copies or dataset locks to enforce it. Implement this lifecycle in its approved
stages; a browser Catalog reload alone does not currently refresh source caches.

Processing calculations intentionally have no application-imposed ceiling on
cells, feature/coordinate counts, memory, disk use, or total planning/execution
time. Attempt the requested calculation; do not add preflight data scans or
resource estimates to reject large work. Preserve worker concurrency and wait
for native exit before releasing a slot. Keep cancellation, worker-crash/restart
recovery, source identity, authorization, valid-input checks, output integrity
and expiry/cleanup. Numerical accuracy and convergence checks are still required.
Interactive map readers retain their own request budgets; Processing uses the
same neutral readers with explicit unlimited-work settings. The general
resource-limit instructions below apply to limits that remain part of the
owning component's contract, not to reinstating removed Processing ceilings.

Program by contract to reduce complexity: establish invariants at the owning
input boundary or producer, then trust them in internal consumers. Trace the
producer and callers before adding validation. Passing EOlab-controlled data
through an internal function or serialization step does not by itself create
a new trust boundary.

Use precise types and direct operations instead of repeating checks of those
established invariants. Do not duplicate checks already performed by the language
or library, such as sequence length before unpacking. Translate actual failures
at the owning boundary when a useful application error is needed. Do not merely
move redundant checks into another helper or schema. Test producer-to-consumer
behavior; remove tests that exist only to preserve deleted defensive checks or
retest language/library behavior. Preserve genuine external-input, authorization,
lifecycle and resource-boundary validation.

Validation is normally required at:

- HTTP, browser, CLI, upload, and other user-input boundaries;
- catalog and external metadata boundaries;
- filesystem and mounted-source resolution;
- source identity at admission and publication;
- database reads, migrations, persisted jobs, and serialization;
- native libraries, subprocesses, GDAL, GeoServer, and other external systems;
- authorization, session ownership, and lifecycle transitions;
- cache identity and invalidation;
- cancellation and concurrency transitions;
- memory, work, time, output-size, and other resource limits.

A validation check is a candidate for removal only when all of the following
are demonstrated:

- every caller is trusted and internal;
- every caller reaches the code through the owning validated boundary;
- the invariant is represented by the established contract;
- the check has no authorization, lifecycle, staleness, cancellation, or
  resource-limit role;
- removing it does not make failure later, less local, or harder to diagnose;
- tests prove the intended contract.

Do not remove a check merely because it appears repeatedly.

Do not replace security, data-integrity, lifecycle, or resource-limit checks
with `assert`. Assertions are appropriate only for programmer invariants that
cannot be caused by external or persisted data.

When the same invariant is checked at several internal layers, identify the
true owning boundary and propose removal from lower layers only after tracing
all call paths.

## Polling, notifications, and asynchronous work

Do not assume server push is inherently simpler or better than polling.

Classify each repeated request as one of:

- status polling;
- health or diagnostics sampling;
- bounded retry with backoff;
- debounce;
- cache revalidation;
- cancellation cleanup;
- periodic reconciliation.

Before recommending SSE, WebSockets, database notifications, or another push
mechanism, document:

- measured latency and request volume;
- expected update frequency;
- the authoritative state snapshot;
- notification loss and reconnect behavior;
- race handling between snapshot and subscription;
- replay requirements;
- authorization and owner isolation;
- proxy and deployment compatibility;
- connection, memory, and backpressure limits;
- shutdown and cleanup;
- fallback behavior;
- operational complexity.

Push notifications should normally be hints to refresh authoritative state, not
a second state store.

Periodic health and operational diagnostics may correctly remain polling.
Performance changes require before-and-after measurements and must be separated
from unrelated cleanup.

## CSS and browser presentation

EOLab targets desktop browsers. Check narrower desktop windows and browser
zoom when reviewing layout. Skip phone layouts, mobile navigation and
touch-specific controls unless the user explicitly requests them.

Audit CSS for:

- duplicate selectors and declarations;
- contradictory rules;
- unnecessary specificity;
- avoidable `!important`;
- repeated hard-coded values that should use an existing token;
- dead selectors;
- inconsistent state-class naming;
- styles owned by the wrong component;
- unintentional source-order dependencies;
- inaccessible focus, disabled, busy, hidden, or error states;
- responsive overflow or layout inconsistencies.

For behavior-preserving cleanup, preserve cascade order, specificity,
appearance and responsive behavior. An approved redesign can change layout,
styles and breakpoints within scope. Maintain accessibility and verify
unaffected surfaces. Do not mass-reformat CSS while making a semantic change.

Do not introduce a CSS framework, CSS-in-JS system, naming convention rewrite,
or wholesale stylesheet split as part of an ordinary cleanup issue.

Use real-browser or equivalent presentation verification when a change can
affect layout, visibility, focus, or interaction.

## Implementation discipline

- Reuse the established pipeline for an existing capability. Before adding a
  renderer, pixel reader, analysis path, publication workflow, or other parallel
  implementation, trace the existing owner and extend its source or lifecycle
  contract. A model output or temporary source is not a reason to create a
  second implementation of behavior the application already provides.
- Temporary rasters use the ordinary GeoServer rendering, raster styling and
  original-source analysis pipelines. Their run/session ownership and automatic
  expiry belong at source-access and lifecycle boundaries, not in replacement
  renderers or pixel-picking implementations. Preserve the independence of
  numerical analysis from rendering.
- If an existing pipeline cannot support a new source, explain the concrete
  contract gap and propose an extension before building an alternative. Obtain
  explicit approval for a separate pipeline; implementation convenience alone
  is not sufficient justification.
- Make the smallest coherent change in the owning component.
- Keep one independently reviewable root cause per issue and pull request.
- Do not add unrelated responsibilities to coordinator, composition, route,
  viewer, or service modules.
- Prefer an existing interface or protocol at a component boundary.
- Do not bypass authorization, source-identity, lifecycle, resource-limit,
  cache, error, ownership, or cancellation contracts.
- Do not weaken a safety policy to simplify code.
- Do not duplicate a lower-level implementation inside another subsystem.
- Avoid new cross-subsystem imports.
- Do not change a public contract unless the approved issue requires it.
- Do not rename or move unrelated symbols.
- Do not reformat unrelated code.
- Preserve unrelated user changes.
- Separate behavior-preserving cleanup from behavior or performance changes.
- Do not modify tests merely to accept a new coupling or changed architecture.

## Documentation requirements

Keep end-user documentation in the README, limited to useful setup and
usage information. Link to configuration and executable examples instead of
copying their contents. Do not create or maintain feature manuals,
implementation recaps or change histories under `docs/` unless explicitly
requested. Routine implementation refactors do not require prose updates;
update the README only when its setup or user-facing guidance changes.

Every new or materially modified named class, function, method, or public
contract must have complete type information and documentation.

Before committing, review every added or changed name and docstring alongside
a real call or construction site. **Without reading the implementation, can a
developer tell what it does, what it returns or changes, and why to use it?**
Rewrite unclear names or opening sentences before considering the change done.

Names and documentation must make sense to a developer reading the code:

- Name classes for what they represent and functions or methods for what they
  do. Use an action and its object: `get_upload_source` is clearer than
  `resolve` when returning upload metadata and a file path. Do not use a
  docstring to compensate for a vague name, or lengthen names just to repeat
  the class or module context.
- Start module and symbol documentation with its purpose or behavior in plain
  language. Say "Return this browser's upload metadata and original GeoPackage
  path", not "Authorize a short read", when that is what the function returns.
  Explain when or why to call it if the purpose is still unclear.
- Use established domain terms and explain necessary technical language.
  Do not use phrases such as "source grant" or "bounded submission envelope"
  as substitutes for naming the actual file, metadata, value or operation.
- Distinguish field names from literal values: write "the literal string
  `"data"`", not just "uses data". Include a small concrete example when it
  removes ambiguity; do not add examples or prose mechanically.
- Keep important contract details after the purpose. Explain concrete limits,
  session ownership, checksum contents, side effects, expiry and cancellation
  where relevant; do not replace those details with vague assurances.
- Describe current behavior in the README and code documentation. The UI
  specifications define the intended experience. Keep plans, progress
  reports and generation history out of both.
- Before renaming, trace callers, registration, serialization and public
  exports. Internal clarity must not silently change a supported API, CLI,
  environment setting, database field or wire format.

For Python:

- use complete type annotations;
- use Google-style docstrings;
- document `Args`, `Returns`, and `Raises` where applicable;
- describe contract semantics, not an implementation transcript.

For JavaScript:

- use complete JSDoc with parameters, return values, and thrown errors where
  applicable.

Do not perform repository-wide docstring churn as part of an unrelated issue.
Untouched undocumented code is a separate finding.

## UI changes

Before designing, implementing or reviewing **any UI change**, read and
apply the relevant sections of all three specifications. This file sets
engineering boundaries, process and verification requirements.

| Question | Authority |
| --- | --- |
| Which states change, who decides, and what must survive? | [UI_ARCHITECTURE.md](UI_ARCHITECTURE.md) covers identity, transitions, commands and recovery. |
| How should a person recognize and operate the control? | [DESIGN.md](DESIGN.md) covers component roles, control conventions, layout, density and visual states. |
| What should a person read or hear? | [UI writing guide](docs/ui-writing-guide.md) covers terminology, labels, accessible names, help, messages, reports and instructions. |

Read and apply the writing guide before adding, changing or reviewing any
user-facing text, even outside the UI.

**For redesigns, begin with the user task.** Use the running application,
code and tests to identify capabilities, scientific requirements and
technical constraints. Widespread use, screenshots and passing tests alone
give a UI convention no authority. Preserve meaningful tasks, scientific
terms, computational correctness, access and recovery. Within scope,
combine, split or replace views as needed. An arrangement that satisfies
the specifications needs no exception simply because it differs from the
current UI.

- Before implementation, name the applicable rules by section and the
  relevant design roles in the architecture-impact statement. Identify
  the owner, target, timing, changed and preserved state, and recovery.
  Reuse the specified semantics across entry points. Shared behavior alone
  does not justify shared code.
- Evaluate navigation, hierarchy, language, layout, interaction and control
  placement across the whole task. Trace any constraint to its owner. If a
  view ties a capability to a panel or DOM location, separate that assumption
  from the underlying contract. Seek approval before changing an engineering
  boundary. A new presentation alone need not change one.
- If a proposed change conflicts with a rule, stop that part and explain
  the user need, affected workflows, alternative and trade-off. Obtain
  explicit approval for a departure. Neither current behavior nor
  implementation convenience changes a rule. Report unrelated discrepancies
  separately. Reviewers must flag unapproved departures.
- When an approved change introduces or revises a shared rule, role or
  term, update its owning specification in the same PR. Give a contrasting
  example where needed. Record the justification and scope of any approved
  exception in the PR. Never weaken a specification to fit an implementation.
- Add or extend regression tests for important interaction invariants at
  their owner and across affected entry points. Assert what changed **and**
  what was preserved. Cover invalid targets, cancellation and delayed
  responses where relevant. Check scientific values, units and inclusion.
  If a test requires a layout or route the redesign replaces, identify the
  guarantee it protected and prove it through the new UI. Retain checks
  for accessibility, safety and scientific outcomes.
- Check the rendered controls together, including keyboard operation,
  visible focus, accessible names, long labels, text zoom, narrower desktop windows
  and applicable loading, empty, error, read-only and restricted states.
  Verify wording from setup through results and downloads. Report evidence
  and untested cases in the PR.

### Functional parity for every redesign task

Require functional parity before accepting a redesign. For each affected
workflow, including those reached through a surface being replaced, record
the baseline revision, entry points, permitted users and observable outcome.
Use the working application as the baseline. An omission from a mockup or
a later redesign date never authorizes removing access.

Map each capability to its retained or replacement route in the PR. Give
a reproducible check and the observed result for each, including the way
back to ongoing work. Use representative data to compare the same inputs,
results, permissions and recovery before and after the change. Reuse the
tests and browser checks above. Identify any intentional difference,
its explicit approval and the evidence for the new behavior.

Keep the working route available until its replacement is verified.
Report missing and unverified cases as open acceptance items. A passing
suite alone cannot establish parity.

## Check that the app gives users the right result

For substantial audits, divide the work among these four roles.
Small tasks can combine roles.

1. Coordinator: List the user tasks being checked, assign reviewers,
   and record what has and has not been tested.

2. Feature tester: Try complete user tasks with representative data.
   Write down what a correct result should look like before reading
   the implementation or existing tests.

3. Code reviewer: Trace those tasks through the relevant code.
   Check calculations, data handling, performance, and whether tests
   actually verify the result the user sees.

4. Challenger: Try different data and question assumptions made by
   the feature and its tests. For example, a number inside a field
   name does not necessarily represent a year or chart coordinate.

Check the actual result: displayed values, labels, units, plotted
positions, and which data was included or omitted. A working button
or successful request is only part of the check.

For example, two different CO2 measurements must remain distinguishable
on the chart. Checking that two points exist would miss a problem if
both have the same misleading label and position.

The extra review pass must try different examples or use a different
way of checking the result. Repeating the same tests is not an extra
review.

Report what was checked and what remains untested. Do not describe
the whole application as verified because many tests passed.

Keep each approved fix focused. Record unrelated problems separately.

### Reviewing pull requests for regressions

Use P2 or higher as the default severity threshold for a correctness review.
Honor a different threshold when the requester specifies one. Report every
supported finding that meets the threshold, with no target or cap on the
count. Zero findings is a valid result. Start by listing the user-visible
guarantees affected by the diff. Finish when each has been checked or
marked unverified with a reason.

Try to disprove each suspected regression. Where feasible, run the smallest
triggering case on both the base and head commits. For each finding, identify
the changed code, the trigger, the expected and actual behavior, and the
impact that warrants its severity. Say which results you observed and which
conclusions you inferred from the code.

Group symptoms that the same correction addresses and keep each scenario as
a regression case. When proposing separate fixes, explain what would still
fail after applying just one of them.

## Verification

- Add tests at the component that owns the behavior.
- Add integration tests at real component boundaries rather than exposing
  internals.
- Preserve tests proving catalog search and raster analysis work without the
  map viewer.
- Preserve tests proving pixel and statistical analysis work without
  GeoServer or a published rendering layer.
- Preserve Processing, catalog-selection, source, authorization, cancellation,
  staleness, and resource-limit contracts relevant to the change.
- Add a dependency/import regression test when a demonstrated boundary is
  important and accidental reversal would be costly.
- Prefer precise existing architecture tests over a generic dependency
  framework.
- Run the smallest relevant tests during development and the required complete
  suites before reporting completion.
- Run the production frontend build for browser changes.
- Report skipped or unavailable tests explicitly.
- Never claim a command passed unless it was actually executed against the
  reported commit.

## GitHub workflow

- Create or identify the GitHub issue before implementation.
- Assign every issue and pull request to `richpsharp`.
- Use exactly one branch-kind prefix:
    - `task/<issue-number>-<kebab-case-summary>`
    - `feature/<issue-number>-<kebab-case-summary>`
    - `bugfix/<issue-number>-<kebab-case-summary>`
- Do not use `task/feature/bugfix/...` as a combined path.
- Base independent remediation branches on current `main`.
- Do not stack pull requests unless the dependency is explicit and unavoidable.
- Identify overlapping open pull requests before starting.
- Use one pull request per issue and root cause.
- Create every pull request as an actual GitHub draft.
- After creating or updating a pull request, verify its actual draft state and
  assignee through GitHub rather than relying on its description.
- Follow Phase 1 below for review. Only Phase 2 permits an agent to merge.
- Use one commit per independently reviewable issue raised during review.
- A review comment requiring a separate code correction should normally receive
  a separate commit.
- Group comments into one commit only when they describe the same root cause or
  cannot be separated while keeping the code and tests coherent.
- Do not create one commit per superficial line comment when one root-cause
  change resolves them together.

### Phase 1 — Independent review and personal verification

Use this phase for every batch, including a single PR. Keep the PRs
separate. Group related decisions for `richpsharp` so one review of a
combined build can cover several changes.

- Ask an agent or person who did not implement the change to review the
  diff against the issue and the regression rules above. For behavior
  changes, have an independent tester state the expected outcome first,
  then try representative and challenging inputs. Check the combined
  result as well as each change. For small tasks one independent reviewer
  can do both. Report gaps explicitly. A self-review cannot substitute
  for an independent check.
- Classify each PR by the consequences of a mistake, how easily someone
  would notice it and whether it can be undone. Use the highest applicable
  risk. Escalate uncertainty and interactions between PRs.

| Risk | Examples | What needs personal attention |
| --- | --- | --- |
| Low | Routine documentation, wording or presentation with unchanged meaning | Summarize the evidence together. No separate walkthrough per PR. |
| Moderate | Interaction changes, draft behavior, input selection | Give a short task on Test and the observable result to judge. |
| High | Scientific results, access, persistence, deletion, recovery, architecture, deployment or review rules | Explain the failure case, independent evidence and recovery limits. Obtain an explicit decision on each high-risk change. |

Give one short summary. Lead with the decisions, blockers and untested
behavior. Include the target branch and base commit, PR numbers and head
commits, risks, dependencies and proposed order. For a combined Test
preview, link the site and identify the exact commit. Distinguish live
checks from simulated responses and isolated calculations. Keep detailed
evidence in each PR. When several decisions are waiting, prioritize
verification and fixes over adding more review work.

Keep each PR in draft until `richpsharp` personally verifies deployment
and behavior where applicable. For changes with no runtime effect,
review the change directly. One confirmation can cover several PRs.
By default `richpsharp` marks them ready and merges them.

### Phase 2 — Merge a specifically authorized batch

Only `richpsharp` can explicitly delegate a merge. One message can confirm
personal verification and authorize the listed batch or a named subset
into the stated branch. The message can refer to a specific summary and
must explicitly cover each high-risk decision. Requests to
implement, review or deploy, positive feedback and green checks do not
authorize merging. Agents must never submit an approval, enable auto-merge
or bypass repository protections.

1. Before marking a draft ready, verify personal confirmation, scope,
   the reviewed base and head commits, dependencies, independent review
   and green checks. Address blocking findings. Leave omitted PRs in draft.
   Verify a requested subset together without adding unapproved dependencies.
2. Mark only verified, authorized PRs ready as needed. Before each merge,
   recheck the target, commits, mergeability, required approvals and CI.
   Merge in order, specifying the expected head SHA. Account for earlier
   authorized merges on the branch when checking the base.
3. Hold the affected PR and its dependents on a conflict, unexpected
   commit, failed check, missing approval or invalidated evidence. Report
   the blocker. Recheck the affected combination before resuming. Obtain
   fresh confirmation and authorization if the reviewed changes, scope,
   target or evidence materially change. A new PR head always requires
   fresh authorization. Unaffected independent PRs can proceed.
4. Verify the merged commits on the target and check the integrated
   result. Report what landed, what remains open and any failures.
   Authority ends with this batch. Production release requires separate
   explicit authorization.

## Required pull-request report

Every remediation pull request must report:

1. The component that owns the implementation.
2. Every architectural component changed.
3. The **Used by**, **Depends on**, and **Coordinates with** relationships.
4. Every dependency relationship added, removed, or redirected.
5. Whether any subsystem acquired knowledge of a sibling.
6. Every public-contract change.
7. Any architectural compromise or remaining coupling.
8. The behavior and safety invariants preserved. For UI redesigns, include
   the [functional parity evidence](#functional-parity-for-every-redesign-task).
9. The exact tests, builds, formatters, linters, and checks executed.
10. Tests that were skipped or could not be executed, with the reason.
11. The exact commit deployed for verification, when applicable.
12. Confirmation of the actual GitHub draft and assignee state.
13. Risk and rationale, independent review results, outstanding findings
    and the decisions that require personal verification.

If satisfying the functional request conflicts with these constraints, stop
implementation and explain the conflict rather than implementing a shortcut.
