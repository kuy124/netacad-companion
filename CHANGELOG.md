# Changelog

## 0.1.7

- Chromium browsers now capture NetAcad component requests directly from page fetch and XHR calls when the browser does not report them through `webRequest`.
- Fetch requests created with a `Request` object are supported by the launch interceptor.
- Cross-origin course frames no longer stop answer-data capture when their top-level URL cannot be read.
- Brutal mode now locates the visible question body instead of hidden screen-reader duplicates, restoring highlights and solving on later final-exam questions.
- Offscreen carousel slides no longer block the visible question's shared Submit control, and late or asynchronously enabled Submit controls are retried briefly.

## 0.1.6

- **Export answers** identifies the JSON download and shows when it is preparing, starts, or needs a retry.
- Exporting before questions load shows what to do next. Repeat clicks during export no longer start duplicate downloads.
- **Select answers**, **Export answers**, and its status stay stacked when NetAcad uses a horizontal footer layout.

## 0.1.5

- Easy and Brutal index questions as they render, reducing full-page scans on long quizzes.
- Multiple-choice answers match exact, case-sensitive labels even when the choices are shuffled or carry screen-reader counters. Brutal verifies the full selection before submitting.
- Brutal submits when the button appears or enables, including after the quiz redraws already-selected answers. It skips disabled copies and prevents duplicate automatic submits across course frames.
- Matching questions with a dropdown per row work across shadow roots. Auto-checked activities without a Submit button no longer hold up later questions.
- **Export answers** downloads a local JSON report with the loaded question data and resolved answer labels.
- The chapter checklist preserves nested topic numbers, ignores hidden course frames, and pauses videos when stopped, including videos that were already playing.

## 0.1.4

- Switching to Brutal during a chapter checklist now answers and submits the
  current exam or quiz instead of being refused (it selected answers but never
  submitted). The checklist's own steps and its solve-only hotkey are unchanged.
- Submit lookup now finds sibling controls across shadow roots without clicking
  another question's or form's Submit button.

## 0.1.3

- Adobe Animate players now use their native scrubber commit for skipping,
  including translated and unlabelled controls; full playback remains stoppable.
- Reused shadow-root unwrapping for batched question discovery, so controls and
  completion state are read from the actual question rather than its host.
- Completed and reveal-only activities no longer attempt submission; inline
  questions cannot fall back to an unrelated form's Submit button.
- Submit waits through slower renderer validation and rechecks completion after
  every wait, including the final attempt.
- Course scripts no longer run in login frames, preventing repeated cross-origin
  answer-data fetch errors.

- Fixed Brutal submission for delayed/nested-shadow controls, iframe mode changes, and separate inline self-checks; pending submits cancel on Easy mode or navigation.

- Embedded reading/reveal labs are no longer excluded by name; graded labs and Packet Tracer stay manual.
- Reveal text buttons, popups, and re-rendered lab steps are handled across readable frames and shadow roots.
- Added default-on animation skipping using native timelines, seek controls, and renderer-provided end controls.
- Lab response forms and assessment Start buttons remain untouched; Stop cancels native animation playback.

## [0.1.2] - Quiz-start fix and draggable panel

### Added
- New NetAcad Companion icon, with an editable SVG and 16, 32, 48 and 128 px toolbar assets.
- Drag the panel header or compact control to move it away from course buttons.
- Move the focused header with arrow keys; Home resets its position. The panel stays on-screen after resizing.

### Fixed
- Select answers and its hotkey remain available during checklist runs, without automatic submission.
- Busy solver requests retain their checklist context instead of being dropped.
- Checklists no longer click quiz or self-check Start buttons. These activities stay pending for manual Start.
- The first question can be selected after a manual Start without submitting it first, including nested frames.
- New components no longer inherit the traversal identity of removed components.
- Standard `_isCorrect` answer data is supported alongside existing selection flags.
- Graded assessments remain manual.

## [0.1.1] - Naming and documentation

### Changed
- Renamed the project, extension UI and repository to NetAcad Companion.
- Removed emojis and shortened the documentation and release notes.
- Kept existing preferences and extension identifiers for compatibility.

## [0.1.0] - Initial release

### Added
- NetAcad-styled Easy/Brutal controls and keyboard shortcuts.
- Selectable chapter checklists with a fast, adjustable 0.2-second default pace.
- Ordered text reading, reveal/tab handling, native video skipping, and document visits.
- Pending-item reporting, bounded rechecks, Stop controls, and Chrome/Firefox packages.

### Fixed
- Duplicate overlays in course frames.
- Back-and-forth scrolling through overlapping wrappers.
- Repeated clicks when tabs/buttons rerender.
- Ignored native PDF description/instructions buttons.
- Reading summaries skipped merely because their title contains “Practice.”

### Important
- Graded quizzes/exams and unsupported activities remain manual.
- Firefox packages are unsigned temporary add-ons.
- Heavily based on and inspired by [ingui-n/netacad-solver](https://github.com/ingui-n/netacad-solver);
  original solver credit belongs to the upstream project. See [NOTICE.md](NOTICE.md).

[0.1.2]: https://github.com/kuy124/netacad-companion/releases/tag/v0.1.2
[0.1.1]: https://github.com/kuy124/netacad-companion/releases/tag/v0.1.1
[0.1.0]: https://github.com/kuy124/netacad-companion/releases/tag/v0.1.0
