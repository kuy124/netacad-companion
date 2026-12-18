import {
  deepHtmlSearch,
  deepHtmlSearchAll,
  deepHtmlFindByTextContent,
  enableTextSelection,
  unwrapElementContent
} from "./domHelper";
import { mountChapterChecklist } from "./chapterChecklist";

let isSuspendRunning = false;
let suspendTask = Promise.resolve();
const components = new Map();
let questions = [];
const componentUrls = new Set();
const loadingComponentUrls = new Set();
const processedAccordionQuestions = new WeakSet();
const resolvedQuestionDivs = new Map();

const isExtensionContextValid = () => Boolean(globalThis.chrome?.runtime?.id);
const isExtensionContextInvalidatedError = error =>
  /extension context invalidated/i.test(String(error?.message || error));

const QUESTION_REFRESH_DEBOUNCE = 50;
const HIGHLIGHT_CLASS = 'netacad-solver-highlight';
const HIGHLIGHT_ACCENT_CLASS = 'netacad-solver-highlight-accent';
const HIGHLIGHT_CSS = `
  .${HIGHLIGHT_CLASS} {
    outline: var(--netacad-hl-outline, 3px solid #22c55e) !important;
    outline-offset: 2px !important;
    border-radius: 6px !important;
    background-color: var(--netacad-hl-bg, rgba(34, 197, 94, 0.16)) !important;
    box-shadow: var(--netacad-hl-shadow, 0 0 0 3px rgba(34, 197, 94, 0.25)) !important;
    transition: background-color 0.15s ease, outline-color 0.15s ease !important;
  }
  .${HIGHLIGHT_CLASS}.${HIGHLIGHT_ACCENT_CLASS} {
    outline-color: rgba(var(--netacad-hl-accent-rgb, 34, 197, 94), var(--netacad-hl-accent-alpha, 1)) !important;
    background-color: rgba(var(--netacad-hl-accent-rgb, 34, 197, 94), calc(var(--netacad-hl-accent-alpha, 1) * 0.16)) !important;
    box-shadow: 0 0 0 3px rgba(var(--netacad-hl-accent-rgb, 34, 197, 94), calc(var(--netacad-hl-accent-alpha, 1) * 0.25)) !important;
  }
`;
const highlightRoots = new WeakSet();

const HIGHLIGHTS_VISIBLE_KEY = 'netacad-solver-highlights-visible';
const MODE_KEY = 'netacad-solver-mode';
let mode = 'safe';
let brutalForceSubmit = false;
const HIGHLIGHT_VARS_ON = {
  '--netacad-hl-outline': '3px solid #22c55e',
  '--netacad-hl-bg': 'rgba(34, 197, 94, 0.16)',
  '--netacad-hl-shadow': '0 0 0 3px rgba(34, 197, 94, 0.25)',
  // Numeric gate (1 = shown, 0 = hidden) consumed by the per-answer accent
  // colours, so those inherit the same O(1) show/hide toggle.
  '--netacad-hl-accent-alpha': '1',
};
const HIGHLIGHT_VARS_OFF = {
  '--netacad-hl-outline': '0 solid transparent',
  '--netacad-hl-bg': 'transparent',
  '--netacad-hl-shadow': 'none',
  '--netacad-hl-accent-alpha': '0',
};
let highlightsVisible = true;
let lastToggleAt = 0;

const normalizeElementText = text => String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();

// Minimal HSL -> RGB (h in degrees, s/l in 0..1) returning rounded 0-255 parts.
const hslToRgb = (h, s, l) => {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = ((h % 360) + 360) % 360 / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;

  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  const m = l - c / 2;
  return [r, g, b].map(v => Math.round((v + m) * 255));
};

// Apply the current visibility state as CSS custom properties on a document
// element. Custom properties inherit across shadow-DOM boundaries, so this
// toggles every highlight inside the document (and its shadow roots) at once.
const applyVisibilityVars = docElement => {
  if (!docElement?.style?.setProperty)
    return;

  const vars = highlightsVisible ? HIGHLIGHT_VARS_ON : HIGHLIGHT_VARS_OFF;

  for (const [name, value] of Object.entries(vars)) {
    try {
      docElement.style.setProperty(name, value);
    } catch (e) {
    }
  }
};

// Custom properties do not cross iframe boundaries, so recurse into every
// same-origin iframe document and apply the variables there too.
const applyVisibilityToDocument = doc => {
  if (!doc?.documentElement)
    return;

  applyVisibilityVars(doc.documentElement);

  let iframes = [];

  try {
    iframes = [...(doc.querySelectorAll?.('iframe') || [])];
  } catch (e) {
    return;
  }

  for (const iframe of iframes) {
    try {
      if (iframe.contentDocument)
        applyVisibilityToDocument(iframe.contentDocument);
    } catch (e) {
    }
  }
};

const ensureHighlightStyle = root => {
  if (!root || highlightRoots.has(root))
    return;

  const isDocument = root.nodeType === Node.DOCUMENT_NODE;
  const ownerDocument = isDocument ? root : root.ownerDocument;

  if (!ownerDocument?.createElement)
    return;

  const target = isDocument ? (root.head || root.documentElement) : root;

  if (!target)
    return;

  highlightRoots.add(root);

  const style = ownerDocument.createElement('style');
  style.setAttribute('data-netacad-solver-highlight', 'true');
  style.textContent = HIGHLIGHT_CSS;
  target.appendChild(style);

  // Ensure the visibility state is applied for this document/scope.
  if (isDocument)
    applyVisibilityVars(root.documentElement);
  else
    applyVisibilityVars(ownerDocument.documentElement);
};

// Spread colours around the hue wheel so any number of answers get visually
// distinct highlights (golden-angle stepping keeps adjacent hues far apart).
const accentRgbForIndex = index => {
  const hue = (Number(index) * 137.508) % 360;
  const [r, g, b] = hslToRgb(hue, 0.72, 0.5);
  return `${r}, ${g}, ${b}`;
};

const highlightElement = (element, { accentIndex } = {}) => {
  if (!element)
    return;

  if (element.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
    [...element.children].forEach(child => highlightElement(child, { accentIndex }));
    return;
  }

  if (element.nodeType !== Node.ELEMENT_NODE)
    return;

  try {
    ensureHighlightStyle(element.getRootNode());
    if (!element.classList.contains(HIGHLIGHT_CLASS))
      element.classList.add(HIGHLIGHT_CLASS);

    if (accentIndex !== undefined) {
      const color = accentRgbForIndex(accentIndex);
      if (!element.classList.contains(HIGHLIGHT_ACCENT_CLASS))
        element.classList.add(HIGHLIGHT_ACCENT_CLASS);
      if (element.style.getPropertyValue('--netacad-hl-accent-rgb') !== color)
        element.style.setProperty('--netacad-hl-accent-rgb', color);
    }
  } catch (e) {
  }
};

const isVisibleElement = (element, requireViewport = true) => {
  if (!element)
    return false;

  try {
    const visibilityElement = element.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? element.host : element;
    const view = visibilityElement?.ownerDocument?.defaultView || window;
    const rect = visibilityElement?.getBoundingClientRect?.();
    if (!rect || rect.width <= 0 || rect.height <= 0)
      return false;
    if (requireViewport && (rect.bottom <= 0 || rect.right <= 0 || rect.top >= view.innerHeight || rect.left >= view.innerWidth))
      return false;

    let currentElement = visibilityElement;

    while (currentElement?.nodeType === 1) {
      if (currentElement.hidden || currentElement.getAttribute?.('aria-hidden') === 'true')
        return false;

      const style = view.getComputedStyle(currentElement);
      if (style.display === 'none' || style.visibility === 'hidden')
        return false;

      currentElement = currentElement.parentElement || currentElement.getRootNode?.()?.host;
    }

    return !view.frameElement || isVisibleElement(view.frameElement, requireViewport);
  } catch (e) {
    return false;
  }
};

const persistPreference = (key, value) => {
  if (!isExtensionContextValid())
    return;

  try {
    chrome.storage.local.set({ [key]: value });
  } catch (e) {
    if (!isExtensionContextInvalidatedError(e))
      console.error(e);
  }
};

const persistHighlightsVisible = () => persistPreference(HIGHLIGHTS_VISIBLE_KEY, highlightsVisible);
const persistMode = () => persistPreference(MODE_KEY, mode);

const setHighlightsVisible = (visible, { persist = false } = {}) => {
  highlightsVisible = Boolean(visible);

  try {
    applyVisibilityToDocument(document);
  } catch (e) {
  }

  if (persist)
    persistHighlightsVisible();

  updateModeBadge();
  return highlightsVisible;
};

const toggleHighlights = () => {
  // The manifest command (via the background script) and the in-page keydown
  // handler can both fire for one key press. Ignore a duplicate toggle that
  // arrives immediately after the previous one.
  const now = Date.now();

  if (now - lastToggleAt < 400)
    return highlightsVisible;

  lastToggleAt = now;

  return setHighlightsVisible(!highlightsVisible, { persist: true });
};

const setMode = nextMode => {
  // Switching mode while a chapter checklist runs is allowed: the checklist
  // skips exams and quizzes ("needs manual review"), and switching to Brutal
  // there is how the user answers and submits one. Only automatic runs stay
  // inert during a checklist (see main()), so this never races the checklist.
  if (!['safe', 'brutal'].includes(nextMode) || nextMode === mode)
    return mode;

  mode = nextMode;
  brutalForceSubmit = mode === 'brutal';
  persistMode();
  updateModeBadge();

  // Switching TO brutal means "solve and submit now": run the pass right
  // away (an idle page never re-runs main() on its own) and force the
  // submit even when the answers were already selected, e.g. by Safe
  // mode's Ctrl+Shift+Y earlier.
  if (mode === 'brutal')
    suspendMain();

  return mode;
};

const toggleMode = () => setMode(mode === 'brutal' ? 'safe' : 'brutal');
const MODE_CONTROLS_ID = 'netacad-solver-controls';
const MODE_BADGE_ID = 'netacad-solver-mode-badge';
const getTabControls = () => {
  try { return window.top.document.getElementById(MODE_CONTROLS_ID); } catch (e) { return null; }
};

const updateModeBadge = () => {
  const controls = document.getElementById(MODE_CONTROLS_ID);

  if (!controls)
    return;

  // Only mode changes rewrite text; routine question refreshes leave the UI alone.
  if (controls.dataset.mode !== mode) {
    controls.dataset.mode = mode;
    controls.querySelector(`#${MODE_BADGE_ID}`).textContent = mode === 'brutal' ? 'BRUTAL' : 'EASY';
    controls.querySelector('#netacad-solver-mode-description').textContent = mode === 'brutal'
      ? 'Automatically selects answers and submits as questions load.'
      : 'Select answers when you are ready, then review and submit.';
    controls.querySelectorAll('button[data-mode]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    });
  }

  const checklistRunning = Boolean(controls.dataset.checklistRunning);
  // Mode buttons stay usable while a checklist runs: switching to Brutal then
  // answers and submits the exam or quiz the checklist itself skipped.
  controls.querySelectorAll('button[data-mode], .solver-select').forEach(button => { button.disabled = false; });
  const statusKey = `${mode}:${checklistRunning}`;
  if (controls.dataset.status !== statusKey) {
    controls.dataset.status = statusKey;
    controls.querySelector('.solver-mode-status').textContent = checklistRunning
      ? 'Chapter checklist running' : mode === 'brutal' ? 'Automatic submission' : 'Manual submission';
    controls.querySelector('summary').setAttribute('aria-label', `NetAcad Companion controls, ${checklistRunning
      ? 'chapter checklist running' : mode === 'brutal' ? 'Brutal mode, automatic submission' : 'Easy mode, manual submission'}`);
  }

  controls.querySelector('#netacad-solver-highlights').checked = highlightsVisible;
};

const makeControlsDraggable = controls => {
  const summary = controls.querySelector(':scope > summary');
  const panel = controls.querySelector('.solver-panel');
  const header = controls.querySelector('.solver-panel-header');
  let drag = null;
  let moved = false;
  let positioned = false;
  const position = (right, bottom) => {
    const width = Math.max(controls.offsetWidth, controls.open ? panel.offsetWidth : 0);
    const height = controls.offsetHeight + (controls.open ? panel.offsetHeight + 8 : 0);
    controls.style.right = `${Math.max(12, Math.min(right, innerWidth - width - 12))}px`;
    controls.style.bottom = `${Math.max(12, Math.min(bottom, innerHeight - height - 12))}px`;
    positioned = true;
  };
  const fit = () => {
    if (!positioned || !controls.isConnected) return;
    const rect = controls.getBoundingClientRect();
    position(innerWidth - rect.right, innerHeight - rect.bottom);
  };
  for (const handle of [summary, header]) {
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.isPrimary || event.target.closest('button, input, a')) return;
      const rect = controls.getBoundingClientRect();
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY,
        right: innerWidth - rect.right, bottom: innerHeight - rect.bottom };
      moved = false;
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener('pointermove', event => {
      if (!drag || drag.id !== event.pointerId) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      event.preventDefault();
      position(drag.right - dx, drag.bottom - dy);
    });
    const endDrag = () => { drag = null; setTimeout(() => { moved = false; }, 0); };
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);
    handle.addEventListener('click', event => {
      if (moved) { event.preventDefault(); event.stopPropagation(); }
    }, true);
  }
  header.addEventListener('keydown', event => {
    if (event.target !== header) return;
    if (event.key === 'Home') {
      event.preventDefault();
      controls.style.removeProperty('right');
      controls.style.removeProperty('bottom');
      positioned = false;
    } else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault();
      const rect = controls.getBoundingClientRect();
      const step = event.shiftKey ? 60 : 20;
      position(innerWidth - rect.right + (event.key === 'ArrowLeft' ? step : event.key === 'ArrowRight' ? -step : 0),
        innerHeight - rect.bottom + (event.key === 'ArrowUp' ? step : event.key === 'ArrowDown' ? -step : 0));
    }
  });
  controls.addEventListener('toggle', fit);
  window.addEventListener('resize', fit);
  if (globalThis.ResizeObserver) new ResizeObserver(fit).observe(panel);
};

// One-click diagnostic: the extension already holds every question's course
// data and its resolved DOM, so it can export them together instead of the user
// digging through DevTools. Used to explain a wrong or skipped answer.
const buildAnswerReport = async () => {
  const raw = [];

  for (const url of componentUrls) {
    try {
      const res = await fetch(url);

      if (res.ok)
        raw.push(...await res.json());
    } catch (e) {
    }
  }

  const byId = new Map(questions.map(question => [question.id, question]));

  return {
    url: location.href,
    title: document.title,
    mode,
    capturedAt: new Date().toISOString(),
    componentCount: components.size,
    questions: [...components.values()].map(component => {
      const question = byId.get(component._id);

      return {
        id: component._id,
        component: component._component,
        resolved: Boolean(question),
        questionType: question?.questionType ?? null,
        skipped: question?.skip ?? null,
        body: component.body,
        items: (component._items || []).map(item => ({
          text: item?.text ?? item?.question ?? item?.preText ?? null,
          answer: item?.answer ?? null,
          correct: item?._shouldBeSelected ?? item?._isCorrect ?? null,
          options: (item?._options || []).map(option => ({ text: option?.text ?? null, correct: Boolean(option?._isCorrect) }))
        })),
        // What the page actually rendered, to catch reordered options.
        domLabels: (question?.inputs || []).map(entry => entry?.label?.textContent?.trim() ?? null)
      };
    }),
    raw
  };
};

const downloadAnswerReport = async controls => {
  const report = await buildAnswerReport();
  const count = report.questions.length;
  if (!count) return 0;

  const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  try {
    link.href = url;
    link.download = `netacad-answers-${Date.now()}.json`;
    link.hidden = true;
    controls.appendChild(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  return count;
};

// Exposed for the test suite (and manual console use) to inspect the report.
globalThis.__netacadSolverAnswerReport = buildAnswerReport;

// Native disclosure keeps the status compact and provides keyboard interaction.
const ensureModeBadge = () => {
  try {
    // Content scripts run in every course frame; only the tab owns the menu.
    if (window !== window.top || !document.body)
      return;

    if (!document.getElementById(MODE_CONTROLS_ID)) {
      const controls = document.createElement('details');
      controls.id = MODE_CONTROLS_ID;
      controls.innerHTML = `
        <style>
          #${MODE_CONTROLS_ID} {
            all: initial; --solver-accent: #3d7825; --solver-tint: #eef7e9;
            position: fixed; right: max(12px, env(safe-area-inset-right)); bottom: max(12px, env(safe-area-inset-bottom));
            z-index: 2147483647; display: block; width: min(260px, calc(100vw - 24px));
            color: #273139; font: 13px/1.5 CiscoSansTT, CiscoSans, Arial, sans-serif;
            text-align: left; color-scheme: light; isolation: isolate;
          }
          #${MODE_CONTROLS_ID}[data-mode="brutal"] { --solver-accent: #8c5515; --solver-tint: #fff5e6; }
          #${MODE_CONTROLS_ID} * { box-sizing: border-box; }
          #${MODE_CONTROLS_ID} svg { display: block; flex-shrink: 0; width: 18px; height: 18px; }
          #${MODE_CONTROLS_ID} strong { display: block; font-size: 13px; font-weight: 600; }
          #${MODE_CONTROLS_ID} > summary {
            display: flex; align-items: center; gap: 10px; min-height: 48px; padding: 0 12px; list-style: none;
            border: 1px solid #d4dadd; border-bottom: 3px solid #6abf4b; border-radius: 4px; background: #fff;
            box-shadow: 0 2px 8px #172d3d14; cursor: grab;
          }
          #${MODE_CONTROLS_ID} > summary::-webkit-details-marker { display: none; }
          #${MODE_CONTROLS_ID} > summary:hover, #${MODE_CONTROLS_ID}[open] > summary { background: #f5f9f2; border-color: #6abf4b; }
          #${MODE_CONTROLS_ID} .solver-mark { width: 21px; height: 21px; color: #4b8a31; }
          #${MODE_CONTROLS_ID} .solver-summary-copy { flex: 1; min-width: 0; white-space: nowrap; }
          #${MODE_BADGE_ID} {
            padding: 2px 6px; border-radius: 3px; color: var(--solver-accent); background: var(--solver-tint);
            font-size: 10px; font-weight: 700; letter-spacing: .035em;
          }
          #${MODE_CONTROLS_ID} .solver-chevron { width: 12px; height: 12px; color: #59636b; transition: transform .15s; }
          #${MODE_CONTROLS_ID}[open] .solver-chevron { transform: rotate(180deg); }
          #${MODE_CONTROLS_ID} .solver-panel {
            position: absolute; right: 0; bottom: calc(100% + 8px); width: min(344px, calc(100vw - 24px));
            max-height: calc(100dvh - 88px - env(safe-area-inset-bottom)); overflow: auto; overscroll-behavior: contain;
            border: 1px solid #d4dadd; border-radius: 5px; background: #fff; box-shadow: 0 6px 24px #172d3d24;
          }
          #${MODE_CONTROLS_ID}:not([open]) .solver-panel { display: none; }
          #${MODE_CONTROLS_ID} .solver-panel-header {
            display: flex; align-items: center; justify-content: space-between; gap: 12px;
            padding: 14px 18px; border-bottom: 1px solid #e3e7e9;
          }
          #${MODE_CONTROLS_ID} .solver-panel-header strong { font-size: 16px; }
          #${MODE_CONTROLS_ID} > summary, #${MODE_CONTROLS_ID} > summary *,
          #${MODE_CONTROLS_ID} .solver-panel-header, #${MODE_CONTROLS_ID} .solver-panel-header * {
            user-select: none !important; touch-action: none;
          }
          #${MODE_CONTROLS_ID} .solver-panel-header { cursor: grab; }
          #${MODE_CONTROLS_ID} .solver-mode-status { display: flex; align-items: center; gap: 6px; margin-top: 3px; color: #5b666e; font-size: 12px; }
          #${MODE_CONTROLS_ID} .solver-mode-status::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--solver-accent); }
          #${MODE_CONTROLS_ID} .solver-section { padding: 16px 18px; }
          #${MODE_CONTROLS_ID} .solver-panel-heading { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
          #${MODE_CONTROLS_ID} .solver-section-label { font-size: 10px; font-weight: 700; letter-spacing: .09em; color: #59636b; }
          #${MODE_CONTROLS_ID} .solver-shortcut { display: inline-flex; align-items: center; gap: 3px; white-space: nowrap; }
          #${MODE_CONTROLS_ID} kbd {
            display: inline-block; min-width: 17px; padding: 1px 4px; border: 1px solid #d7dde1; border-bottom-width: 2px;
            border-radius: 3px; background: #f8f9fa; color: #5b666e; font: 10px/1.5 Arial, sans-serif; text-align: center;
          }
          #${MODE_CONTROLS_ID} .solver-modes { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
          #${MODE_CONTROLS_ID} button {
            all: unset; box-sizing: border-box; font: inherit; color: inherit; cursor: pointer;
          }
          #${MODE_CONTROLS_ID} button[data-mode] {
            min-width: 0; padding: 12px; border: 1px solid #d5dce0; border-radius: 4px;
            background: #fff; transition: border-color .15s, background-color .15s;
          }
          #${MODE_CONTROLS_ID} button[data-mode="safe"] { --option-accent: #3d7825; --option-tint: #f0f8ec; }
          #${MODE_CONTROLS_ID} button[data-mode="brutal"] { --option-accent: #8c5515; --option-tint: #fff7eb; }
          #${MODE_CONTROLS_ID} button[data-mode]:hover { border-color: var(--option-accent); background: var(--option-tint); }
          #${MODE_CONTROLS_ID} button[data-mode][aria-pressed="true"] {
            color: var(--option-accent); background: var(--option-tint); border-color: var(--option-accent);
          }
          #${MODE_CONTROLS_ID} .solver-option-heading { display: flex; align-items: center; gap: 6px; }
          #${MODE_CONTROLS_ID} .solver-option-heading strong { flex: 1; font-size: 14px; }
          #${MODE_CONTROLS_ID} .solver-option-heading svg { width: 16px; height: 16px; }
          #${MODE_CONTROLS_ID} .solver-option-check {
            display: grid; place-items: center; flex: 0 0 14px; height: 14px; border: 1px solid #a2adb5;
            border-radius: 50%; color: transparent; font-size: 10px; line-height: 1;
          }
          #${MODE_CONTROLS_ID} button[aria-pressed="true"] .solver-option-check { color: #fff; border-color: var(--option-accent); background: var(--option-accent); }
          #${MODE_CONTROLS_ID} .solver-option-copy { display: block; margin-top: 7px; color: #59636b; font-size: 12px; line-height: 1.5; }
          #${MODE_CONTROLS_ID} #netacad-solver-mode-description { min-height: 36px; margin: 12px 0 0; color: #59636b; font-size: 12px; }
          #${MODE_CONTROLS_ID} .solver-highlights {
            display: grid; grid-template-columns: 1fr auto auto; align-items: center; gap: 10px;
            margin: 0; padding: 14px 18px; border-top: 1px solid #e3e7e9; cursor: pointer;
          }
          #${MODE_CONTROLS_ID} .solver-setting-description { display: block; margin-top: 2px; color: #59636b; font-size: 11px; }
          #${MODE_CONTROLS_ID} input[role="switch"] {
            appearance: none; width: 34px; height: 20px; margin: 0; padding: 2px;
            border: 1px solid #727d84; border-radius: 20px; background: #7b858b; cursor: pointer;
          }
          #${MODE_CONTROLS_ID} input[role="switch"]::before {
            content: ''; display: block; width: 14px; height: 14px; border-radius: 50%; background: #fff; transition: transform .15s;
          }
          #${MODE_CONTROLS_ID} input[role="switch"]:checked { background: #4c8a31; border-color: #4c8a31; }
          #${MODE_CONTROLS_ID} input[role="switch"]:checked::before { transform: translateX(14px); }
          #${MODE_CONTROLS_ID} .solver-footer {
            display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px;
            padding: 14px 18px; border-top: 1px solid #e3e7e9; background: #f7f9f9;
          }
          #${MODE_CONTROLS_ID} .solver-select {
            display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; min-height: 40px;
            padding: 8px 10px; border: 1px solid #579e39; border-radius: 3px; background: #6abf4b; color: #17320c; font-weight: 600;
          }
          #${MODE_CONTROLS_ID} .solver-select:hover { background: #5aaf3c; border-color: #4a902e; }
          #${MODE_CONTROLS_ID} .solver-select kbd { color: #274b19; border-color: #4a902e; background: #ffffff4d; }
          #${MODE_CONTROLS_ID} .solver-export {
            display: flex; align-items: center; gap: 8px; width: 100%; min-height: 44px;
            padding: 8px 10px; border: 1px solid #7a868c; border-radius: 3px; background: #fff; font-weight: 600;
          }
          #${MODE_CONTROLS_ID} .solver-export:not([aria-disabled="true"]):hover { border-color: var(--solver-accent); background: #f5f9f2; }
          #${MODE_CONTROLS_ID} .solver-export[aria-disabled="true"] { cursor: wait; background: #eef2f4; }
          #${MODE_CONTROLS_ID} .solver-export-status { margin: 0; margin-inline-start: 37px; color: #59636b; font-size: 12px; }
          #${MODE_CONTROLS_ID} .solver-close { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 3px; color: #59636b; }
          #${MODE_CONTROLS_ID} .solver-close:hover { background: #edf0f1; color: #273139; }
          #${MODE_CONTROLS_ID} :focus-visible { outline: 2px solid #1673a5; outline-offset: 3px; }
          @media (prefers-reduced-motion: reduce) { #${MODE_CONTROLS_ID} *, #${MODE_CONTROLS_ID} *::before { transition: none; } }
          @media (forced-colors: active) {
            #${MODE_CONTROLS_ID} button[aria-pressed="true"] { outline: 2px solid Highlight; }
            #${MODE_CONTROLS_ID} input { appearance: auto; }
            #${MODE_CONTROLS_ID} input::before { display: none; }
          }
        </style>
        <summary title="Click to open controls. Drag to move." aria-label="NetAcad Companion controls">
          <svg class="solver-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5c-3-2-6-2-9-1v15c3-1 6-1 9 1m0-15c3-2 6-2 9-1v15c-3-1-6-1-9 1V5Z"/></svg>
          <strong class="solver-summary-copy">NetAcad Companion</strong>
          <span id="${MODE_BADGE_ID}" role="status"></span>
          <svg class="solver-chevron" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m4 10 4-4 4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </summary>
        <section class="solver-panel" aria-label="Solver settings">
          <header class="solver-panel-header" tabindex="0" aria-label="Move panel" title="Drag to move. Arrow keys move; Home resets." aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home">
            <div><strong>NetAcad Companion</strong><span class="solver-mode-status"></span></div>
            <button type="button" class="solver-close" aria-label="Close solver settings"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button>
          </header>
          <div class="solver-section">
            <div class="solver-panel-heading"><span class="solver-section-label">Answer mode</span><span class="solver-shortcut" aria-label="Control Shift M"><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>M</kbd></span></div>
            <div class="solver-modes" role="group" aria-label="Solver mode" aria-describedby="netacad-solver-mode-description">
              <button type="button" data-mode="safe" aria-pressed="false">
                <span class="solver-option-heading"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg><strong>Easy</strong><span class="solver-option-check" aria-hidden="true"></span></span>
                <span class="solver-option-copy">Select on demand.<br>Submit yourself.</span>
              </button>
              <button type="button" data-mode="brutal" aria-pressed="false">
                <span class="solver-option-heading"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m13 2-9 12h7l-1 8 10-12h-7l1-8Z"/></svg><strong>Brutal</strong><span class="solver-option-check" aria-hidden="true"></span></span>
                <span class="solver-option-copy">Select and submit.<br>Available answers only.</span>
              </button>
            </div>
            <p id="netacad-solver-mode-description"></p>
          </div>
          <label class="solver-highlights" for="netacad-solver-highlights">
            <span><strong>Answer highlights</strong><span class="solver-setting-description">Show correct answers</span></span>
            <span class="solver-shortcut" aria-hidden="true"><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>H</kbd></span>
            <input id="netacad-solver-highlights" type="checkbox" role="switch" aria-label="Answer highlights" aria-keyshortcuts="Control+Shift+H">
          </label>
          <div class="solver-footer" role="group" aria-label="Answer actions">
            <button type="button" class="solver-select" aria-label="Select answers" aria-keyshortcuts="Control+Shift+Y"><span>Select answers</span><span class="solver-shortcut" aria-hidden="true"><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>Y</kbd></span></button>
            <button type="button" class="solver-export" aria-describedby="netacad-solver-export-status">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/></svg>
              <span>Export answers</span>
            </button>
            <p id="netacad-solver-export-status" class="solver-export-status" role="status">Download a JSON report.</p>
          </div>
        </section>`;
      const closeControls = () => {
        controls.open = false;
        controls.querySelector('summary').focus();
      };
      controls.querySelector('.solver-close').addEventListener('click', closeControls);
      controls.querySelector('.solver-select').addEventListener('click', () => {
        requestSolve();
        closeControls();
      });
      const exportButton = controls.querySelector('.solver-export');
      const exportStatus = controls.querySelector('#netacad-solver-export-status');
      exportButton.addEventListener('click', async () => {
        if (exportButton.getAttribute('aria-disabled') === 'true') return;
        exportButton.setAttribute('aria-disabled', 'true');
        exportStatus.textContent = 'Preparing report…';
        try {
          const count = await downloadAnswerReport(controls);
          exportStatus.textContent = count
            ? `Download started: ${count} ${count === 1 ? 'question' : 'questions'}.`
            : 'No answers loaded. Open a quiz and try again.';
        } catch (error) {
          console.error('[netacad-solver] export failed', error);
          exportStatus.textContent = 'Could not start the download. Try again.';
        } finally {
          exportButton.removeAttribute('aria-disabled');
        }
      });
      controls.querySelectorAll('button[data-mode]').forEach(button => {
        button.addEventListener('click', () => setMode(button.dataset.mode));
      });
      controls.querySelector('input').addEventListener('change', event => {
        setHighlightsVisible(event.target.checked, { persist: true });
      });
      controls.addEventListener('keydown', event => {
        if (event.key === 'Escape' && controls.open) {
          event.preventDefault();
          event.stopPropagation();
          closeControls();
        }
      });
      document.body.appendChild(controls);
      makeControlsDraggable(controls);
      mountChapterChecklist(controls, (document, signal, scope) => suspendMain({ document, signal, scope }), updateModeBadge);
    }

    updateModeBadge();
  } catch (e) {
  }
};

const loadPreferences = async () => {
  if (!isExtensionContextValid())
    return;

  const stored = await new Promise(resolve => {
    try {
      chrome.storage.local.get([HIGHLIGHTS_VISIBLE_KEY, MODE_KEY], values => {
        void chrome.runtime.lastError;
        resolve(values || {});
      });
    } catch (e) {
      if (!isExtensionContextInvalidatedError(e))
        console.error(e);
      resolve({});
    }
  });

  if (typeof stored[HIGHLIGHTS_VISIBLE_KEY] === 'boolean')
    setHighlightsVisible(stored[HIGHLIGHTS_VISIBLE_KEY]);

  // Only known values are accepted; anything else keeps the safe default.
  mode = stored[MODE_KEY] === 'brutal' ? 'brutal' : 'safe';
  ensureModeBadge();
};

// main() must never act on the default mode while the stored preference is
// still loading (a fresh brutal page would otherwise run its first pass as
// safe). Every main() run awaits this same promise, so the read happens once.
let preferencesReady = null;
const ensurePreferencesLoaded = () => (preferencesReady ??= loadPreferences());

const handleComponentsMessage = async (request) => {
  if (request?.type === 'solve-current-question') {
    requestSolve();
    return;
  }

  if (request?.type === 'toggle-highlights') {
    toggleHighlights();
    return;
  }

  if (request?.componentsUrl && typeof request.componentsUrl === 'string')
    await loadComponents(request.componentsUrl);
};

if (globalThis.chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener(request => {
    void handleComponentsMessage(request).catch(e => {
      if (!isExtensionContextInvalidatedError(e))
        console.error(e);
    });
  });
}

// Parsing HTML is pure and the same item text is re-read on every question
// refresh, so memoize it. ponytail: unbounded per page; bounded by the page's
// distinct item strings, so no eviction needed.
const textContentCache = new Map();
const getTextContentOfText = htmlString => {
  if (textContentCache.has(htmlString))
    return textContentCache.get(htmlString);

  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlString, 'text/html');
  const text = doc.body.textContent;
  textContentCache.set(htmlString, text);
  return text;
};

const setComponents = async url => {
  try {
    const res = await fetch(url);

    if (!res.ok)
      return false;

    const json = await res.json();
    const previousSize = components.size;
    for (const component of json) {
      if (!component?._id || !component._items?.length || components.has(component._id))
        continue;
      component.body = getTextContentOfText(component.body);
      components.set(component._id, component);
    }
    if (components.size !== previousSize) {
      pendingQuestionTrees.add(document);
      queueQuestionRefresh();
    }
    return true;
  } catch (e) {
    return false;
  }
};

const loadComponents = async url => {
  if (componentUrls.has(url) || loadingComponentUrls.has(url))
    return false;

  loadingComponentUrls.add(url);

  try {
    const loaded = await setComponents(url);

    if (loaded)
      componentUrls.add(url);

    return loaded;
  } finally {
    loadingComponentUrls.delete(url);
  }
};

let storedComponentKey;
const setFinalExamComponentsFromStorage = async () => {
  if (!isExtensionContextValid())
    return;

  const serviceId = new URL(window.location).searchParams.get('id');
  const storageKey = `service-${serviceId}`;
  if (storedComponentKey === storageKey)
    return;
  storedComponentKey = storageKey;

  const urlsArray = await new Promise(resolve => {
    try {
      chrome.storage.local.get(storageKey, storedValues => {
        void chrome.runtime.lastError;
        resolve(storedValues?.[storageKey]);
      });
    } catch (e) {
      if (!isExtensionContextInvalidatedError(e))
        console.error(e);
      resolve(undefined);
    }
  });

  if (Array.isArray(urlsArray)) {
    for (const url of urlsArray) {
      await loadComponents(url);
    }
  }
};

const setQuestionSections = () => {
  const seen = new Map();
  for (const [element, component] of resolvedQuestionDivs) {
    try {
      if (!element.isConnected || !element.ownerDocument.defaultView) {
        resolvedQuestionDivs.delete(element);
        invalidateQuestionInputs(element);
        continue;
      }

      const questionDiv = unwrapElementContent(element);
      const owner = questionComponent(questionDiv);
      if (seen.get(owner) === component)
        continue;
      seen.set(owner, component);

      const firstItem = component._items[0] || {};

      let questionType = 'basic';

      if (component._component === 'accordion') {
        questionType = 'accordion';
      } else if (firstItem.question && firstItem.answer) {
        questionType = 'match';
      } else if (firstItem.text && firstItem._options) {
        questionType = 'dropdownSelect';
      } else if (firstItem.text && typeof firstItem._shouldBeSelected === 'boolean') {
        // A standard multiple-choice question. Check this before the renderer
        // heuristics below: an option can legitimately carry an image/id and
        // must still be answered instead of being skipped as another type.
        questionType = 'basic';
      } else if (firstItem._graphic?.alt && firstItem._graphic?.src) {
        questionType = 'yesNo';
      } else if (firstItem.id && firstItem._options?.text) {
        questionType = 'openTextInput';
      } else if (firstItem.preText && firstItem.postText && firstItem._options?.[0]?.text) {
        questionType = 'fillBlanks';
      } else if (firstItem._options?.[0]?.text && typeof firstItem._options?.[0]?._isCorrect === 'boolean') {
        questionType = 'tableDropdown';
      }

      questions.push({
        body: component.body,
        componentElement: element,
        questionDiv,
        questionElement: null,
        id: component._id,
        answersLength: component._items.length,
        questionType,
        items: component._items
      });
    } catch (e) {
      if (!isExtensionContextInvalidatedError(e))
        console.error(e);
    }
  }
};

const optionText = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const optionCounterSuffix = /(?:,\s*|\s+)\d+\s+of\s+\d+(?:,\s*(?:not )?selected)?$/i;
const basicInputsCache = new WeakMap();
const basicHighlights = new WeakMap();

const findAnswerInputsBasic = ({ questionDiv, items }) => {
  const cached = basicInputsCache.get(questionDiv);
  if (cached?.items === items)
    return cached.inputs;

  const expected = items.map(item => optionText(getTextContentOfText(item?.text || '') || item?._graphic?.alt));
  const expectedTexts = new Set(expected);
  const elements = deepHtmlSearchAll(questionDiv, 'label, input[type="radio"], input[type="checkbox"]');
  const controls = new Set(elements.filter(element => element.tagName === 'INPUT'));
  const labelsByText = new Map();
  const textByInput = new Map();

  for (const label of elements) {
    if (label.tagName !== 'LABEL')
      continue;
    const input = label.control || label.closest('[role="radio"], [role="checkbox"]')?.querySelector('input')
      || (label.id.endsWith('-label') && label.getRootNode().getElementById?.(`${label.id.slice(0, -6)}-input`));
    if (!controls.has(input))
      continue;

    let text = label.textContent.trimEnd();
    const counter = label.lastElementChild;
    if (counter?.matches('.sr-only, .visually-hidden, .screen-reader-only')) {
      const suffix = counter.textContent.trimEnd();
      if (text.endsWith(suffix) && optionCounterSuffix.test(` ${suffix.trimStart()}`))
        text = text.slice(0, -suffix.length);
    }
    text = optionText(text) || optionText(label.querySelector('img')?.alt);
    if (!expectedTexts.has(text))
      text = text.replace(optionCounterSuffix, '').trimEnd();
    if (!text || !expectedTexts.has(text))
      continue;

    const previousText = textByInput.get(input);
    if (previousText && previousText !== text) {
      labelsByText.set(previousText, null);
      labelsByText.set(text, null);
    } else if (labelsByText.has(text) && labelsByText.get(text)?.input !== input) {
      labelsByText.set(text, null);
    } else {
      labelsByText.set(text, { input, label });
    }
    textByInput.set(input, text);
  }

  const duplicated = new Set(expected.filter((text, index) => expected.indexOf(text) !== index));
  const inputs = expected.map(text => (duplicated.has(text) ? null : labelsByText.get(text) || null));
  basicInputsCache.set(questionDiv, { items, inputs });
  return inputs;
};

const findAnswerInputsMatch = (document, answersLength, buttons = []) => {
  for (let i = 0; i < answersLength; i++) {
    const answerInputs = deepHtmlSearch(document, `[data-id="${i}"]`, false, 2);

    if (answerInputs) {
      buttons.push(answerInputs);

      if (buttons.length === answersLength) {
        return buttons;
      }
    }
  }
};

// Finding the element that renders a question's body walks the question's
// whole subtree comparing textContent, which is the hot path when a page loads
// many questions. Cache it per question element; recompute only when the body
// changes or the element left the DOM (SPA re-render).
const questionElementCache = new WeakMap();
const findQuestionElement = (questionDiv, body) => {
  const cached = questionElementCache.get(questionDiv);

  if (cached && cached.body === body && cached.element?.isConnected)
    return cached.element;

  const element = deepHtmlFindByTextContent(questionDiv, body, candidate => isVisibleElement(candidate, false));
  questionElementCache.set(questionDiv, { body, element });
  return element;
};

// Rendered answer text is often wrapped in elements whose visible label is the
// only reliable handle. Find a control/label whose text matches it.
const findClickableByText = (scope, text) => {
  const target = normalizeElementText(getTextContentOfText(String(text || '')));

  if (!target)
    return null;

  const selector = 'button, label, a, [role="button"], [role="radio"], [role="option"], '
    + '[role="checkbox"], input[type="radio"], input[type="checkbox"], li, td, '
    + '[class*="option" i], [class*="answer" i]';
  let elements = [];

  try {
    elements = deepHtmlSearchAll(scope, selector);
  } catch (e) {
  }

  return elements.find(element => normalizeElementText(element.textContent) === target)
    || elements.find(element => normalizeElementText(element.textContent).includes(target))
    || deepHtmlFindByTextContent(scope, getTextContentOfText(String(text || '')).trim())
    || null;
};

// Fill-in-the-blank / table dropdown rows name their correct option in the
// course data, so they are answered exactly like per-row matching dropdowns.
const setInlineDropdownQuestion = question => {
  const rows = [];
  const usedScopes = new Set();
  let buttons = [];

  try {
    buttons = deepHtmlSearchAll(question.questionDiv, `${DROPDOWN_BUTTON_SELECTOR}, select`);
  } catch (e) {
  }

  question.items.forEach((item, index) => {
    const answer = (item._options || []).find(option => option._isCorrect);

    if (!answer)
      return;

    const labelText = item.text || item.preText;
    const title = labelText ? findMatchingTitle(question.questionDiv, labelText) : null;
    const scope = (title && findMatchingRowScope(title, question.questionDiv)) || buttons[index] || null;

    if (!scope || scope === question.questionDiv || usedScopes.has(scope))
      return;

    usedScopes.add(scope);
    rows.push({ title: title || scope, scope, answerText: matchLabelFromHtml(answer.text) });
  });

  if (rows.length !== question.items.length)
    return false;

  questions.push({
    componentElement: question.componentElement,
    id: question.id,
    questionDiv: question.questionDiv,
    questionElement: rows[0].title,
    questionType: 'matchingDropdown',
    rows,
    inputs: []
  });
  return true;
};

// Closed yes/no (or image-choice) activity: only act when the data names one
// correct item, and only if a matching control is actually rendered.
const setTextOptionQuestion = question => {
  const correct = question.items.filter(item => item._shouldBeSelected ?? item._isCorrect);

  if (correct.length !== 1)
    return false;

  const target = findClickableByText(question.questionDiv, correct[0].text || correct[0]._graphic?.alt);

  if (!target)
    return false;

  questions.push({
    componentElement: question.componentElement,
    id: question.id,
    questionDiv: question.questionDiv,
    questionElement: target,
    questionType: 'textOption',
    inputs: [target],
    items: question.items
  });
  return true;
};

// Open-text prompt: enter the expected answer only when the course data has a
// single unambiguous one.
const setOpenTextQuestion = question => {
  const answers = question.items.map(item => item?._options?.text).filter(Boolean);

  if (answers.length !== 1)
    return false;

  let input = null;

  try {
    input = deepHtmlSearchAll(question.questionDiv, 'input[type="text"], input:not([type]), textarea')[0] || null;
  } catch (e) {
  }

  if (!input)
    return false;

  questions.push({
    componentElement: question.componentElement,
    id: question.id,
    questionDiv: question.questionDiv,
    questionElement: input,
    questionType: 'openText',
    inputs: [{ input, value: getTextContentOfText(String(answers[0])).trim() }]
  });
  return true;
};

const setQuestionElements = () => {
  questions.forEach(question => {
    try {
      if (question.questionType === 'basic') {
        if (!question.items.some(item => item?.text || item?._graphic?.alt)) {
          question.skip = true;
          return;
        }

        question.questionElement = findQuestionElement(question.questionDiv, question.body);
        question.inputs = findAnswerInputsBasic(question);
      } else if (question.questionType === 'match') {
        question.questionElement = findQuestionElement(question.questionDiv, question.body);
        // Real objectMatching widgets often render one dropdown per pair.
        const renderedAsDropdown = setMatchingPairsQuestion(question);

        if (renderedAsDropdown) {
          question.skip = true;
        } else {
          question.inputs = findAnswerInputsMatch(question.questionDiv, question.answersLength) || [];
        }
      } else if (question.questionType === 'dropdownSelect') {
        setDropdownSelectQuestions(question);
        question.skip = true;
      } else if (['fillBlanks', 'tableDropdown'].includes(question.questionType)) {
        // Each blank/row names its correct option in the course data, so it can
        // be answered like a per-row dropdown without guessing.
        setInlineDropdownQuestion(question);
        question.skip = true;
      } else if (question.questionType === 'yesNo') {
        setTextOptionQuestion(question);
        question.skip = true;
      } else if (question.questionType === 'openTextInput') {
        setOpenTextQuestion(question);
        question.skip = true;
      } else if (question.questionType === 'accordion') {
        setAccordionQuestions(question);
        question.skip = true;
      }
    } catch (e) {
      question.skip = true;

      if (!isExtensionContextInvalidatedError(e))
        console.error(e);
    }
  });
};

const setDropdownSelectQuestions = question => {
  // Prefer the matching-row path: it covers the lit renderer (title rows +
  // per-row dropdown) as well as the legacy [index]/#dropdown__item-id markup.
  if (setMatchingDropdownQuestion(question))
    return;

  question.items.forEach((item, i) => {
    const questionDiv = deepHtmlSearch(question.questionDiv, `[index="${i}"]`, true);

    if (!questionDiv)
      return;

    const questionElement = deepHtmlFindByTextContent(questionDiv, String(item.text || '').trim());

    for (const [index, option] of (item._options || []).entries()) {
      if (option._isCorrect) {
        const optionElement = deepHtmlSearch(questionDiv, `[id="dropdown__item-index-${index}"]`, true);

        if (!optionElement)
          return;

        questions.push({
          questionDiv,
          questionElement,
          inputs: [optionElement],
          questionType: question.questionType
        });
        return;
      }
    }
  });
};

// Matching questions render one row per item: a .matching__item-title plus a
// custom dropdown (.dropdown__btn -> .dropdown__list > .dropdown__item). The
// correct option only lives in the course data, so answering a row means
// opening its list and clicking the option that matches _options[_isCorrect].text.
// Some renderers keep the list mounted but hidden, so a hidden option in the
// row is still clicked if the list never becomes visible.
const DROPDOWN_BUTTON_SELECTOR = '.dropdown__btn, .js-dropdown-btn';
const DROPDOWN_OPTION_SELECTOR = '.dropdown__item, .js-dropdown-list-item';
const DROPDOWN_INNER_SELECTOR = '.dropdown__item-inner, .js-dropdown-list-item-inner, [role="option"]';
const MATCHING_TITLE_SELECTOR = [
  '.matching__item-title_inner',
  '.matching__item-title',
  '.matching-item__title_inner',
  '.matching-item__title',
].join(', ');

// Answered-option labels carry a ", 1 of 3" style counter; drop it before
// comparing against the component's answer text.
const matchLabel = value => normalizeElementText(String(value || '').replace(/,\s*\d+\s*of\s*\d+.*$/i, ''));
const matchLabelFromHtml = html => matchLabel(getTextContentOfText(String(html || '')));

const findMatchingTitle = (scope, text) => {
  const target = matchLabelFromHtml(text);

  if (!target)
    return null;

  let titles = [];

  try {
    titles = deepHtmlSearchAll(scope, MATCHING_TITLE_SELECTOR);
  } catch (e) {
  }

  return titles.find(title => matchLabel(title.textContent) === target)
    || titles.find(title => matchLabel(title.textContent).includes(target))
    || deepHtmlFindByTextContent(scope, getTextContentOfText(String(text || '')).trim())
    || null;
};

// The row is the closest ancestor that owns this title and a dropdown.
// Options live in the row's own light DOM, its shadow root, or (some renderers)
// a portal further up the tree, so this query has to pierce shadow roots.
const rowSearch = (node, selector) => {
  if (!node?.querySelector)
    return null;

  try {
    return node.querySelector(selector)
      || node.shadowRoot?.querySelector(selector)
      || deepHtmlSearchAll(node, selector)[0]
      || null;
  } catch (e) {
    return null;
  }
};

const findMatchingRowScope = (element, questionScope) => {
  // Options only exist while a list is open, so presence of the dropdown
  // control alone identifies the row.
  for (let node = element; node && node !== questionScope; node = node.parentNode || node.host) {
    if (rowSearch(node, `${DROPDOWN_BUTTON_SELECTOR}, ${DROPDOWN_OPTION_SELECTOR}, select`))
      return node;
  }

  return null;
};

const setMatchingDropdownQuestion = question => {
  const rows = [];
  const scopes = new Set();

  for (const item of question.items) {
    const answer = (item._options || []).find(option => option._isCorrect);

    if (!answer)
      continue;

    const title = findMatchingTitle(question.questionDiv, item.text);
    const scope = title && findMatchingRowScope(title, question.questionDiv);

    // A shared scope means this is not a per-row dropdown renderer; leave it
    // alone rather than open the same list twice.
    if (!scope || scope === question.questionDiv || scopes.has(scope))
      continue;

    scopes.add(scope);
    rows.push({ title, scope, answerText: matchLabelFromHtml(answer.text) });
  }

  if (rows.length !== question.items.length)
    return false;

  // One question for the whole widget: rows are answered together and the
  // component counts as solved only once every row is filled.
  questions.push({
    componentElement: question.componentElement,
    id: question.id,
    questionDiv: question.questionDiv,
    questionElement: rows[0].title,
    questionType: 'matchingDropdown',
    rows,
    inputs: []
  });
  return true;
};

// objectMatching data names each pair as { question, answer } (no _options).
// When the renderer draws one dropdown per pair, answer it like a matching row;
// otherwise the caller falls back to the legacy two-[data-id] pair widget.
const setMatchingPairsQuestion = question => {
  const rows = [];
  const scopes = new Set();

  for (const item of question.items) {
    const answerText = matchLabelFromHtml(item.answer);
    const title = findMatchingTitle(question.questionDiv, item.question);
    const scope = title && findMatchingRowScope(title, question.questionDiv);

    if (!answerText || !scope || scope === question.questionDiv || scopes.has(scope))
      return false;

    scopes.add(scope);
    rows.push({ title, scope, answerText });
  }

  if (rows.length !== question.items.length || !rows.length)
    return false;

  questions.push({
    componentElement: question.componentElement,
    id: question.id,
    questionDiv: question.questionDiv,
    questionElement: rows[0].title,
    questionType: 'matchingDropdown',
    rows,
    inputs: []
  });
  return true;
};

const dropdownOptions = scope => {
  try {
    return deepHtmlSearchAll(scope, DROPDOWN_OPTION_SELECTOR) || [];
  } catch (e) {
    return [];
  }
};

const findDropdownOption = (scope, answerText, { includeHidden = false } = {}) => {
  const doc = scope.ownerDocument || document;
  const scopes = scope === doc ? [doc] : [scope, doc];
  const options = scopes.flatMap((candidate, index) => dropdownOptions(candidate)
    .filter(option => option && (isVisibleElement(option, false)
      || (includeHidden && index === 0))));

  return options.find(option => matchLabel(option.textContent) === answerText)
    || options.find(option => matchLabel(option.textContent).startsWith(answerText))
    || null;
};

// ponytail: 1.5s poll for the opened list to render; slower renderers need a
// MutationObserver instead.
const waitForDropdownOption = async (scope, answerText) => {
  for (let attempt = 0; attempt < 30; attempt++) {
    const option = findDropdownOption(scope, answerText);

    if (option)
      return option;

    await new Promise(resolve => setTimeout(resolve, 50));
  }

  // Some renderers keep the list mounted but hidden and select on a direct
  // option click; accept the row's hidden option as a last resort.
  return findDropdownOption(scope, answerText, { includeHidden: true });
};

const selectMatchingDropdownRow = async row => {
  const { scope, answerText } = row;

  if (!answerText || !scope?.isConnected)
    return { answered: false, clicked: false };

  const button = rowSearch(scope, DROPDOWN_BUTTON_SELECTOR);
  const select = button ? null : rowSearch(scope, 'select');

  if (select) {
    const option = [...select.options].find(candidate => matchLabel(candidate.textContent) === answerText);

    if (!option)
      return { answered: false, clicked: false };

    if (select.value === option.value)
      return { answered: true, clicked: false };

    select.value = option.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return { answered: true, clicked: true };
  }

  if (!button)
    return { answered: false, clicked: false };

  // Never reopen a row that already shows the correct answer.
  if (matchLabel(button.textContent) === answerText)
    return { answered: true, clicked: false };

  if (!clickAnswer(button))
    return { answered: false, clicked: false };

  const option = await waitForDropdownOption(scope, answerText);

  if (!option)
    return { answered: false, clicked: false };

  // The inner element is what a person clicks; the click still bubbles to the
  // option row's own handler.
  if (!clickAnswer(option.querySelector?.(DROPDOWN_INNER_SELECTOR) || option))
    return { answered: false, clicked: false };

  if (row.title?.isConnected)
    highlightElement(row.title);

  return { answered: true, clicked: true };
};

const selectMatchingDropdownAnswers = async question => {
  let selected = 0;
  let answered = 0;

  for (const row of question.rows) {
    if (!row?.title?.isConnected)
      continue;

    const result = await selectMatchingDropdownRow(row);

    if (result.clicked)
      selected++;

    if (result.answered)
      answered++;
  }

  // A half-filled widget cannot be submitted: report 0 so the next refresh
  // retries instead of submitting (already-answered rows are skipped).
  return answered === question.rows.length ? selected : null;
};

// Accordion headers are not always <button>: depending on the renderer they can
// be a div[role=button], an <a>, or an element carrying an accordion title
// class. Match all of those shapes rather than only buttons.
const ACCORDION_HEADER_SELECTOR = [
  '[class*="accordion-item-title"]',
  '[class*="accordion__item-title"]',
  '[class*="accordian-item-title"]',
  'button[aria-expanded]',
  '[aria-expanded][role="button"]',
  '[role="button"][aria-expanded]',
  'summary',
  'button',
].join(', ');

// Collect the clickable accordion headers, innermost-first, so a wrapper and
// the element nested inside it are never both highlighted.
const findAccordionHeaders = question => {
  const questionDiv = question.questionDiv;
  let found = [];

  try {
    found = [...questionDiv.querySelectorAll(ACCORDION_HEADER_SELECTOR)];
  } catch (e) {
  }

  if (found.length)
    return found.filter(element => !found.some(other => other !== element && element.contains(other)));

  // Nothing matched by shape — fall back to the elements that render each
  // item's title text.
  const byTitle = [];

  for (const item of question.items || []) {
    const title = normalizeElementText(item?.title);

    if (!title)
      continue;

    let match = null;

    try {
      match = [...questionDiv.querySelectorAll('*')]
        .reverse()
        .find(element => normalizeElementText(element.textContent) === title);
    } catch (e) {
    }

    if (match && !byTitle.includes(match))
      byTitle.push(match);
  }

  return byTitle;
};

const setAccordionQuestions = question => {
  if (processedAccordionQuestions.has(question.questionDiv))
    return;
  processedAccordionQuestions.add(question.questionDiv);

  // Accordions are informational reveal widgets (their items carry no
  // correctness flags), so every header is highlighted — each in its own
  // distinct colour so the headers are easy to tell apart.
  findAccordionHeaders(question).forEach((header, index) => {
    highlightElement(header, { accentIndex: index });
  });
};

const isCorrectItem = item => (item?._shouldBeSelected ?? item?._isCorrect) === true;

const clearBasicHighlights = (scope, retained = new Set()) => {
  for (const label of basicHighlights.get(scope) || []) {
    if (!retained.has(label)) label.classList.remove(HIGHLIGHT_CLASS);
  }
  if (retained.size) basicHighlights.set(scope, retained);
  else basicHighlights.delete(scope);
};

const highlightBasicAnswers = question => {
  const labels = new Set();
  question.inputs.forEach((entry, index) => {
    if (entry && isCorrectItem(question.items[index])) {
      labels.add(entry.label);
      highlightElement(entry.label);
    }
  });
  clearBasicHighlights(question.questionDiv, labels);
};

const highlightMatchAnswers = question => {
  // Each entry is a pair (the item and its matching slot). Give every pair its
  // own colour so you can see which item goes with which slot instead of one
  // undifferentiated green block.
  question.inputs.forEach((pair, index) => {
    const elements = Array.isArray(pair) ? pair : [pair];

    elements.forEach(element => highlightElement(element, { accentIndex: index }));
  });
};

const highlightDropdownAnswer = question => {
  const option = question.inputs[0];

  if (option)
    highlightElement(option);
};

const highlightMatchingDropdownAnswers = question => {
  (question.rows || []).forEach((row, index) => {
    // Colour the row title; the chosen option is highlighted when it is clicked.
    highlightElement(row.title, { accentIndex: index });
  });
};

const highlightQuestion = question => {
  if (!question || question.skip)
    return false;

  try {
    if (question.questionType === 'basic') {
      highlightBasicAnswers(question);
    } else if (question.questionType === 'match') {
      highlightMatchAnswers(question);
    } else if (question.questionType === 'matchingDropdown') {
      highlightMatchingDropdownAnswers(question);
    } else if (question.questionType === 'textOption') {
      question.inputs.forEach(element => highlightElement(element));
    } else if (question.questionType === 'openText') {
      question.inputs.forEach(({ input }) => highlightElement(input));
    } else if (question.questionType === 'dropdownSelect') {
      highlightDropdownAnswer(question);
    } else {
      return false;
    }

    return true;
  } catch (e) {
    if (!isExtensionContextInvalidatedError(e))
      console.error(e);
    return false;
  }
};

// ---------------------------------------------------------------------------
// Auto-solve
//
// Safe mode: only runs from the explicit Ctrl+Shift+Y trigger. Never on page
// load, never on click/hover, and it NEVER submits — selection stays under
// your control.
//
// Brutal mode: runs on every question refresh (no hotkey) and clicks submit
// after selecting — see the brutal section below.
// ---------------------------------------------------------------------------

// Non-native widgets may not expose a readable selection after their clicks.
const autoSolvedQuestions = new WeakMap();
const answerControls = question => question.rows
  ? question.rows.map(({ scope }) => rowSearch(scope, DROPDOWN_BUTTON_SELECTOR) || rowSearch(scope, 'select'))
  : question.inputs.flat().map(entry => entry.input || entry);

const wasAutoSolved = question => {
  const solved = autoSolvedQuestions.get(question.questionDiv);
  if (!solved) return false;

  const controls = answerControls(question);
  return solved.length === controls.length && controls.every((control, index) =>
    control?.isConnected && control === solved[index]);
};

const clickAnswer = element => {
  if (!element || typeof element.click !== 'function' || element.matches?.(':disabled, [aria-disabled="true"]'))
    return false;

  try {
    element.click();
    return true;
  } catch (e) {
    return false;
  }
};

const basicSelectionMatches = (question, inputs) => inputs.every((entry, index) =>
  entry?.input.isConnected && entry.input.checked === isCorrectItem(question.items[index]));

const selectBasicAnswers = question => {
  const { inputs, items } = question;
  if (!items.some(isCorrectItem) || inputs.some(entry => !entry?.input.isConnected))
    return null;

  const deselect = [];
  const select = [];
  inputs.forEach(({ input }, index) => {
    const correct = isCorrectItem(items[index]);
    if (correct && !input.checked) select.push(input);
    if (!correct && input.checked && input.type === 'checkbox') deselect.push(input);
  });
  const changes = [...deselect, ...select];
  if (changes.some(input => input.matches(':disabled, [aria-disabled="true"]')))
    return null;
  for (const input of changes) {
    if (!input.isConnected || !clickAnswer(input)) return null;
  }

  return basicSelectionMatches(question, inputs) ? changes.length : null;
};

const selectMatchPairs = question => {
  if (question.inputs.length !== question.answersLength || question.inputs.some(pair => !Array.isArray(pair) || pair.length !== 2))
    return null;

  let paired = 0;

  question.inputs.forEach(pair => {
    const elements = Array.isArray(pair) ? pair : [pair];
    const [item, slot] = elements;

    if (!item || !slot)
      return;

    if (clickAnswer(item) && clickAnswer(slot))
      paired++;
  });

  return paired === question.answersLength ? paired : null;
};

const selectTextOptions = question => {
  let selected = 0;

  for (const element of question.inputs) {
    // Never toggle an already-chosen option back off.
    if (element?.checked || element?.getAttribute?.('aria-checked') === 'true')
      continue;

    if (!clickAnswer(element)) return null;
    selected++;
  }

  return selected;
};

const fillOpenText = question => {
  let filled = 0;

  for (const { input, value } of question.inputs) {
    if (!input?.isConnected || input.disabled || input.readOnly || !value)
      return null;
    if (input.value === value)
      continue;

    const view = input.ownerDocument?.defaultView;

    try {
      const proto = input.tagName === 'TEXTAREA' ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, value);
      input.dispatchEvent(new view.Event('input', { bubbles: true }));
      input.dispatchEvent(new view.Event('change', { bubbles: true }));
      filled++;
    } catch (e) {
      return null;
    }
  }

  return filled;
};

const autoSolveQuestion = async question => {
  if (wasAutoSolved(question))
    return 0;

  try {
    if (question.questionType === 'basic') return selectBasicAnswers(question);

    const controls = answerControls(question);
    let selected = null;
    if (question.questionType === 'match') selected = selectMatchPairs(question);
    if (question.questionType === 'matchingDropdown') selected = await selectMatchingDropdownAnswers(question);
    if (question.questionType === 'textOption') selected = selectTextOptions(question);
    if (question.questionType === 'openText') selected = fillOpenText(question);
    if (selected !== null)
      autoSolvedQuestions.set(question.questionDiv, controls);

    return selected;
  } catch (e) {
    if (!isExtensionContextInvalidatedError(e))
      console.error(e);

    return null;
  }
};

const questionComponent = scope => scope?.closest?.('.component') || scope?.querySelector?.('.component')
  || scope?.host?.closest?.('.component') || scope;

const autoSolveVisibleQuestions = async visible => {
  const solved = [];

  for (const question of visible) {
    if (question.questionDiv.isConnected === false || questionComponent(question.questionDiv).classList?.contains('is-complete'))
      continue;

    if (await autoSolveQuestion(question) !== null) solved.push(question);
  }

  return solved;
};

// ---------------------------------------------------------------------------
// Brutal mode
//
// Wait for submission without holding up subsequent question refreshes.
// ---------------------------------------------------------------------------

const submitCandidates = new WeakMap();
const pendingSubmissions = new WeakMap();
const submittedButtons = new WeakSet();
const SUBMITTED_QUESTION_ATTR = 'data-netacad-solver-submitted';
// The top document and its same-origin frame can both see the same question.
const submissionElement = question => {
  const owner = questionComponent(question.questionDiv);
  return owner.classList?.contains(question.id) ? owner : question.componentElement;
};
const wasSubmitted = question => question.componentElement
  && submissionElement(question).getAttribute(SUBMITTED_QUESTION_ATTR) === question.id;
const isSubmitDisabled = button => button.matches(':disabled, [aria-disabled="true"]');

const findSubmitButton = (scope, owners, forceRefresh = false) => {
  let cached = submitCandidates.get(scope);
  if (forceRefresh || cached?.version !== submitCandidateVersion) {
    const buttons = deepHtmlSearchAll(scope, 'button, input[type="submit"], input[type="button"], a[href], [role="button"]').filter(element => {
      return [element.textContent, element.value, element.getAttribute('aria-label')].some(value => {
        const text = normalizeElementText(value);
        return text === 'submit' || text.startsWith('submit ');
      });
    });
    cached = { version: submitCandidateVersion, buttons };
    submitCandidates.set(scope, cached);
  }

  let disabled;
  for (const button of cached.buttons) {
    let node = button;
    for (; node && !owners.has(node); node = node.parentNode || node.host) {
      if (node.matches?.('.component, form')) break;
    }
    if (!owners.has(node) || !button.isConnected || !isVisibleElement(button, false)) continue;
    if (!isSubmitDisabled(button)) return button;
    disabled ??= button;
  }
  return disabled;
};

const findQuestionSubmit = (owner, owners, once, forceRefresh = false) => {
  const doc = owner.ownerDocument;
  // A Submit control may be a sibling, including across shadow roots.
  for (let scope = owner; scope && scope !== doc.body && scope !== doc;
    scope = scope.parentNode || scope.host) {
    const button = findSubmitButton(scope, owners, forceRefresh);
    if (button) return button;
  }
  if (!once && !owner.matches?.('.component')) return findSubmitButton(doc, owners, forceRefresh);
};

const questionAncestors = owner => {
  const owners = new Set();
  for (let node = owner; node; node = node.parentNode || node.host) owners.add(node);
  return owners;
};

const isReadyForSubmit = question => question.questionType === 'basic'
  ? question.items.some(isCorrectItem) && basicSelectionMatches(question, findAnswerInputsBasic(question))
  : wasAutoSolved(question);

const questionsSharingSubmit = (button, owner, once) => {
  if (questionAncestors(button).has(owner)) return [];

  return questions.filter(question => {
    if (question.skip || !question.questionDiv.isConnected || question.questionType === 'dropdownSelect') return false;
    const other = questionComponent(question.questionDiv);
    if (other === owner || other.ownerDocument !== owner.ownerDocument || other.classList?.contains('is-complete')) return false;
    if (question.questionType === 'basic' && !question.items.some(isCorrectItem)) return false;

    const anchor = question.questionElement?.isConnected ? question.questionElement : question.questionDiv;
    if (!isVisibleElement(anchor, false)) return false;
    // Carousels keep adjacent slides mounted off to the side with real layout
    // boxes. They are separate views, not unanswered fields in this form.
    const rect = anchor.getBoundingClientRect?.();
    const view = anchor.ownerDocument?.defaultView;
    if (!rect || !view || rect.right <= 0 || rect.left >= view.innerWidth) return false;
    return findQuestionSubmit(other, questionAncestors(other), once) === button;
  });
};

const submitAnswers = async (question, { once = false, signal, force = false, submitted = new Set() } = {}) => {
  const owner = questionComponent(question.questionDiv);
  const doc = owner.ownerDocument;
  const title = doc.title;
  const url = doc.URL;
  const owners = questionAncestors(owner);
  let button;

  // Automatic runs normally submit once the answer is ready, but NetAcad can
  // reveal its shared Submit control or enable it a beat later. Retry briefly
  // so a fast answer click never races that render (checklist calls await
  // validation; forced runs get the full validation window).
  let maxAttempts = once || force ? 100 : 20;
  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 50));
    const controls = getTabControls();
    if (signal?.aborted || !owner.isConnected || !doc.defaultView || doc.title !== title || doc.URL !== url
      || owner.classList?.contains('is-complete') || (!force && wasSubmitted(question))
      || !question.componentElement.classList.contains(question.id)
      || (!once && ((controls?.dataset.mode || mode) !== 'brutal'
        || (controls?.dataset.checklistRunning && !force))))
      return false;

    button = findQuestionSubmit(owner, owners, once, attempt > 0);
    if (!once && !force && button && isSubmitDisabled(button) && maxAttempts < 40)
      maxAttempts = 40;
    if (button && (submitted.has(button) || (once && submittedButtons.has(button))))
      return false;

    if (button && !isSubmitDisabled(button)) {
      const anchor = question.questionElement?.isConnected ? question.questionElement : question.questionDiv;
      if (!isVisibleElement(anchor, false) || !isReadyForSubmit(question)) return false;
      const shared = questionsSharingSubmit(button, owner, once);
      if (shared.some(other => !isReadyForSubmit(other))) return false;
      if (!clickAnswer(button)) return false;
      submitted.add(button);
      submittedButtons.add(button);
      for (const answered of [question, ...shared])
        submissionElement(answered).setAttribute(SUBMITTED_QUESTION_ATTR, answered.id);
      console.debug('[netacad-solver] brutal: submit clicked');
      return true;
    }

    if (attempt >= 20 && !button) return false;
  }

  if (maxAttempts && button)
    console.warn('[netacad-solver] brutal: "Submit" never enabled; the answer was not accepted');

  return false;
};

const queueSubmissions = (solved, force) => {
  const submitted = new Set();
  for (const question of solved) {
    const owner = questionComponent(question.questionDiv);
    if ((!force && wasSubmitted(question)) || pendingSubmissions.get(owner)?.id === question.id) continue;
    pendingSubmissions.set(owner, question);
    void submitAnswers(question, { force, submitted }).catch(error => {
      if (!isExtensionContextInvalidatedError(error)) console.error(error);
    }).finally(() => {
      if (pendingSubmissions.get(owner) === question) pendingSubmissions.delete(owner);
    });
  }
};

const main = async checklist => {
  const checklistTitle = checklist?.document.title;
  await ensurePreferencesLoaded();
  await setFinalExamComponentsFromStorage();
  scanPendingQuestionTrees();

  // Re-assert the badge in case a page re-render dropped it.
  ensureModeBadge();

  const tabControls = getTabControls();
  const checklistRunning = Boolean(tabControls?.dataset.checklistRunning);
  // Automatic runs stay inert while a checklist runs. An explicit user action
  // (solve request, or switching to Brutal, which arms brutalForceSubmit) goes
  // through so the user can answer an exam the checklist skipped.
  if (!checklist && checklistRunning && !solveRequested && !brutalForceSubmit)
    return;

  const guardChecklist = () => {
    if (!checklist) return true;
    checklist.signal.throwIfAborted();
    if (checklist.document.title !== checklistTitle)
      return false;
    // Only a CYU started by this checklist may use an assessment-style counter.
    const roots = [...deepHtmlSearchAll(checklist.document, 'body'), ...deepHtmlSearchAll(checklist.document, '*').map(element => element.shadowRoot)];
    if (roots.some(root => root &&
      /\d+\s*of\s*\d+\s*questions?/.test(normalizeElementText(root.textContent))))
      throw new Error('An assessment is open. Complete it manually; the checklist did not submit it.');
    return true;
  };
  if (!guardChecklist()) return;

  questions = [];
  setQuestionSections();

  if (!questions.length) {
    // Nothing to solve yet (components or the question DOM are still loading).
    // If a solve was requested, keep it outstanding and retry shortly instead
    // of dropping it - otherwise a single tap on a fresh page does nothing.
    if (solveRequested)
      scheduleSolveRetry();

    return;
  }

  setQuestionElements();

  if (checklist) {
    if (!guardChecklist()) return;
    const allowed = checklist.scope && new Set(deepHtmlSearchAll(checklist.scope, '*'));
    questions = questions.filter(question => allowed
      ? [question.questionDiv, question.questionElement, ...(question.inputs || []).flat()].some(element => allowed.has(element))
      : question.questionDiv?.ownerDocument === checklist.document);
  }

  const visible = questions.filter(question => !question.skip && question.questionDiv.isConnected
    && isVisibleElement(question.questionElement || question.questionDiv));
  visible.forEach(highlightQuestion);

  if (checklist) {
    const solved = await autoSolveVisibleQuestions(visible);
    for (const question of solved) {
      if (!guardChecklist()) return;
      await submitAnswers(question, { once: true, signal: checklist.signal });
    }
    return;
  }

  if (checklistRunning) {
    // An explicit solve stays solve-only, even in Brutal mode: it selects the
    // answers for review without submitting. Switching TO Brutal, by contrast,
    // arms a one-shot force submit that answers and submits the questions in
    // the current view - typically an exam or quiz the checklist itself skips.
    if (solveRequested) {
      await solveOnRequest(visible);
    } else if (brutalForceSubmit) {
      brutalForceSubmit = false;
      queueSubmissions(await autoSolveVisibleQuestions(visible), true);
    }
    return;
  }

  if ((tabControls?.dataset.mode || mode) === 'brutal') {
    solveRequested = false;
    const forceSubmit = brutalForceSubmit;
    brutalForceSubmit = false;
    const candidates = forceSubmit ? visible : visible.filter(question => !wasSubmitted(question));
    queueSubmissions(await autoSolveVisibleQuestions(candidates), forceSubmit);
  } else if (solveRequested) {
    await solveOnRequest(visible);
  }
};

let solveRetryTimer = null;

const solveOnRequest = async visible => {
  if ((await autoSolveVisibleQuestions(visible)).length) solveRequested = false;
  else scheduleSolveRetry();
};

const scheduleSolveRetry = () => {
  if (solveRetryTimer || !solveRequested)
    return;
  if (Date.now() >= solveRequestUntil) {
    solveRequested = false;
    return;
  }

  solveRetryTimer = setTimeout(() => {
    solveRetryTimer = null;
    if (solveRequested) suspendMain();
  }, 250);
};

const suspendMain = async checklist => {
  const requestedTitle = checklist?.document.title;
  if (isSuspendRunning) {
    if (checklist) {
      await suspendTask.catch(() => {});
      checklist.signal.throwIfAborted();
      if (checklist.document.title === requestedTitle)
        return suspendMain(checklist);
      return;
    }
    isQuestionRefreshPending = true;
    return;
  }

  isSuspendRunning = true;

  suspendTask = main(checklist)
    .catch(e => {
      if (checklist)
        throw e;
      if (!isExtensionContextInvalidatedError(e))
        console.error(e);
    })
    .finally(() => {
      isSuspendRunning = false;

      if (isQuestionRefreshPending) {
        isQuestionRefreshPending = false;
        queueQuestionRefresh();
      }
    });
  return suspendTask;
};

const observedQuestionScopes = new WeakSet();
const observedFrames = new WeakSet();
const pendingQuestionTrees = new Set();
let questionRefreshTimer = null;
let isQuestionRefreshPending = false;
let submitCandidateVersion = 0;

const invalidateQuestionInputs = element => {
  const scope = unwrapElementContent(element);
  basicInputsCache.delete(scope);
  questionElementCache.delete(scope);
};

const indexQuestionElement = element => {
  const previous = resolvedQuestionDivs.get(element);
  let component;
  for (const name of element.classList) {
    component = components.get(name);
    if (component)
      break;
  }

  if (previous === component)
    return false;
  if (previous) {
    autoSolvedQuestions.delete(unwrapElementContent(element));
    invalidateQuestionInputs(element);
    clearBasicHighlights(unwrapElementContent(element));
    resolvedQuestionDivs.delete(element);
  }
  if (component)
    resolvedQuestionDivs.set(element, component);
  return true;
};

const ignoreRefreshNode = node => node.matches?.('style[data-netacad-solver-highlight], style[data-force-select]')
  || node.closest?.(`#${MODE_CONTROLS_ID}`);
const courseClasses = value => (value || '').split(/\s+/)
  .filter(name => name && name !== HIGHLIGHT_CLASS && name !== HIGHLIGHT_ACCENT_CLASS).join(' ');
const courseStyle = value => (value || '').replace(/--netacad-hl-[\w-]+\s*:[^;]*(?:;|$)/g, '').trim();

const questionObserver = new MutationObserver(records => {
  let changed = false;
  let submitCandidatesChanged = false;
  const edited = new Set();

  for (const { type, target, attributeName, oldValue, addedNodes, removedNodes } of records) {
    const element = target.nodeType === Node.TEXT_NODE ? target.parentElement : target;
    if (!element || ignoreRefreshNode(element))
      continue;

    if (attributeName === 'class') {
      if (courseClasses(oldValue) === courseClasses(element.getAttribute('class')))
        continue;
      indexQuestionElement(element);
    } else if (attributeName === 'style') {
      if (courseStyle(oldValue) === courseStyle(element.getAttribute('style')))
        continue;
    } else if (type === 'childList') {
      const added = [...addedNodes].filter(node => !ignoreRefreshNode(node));
      if (!added.length && ![...removedNodes].some(node => !ignoreRefreshNode(node)))
        continue;
      for (const node of added) {
        if (node.nodeType === Node.ELEMENT_NODE)
          pendingQuestionTrees.add(node);
      }
    }

    if (type !== 'attributes' || ['id', 'for', 'type', 'alt'].includes(attributeName)) {
      for (let node = element; node; node = node.parentNode || node.host) {
        if (resolvedQuestionDivs.has(node))
          edited.add(node);
      }
    }

    if (type !== 'attributes' || ['type', 'role', 'href', 'value', 'aria-label'].includes(attributeName))
      submitCandidatesChanged = true;
    changed = true;
  }

  for (const element of edited) invalidateQuestionInputs(element);
  if (submitCandidatesChanged) submitCandidateVersion++;
  if (changed) queueQuestionRefresh();
});

const observeQuestionScope = scope => {
  if (observedQuestionScopes.has(scope))
    return;
  observedQuestionScopes.add(scope);
  questionObserver.observe(scope, {
    childList: true,
    subtree: true,
    characterData: true,
    attributeOldValue: true,
    attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'id', 'for', 'type', 'alt', 'role', 'href', 'value', 'aria-label', 'disabled', 'aria-disabled']
  });
  scope.addEventListener('scroll', queueQuestionRefresh, true);
  for (const type of ['transitionend', 'animationend']) {
    scope.addEventListener(type, event => {
      if (ignoreRefreshNode(event.target) || (type === 'transitionend'
        && event.target.classList?.contains(HIGHLIGHT_CLASS)
        && ['background-color', 'outline-color'].includes(event.propertyName))) return;
      queueQuestionRefresh();
    }, true);
  }
  scope.addEventListener('change', event => {
    if ((getTabControls()?.dataset.mode || mode) === 'brutal' && !ignoreRefreshNode(event.target))
      queueQuestionRefresh();
  }, true);
};

const scanQuestionTree = scope => {
  if (!scope?.isConnected)
    return false;
  let changed = false;

  if (scope.nodeType !== Node.ELEMENT_NODE) {
    if (!observedQuestionScopes.has(scope)) {
      observeQuestionScope(scope);
      changed = true;
      if (scope.host)
        invalidateQuestionInputs(scope.host);
    }
    enableTextSelection(scope);
  }

  const visit = element => {
    if (element.className && indexQuestionElement(element))
      changed = true;
    if (element.shadowRoot && scanQuestionTree(element.shadowRoot))
      changed = true;
    if (element.tagName === 'IFRAME') {
      if (!observedFrames.has(element)) {
        observedFrames.add(element);
        element.addEventListener('load', () => {
          if (element.contentDocument) pendingQuestionTrees.add(element.contentDocument);
          queueQuestionRefresh();
        });
      }
      if (scanQuestionTree(element.contentDocument))
        changed = true;
    }
  };

  if (scope.nodeType === Node.ELEMENT_NODE)
    visit(scope);
  for (const element of scope.querySelectorAll('*'))
    visit(element);
  return changed;
};

const scanPendingQuestionTrees = () => {
  for (const root of pendingQuestionTrees) {
    let parent = root.parentNode;
    while (parent && !pendingQuestionTrees.has(parent)) parent = parent.parentNode;
    if (!parent && scanQuestionTree(root)) submitCandidateVersion++;
  }
  pendingQuestionTrees.clear();
};

const queueQuestionRefresh = () => {
  if (questionRefreshTimer)
    return;

  questionRefreshTimer = setTimeout(() => {
    questionRefreshTimer = null;

    if (components.size === 0) {
      scanPendingQuestionTrees();
      return;
    }

    if (isSuspendRunning) {
      isQuestionRefreshPending = true;
      return;
    }

    suspendMain();
  }, QUESTION_REFRESH_DEBOUNCE);
};

const SOLVE_DEBOUNCE = 400;
let lastSolveAt = 0;

// A solve that could not run yet (components still loading, or the question DOM
// not rendered yet) stays outstanding until a run actually sees the questions.
// This is what makes a single tap work on a freshly loaded page instead of
// appearing to need a held key.
let solveRequested = false;
let solveRequestUntil = 0;

// One Ctrl+Shift+Y press reaches us twice: once from the in-page keydown
// handler and once from the manifest command routed through the background
// script. Collapse both into a single solve.
const requestSolve = () => {
  const now = Date.now();

  if (now - lastSolveAt < SOLVE_DEBOUNCE)
    return;

  lastSolveAt = now;
  solveRequested = true;
  solveRequestUntil = now + 5000;
  pendingQuestionTrees.add(document);

  suspendMain();
};

if (window) {
  document.addEventListener('keydown', event => {
    if (!event.ctrlKey || !event.shiftKey || event.altKey)
      return;

    const key = event.key.toLowerCase();

    // Holding the key down produces auto-repeat keydown events. Act on the
    // first one only, so a single tap always works and holding cannot spam.
    if (event.repeat)
      return;

    if (key === 'y') {
      event.preventDefault();
      requestSolve();
    } else if (key === 'h') {
      event.preventDefault();
      toggleHighlights();
    } else if (key === 'm') {
      event.preventDefault();
      toggleMode();
    }
  }, true);

  document.addEventListener('pointerdown', event => {
    const controls = document.getElementById(MODE_CONTROLS_ID);
    if (controls?.open && !controls.contains(event.target))
      controls.open = false;
  }, true);

  // Restore preferences before showing the controls. main() shares this read.
  void ensurePreferencesLoaded().then(ensureModeBadge);

  // The content script runs at document_start, before <body> exists; create
  // the mode badge as soon as the body does.
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', () => {
      void ensurePreferencesLoaded().then(ensureModeBadge);
    }, { once: true });

  observeQuestionScope(document);
  pendingQuestionTrees.add(document);
  window.addEventListener('resize', queueQuestionRefresh);
  void setFinalExamComponentsFromStorage();

  let wasChecklistRunning = false;
  setInterval(() => {
    const tabControls = getTabControls();
    const tabMode = tabControls?.dataset.mode;
    const checklistRunning = Boolean(tabControls?.dataset.checklistRunning);
    if (['safe', 'manual', 'brutal'].includes(tabMode) && tabMode !== mode) {
      mode = tabMode;
      // The tab that received the explicit mode change handles its force submit.
      brutalForceSubmit = false;
      queueQuestionRefresh();
    }
    if (wasChecklistRunning && !checklistRunning) queueQuestionRefresh();
    wasChecklistRunning = checklistRunning;
  }, 1500);

  // Attaching an open shadow root to a mounted host emits no mutation record.
  setInterval(() => {
    if (scanQuestionTree(document)) {
      submitCandidateVersion++;
      queueQuestionRefresh();
    }
  }, 5000);
}
