/**
 * Crosswind (utility CSS) — content globs plus the app's hand-written rules
 * as typed preflights. A `.stx` file carries no `<style>` block (stx-standards
 * §11.1): tokens and stateful selectors live here, once, and land inside the
 * one generated stylesheet.
 * @see https://github.com/cwcss/crosswind
 */
import type { CrosswindConfig } from '@cwcss/crosswind'
import { TERMINAL_CSS } from '@buddy/ansi'

/**
 * `hidden` must always mean hidden. A display utility on the same element
 * (the profile modal's `flex`) is an author rule and outranks the UA sheet's
 * `[hidden] { display: none }`, which left a "hidden" overlay covering the
 * page and swallowing every click — caught by the page drive.
 */
const HIDDEN_PIN = `[hidden] { display: none !important; }
/* Checkboxes, native menus and scrollbars follow the theme the page chose. */
html { color-scheme: light; }
html.dark { color-scheme: dark; }`

const TRANSCRIPT_MARKDOWN = `
.transcript-markdown {
  display: flow-root; min-width: 0; font-size: 13px; line-height: 1.6; overflow-wrap: anywhere;
}
.transcript-markdown > :first-child { margin-block-start: 0; }
.transcript-markdown > :last-child { margin-block-end: 0; }
.transcript-markdown :where(p, ul, ol, blockquote, hr, .transcript-code, .transcript-table) { margin-block: 0.65em; }
.transcript-markdown :where(h1, h2, h3, h4, h5, h6) { margin-block: 0.8em 0.3em; font-weight: 650; }
.transcript-markdown :where(h1, h2) { font-size: 1.18em; }
.transcript-markdown :where(ul, ol) { padding-inline-start: 1.6em; }
.transcript-markdown ul { list-style: disc; }
.transcript-markdown ol { list-style: decimal; }
.transcript-markdown blockquote { border-inline-start: 2px solid rgb(127 127 127 / 42%); padding-inline-start: 0.8em; }
.transcript-markdown a { text-decoration: underline; text-underline-offset: 2px; }
[data-linked-user-prompt] { white-space: normal; }
.transcript-table-scroll { overflow-x: auto; }
/* Words stay whole; a table too wide for the page scrolls. */
.transcript-table table { width: 100%; border-spacing: 0; overflow-wrap: break-word; }
.transcript-markdown :where(th, td) { padding: 0.25em 0.6em; border: 1px solid rgb(127 127 127 / 24%); text-align: start; }
.transcript-table-actions { position: relative; margin-block-start: 4px; text-align: end; }
.transcript-table-actions summary { display: inline-block; cursor: pointer; padding: 5px 8px; border-radius: 4px; font-size: 12px; }
.transcript-table-actions summary:is(:hover, :focus-visible) { background: rgb(127 127 127 / 20%); }
.transcript-table-menu {
  display: grid; position: absolute; inset-inline-end: 0; inset-block-end: 100%; z-index: 2;
  min-width: 156px; padding: 4px; text-align: start; border-radius: 8px;
  border: 1px solid rgb(127 127 127 / 32%); background: #fff;
}
.dark .transcript-table-menu { background: #171717; }
.transcript-table-menu button { min-height: 32px; padding: 4px 8px; text-align: start; font-size: 12px; border-radius: 4px; }
.transcript-table-menu button:is(:hover, :focus-visible) { background: rgb(127 127 127 / 20%); }
.transcript-markdown :not(pre) > code { padding: 0.1em 0.32em; border-radius: 4px; background: rgb(127 127 127 / 13%); }
.transcript-code { border: 1px solid rgb(127 127 127 / 27%); border-radius: 8px; overflow: hidden; }
.transcript-code-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 3px 8px 3px 11px; font-size: 12px; background: rgb(127 127 127 / 10%);
}
.transcript-code-bar button { min-height: 32px; padding-inline: 8px; border-radius: 4px; }
.transcript-code-bar button:is(:hover, :focus-visible) { background: rgb(127 127 127 / 20%); }
.transcript-code-actions { display: flex; flex-wrap: wrap; gap: 2px; justify-content: flex-end; }
.transcript-code-bar button[aria-pressed="true"] { background: rgb(127 127 127 / 12%); }
.transcript-code pre { overflow: auto; padding: 9px 11px; white-space: pre; tab-size: 2; }
.transcript-code[data-wrap="true"] pre { white-space: pre-wrap; overflow-wrap: anywhere; }
[data-transcript-find] { z-index: 5; inset-inline-end: 12px; inset-block-start: 8px; width: min(330px, calc(100% - 24px)); }
[data-transcript-find] button:disabled { opacity: .4; }
[data-workspace-content]:has(> [data-transcript-find]:not([hidden])) { --harness-transcript-top: var(--harness-find-clearance); }
@media (pointer: fine) {
  [data-transcript-find] { gap: 2px; }
  [data-transcript-find] input { padding-inline: 4px; }
  [data-transcript-find] button { flex-basis: 26px; inline-size: 26px; }
}
@media (pointer: coarse) {
  [data-transcript-find] :is(input, button) { min-block-size: 44px; }
  [data-transcript-find] button { min-inline-size: 44px; }
}
[data-find-current] { outline: 2px solid #d89016; outline-offset: 2px; border-radius: 4px; }
::highlight(harness-find-result), ::highlight(harness-terminal-find-result) { color: #261601; background: #f9dc89; }
::highlight(harness-terminal-find-current), ::highlight(harness-find-current) { color: #1f1308; background: #f1a84f; }

`

const syntaxColors = { getCSS: () => `
.transcript-code code::highlight(harness-syntax-comment) { color: #585e69; }
.transcript-code code::highlight(harness-syntax-keyword) { color: #7d3077; }
.transcript-code code::highlight(harness-syntax-name) { color: #25518c; }
.transcript-code code::highlight(harness-syntax-string) { color: #276248; }
.transcript-code code::highlight(harness-syntax-value) { color: #854514; }
.dark .transcript-code code::highlight(harness-syntax-comment) { color: #a3aab5; }
.dark .transcript-code code::highlight(harness-syntax-keyword) { color: #e2a0de; }
.dark .transcript-code code::highlight(harness-syntax-name) { color: #a2c5f9; }
.dark .transcript-code code::highlight(harness-syntax-string) { color: #9fddba; }
.dark .transcript-code code::highlight(harness-syntax-value) { color: #e9b78d; }
` }

const RESPONSIVE_SHELL = `
[data-harness-shell], html:has(> body > [data-pr-workspace]) {
  --workspace-bg: #fafaf9;
  --workspace-surface: #fff;
  --workspace-navigation: #f3f4f5;
  --workspace-line: rgb(26 32 44 / 12%);
  --workspace-hover: rgb(26 32 44 / 7%);
  --workspace-accent: #48679a;
  --workspace-added-text: #196840;
  --workspace-removed-text: #a02a32;
  --diff-added-text: var(--workspace-added-text);
  --diff-removed-text: var(--workspace-removed-text);
  --diff-addition: #e7f5ee;
  --diff-deletion: #fbe9e9;
  --workspace-content: 42rem;
  --workspace-gutter: clamp(12px, 2.3vw, 36px);
  background: var(--workspace-bg);
}
.dark [data-harness-shell], html.dark:has(> body > [data-pr-workspace]) {
  --workspace-bg: #121316;
  --workspace-surface: #1b1d22;
  --workspace-navigation: #17191e;
  --workspace-line: rgb(235 239 252 / 14%);
  --workspace-hover: rgb(235 239 252 / 9%);
  --workspace-accent: #a7bee8;
  --workspace-added-text: #7ad6a3;
  --workspace-removed-text: #ff9a9d;
  --diff-addition: #183529;
  --diff-deletion: #40252b;
}
[data-harness-shell][data-diff-colors="blue-orange"] {
  --diff-added-text: #1556a4;
  --diff-removed-text: #994212;
  --diff-addition: #e7f0fd;
  --diff-deletion: #fff0e3;
}
.dark [data-harness-shell][data-diff-colors="blue-orange"] {
  --diff-added-text: #9bc3ff;
  --diff-removed-text: #ffb17b;
  --diff-addition: #182e4c;
  --diff-deletion: #432c21;
}
:is([data-diff-count="addition"], [data-pr-additions], [data-turn-file-insertions]) { color: var(--diff-added-text); }
:is([data-diff-count="deletion"], [data-pr-deletions], [data-turn-file-deletions]) { color: var(--diff-removed-text); }
[data-diff-color-preview] { display: inline-flex; gap: 3px; font: 12px var(--font-mono, monospace); }
[data-diff-color-preview] span { display: inline-grid; place-items: center; inline-size: 18px; block-size: 18px; border-radius: 4px; }
[data-diff-color-preview] [data-diff-count="addition"] { background: var(--diff-addition); }
[data-diff-color-preview] [data-diff-count="deletion"] { background: var(--diff-deletion); }
[data-subagent-transcript] { min-block-size: 100vh; min-block-size: 100dvh; }
[data-subagent-transcript] .transcript-code-actions button { min-block-size: 44px; }
.harness-icon-button {
  display: inline-grid; place-items: center; width: 30px; height: 30px;
  flex: 0 0 30px; border-radius: 7px;
}
.harness-icon-button:hover, .harness-icon-button[aria-expanded="true"],
[data-recent-thread][aria-selected="true"],
[data-thread-search-option]:hover, [data-thread-search-option][aria-selected="true"] {
  background: var(--workspace-hover);
}
[data-harness-shell] :is(button, select, textarea, a):focus-visible {
  outline: 2px solid var(--workspace-accent); outline-offset: 2px;
}
[data-harness-sidebar] {
  --sidebar-project-1: #e5484d; --sidebar-project-2: #e8790c; --sidebar-project-3: #c79a00; --sidebar-project-4: #2f9e58;
  --sidebar-project-5: #0e9ba8; --sidebar-project-6: #2f7de1; --sidebar-project-7: #7a5af0; --sidebar-project-8: #d6409f;
  --sidebar-question: #7657d6; --sidebar-approval: #b86a00; --sidebar-working: #2f7de1; --sidebar-failed: #d13438; --sidebar-done: #24894b;
  container: harness-sidebar / inline-size;
  display: flex; flex-direction: column; width: var(--harness-sidebar-width, 300px);
  background: var(--workspace-navigation);
  border-inline-end: 1px solid var(--workspace-line);
}
.dark [data-harness-sidebar] {
  --sidebar-project-1: #ff7b80; --sidebar-project-2: #ffa04d; --sidebar-project-3: #f0c53a; --sidebar-project-4: #5fcf8a;
  --sidebar-project-5: #4fcfda; --sidebar-project-6: #74adff; --sidebar-project-7: #a996ff; --sidebar-project-8: #ff8ac9;
  --sidebar-question: #b9a5ff; --sidebar-approval: #ffb84d; --sidebar-working: #74adff; --sidebar-failed: #ff8a8d; --sidebar-done: #5fcf8a;
}
[data-navigation-chrome], [data-navigation-footer] { flex-shrink: 0; }
[data-navigation-chrome] { display: flex; flex-direction: column; gap: 6px; padding-block-end: 8px; }
[data-navigation-chrome]:not(:has([data-nav-search])) { padding-block-end: 0; }
[data-nav-search] { flex: none; min-height: 32px; margin-inline: 10px; color: inherit; background: color-mix(in srgb, currentColor 6%, transparent); }
[data-nav-search-keys] { margin-inline-start: auto; font: 11px/16px ui-monospace, monospace; opacity: .65; }
[data-navigation-links] { display: flex; margin-inline: 8px; }
[data-navigation-links] > .harness-nav-search { position: relative; justify-content: center; padding-inline: 0; opacity: .8; }
[data-navigation-links] > .harness-nav-search:is(:hover, :focus-visible) { opacity: 1; }
[data-navigation-label] { display: none; }
:is([data-buddies-nav-urgent], [data-buddies-nav-suggestions]):not([hidden]) {
  position: absolute; inset-block-start: 1px; inset-inline-start: calc(50% + 3px);
  min-width: 15px; padding-inline: 4px; border-radius: 8px;
  color: #fff; background: #c93639; font-size: 10px; font-weight: 650; line-height: 15px; text-align: center; font-variant-numeric: tabular-nums;
}
[data-buddies-nav-suggestions]:not([hidden]) { background: #6d4fd0; }
[data-sidebar-views] {
  display: grid; grid-template-columns: 1fr 1fr; gap: 2px; margin-inline: 10px; padding: 2px;
  background: color-mix(in srgb, currentColor 7%, transparent); border-radius: 9px;
}
[data-sidebar-view] { min-height: 26px; border-radius: 7px; font-size: 12px; font-weight: 550; color: inherit; opacity: .75; }
[data-sidebar-view]:hover { opacity: 1; }
[data-sidebar-view][aria-pressed="true"] { opacity: 1; background: var(--workspace-surface); box-shadow: 0 1px 2px rgb(0 0 0 / 18%), 0 0 0 .5px var(--workspace-line); }
.dark [data-sidebar-view][aria-pressed="true"] { background: rgb(255 255 255 / 14%); }
[data-navigation-footer] { display: flex; flex-direction: column; padding: 6px 8px max(6px, env(safe-area-inset-bottom)); border-block-start: 1px solid var(--workspace-line); }
[data-navigation-footer-actions] { display: flex; min-width: 0; }
[data-navigation-undo] { flex: 1; min-width: 0; }
[data-navigation-undo]:has([data-thread-undo][hidden]) { display: none; }
[data-navigation-footer]:has([data-navigation-undo]:not([hidden]) [data-thread-undo]:not([hidden])) [data-nav-settings] { flex: 0 0 auto; }
[data-navigation-footer]:has([data-navigation-undo]:not([hidden]) [data-thread-undo]:not([hidden])) [data-nav-settings] span:last-child { display: none; }
[data-navigation-undo] [data-thread-undo]:not([hidden]) { min-height: 30px; padding: 0 0 0 4px; background: transparent; border: 0; }
[data-navigation-undo] [data-thread-undo] button { min-height: 30px; }
[data-compact-thread-undo] { display: none; }
[data-thread-undo]:not([hidden]) {
  min-height: 38px; padding: 2px 10px;
  background: var(--workspace-surface); border-block-start: 1px solid var(--workspace-line);
}
[data-thread-undo] button { color: var(--workspace-accent); }
[data-navigation-content] { position: relative; flex: 1; min-height: 0; overflow: hidden; isolation: isolate; }
[data-harness-shell] [data-navigation-content] [data-stx-sidebar][data-sidebar-spaces="true"] {
  width: 100% !important;
  background: transparent !important;
  /* Its blur also saturates, which tinted the list away from the column around it. */
  backdrop-filter: none !important;
  color: inherit;
}
[data-navigation-content] .stx-sidebar-rim { display: none; }
/* The installed SidebarSpace needs a zero flex minimum to keep its list scrollable. */
[data-navigation-content] [data-space] { min-height: 0; }
[data-brand-bar] [data-sidebar-close] { order: -1; }
[data-navigation-content] [data-sidebar-item] { min-height: 29px; }
[data-navigation-content] [data-sidebar-item][hidden] { display: none; }
[data-saved-drafts] { padding: 3px 6px 6px; margin-block-end: 4px; border-block-end: 1px solid var(--workspace-line); }
[data-navigation-content] [data-saved-draft-link] { grid-template-columns: minmax(0, 1fr); padding-inline: 8px 40px; background: color-mix(in srgb, var(--workspace-accent) 8%, transparent); }
[data-saved-draft-link]:hover, [data-saved-draft-link][aria-current="page"] { background: color-mix(in srgb, var(--workspace-accent) 16%, transparent); }
[data-saved-draft-link]:focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: -2px; }
[data-sidebar-jump]::after, [data-model-jump] {
  flex: none; padding: 0 4px; border: 1px solid var(--workspace-line); border-radius: 4px;
  background: var(--workspace-surface); font: 11px/16px ui-monospace, monospace; white-space: nowrap;
}
[data-sidebar-jump]::after { content: attr(data-sidebar-jump); margin-inline-start: auto; }
[data-navigation-content] [data-saved-draft-link][data-sidebar-jump] { grid-template-columns: minmax(0, 1fr) auto; }
[data-saved-draft-link][data-sidebar-jump]::after { grid-area: 1 / 2; align-self: start; }
[data-saved-draft-title] { grid-column: 1 / -1; }
[data-sidebar-row]:has(> [data-draft-discard-row]) { position: relative; }
[data-sidebar-row]:has(> [data-draft-discard-row]) > [data-sidebar-item] { padding-inline-end: 40px; }
[data-sidebar-row] > [data-draft-discard-row], [data-saved-draft] > [data-draft-discard-row] {
  position: absolute; inset-inline-end: 4px; inset-block-start: 50%; translate: 0 -50%;
  width: 26px; height: 26px; color: var(--workspace-accent);
}
[data-navigation-content] [data-sidebar-row][data-collapsed] { visibility: hidden; }
[data-navigation-content] [data-sidebar-section]:not(:has([data-sidebar-row]), [data-section-id^="project-"]) { display: none; }
[data-sidebar-empty] { display: none; }
[data-navigation-content]:has([data-space-active="true"] .stx-sidebar-scroll):not(:has([data-space-active="true"] [data-sidebar-section] [data-sidebar-row], [data-space-active="true"] :is([data-section-id^="project-"], [data-saved-drafts]))) [data-sidebar-empty] {
  position: absolute; inset: 0 0 auto; z-index: 1; display: flex; flex-direction: column; gap: 6px; align-items: center; padding: 48px 16px; text-align: center;
}
[data-sidebar-empty] > span { opacity: .5; }
[data-sidebar-empty] button { min-height: 30px; padding-inline: 12px; border: 1px solid var(--workspace-line); border-radius: 7px; font-size: 12px; }
[data-sidebar-empty] button:hover { background: var(--workspace-hover); }
[data-shelf-dragging] :is([data-section-id^="pinned-"], [data-section-id^="settled-"]):not(:has([data-sidebar-row])),
[data-projectless-drop] [data-section-id^="projectless-"]:not(:has([data-sidebar-row])) { display: block; }
[data-thread-order-ready] [data-thread-active-section] a[data-sidebar-item] { cursor: grab; }
[data-thread-order-ready] [data-thread-working] a[data-sidebar-item] { cursor: pointer; }
[data-navigation-content] [data-thread-file-target] > [data-sidebar-item] {
  background: color-mix(in srgb, var(--workspace-accent) 16%, var(--workspace-surface));
  outline: 2px solid var(--workspace-accent); outline-offset: -2px;
}
[data-pin-dragging] a[data-sidebar-item] { opacity: .52; cursor: grabbing; }
[data-pin-insertion] { position: relative; }
[data-pin-insertion]::after {
  content: ''; position: absolute; inset-inline: 4px; height: 2px; z-index: 1;
  background: var(--workspace-accent); border-radius: 2px; pointer-events: none;
}
[data-pin-insertion="before"]::after { top: 0; }
[data-pin-insertion="after"]::after { bottom: 0; }
[data-shelf-action]::before {
  content: attr(data-shelf-action); position: absolute; inset-inline-end: 6px; inset-block-start: 50%;
  transform: translateY(-50%); z-index: 2; pointer-events: none; padding: 1px 6px;
  color: var(--workspace-accent); background: var(--workspace-surface);
  border: 1px solid currentColor; border-radius: 5px; font-size: 11px; font-weight: 600; line-height: 18px;
}
[data-thread-arrangement] {
  width: min(34rem, calc(100% - 24px)); height: min(44rem, calc(100dvh - 24px));
  max-width: none; max-height: none; padding: 0; overflow: hidden;
  color: inherit; background: var(--workspace-surface); border: 1px solid var(--workspace-line); border-radius: 12px;
}
[data-thread-arrangement][open] { display: flex; flex-direction: column; }
[data-thread-arrangement]::backdrop { background: rgb(0 0 0 / 42%); }
[data-arrangement-chrome] {
  flex-shrink: 0; padding: max(8px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) 12px max(16px, env(safe-area-inset-left));
  border-bottom: 1px solid var(--workspace-line);
}
[data-arrangement-done] { color: var(--workspace-accent); }
[data-arrangement-undo] { flex-shrink: 0; padding-block-end: env(safe-area-inset-bottom); }
[data-arrangement-undo]:has([data-thread-undo][hidden]) { display: none; }
[data-arrangement-scroll] {
  flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain;
  padding: 4px max(16px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
}
[data-arrangement-section] + [data-arrangement-section] { border-top: 1px solid var(--workspace-line); }
[data-arrangement-header] {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  width: 100%; min-height: 44px; text-align: start; font-size: 13px; font-weight: 650;
}
[data-arrangement-header][aria-expanded='true'] span:last-child { transform: rotate(180deg); }
[data-arrangement-row] { min-height: 48px; border-top: 1px solid var(--workspace-line); }
[data-arrangement-row][data-pin-dragging] { opacity: .5; }
[data-arrangement-grip] {
  display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  width: 44px; height: 48px; touch-action: none; cursor: grab; user-select: none;
}
[data-arrangement-grip]:disabled { opacity: .5; cursor: default; }
[data-arrangement-preview] {
  position: fixed; z-index: 2; left: 50%; top: 0; width: min(30rem, calc(100% - 32px));
  transform: translate(-50%, clamp(2px, calc(var(--arrangement-preview-y) - 55px), calc(100dvh - 58px)));
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 9px 12px; pointer-events: none; background: var(--workspace-surface); color: var(--workspace-accent);
  border: 1px solid var(--workspace-accent); border-radius: 8px;
}
@media (max-width: 767px) {
  [data-thread-arrangement] { position: fixed; inset: 0; margin: 0; width: 100%; height: 100dvh; border: 0; border-radius: 0; }
}
@media (prefers-reduced-motion: reduce) {
  [data-navigation-content] :is([data-sidebar-row], [data-sidebar-item], [data-sidebar-section-chevron]) { transition: none; }
}
/* These restyle what the component sets with utility classes, which win over this layer. */
[data-navigation-content] [data-space] > .stx-sidebar-scroll { padding-inline: 8px !important; }
[data-navigation-content] [data-sidebar-section-header] {
  min-height: 30px; padding: 4px 8px !important; color: inherit; opacity: 1 !important; font-size: 12px !important; font-weight: 600 !important; border-radius: 7px;
}
[data-navigation-content] [data-sidebar-section] + [data-sidebar-section] { margin-block-start: 6px; }
[data-navigation-content] [data-sidebar-section-header]:hover { background: var(--workspace-hover); }
[data-navigation-content] [data-sidebar-section]:not([data-section-id^="project-"]) [data-sidebar-section-label] { opacity: .72; }
[data-navigation-content] [data-sidebar-section-count] { font-weight: 500; opacity: .6; }
[data-navigation-content] [data-sidebar-section-chevron] { flex: none; opacity: .55 !important; }
[data-navigation-content] [data-sidebar-section-action] { inset-block-start: 3px !important; inset-inline-end: 26px !important; width: 24px !important; height: 24px !important; opacity: 0; }
[data-navigation-content] [data-sidebar-section-action]:hover { background: var(--workspace-hover); }
[data-navigation-content] [data-sidebar-section]:is(:hover, :focus-within) > [data-sidebar-section-action] { opacity: .85; }
[data-navigation-content] [data-sidebar-section-action]:is(:hover, :focus-visible) { opacity: 1; }
/* The total gives way to the action that takes its place. */
[data-navigation-content] [data-sidebar-section]:is(:hover, :focus-within):has(> [data-sidebar-section-action]) [data-sidebar-section-count] { visibility: hidden; }
@media (hover: none) {
  [data-navigation-content] [data-sidebar-section] > [data-sidebar-section-action] { opacity: .85; }
  [data-navigation-content] [data-sidebar-section]:has(> [data-sidebar-section-action]) [data-sidebar-section-count] { visibility: visible; padding-inline-end: 30px; }
}
[data-navigation-content] [data-section-id^="project-"]:has([data-active="true"]) {
  padding: 3px; margin-inline: -4px; background: color-mix(in srgb, currentColor 4%, transparent);
  border: 1px solid var(--workspace-line); border-radius: 11px;
}
[data-navigation-content] [data-sidebar-row]:has(> a[href^="/s/"]) > [data-sidebar-item] { gap: 7px; padding-inline: 8px !important; }
/* Threads have nothing to expand, so the room for that arrow goes to the title. */
[data-navigation-content] a[data-sidebar-item][href^="/s/"] > :first-child:not(:has(*)) { display: none !important; }
[data-navigation-content] [data-sidebar-glyphs] { color: color-mix(in srgb, currentColor 72%, transparent); }
[data-navigation-content] [data-sidebar-glyph="age"] { min-width: 14px; font-size: 11px; text-align: end; }
[data-navigation-content] [data-sidebar-item]:not([data-unread], [data-active="true"]) [data-sidebar-label] { opacity: .88; }
.sidebar-spinner { border: 2px solid color-mix(in srgb, currentColor 25%, transparent); border-block-start-color: currentColor; border-radius: 50%; animation: sidebar-spin .9s linear infinite; }
@keyframes sidebar-spin { to { transform: rotate(1turn); } }
@media (prefers-reduced-motion: reduce) { .sidebar-spinner { animation-duration: 4s; } }
/* A narrow list keeps the title and what the thread needs. */
@container harness-sidebar (max-width: 259px) {
  [data-navigation-content] :is([data-sidebar-glyphs="before"], [data-sidebar-glyph="issue"], [data-sidebar-glyph="pull"], [data-sidebar-glyph="agent"]) { display: none; }
}
[data-navigation-content] [data-sidebar-item][data-active="true"] {
  background: color-mix(in srgb, currentColor 12%, transparent) !important; box-shadow: none !important;
}
.harness-nav-search {
  flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px;
  min-height: 30px; padding-inline: 8px; border-radius: 7px; text-align: start;
  font-size: 13px;
}
.harness-nav-search:hover { background: var(--workspace-hover); }
[data-sidebar-resize] {
  z-index: 1; flex: 0 0 6px; margin-inline: -3px;
  cursor: col-resize; touch-action: none;
}
[data-sidebar-resize]:hover, [data-sidebar-resize]:focus-visible { background: var(--workspace-hover); }
[data-sidebar-toggle], [data-sidebar-scrim], [data-workspace-actions-scrim],
[data-header-settings], [data-thread-search-toggle] { display: none; }
[data-harness-shell][data-sidebar-collapsed="true"] :is([data-harness-sidebar], [data-sidebar-resize]) { display: none; }
[data-harness-shell][data-sidebar-collapsed="true"] :is([data-sidebar-toggle], [data-header-settings], [data-thread-search-toggle]) {
  display: inline-grid; place-items: center;
}
[data-workspace-layout] {
  --workspace-header-height: 46px;
  display: grid; grid-template: var(--workspace-header-height) minmax(0, 1fr) / minmax(0, 1fr);
}
[data-harness-shell][data-sidebar-collapsed="true"] [data-workspace-layout]:has([data-compact-thread-undo]:not([hidden]) [data-thread-undo]:not([hidden])) {
  grid-template-rows: var(--workspace-header-height) auto minmax(0, 1fr);
}
[data-harness-shell][data-sidebar-collapsed="true"] [data-compact-thread-undo]:not([hidden]):has([data-thread-undo]:not([hidden])) { display: block; }
[data-compact-thread-undo] [data-thread-undo]:not([hidden]) { border-block-start: 0; border-block-end: 1px solid var(--workspace-line); }
[data-workspace-header] { gap: 12px; padding-inline: 16px; border-block-end: 1px solid var(--workspace-line); }
[data-workspace-identity] { display: flex; flex: 1 1 auto; align-items: center; gap: 12px; }
[data-workspace-heading] { display: flex; gap: 8px; align-items: center; flex: 1 1 auto; }
[data-workspace-project] { max-width: min(36%, 24ch); }
[data-workspace-title-text] { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
[data-workspace-folder] { color: var(--workspace-accent); }
[data-session-state][data-state="idle"], [data-session-driver], [data-thread-actions-identity] { display: none; }
[data-session-state][data-state="running"] { color: var(--workspace-accent); background: var(--workspace-hover); }
[data-header-actions] { display: flex; gap: 4px; align-items: center; flex: 0 0 auto; }
/* Beside a wide sidebar the thread title keeps its room: the health badge goes down to
   its icon, and what the workspace menu also offers waits there. */
[data-workspace-header] { container: workspace-header / inline-size; }
@container workspace-header (max-width: 48rem) {
  [data-host-health-pill] > span:last-child { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
}
@container workspace-header (max-width: 40rem) {
  [data-header-files], [data-header-project-scripts], [data-header-preview] { display: none; }
}
[data-workspace-content] { --harness-find-clearance: 56px; display: flex; position: relative; min-height: 0; min-width: 0; }
@media (pointer: coarse) { [data-workspace-content] { --harness-find-clearance: 68px; } }
[data-thread-out]:not([hidden]) { position: absolute; inset: 0; z-index: 5; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px; text-align: center; background: var(--workspace-bg); }
[data-workflow-thread-pane] [data-workspace-layout] { grid-template-rows: minmax(0, 1fr); }
[data-workflow-thread-pane] [data-workspace-lane] { --workspace-gutter: clamp(10px, 3vw, 20px); }

[data-workspace-lane] { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
[data-workspace-draft] { justify-content: safe center; overflow-y: auto; padding-block: 12px; }
[data-workspace-draft]:has([data-composer]) { padding-block-end: min(16dvh, 128px); }
[data-workspace-draft] [data-transcript-viewport] { flex: none; }
[data-workspace-draft] [data-transcript] { height: auto; padding-block: 0 12px; }
[data-workspace-draft] [data-empty-state] { height: auto; }
[data-draft-title] {
  max-inline-size: min(32ch, 100%); color: inherit;
  font-size: clamp(21px, 2.15vw, 30px); font-weight: 620;
  letter-spacing: -.035em; line-height: 1.18; overflow-wrap: anywhere; text-wrap: balance;
}
[data-draft-context] {
  display: flex; flex-wrap: wrap; align-items: flex-start; gap: 4px 8px;
  width: min(var(--workspace-content), calc(100% - 2 * var(--workspace-gutter)));
  margin-inline: auto; padding-inline: 10px;
}
[data-draft-worktree] { min-width: 0; }
[data-draft-worktree] summary { min-height: 32px; align-content: center; }
[data-draft-worktree][open] > div {
  padding: 8px; border: 1px solid var(--workspace-line); border-radius: 8px;
  background: var(--workspace-surface);
}
@media (max-width: 640px) {
  [data-draft-worktree] summary, [data-draft-worktree] input:not([type="checkbox"]),
  [data-draft-worktree] select, [data-draft-worktree] fieldset label { min-height: 44px; }
}
[data-transcript] { padding-inline: var(--workspace-gutter); padding-block: var(--harness-transcript-top, 24px) 16px; }
[data-harness-shell] [data-workspace-focus-ring]:focus,
[data-workspace-focus]:focus-visible,
[data-workspace-focus-target]:not(textarea):focus-visible,
[data-settings-navigation] button:focus-visible {
  outline: 2px solid var(--workspace-accent); outline-offset: -2px;
}
[data-transcript] > :is([data-turn], [data-follow-ups]) { max-width: var(--workspace-content); margin-inline: auto; }
[data-jump-to-latest] { flex: none; align-self: center; min-height: 32px; margin-block: 4px; }
[data-jump-to-latest]:hover { background: var(--workspace-hover); }
[data-approval] details[data-menu-side="below"] > :is([data-tool-approval-option-list], [data-connector-option-list]) {
  inset-block: 100% auto;
  margin-block: 8px 0;
}

@media (pointer: coarse) { [data-jump-to-latest] { min-height: 44px; } }
[data-user-prompt] { background: var(--workspace-hover); }
[data-user-prompt]:has(+ [data-prompt-share], + div > [data-prompt-share]) { margin-block-end: 2px; }
[data-prompt-share] { display: flex; justify-content: flex-end; gap: 2px; margin-block-end: 4px; }
[data-prompt-share] button { width: 30px; height: 28px; }
[data-linked-turn] { outline: 1px solid var(--workspace-accent); outline-offset: 3px; border-radius: 8px; }
.transcript-markdown ::highlight(harness-assistant-quote) { background-color: color-mix(in srgb, var(--workspace-accent) 35%, transparent); }
[data-cited-response] { background-color: color-mix(in srgb, var(--workspace-accent) 20%, transparent); }
[data-unavailable-message], [data-linked-prompt-notice] { margin: 4px auto; padding: 5px 8px; max-width: 100%; font-size: 13px; }
[data-linked-prompt-notice] { display: flex; align-items: center; gap: 6px; border: 1px solid var(--workspace-line); border-radius: 6px; }
[data-linked-prompt-notice] button { flex: none; }
[data-share-commands] { display: grid; gap: 2px; margin-block-start: 6px; }
[data-share-commands] button { min-height: 34px; border-radius: 6px; padding: 4px 8px; font-size: 13px; text-align: start; }
[data-share-commands] button:hover, [data-share-dialog-actions] button:hover { background: var(--workspace-hover); }
[data-prompt-link-dialog], [data-share-clipboard-dialog], [data-repository-commit-dialog], [data-repository-sync-dialog], [data-repository-pull-request-dialog] {
  width: min(430px, calc(100% - 24px)); max-height: calc(100dvh - 24px); margin: auto;
  padding: 0; color: inherit; background: var(--workspace-surface); border: 1px solid var(--workspace-line); border-radius: 12px;
}
[data-prompt-link-dialog]::backdrop, [data-share-clipboard-dialog]::backdrop, [data-repository-commit-dialog]::backdrop, [data-repository-sync-dialog]::backdrop, [data-repository-pull-request-dialog]::backdrop { background: rgb(0 0 0 / 45%); }
[data-share-dialog-body] { display: grid; gap: 10px; padding: 16px; font-size: 13px; overflow-wrap: anywhere; }
[data-share-dialog-body] h2 { font-size: 16px; font-weight: 600; }
[data-share-dialog-body] pre, [data-share-dialog-body] textarea {
  width: 100%; max-height: min(240px, 35dvh); padding: 8px; overflow-y: auto; white-space: pre-wrap;
  overflow-wrap: anywhere; font: inherit; background: var(--workspace-hover); border-radius: 6px;
}
[data-repository-pull-request-dialog] input:not([type="checkbox"]) {
  background: var(--workspace-hover); color: inherit;
}
[data-repository-commit-dialog] input[type="checkbox"] { accent-color: var(--workspace-accent); }
.dark :is([data-repository-commit-dialog], [data-repository-pull-request-dialog]) { color-scheme: dark; }
[data-share-dialog-body] [role="alert"] { color: var(--workspace-error, #a93939); }
.dark [data-share-dialog-body] [role="alert"] { color: #ffaba7; }
[data-share-dialog-body] a { text-decoration: underline; min-height: 34px; align-content: center; }
[data-share-dialog-actions] { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
[data-share-dialog-actions] button { min-height: 36px; padding: 4px 8px; border: 1px solid var(--workspace-line); border-radius: 6px; }
[data-share-dialog-actions] [data-share-primary] { font-weight: 600; background: var(--workspace-hover); }
[data-share-dialog-actions] :is([data-pull-request-confirm], [data-repository-sync-confirm], [data-repository-pull-request-confirm]) { background: var(--workspace-accent); border-color: var(--workspace-accent); color: white; }
.dark [data-share-dialog-actions] :is([data-pull-request-confirm], [data-repository-sync-confirm], [data-repository-pull-request-confirm]) { color: #101318; }
[data-share-dialog-actions] :is([data-pull-request-confirm], [data-repository-sync-confirm], [data-repository-pull-request-confirm]):hover:not(:disabled) { filter: brightness(1.08); }
@media (pointer: coarse) {
  [data-prompt-share] button, [data-share-dialog-actions] button, [data-share-commands] button { min-height: 44px; min-width: 44px; }
}
.harness-response-action:not([hidden]) {
  display: inline-flex; align-items: center; gap: 4px; min-height: 32px;
  margin-block-start: 6px; padding-inline: 7px; border-radius: 6px; font-size: 12px;
}
.harness-response-action:hover { background: var(--workspace-hover); }
.harness-response-action:disabled { opacity: .55; }
[data-turn-file-summary] { margin-block: .5rem; max-width: 35rem; min-width: 0; font-size: .75rem; border: 1px solid var(--workspace-line); border-radius: .5rem; }
[data-turn-file-summary] > summary { cursor: pointer; padding: .375rem .625rem; line-height: 1.25rem; font-weight: 500; }
[data-turn-file-repository] { padding: 0 .25rem .25rem; }
[data-turn-file-repository] > p { margin: .125rem .375rem; opacity: .75; overflow-wrap: anywhere; }
[data-turn-file] { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; gap: .375rem; align-items: center; width: 100%; min-height: 1.75rem; padding: .125rem .375rem; text-align: start; border-radius: .25rem; }
[data-turn-file]:hover, [data-turn-file-summary] > summary:hover { background: var(--workspace-hover); }
[data-turn-file-insertions], [data-turn-file-deletions] { font-variant-numeric: tabular-nums; }
@media (pointer: coarse) { [data-turn-file], [data-turn-file-summary] > summary { min-height: 44px; } }
[data-context-compacted] { margin-block: 0 1rem; color: color-mix(in srgb, currentColor 75%, var(--workspace-bg)); font-size: .75rem; text-align: center; }
[data-context-compacted] > p { margin: 0; }
[data-context-compacted] > details > summary {
  display: flex; flex-wrap: wrap; justify-content: center; align-items: center; gap: .125rem .5rem;
  min-block-size: 2rem; inline-size: fit-content; max-inline-size: 100%; margin-inline: auto;
  padding: .25rem .5rem; border-radius: .375rem; cursor: pointer; list-style: none;
}
[data-context-compacted] > details > summary::-webkit-details-marker { display: none; }
[data-context-compacted] > details > summary:hover { background: var(--workspace-hover); }
[data-context-compacted] > details > summary:focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: 2px; }
[data-context-compacted] > details > summary > [aria-hidden] { inline-size: .875rem; block-size: .875rem; }
[data-context-compacted] > details[open] > summary > [aria-hidden] { transform: rotate(180deg); }
[data-compaction-counts] { font-variant-numeric: tabular-nums; }
[data-compaction-counts]:empty { display: none; }
[data-compaction-summary] {
  margin: .25rem 0 0; padding: .625rem .75rem; text-align: start; color: inherit;
  border-inline-start: 2px solid var(--workspace-line); font-size: .8125rem; line-height: 1.5;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
@media (pointer: coarse) { [data-context-compacted] > details > summary { min-block-size: 44px; } }
[data-fork-banner] { max-width: var(--workspace-content); justify-content: center; border-top: 1px solid var(--workspace-line); }
@media (pointer: coarse) { .harness-response-action:not([hidden]) { min-height: 44px; } }
:is([data-session-error], [data-thread-connection]) { width: min(var(--workspace-content), calc(100% - 2 * var(--workspace-gutter))); }
[data-composer] {
  position: relative; box-sizing: border-box;
  grid-template-columns: minmax(0, 1fr);
  width: min(var(--workspace-content), calc(100% - 2 * var(--workspace-gutter)));
  margin: 4px auto max(16px, env(safe-area-inset-bottom));
  padding: 10px 11px;
  background: var(--workspace-surface);
  border: 1px solid var(--workspace-line); border-radius: 15px;
}
[data-composer]:focus-within { border-color: color-mix(in srgb, var(--workspace-accent) 60%, var(--workspace-line)); }
[data-workspace-draft] [data-composer] { margin-block-end: 4px; }
[data-composer-terminal-excerpts] { display: flex; flex-wrap: wrap; gap: 6px; max-block-size: 92px; overflow: auto; margin: 0; padding: 0; list-style: none; }
[data-composer-terminal-excerpts][hidden] { display: none; }
[data-draft-terminal-excerpt] {
  display: flex; align-items: center; gap: 2px; min-inline-size: 0; max-inline-size: 100%;
  border: 1px solid var(--workspace-line); border-radius: 8px; background: var(--workspace-hover);
}
[data-draft-terminal-excerpt] > button:first-child {
  display: flex; align-items: center; gap: 6px; min-inline-size: 0; min-block-size: 32px; padding-inline: 7px;
  font-size: 12px; font-weight: 600; text-align: start;
}
[data-draft-terminal-excerpt] > button:first-child > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
[data-draft-terminal-excerpt] > button:last-child { flex: 0 0 auto; }
[data-sent-terminal-excerpt] {
  margin-block: 0 8px; margin-inline-start: auto; padding: 4px 8px; inline-size: fit-content;
  max-inline-size: min(100%, 34rem); border: 1px solid var(--workspace-line); border-radius: 8px; font-size: 12px;
}
[data-sent-terminal-excerpt] > summary { cursor: pointer; line-height: 28px; }
[data-sent-terminal-excerpt] > pre, [data-terminal-excerpt-preview] > pre {
  margin: 0; max-block-size: min(42vh, 352px); overflow: auto; white-space: pre; padding: 8px; tab-size: 4;
  font-size: 12px; background: var(--workspace-bg); border-radius: 6px;
}
[data-terminal-excerpt-preview] {
  color: inherit; margin: auto; padding: 12px; inline-size: min(calc(100% - 24px), 40rem);
  background: var(--workspace-surface); border: 1px solid var(--workspace-line); border-radius: 12px;
}
[data-terminal-excerpt-preview]::backdrop { background: rgb(0 0 0 / 45%); }
[data-terminal-excerpt-heading] { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-block-end: 8px; }
[data-terminal-excerpt-heading] > h2 { margin: 0; font-size: 15px; font-weight: 650; }
@media (pointer: coarse) {
  [data-draft-terminal-excerpt] > button, [data-terminal-excerpt-heading] > button, [data-sent-terminal-excerpt] > summary { min-block-size: 44px; }
}
[data-background-thread], [data-model-batch], [data-thread-attention] {
  position: absolute; z-index: 6; inset-block-start: 12px; inset-inline-end: var(--workspace-gutter);
  display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px;
  max-inline-size: calc(100% - 2 * var(--workspace-gutter)); padding: 4px 6px 4px 12px;
  color: inherit; font-size: 13px; background: var(--workspace-surface);
  border: 1px solid var(--workspace-line); border-radius: 9px; box-shadow: 0 6px 18px rgb(0 0 0 / 12%);
}
[data-model-batch] { display: grid; max-inline-size: min(24rem, calc(100% - 2 * var(--workspace-gutter))); max-block-size: 45%; overflow: auto; overflow-wrap: anywhere; }
[data-model-batch] a, [data-model-batch] button:not(.harness-icon-button) { color: var(--workspace-accent); text-decoration: underline; }
[data-background-thread] a { color: var(--workspace-accent); text-decoration: underline; white-space: nowrap; }
[data-thread-attention] { flex-wrap: nowrap; max-inline-size: min(25rem, calc(100% - 2 * var(--workspace-gutter))); }
[data-thread-attention] a { color: var(--workspace-accent); text-decoration: underline; }
[data-route-attention-anchor] { flex: none; }
[data-route-attention-anchor] [data-thread-attention] {
  position: static; inline-size: max-content; margin-block-start: 8px; margin-inline: auto var(--workspace-gutter);
}
[data-thread-attention-title] {
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
  overflow: hidden; overflow-wrap: anywhere;
}
@media (pointer: coarse) {
  [data-thread-attention] :is(a, button) { display: inline-flex; align-items: center; min-block-size: 44px; }
  [data-thread-attention] button { min-inline-size: 44px; }
}
[data-prompt]::placeholder { color: #656a71; opacity: 1; }
.dark [data-prompt]::placeholder { color: #a2a6b0; }
[data-prompt]:focus-visible { outline: none !important; }
[data-composer-file-menu] {
  position: absolute; z-index: 5; inset-inline: 12px; inset-block-end: calc(100% + 4px);
  max-block-size: min(280px, 36dvh); padding: 4px; overflow: auto; overscroll-behavior: contain;
  background: var(--workspace-surface); border: 1px solid var(--workspace-line); border-radius: 10px;
  box-shadow: 0 6px 18px rgb(0 0 0 / 12%);
}
.harness-composer-file-option {
  display: grid; grid-template-columns: 16px minmax(0, 1fr) minmax(0, auto);
  align-items: center; gap: 7px; width: 100%; min-height: 32px;
  padding-inline: 7px; text-align: start; font-size: 13px; border-radius: 6px;
}
.harness-composer-file-option > :last-child { max-width: 34vw; }
.harness-composer-file-option:is(:hover, [aria-selected='true']) { background: var(--workspace-hover); }
@media (pointer: coarse), (max-width: 47.999rem) {
  .harness-composer-file-option { min-height: 44px; }
}
[data-composer-toolbar] { display: flex; justify-content: flex-end; align-items: center; gap: 6px; }
[data-composer-provider-controls] { display: flex; min-width: 0; align-items: center; }
[data-permission-trigger] { max-inline-size: 9.5rem; }
[data-composer-provider-controls]:has([data-permission-trigger]:not([hidden])) [data-model-picker-trigger] { flex: 1 1 auto; }
[data-composer-provider-controls] select { max-width: min(230px, 100%); }
[data-composer-actions] { flex-shrink: 0; align-items: center; }
@media (max-width: 47.999rem) {
  [data-composer-toolbar][data-image-follow-up="true"] {
    display: grid; grid-template-columns: max-content minmax(0, 1fr);
  }
  [data-image-follow-up="true"] [data-composer-provider-controls] { justify-content: flex-end; }
  [data-image-follow-up="true"] [data-composer-actions] { grid-column: 1 / -1; justify-self: end; }
}
[data-idle-compaction][aria-pressed="true"], [data-idle-compaction]:hover { background: var(--workspace-hover); }
[data-send] {
  padding-inline: 12px; font-weight: 600; color: var(--workspace-surface);
  background: var(--workspace-accent);
}
[data-send]:hover:not(:disabled) { background: color-mix(in srgb, var(--workspace-accent) 87%, currentColor); }
[data-send][data-primary-send="true"]:not([hidden]) {
  display: inline-grid; place-items: center; padding: 0; inline-size: 32px;
}
[data-send-icon] { display: none; }
[data-send][data-primary-send="true"] [data-send-icon] { display: block; }
[data-send][data-primary-send="true"] [data-send-text] {
  position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%);
}
[data-send]:disabled { background: var(--workspace-hover); color: inherit; cursor: default; }
[data-model-picker-trigger] { color: inherit; }
[data-model-picker-trigger]:hover, [data-model-picker-trigger][aria-expanded="true"] { background: var(--workspace-hover); }
[data-draft-model-dialog] {
  --draft-picker-width: min(37rem, calc(100vw - 16px), var(--draft-picker-available-width, 37rem));
  position: fixed; inset: auto; top: var(--draft-picker-top, 8px);
  left: clamp(8px, var(--draft-picker-left, 8px), calc(100vw - var(--draft-picker-width) - 8px));
  width: var(--draft-picker-width); height: min(23rem, calc(var(--draft-picker-viewport, 100dvh) - 16px));
  max-width: none; max-height: none; padding: 0; margin: 0; overflow: hidden;
  color: inherit; background: var(--workspace-surface); border: 1px solid var(--workspace-line);
  border-radius: 12px; box-shadow: 0 15px 45px rgb(11 18 33 / 23%); font-size: 13px;
}
[data-draft-model-dialog]::backdrop { background: transparent; }
[data-draft-model-dialog] [hidden] { display: none; }
[data-draft-model-layout] {
  display: grid; grid-template-columns: 10.25rem minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr) auto; height: 100%;
}
[data-draft-model-layout]:has([data-draft-model-options]:not([hidden])) { grid-template-columns: 10.25rem minmax(0, 1fr) 9.75rem; }
[data-draft-model-accounts], [data-draft-model-options] { min-width: 0; overflow: auto; padding: 8px; }
[data-draft-model-accounts] { border-inline-end: 1px solid var(--workspace-line); }
[data-draft-model-options] { border-inline-start: 1px solid var(--workspace-line); }
[data-draft-model-layout] h2 { margin: 3px 5px 8px; font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
[data-draft-model-main] { display: flex; flex-direction: column; gap: 6px; min-height: 0; min-width: 0; padding: 8px; }
[data-draft-model-main] input { width: 100%; min-height: 35px; padding: 6px 8px; background: var(--workspace-bg); border: 1px solid var(--workspace-line); border-radius: 6px; }
[data-draft-model-main] [role="grid"] { min-height: 0; overflow: auto; }
[data-draft-model-main] [role="status"], [data-draft-model-main] [role="alert"] { margin: 3px 7px; opacity: .8; }
[data-draft-model-layout] button {
  width: 100%; min-height: 30px; padding: 4px 7px; border-radius: 6px;
  display: flex; align-items: center; gap: 5px; text-align: start;
}
[data-draft-model-account] { flex-direction: column; align-items: flex-start !important; }
[data-draft-model-account] span { max-width: 100%; }
[data-draft-model-layout] small { font-size: 11px; opacity: .78; }
[data-draft-model-row] { display: flex; }
[data-draft-model-row] > [role="gridcell"]:first-child { flex: 1; min-width: 0; }
[data-draft-model-option] > span:first-child { flex: 1 1 auto; min-width: 0; }
[data-draft-model-option] > small { max-width: 45%; }
[data-draft-model-star], [data-compare-model] { min-width: 32px; justify-content: center; opacity: .75; }
[data-compare-model][aria-pressed="true"] { color: var(--workspace-accent); }
[data-model-picker-count] { display: none; white-space: nowrap; }
[data-draft-model-star][aria-pressed="true"] { color: var(--workspace-accent); opacity: 1; }
[data-draft-model-layout] button[aria-pressed="true"], [data-draft-model-layout] button[data-highlighted="true"], [data-draft-model-layout] button:hover:not(:disabled) { background: var(--workspace-hover); }
[data-draft-model-layout] button:disabled { opacity: .68; cursor: default; }
[data-draft-model-layout] :focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: -2px; }
[data-draft-model-options] fieldset { margin: 0 0 8px; }
[data-draft-model-options] legend { padding: 0 5px 4px; font-size: 11px; opacity: .8; }
[data-draft-kiro-agent] label { display: block; padding: 0 5px 4px; font-size: 11px; }
[data-draft-kiro-agent] select {
  appearance: none; width: 100%; max-width: 100%; min-height: 34px; padding: 4px 24px 4px 7px;
  text-overflow: ellipsis; background: var(--workspace-bg);
  border: 1px solid var(--workspace-line); border-radius: 6px;
}
[data-draft-model-footer] { grid-column: 1 / -1; display: flex; align-items: center; justify-content: flex-end; gap: 6px; padding: 6px 8px; border-top: 1px solid var(--workspace-line); }
[data-draft-model-new-thread] { flex-shrink: 0; font-size: 12px; }
[data-draft-model-footer] [data-driver-picker] { margin-inline-end: auto; max-inline-size: calc(100% - 64px); }
[data-draft-model-footer] button { width: auto; min-width: 55px; justify-content: center; border: 1px solid var(--workspace-line); }
@media (max-width: 600px) {
  [data-model-picker-trigger][data-comparing-models="true"] [data-model-picker-label] { display: none; }
  [data-model-picker-trigger][data-comparing-models="true"] [data-model-picker-count] { display: inline; }
  [data-draft-model-dialog] { height: min(29rem, calc(var(--draft-picker-viewport, 100dvh) - 16px)); }
  [data-draft-model-dialog]:has([data-draft-model-reasoning]:not([hidden])):has([data-draft-model-speed][hidden]) {
    height: min(34rem, calc(var(--draft-picker-viewport, 100dvh) - 16px));
  }
  [data-draft-model-layout], [data-draft-model-layout]:has([data-draft-model-options]:not([hidden])) {
    grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr) auto auto;
  }
  [data-draft-model-accounts] { display: flex; align-items: center; overflow-x: auto; gap: 4px; border-inline-end: 0; border-bottom: 1px solid var(--workspace-line); }
  [data-draft-model-accounts] h2 { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
  [data-draft-model-accounts] button { flex: 0 0 auto; width: auto; max-width: 10rem; }
  [data-draft-model-options] { max-height: min(11rem, 35dvh); border-inline-start: 0; border-top: 1px solid var(--workspace-line); }
  [data-draft-model-options]:not([hidden]) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; }
  [data-draft-model-options] h2 { grid-column: 1 / -1; }
  [data-draft-kiro-agent] { grid-column: 1 / -1; min-width: 0; }
  [data-draft-model-options]:has([data-draft-model-speed][hidden]) { max-height: min(14rem, 45dvh); }
  [data-draft-model-options]:has([data-draft-model-speed][hidden]) [data-draft-model-reasoning] {
    grid-column: 1 / -1; min-width: 0;
  }
  [data-draft-model-options]:has([data-draft-model-speed][hidden]) [data-draft-model-reasoning-choices] {
    display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2px 4px;
  }
}
@media (pointer: coarse) {
  [data-draft-model-layout] button, [data-draft-model-main] input, [data-draft-kiro-agent] select { min-height: 44px; }
  [data-compare-model] { min-width: 44px; }
}
[data-workspace-rail] {
  position: absolute; inset-block-start: 5px; inset-inline-end: var(--workspace-gutter);
  z-index: 45; width: min(21rem, calc(100% - 2 * var(--workspace-gutter)));
  max-height: calc(100% - 14px); overflow: auto; pointer-events: none;
}
[data-workspace-actions], [data-diff], [data-files], [data-browser-pane] {
  background: var(--workspace-surface); border: 1px solid var(--workspace-line);
  border-radius: 12px; pointer-events: auto; min-width: 0;
}
[data-workspace-actions] { display: none; flex-direction: column; padding: 5px; gap: 2px; }
[data-workspace-actions][data-open="true"] { display: flex; }
[data-workspace-context] {
  display: flex; align-items: center; gap: 9px; padding: 8px;
  min-width: 0; font-weight: 600; font-size: 13px; border-bottom: 1px solid var(--workspace-line);
}
[data-workspace-actions] > button {
  display: flex; align-items: center; justify-content: flex-start; gap: 9px;
  min-height: 34px; width: 100%; padding-inline: 8px; border: 0;
  font-size: 13px; text-align: start; white-space: nowrap;
}
[data-workspace-actions] > button:hover, [data-workspace-actions] > button[aria-expanded="true"] {
  background: var(--workspace-hover); border-radius: 6px;
}
[data-workspace-actions-scrim]:not([hidden]) { display: block; position: fixed; inset: 0; z-index: 44; }
[data-workspace-actions-toggle] { position: relative; z-index: 46; }
html:has(> body > :is([data-pr-workspace], [data-issue-workspace])), body:has(> :is([data-pr-workspace], [data-issue-workspace])) {
  overflow: hidden; overflow: clip; overscroll-behavior: none;
}
[data-issue-workspace] { position: fixed; inset: 0; display: flex; flex-direction: column; }
[data-issue-header] {
  display: flex; align-items: center; gap: 20px; min-height: 48px;
  padding-inline: var(--workspace-gutter); border-block-end: 1px solid var(--workspace-line);
}
[data-issue-header] h1 { font-size: 15px; font-weight: 650; }
[data-issue-back] {
  display: inline-flex; align-items: center; gap: 6px; width: fit-content; min-height: 40px;
  color: var(--workspace-accent); font-size: 13px;
}
[data-issue-columns] { display: flex; flex: 1; min-height: 0; }
[data-issue-list], [data-issue-detail] {
  min-width: 0; padding: max(12px, var(--workspace-gutter));
  overflow: auto; overscroll-behavior: contain; overflow-wrap: anywhere;
}
[data-issue-list] { flex: 1; container: issue-list / inline-size; }
[data-issue-detail] {
  flex: 0 0 min(54%, 52rem); display: flex; flex-direction: column;
  background: var(--workspace-surface); border-inline-start: 1px solid var(--workspace-line);
}
[data-issue-detail] > * { flex-shrink: 0; }
[data-issue-filters] { position: relative; display: grid; gap: 8px; margin-block-end: 16px; }
[data-issue-search] { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; position: relative; }
[data-issue-search] > span { position: absolute; inset-inline-start: 10px; inset-block-start: 50%; translate: 0 -50%; inline-size: 1rem; block-size: 1rem; opacity: .75; pointer-events: none; }
[data-issue-filters] [data-issue-search] > input { padding-inline-start: 33px; }
[data-issue-filter-toolbar] { display: flex; align-items: start; flex-wrap: wrap; gap: 8px; min-inline-size: 0; }
[data-issue-sort] { min-inline-size: 0; }
[data-issue-filter-fields] {
  position: absolute; inset-block-start: calc(100% + 4px); inset-inline-end: 0; z-index: 2;
  display: grid; grid-template-rows: minmax(0, 1fr) auto;
  inline-size: min(100%, 29rem); max-block-size: min(27rem, 53dvh); overflow: hidden;
  border: 1px solid var(--workspace-line); border-radius: 8px; background: var(--workspace-surface);
  box-shadow: 0 8px 24px rgb(0 0 0 / .16);
}
[data-issue-filter-body] {
  display: grid; align-content: start; gap: 10px; grid-template-columns: repeat(2, minmax(0, 1fr));
  min-block-size: 0; overflow: auto; overscroll-behavior: contain; padding: 12px; scroll-padding-block: 12px;
}
[data-issue-filter-body] > label { display: grid; gap: 4px; min-width: 0; font-size: 13px; }
[data-issue-filters] :where(input:not([type=checkbox]), select), [data-issue-button] {
  min-height: 38px; border: 1px solid var(--workspace-line); border-radius: 7px;
  background: var(--workspace-surface); color: inherit; padding-inline: 10px;
}
[data-issue-filters] :where(input:not([type=checkbox]), select) { min-width: 0; width: 100%; font-size: 13px; }
[data-issue-filters] :is(input, select):focus-visible { outline-offset: -2px; }
[data-issue-filter-menu] > summary { gap: 6px; cursor: pointer; }
[data-issue-filter-menu] > summary::-webkit-details-marker { display: none; }
[data-issue-filter-menu][open] > summary { background: var(--workspace-hover); }
[data-issue-filters] label:has(> select) { position: relative; }
[data-issue-filters] label > select { appearance: none; padding-inline-end: 28px; text-overflow: ellipsis; }
[data-issue-filters] label:has(> select)::after {
  content: ''; pointer-events: none; position: absolute; inset-inline-end: 11px; inset-block-end: 16px;
  width: 6px; height: 6px; border-inline-end: 1px solid; border-block-end: 1px solid; transform: rotate(45deg);
}
[data-issue-filter-body] fieldset, [data-issue-project-filter] { min-width: 0; grid-column: 1 / -1; }
[data-issue-project-filter] { border-block: 1px solid var(--workspace-line); }
[data-issue-project-filter] > summary {
  display: flex; align-items: center; gap: 8px; min-height: 38px; cursor: pointer; font-size: 13px;
}
[data-issue-project-filter] > summary::-webkit-details-marker { display: none; }
[data-issue-project-filter] > summary > span:first-child { flex: 1; }
[data-issue-project-filter] > summary > span:last-child { opacity: .8; }
[data-issue-project-filter] > summary::after {
  content: ''; width: 6px; height: 6px; border-inline-end: 1px solid; border-block-end: 1px solid; transform: rotate(-45deg);
}
[data-issue-project-filter][open] > summary::after { transform: rotate(45deg); }
[data-issue-project-actions] { display: flex; gap: 6px; flex-wrap: wrap; margin-block: 4px 8px; }
[data-issue-project-actions] input { flex: 1 0 100%; }
[data-issue-project-actions] button:disabled { opacity: .6; }
[data-issue-project-filter] small { display: block; opacity: .76; }
[data-issue-filter-fields] legend { font-size: 13px; margin-bottom: 4px; }
[data-issue-filter-choices] { display: grid; gap: 2px; max-block-size: 9rem; overflow: auto; }
[data-issue-filter-choices] label:not([hidden]) { display: flex; gap: 7px; align-items: center; min-height: 32px; padding-inline: 4px; font-size: 13px; overflow-wrap: anywhere; }
[data-issue-filter-choices] [data-issue-button] { width: 100%; justify-content: start; gap: 7px; text-align: start; }
[data-issue-filter-choices] [data-issue-button] span { opacity: .8; font-weight: 400; }
[data-issue-label-search] { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; }
[data-issue-filter-feedback] { margin-block: 4px; font-size: 12px; }
[data-issue-filter-actions] {
  display: flex; justify-content: end; margin-inline: 12px;
  padding-block: 8px 12px; border-block-start: 1px solid var(--workspace-line);
}
[data-issue-button] { width: fit-content; display: inline-flex; align-items: center; justify-content: center; font-size: 13px; font-weight: 600; }
[data-issue-button]:hover { background: var(--workspace-hover); }
[data-issue-notice] { border-inline-start: 3px solid var(--workspace-accent); padding: 6px 12px; font-size: 13px; margin-block-end: 12px; }
[data-issue-notice] p + p, [data-issue-notice] > a { margin-block-start: 6px; }
[data-issue-empty] { display: grid; justify-items: center; gap: 12px; margin-block-start: clamp(32px, 12vh, 120px); font-size: 14px; text-align: center; }
[data-issue-empty] > p { max-inline-size: 26rem; opacity: .8; }
[data-issue-empty] > span { inline-size: 1.75rem; block-size: 1.75rem; opacity: .5; }
[data-issue-rows] { list-style: none; margin: 0; padding: 0; border-block-start: 1px solid var(--workspace-line); }
[data-issue-row] {
  display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 10px;
  min-height: 56px; padding: 8px; border-block-end: 1px solid var(--workspace-line); color: inherit;
}
[data-issue-row]:hover, [data-issue-row][aria-current] { background: var(--workspace-hover); }
[data-issue-row][aria-current] { box-shadow: inset 2px 0 var(--workspace-accent); }
[data-issue-row-name] { display: grid; gap: 2px; min-width: 0; }
[data-issue-row-name] strong { font-size: 14px; font-weight: 620; }
[data-issue-row-name] > span, [data-issue-date] { font-size: 12px; opacity: .76; }
[data-issue-state] {
  display: inline-flex; align-items: center; width: fit-content; gap: 5px;
  font-size: 12px; font-weight: 620; color: var(--workspace-added-text);
}
[data-issue-state="closed"] { color: var(--workspace-accent); }
[data-issue-state]::before { content: ''; width: 7px; height: 7px; border: 1px solid currentColor; border-radius: 100%; }
[data-issue-state="closed"]::before { background: currentColor; }
[data-issue-field-header] {
  display: flex; flex-wrap: wrap; justify-content: space-between; align-items: start; gap: 8px;
}
[data-issue-field-header] h2 { flex: 1 1 18rem; min-inline-size: 0; }
[data-issue-description] { display: grid; gap: 10px; padding-block-start: 14px; }
[data-issue-description] h3 { font-size: 14px; font-weight: 650; scroll-margin-block-start: 1rem; }
[data-issue-text-editor] { scroll-margin-block-start: 12px; }
[data-issue-text-editor] #issue-text-input { scroll-margin-block-start: 3rem; }
[data-issue-text-editor] #issue-text-input[aria-describedby="issue-text-format"] { scroll-margin-block-start: 4.5rem; }
[data-issue-text-editor] :is(input:not([type=hidden]), textarea) {
  inline-size: 100%; min-inline-size: 0; padding: 8px; border: 1px solid var(--workspace-line);
  border-radius: 6px; background: var(--workspace-surface); color: inherit;
}
[data-issue-text-editor] textarea { resize: vertical; min-block-size: 8rem; }
[data-issue-text-editor] [data-issue-text-current] {
  max-block-size: 12rem; overflow: auto; white-space: pre-wrap; padding: 8px;
  background: var(--workspace-surface); border-radius: 6px;
}
[data-issue-text-editor] [data-issue-text-preview] {
  min-block-size: 4rem; padding: 8px; border: 1px solid var(--workspace-line); border-radius: 6px;
}
@media (max-width: 767px) {
  [data-issue-text-editor] :is(input:not([type=hidden]), textarea) { font-size: 16px; }
}
[data-issue-detail-heading] #issue-title { scroll-margin-block-start: 2rem; }
[data-issue-status-control] { min-height: 30px; gap: 5px; padding: 3px 7px; }
[data-issue-status-control] > [data-issue-state] { min-width: 0; }
[data-issue-status-control] > :last-child { flex-shrink: 0; }
[data-issue-meta]:has([data-issue-status-menu]:not([data-issue-status-overlay])[open]) { align-items: start; }
[data-issue-status-overlay] { position: relative; }
[data-issue-status-menu] > summary { cursor: pointer; list-style: none; }
[data-issue-status-menu] > summary::-webkit-details-marker { display: none; }
[data-issue-status-menu] > form {
  display: grid; min-inline-size: 7rem; margin-block-start: 4px; padding: 4px; border: 1px solid var(--workspace-line);
  border-radius: 8px; background: var(--workspace-surface); box-shadow: 0 6px 14px #0003;
}
[data-issue-status-menu] > form button { justify-content: start; border-color: transparent; }
[data-issue-status-overlay] > form {
  position: absolute; z-index: 3; inset-block-start: calc(100% + 4px); inset-inline-start: 0;
  inline-size: max-content; min-inline-size: 100%; max-inline-size: min(15rem, 65vw);
  max-block-size: min(18rem, 50vh); overflow-y: auto; margin-block-start: 0;
}
[data-issue-status-overlay] > form button { width: 100%; text-align: start; }
[data-issue-status-overlay] > form [data-issue-state] { white-space: normal; overflow-wrap: anywhere; }
@media (max-width: 767px) {
  [data-issue-status-menu] [data-issue-button] { min-block-size: 44px; }
}
#issue-status:has(> form), #issue-status:has(> p) { margin-block-end: 12px; }
[data-issue-detail-heading] { display: grid; gap: 7px; margin-block: 12px 18px; }
[data-issue-detail-heading] h2, [data-issue-detail] > h2 { font-size: clamp(19px, 2vw, 25px); font-weight: 650; line-height: 1.3; }
[data-issue-detail-heading] > p, [data-issue-meta], [data-issue-metadata] { font-size: 13px; }
[data-issue-metadata-editor] {
  display: grid; gap: 8px; border: 1px solid var(--workspace-line); border-radius: 8px;
  padding: 12px; margin-block: 8px 16px; font-size: 13px; background: var(--workspace-bg);
}
[data-issue-metadata-editor] h3 { font-size: 14px; font-weight: 650; }
[data-issue-metadata-editor] input[type=search] {
  min-inline-size: 0; min-block-size: 38px; border: 1px solid var(--workspace-line); border-radius: 7px;
  padding-inline: 10px; background: var(--workspace-surface);
}
[data-issue-creation] [data-issue-metadata-editor] { margin-block: 0; }
[data-issue-create-select] select,
[data-issue-create] :is(input:not([type=hidden], [type=checkbox]), textarea) {
  min-inline-size: 0; min-block-size: 44px; padding: 8px 10px;
  border: 1px solid var(--workspace-line); border-radius: 7px; background: var(--workspace-surface);
}
[data-issue-create-select] { position: relative; }
[data-issue-create-select] select { appearance: none; width: 100%; color: inherit; padding-inline-end: 30px; text-overflow: ellipsis; }
[data-issue-create-select]::after {
  content: ''; pointer-events: none; position: absolute; inset-inline-end: 14px; inset-block-start: calc(50% - 5px);
  width: 7px; height: 7px; border-inline-end: 1px solid; border-block-end: 1px solid; transform: rotate(45deg);
}
[data-issue-create] legend { margin-block-end: 4px; }
[data-issue-create] textarea { resize: vertical; }
@media (max-width: 767px) {
  [data-issue-create] :is(input, textarea), [data-issue-create-select] select { font-size: 16px; }
}
[data-issue-metadata-editor] fieldset { min-width: 0; max-block-size: 14rem; }
[data-issue-metadata-editor] small { display: block; opacity: .8; }
[data-issue-metadata-editor-actions] { display: flex; flex-wrap: wrap; justify-content: end; gap: 8px; }
[data-issue-metadata-message] { font-size: 13px; margin-block: 8px; }
@media (max-width: 767px) {
  [data-issue-metadata-editor] input[type=search] { min-block-size: 44px; font-size: 16px; }
  [data-issue-metadata-editor] [data-issue-filter-choices] label:not([hidden]) { min-block-size: 44px; }
}
[data-issue-meta], [data-issue-actions], [data-issue-pages] { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
[data-issue-actions], [data-issue-pages] { margin-block: 14px; }
[data-issue-primary] { background: var(--workspace-accent); color: var(--workspace-bg); border-color: transparent; }
[data-issue-primary]:hover { background: color-mix(in srgb, var(--workspace-accent) 89%, var(--workspace-bg)); }
[data-issue-metadata] { display: grid; gap: 8px; padding-block: 10px; border-block: 1px solid var(--workspace-line); }
[data-issue-metadata] > div { display: grid; grid-template-columns: 68px minmax(0, 1fr); gap: 6px; align-items: baseline; }
[data-issue-metadata] dd { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
[data-issue-metadata] dd > span { min-width: 0; overflow-wrap: anywhere; }
[data-issue-label] { background: var(--workspace-hover); border-radius: 5px; padding-inline: 6px; }
[data-issue-markdown] { margin-block: 12px; font-size: 14px; line-height: 1.55; }
[data-issue-markdown] a { color: var(--workspace-accent); }
[data-issue-markdown] pre { overflow-x: auto; }
[data-issue-markdown] :is(.transcript-code-actions, .transcript-table-actions) { display: none; }
[data-issue-markdown] img { max-width: 100%; height: auto; }
[data-thread-issues], [data-draft-issue] { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: 12px; }
[data-thread-issues] { flex: none; max-block-size: 4rem; overflow: auto; padding: 5px var(--workspace-gutter); }
:is([data-thread-issues], [data-draft-issue]) a {
  max-inline-size: 100%; overflow-wrap: anywhere; color: var(--workspace-accent);
  padding: 4px 8px; border-radius: 6px; background: var(--workspace-hover);
}
:is([data-thread-issues], [data-draft-issue]) a:hover { text-decoration: underline; }
[data-draft-issue] a { min-block-size: 30px; }
[data-issue-relations], [data-issue-comments] { margin-block-start: 20px; border-block-start: 1px solid var(--workspace-line); padding-block-start: 14px; }
[data-issue-relations] :is(h3, h4) { font-size: 14px; font-weight: 650; }
[data-issue-relations] h4 { margin-block-start: 14px; }
[data-issue-relations] > p { font-size: 13px; margin-block-start: 6px; }
[data-issue-relations] details { margin-block-start: 8px; }
[data-issue-relations] summary { cursor: pointer; }
[data-issue-thread-list] { list-style: none; padding: 0; margin-block: 6px; }
[data-issue-thread-list] li { display: flex; align-items: center; justify-content: space-between; gap: 8px; border-block-end: 1px solid var(--workspace-line); }
[data-issue-thread-list] a { color: var(--workspace-accent); padding-block: 10px; overflow-wrap: anywhere; }
[data-issue-relations] [data-issue-pull-disclosure] { margin-block-start: 0; }
[data-issue-pull-disclosure] summary h3 { display: inline; }
[data-issue-pull-disclosure] summary:focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: 2px; }
[data-issue-pull-disclosure] a:has([data-issue-pull-reference]) { display: grid; gap: 2px; padding-block: 7px; }
[data-issue-pull-reference] { font-size: 12px; color: var(--workspace-muted); }
[data-issue-pull-disclosure] > p { font-size: 13px; margin-block-start: 6px; }
[data-issue-pull-state] {
  flex: none; font-size: 12px; background: var(--workspace-hover); border-radius: 5px; padding: 2px 6px;
}
[data-issue-thread-picker] { display: flex; align-items: end; gap: 8px; margin-block-start: 8px; }
[data-issue-thread-picker] > div { display: grid; gap: 4px; flex: 1; min-width: 0; font-size: 13px; }
[data-issue-thread-picker] select {
  min-height: 38px; width: 100%; background: var(--workspace-surface); color: inherit;
  border: 1px solid var(--workspace-line); border-radius: 7px; padding-inline: 8px;
}

[data-issue-comments] { margin-block-end: 16px; }
[data-issue-event] {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: 5px 8px; padding-block: 7px;
  color: var(--workspace-muted); font-size: 13px;
}
[data-issue-event] strong { color: inherit; }
[data-issue-event] a, [data-issue-comments] article header a { color: var(--workspace-accent); }
[data-issue-reactions] { display: flex; flex-wrap: wrap; align-items: start; gap: 5px; margin-block-start: 8px; }
[data-issue-reactions] summary { cursor: pointer; list-style: none; }
[data-issue-reactions] summary::-webkit-details-marker { display: none; }
[data-issue-reactions] [aria-pressed="true"] { border-color: var(--workspace-accent); background: var(--workspace-hover); }
[data-issue-reaction-options] { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px; margin-block-start: 6px; }
[data-issue-reaction-options] button { justify-self: stretch; width: auto; min-inline-size: 34px; }
@media (min-width: 1024px) {
  [data-issue-reaction-options] { grid-template-columns: repeat(8, minmax(0, 1fr)); }
}
@media (max-width: 767px) {
  [data-issue-reaction-options] button { min-inline-size: 44px; }
}
[data-issue-event] a:focus-visible, [data-issue-reactions] summary:focus-visible { outline-offset: 2px; }
[data-issue-comments] h3 { font-size: 14px; font-weight: 650; }
[data-issue-comments] article { padding-block: 10px; border-block-end: 1px solid var(--workspace-line); }
[data-issue-comments] article header { display: flex; flex-wrap: wrap; gap: 8px; font-size: 13px; }
[data-issue-comment-composer] {
  position: sticky; z-index: 1; inset-block-end: env(safe-area-inset-bottom, 0px);
  display: grid; gap: 8px; margin-block-start: auto; padding: 10px;
  border: 1px solid var(--workspace-line); border-radius: 10px; background: var(--workspace-bg);
}
[data-issue-detail]:has([data-issue-metadata-editor], [data-issue-reactions] details[open]) [data-issue-comment-composer] { position: static; }
[data-issue-comment-composer] textarea {
  display: block; width: 100%; min-width: 0; min-block-size: 48px; max-block-size: 25vh;
  box-sizing: border-box; field-sizing: content; resize: vertical; padding: 7px 8px;
  color: inherit; background: var(--workspace-surface); border: 1px solid var(--workspace-line); border-radius: 6px;
}
[data-issue-comment-composer] textarea:focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: 1px; }
[data-issue-comment-composer] button { justify-self: end; }
[data-issue-comment-composer] p { font-size: 13px; }
[data-issue-comments] article:target { scroll-margin-block-start: 1rem; }
@media (max-width: 767px) {
  [data-issue-comment-composer] textarea { resize: none; font-size: 16px; }
}
[data-issue-workspace] :is(a, button, input, select, summary):focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: 2px; }
@container issue-list (min-width: 660px) {
  [data-issue-filters] { grid-template-columns: minmax(0, 1fr) auto; }
}
@media (max-width: 767px) {
  [data-issue-columns][data-detail="true"] [data-issue-list] { display: none; }
  [data-issue-detail] { flex: 1; border-inline-start: 0; }
  [data-issue-row] { grid-template-columns: auto minmax(0, 1fr); }
  [data-issue-date] { grid-column: 2; }
  [data-issue-workspace] :is(input:not([type=checkbox]), select, [data-issue-button], [data-issue-back]) { min-height: 44px; }
  [data-thread-issues] a, [data-draft-issue] :is(a, button) { min-height: 44px; display: inline-flex; align-items: center; }
  [data-draft-issue] button { min-width: 44px; }

  [data-issue-filters] label:has(> select)::after { inset-block-end: 19px; }
  [data-issue-filters] :where(input:not([type=checkbox]), select) { font-size: 16px; }
  [data-issue-filter-choices] label, [data-issue-project-filter] > summary { min-block-size: 44px; }
}
[data-threads] [data-issue-list] { max-inline-size: 76rem; margin-inline: auto; }
[data-threads] [data-issue-filters] { grid-template-columns: minmax(0, 1fr) auto; }
[data-threads-filters] { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: 8px; }
[data-threads-filters] label { display: grid; gap: 4px; min-width: 0; font-size: 12px; }
[data-threads-actions] {
  position: sticky; inset-block-start: calc(-1 * max(12px, var(--workspace-gutter))); z-index: 1;
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-block: 8px; background: var(--workspace-bg);
}
[data-threads-select] { display: inline-flex; align-items: center; gap: 10px; min-block-size: 38px; min-inline-size: 7rem; padding-inline-start: 13px; font-size: 13px; }
[data-threads-tag], [data-threads-buttons] { display: flex; flex-wrap: wrap; gap: 6px; min-inline-size: 0; }
[data-threads-buttons] { margin-inline-start: auto; }
[data-threads-tag] > input { inline-size: 9rem; min-block-size: 38px; padding-inline: 10px; border: 1px solid var(--workspace-line); border-radius: 7px; background: var(--workspace-surface); font-size: 13px; }
[data-threads-actions] button:disabled { opacity: .6; }
/* What acts on a selection waits for one. */
form:not(:has([data-threads-row] > label > input:checked)) > [data-threads-actions] > :is([data-threads-tag], [data-threads-buttons]) { display: none; }
[data-threads-count] { margin-block: 4px 8px; font-size: 12px; opacity: .76; }
[data-threads-group] { margin-block: 18px 6px; font-size: 13px; font-weight: 650; }
[data-threads-group] > span { font-weight: 400; opacity: .76; }
[data-threads-row] {
  display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; align-items: center; column-gap: 10px;
  min-block-size: 52px; padding-inline: 8px; border-block-end: 1px solid var(--workspace-line);
}
[data-threads-row]:hover, [data-threads-row]:has(> label > input:checked) { background: var(--workspace-hover); }
[data-threads-row] > label { display: grid; place-items: center; align-self: stretch; min-inline-size: 24px; cursor: pointer; }
[data-threads-link] { display: grid; gap: 2px; min-inline-size: 0; padding-block: 8px; color: inherit; }
[data-threads-link] > strong { font-size: 14px; font-weight: 620; }
[data-threads-link] > span, [data-threads-state] { font-size: 12px; opacity: .8; }
[data-threads-state] { grid-column: 4; min-inline-size: 6.5rem; text-align: end; }
[data-threads-state][data-attention] { opacity: 1; font-weight: 650; color: var(--color-amber-800, #92400e); }
.dark [data-threads-state][data-attention] { color: var(--color-amber-300, #fcd34d); }
[data-threads-tags] { display: flex; flex-wrap: wrap; justify-content: end; gap: 4px; max-inline-size: 18rem; }
[data-threads-tags] > a { display: inline-flex; align-items: center; min-block-size: 24px; padding-inline: 8px; border: 1px solid var(--workspace-line); border-radius: 6px; color: inherit; font-size: 12px; overflow-wrap: anywhere; }
@media (max-width: 767px) {
  [data-threads-filters] { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  [data-threads-tag] { flex: 1 1 100%; order: 1; }
  [data-threads-tag] > input { flex: 1; font-size: 16px; }
  [data-threads-row] { grid-template-columns: auto minmax(0, 1fr) auto; }
  [data-threads-row] > label { min-inline-size: 44px; margin-inline-start: -8px; }
  [data-threads-state] { grid-column: 3; min-inline-size: 0; }
  [data-threads-tags] { grid-column: 2 / -1; grid-row: 2; justify-content: start; max-inline-size: none; padding-block-end: 8px; }
  [data-threads-tags] > a { min-block-size: 44px; padding-inline: 12px; }
}
[data-pr-workspace] { position: fixed; inset: 0; display: flex; flex-direction: column; }
[data-pr-workspace-header] { display: flex; align-items: center; gap: 18px; min-height: 48px; padding: 0 20px; border-block-end: 1px solid var(--workspace-line); }
[data-pr-workspace-header] h1 { font-size: 14px; font-weight: 650; }
[data-pr-back] { display: inline-flex; align-items: center; gap: 6px; min-height: 38px; color: var(--workspace-accent); font-size: 12px; width: fit-content; }
[data-pr-workspace-columns] { display: flex; flex: 1; min-height: 0; }
[data-pr-workspace-list], [data-pr-workspace-detail] { min-width: 0; overflow: auto; overscroll-behavior: contain; }
[data-pr-workspace-list] { flex: 1; padding: clamp(12px, 2vw, 28px); container: pr-list / inline-size; }
[data-pr-workspace-detail] { flex: 0 0 min(55%, 52rem); background: var(--workspace-surface); border-inline-start: 1px solid var(--workspace-line); overflow-wrap: anywhere; }
[data-pr-filters] { position: relative; display: grid; gap: 8px; padding-block-end: 16px; }
[data-pr-filters] label { display: grid; gap: 4px; min-width: 0; font-size: 12px; }
[data-pr-search-box] { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; }
[data-pr-search] > span[aria-hidden] { position: absolute; inset-inline-start: 10px; inset-block-start: 50%; translate: 0 -50%; inline-size: 1rem; block-size: 1rem; opacity: .72; pointer-events: none; }
[data-pr-search] input { inline-size: 100%; }
[data-pr-search-submit] { min-inline-size: 38px; }
[data-pr-filters] :is(input, select), [data-pr-button], [data-list-view-trigger], [data-list-view-button] { min-height: 36px; border: 1px solid var(--workspace-line); border-radius: 6px; background: var(--workspace-surface); color: inherit; padding: 0 9px; }
[data-pr-filters] :is(input, select) { min-width: 0; max-width: 100%; }
[data-pr-filters] [data-pr-search] input { padding-inline-start: 33px; }
[data-pr-filters] label:has(> select) { position: relative; }
[data-pr-filters] label:has(> select)::after {
  content: ''; pointer-events: none; position: absolute; inset-inline-end: 11px; inset-block-end: 16px;
  inline-size: 6px; block-size: 6px; border-inline-end: 1px solid; border-block-end: 1px solid; transform: rotate(45deg);
}
[data-pr-filters] select { appearance: none; padding-inline-end: 26px; text-overflow: ellipsis; }
.dark [data-pr-filters] select { color-scheme: dark; }
[data-pr-filter-toolbar] { display: flex; align-items: start; gap: 8px; min-inline-size: 0; }
[data-pr-sort] { flex: none; }
[data-pr-filter-count] { padding: 1px 5px; border-radius: 6px; background: var(--workspace-hover); font-variant-numeric: tabular-nums; }
:is([data-pr-additional-filters], [data-list-views]) summary { display: inline-flex; align-items: center; gap: 7px; cursor: pointer; width: fit-content; }
:is([data-pr-additional-filters], [data-list-views]) summary::-webkit-details-marker { display: none; }
:is([data-pr-additional-filters], [data-list-views])[open] summary { background: var(--workspace-hover); }
[data-list-views] { flex: 0 1 auto; min-inline-size: 0; max-inline-size: 100%; }
[data-list-views] summary { max-inline-size: 100%; }
:is([data-issue-filters], [data-pr-filters]) [data-list-view-trigger] { min-block-size: 38px; border-radius: 7px; font-size: 13px; font-weight: 600; }
[data-list-view-name] { min-inline-size: 0; max-inline-size: 10rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
[data-list-view-modified] { font-size: 11px; opacity: .78; }
[data-list-view-modified-mark] { display: none; }
@container (max-width: 26rem) {
  [data-list-view-modified-mark] { display: inline; font-size: 14px; }
  [data-list-view-modified-label] { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
}
[data-list-view-panel], [data-pr-advanced-fields] {
  position: absolute; inset-block-start: calc(100% - 10px); inset-inline-end: 0; z-index: 2; overflow-y: auto;
  border: 1px solid var(--workspace-line); border-radius: 8px; background: var(--workspace-surface);
  box-shadow: 0 8px 24px rgb(0 0 0 / .16);
}
[data-issue-filters] [data-list-view-panel] { inset-block-start: calc(100% + 4px); }
[data-list-view-panel] { inline-size: min(100%, 18rem); max-block-size: min(22rem, 56dvh); padding: 4px; }
@container pr-list (min-width: 44rem) {
  [data-pr-filters] { grid-template-columns: minmax(0, 1fr) auto; }
}
[data-list-view-panel] button:not([hidden]) {
  display: flex; align-items: center; gap: 7px; min-block-size: 34px; inline-size: 100%; border-radius: 5px;
  padding: 5px 8px; text-align: start; font-size: 13px; white-space: normal; overflow-wrap: anywhere;
}
[data-list-view-choice] > span:first-child { visibility: hidden; }
[data-list-view-choice][aria-current="true"] > span:first-child { visibility: visible; color: var(--workspace-accent); }
[data-list-view-panel] button:is(:hover, :focus-visible) { background: var(--workspace-hover); }
[data-list-view-choice] + [data-list-view-commands] { border-block-start: 1px solid var(--workspace-line); margin-block-start: 4px; padding-block-start: 4px; }
[data-list-view-remove] { color: var(--color-red-700, #b91c1c); }
.dark [data-list-view-remove] { color: var(--color-red-300, #fca5a5); }
[data-list-view-status] { margin-block-end: 8px; font-size: 12px; }
[data-list-view-status]:empty { margin: 0; }
[data-list-view-dialog] {
  inset: 0; margin: auto; padding: 0; inline-size: min(25rem, calc(100vw - 32px)); max-block-size: calc(100dvh - 32px);
  color: inherit; background: var(--workspace-surface); border: 1px solid var(--workspace-line); border-radius: 10px;
}
[data-list-view-dialog]::backdrop { background: rgb(0 0 0 / .44); }
[data-list-view-dialog] form { display: grid; gap: 8px; padding: 16px; font-size: 13px; }
[data-list-view-dialog] h2 { font-size: 16px; font-weight: 650; }
[data-list-view-dialog] label { font-weight: 600; margin-block-start: 4px; }
[data-list-view-dialog] input { min-block-size: 38px; inline-size: 100%; border: 1px solid var(--workspace-line); border-radius: 6px; background: var(--workspace-bg); padding: 0 9px; }
[data-list-view-dialog] :is(button, input):focus-visible, [data-list-views] :is(button, summary):focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: -2px; }
[data-list-view-dialog-actions] { display: flex; justify-content: end; flex-wrap: wrap; gap: 8px; margin-block-start: 4px; }
[data-list-view-save] { color: var(--workspace-accent); }
#list-view-error:not(:empty) { color: var(--color-red-700, #b91c1c); }
.dark #list-view-error:not(:empty) { color: var(--color-red-300, #fca5a5); }
#list-view-error:empty { margin-block-start: -8px; }
[data-pr-advanced-fields] { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; align-items: end; inline-size: min(100%, 32rem); max-block-size: clamp(10rem, 100dvh - 11rem, 40rem); padding: 12px; scroll-padding-block-end: 60px; }
[data-pr-filter-lookup], [data-pr-filter-choices], [data-pr-advanced-fields] [data-pr-filter-feedback], [data-pr-filter-actions] { grid-column: 1 / -1; }
[data-pr-filter-lookup] { display: flex; align-items: end; flex-wrap: wrap; gap: 6px; }
[data-pr-filter-lookup] label { flex: 1 0 min(170px, 100%); }
[data-pr-filter-feedback] { opacity: .8; font-size: 12px; }
[data-pr-filter-choices] { display: grid; gap: 4px; min-inline-size: 0; max-block-size: min(15rem, 32dvh); overflow: auto; }
[data-pr-filter-choices] legend { font-size: 12px; font-weight: 650; }
[data-pr-filter-choices] label { display: flex; align-items: center; gap: 8px; padding: 4px 0; overflow-wrap: anywhere; }
[data-pr-filter-choices] button { display: grid; justify-content: start; gap: 2px; padding-block: 6px; text-align: start; white-space: normal; overflow-wrap: anywhere; }
[data-pr-filter-choices] button span { font-weight: 400; opacity: .78; }
[data-pr-filter-choices] input[type="checkbox"] { flex: none; min-height: auto; }
[data-pr-filter-color] { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-inline-end: 4px; }
[data-pr-filter-actions] { position: sticky; inset-block-end: -12px; display: flex; flex-wrap: wrap; justify-content: end; gap: 8px; padding-block: 8px 12px; border-block-start: 1px solid var(--workspace-line); background: var(--workspace-surface); }
[data-pr-filter-submit] { color: var(--workspace-accent); }
@media (pointer: coarse), (max-width: 759px) {
  [data-pr-filters] label:has(> select)::after { inset-block-end: 20px; }
  [data-pr-filters] select { min-height: 44px; font-size: 16px; }
  [data-pr-filters] input:not([type="checkbox"]) { font-size: 16px; }
  [data-pr-filter-lookup] { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  [data-pr-filter-lookup] label { grid-column: 1 / -1; }
  [data-pr-filter-choices] label { min-block-size: 44px; }
  [data-list-view-panel] button:not([hidden]), [data-list-view-dialog] :is(input, button),
  [data-list-views] [data-list-view-trigger] { min-block-size: 44px; }
  [data-list-view-dialog] input { font-size: 16px; }
  [data-pr-search-submit] { min-inline-size: 44px; }
  [data-pr-search-box] input, [data-pr-search-submit], [data-pr-filter-toolbar] [data-pr-button] { min-block-size: 44px; }
}
[data-pr-button] { display: inline-flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 650; white-space: nowrap; }
[data-pr-button]:hover { background: var(--workspace-hover); }
[data-pr-group-heading] { display: flex; align-items: center; gap: 8px; margin: 9px 0 4px; font-size: 12px; font-weight: 650; }
[data-pr-group-heading]::after { content: ''; flex: 1; border-block-start: 1px solid var(--workspace-line); }
[data-pr-group-heading] > span { color: var(--workspace-muted-text, currentColor); font-variant-numeric: tabular-nums; }
[data-pr-list] { margin: 0; padding: 0; list-style: none; border-block-start: 1px solid var(--workspace-line); }
[data-pr-list][aria-labelledby] { border-block-start: 0; }
[data-pr-row] { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 10px; min-height: 56px; padding: 8px; border-block-end: 1px solid var(--workspace-line); }
[data-pr-row]:hover, [data-pr-row][aria-current] { background: var(--workspace-hover); }
[data-pr-row][aria-current] { box-shadow: inset 2px 0 var(--workspace-accent); }
[data-pr-row-copy] { display: grid; min-width: 0; gap: 2px; }
[data-pr-row-title] { font-size: 13px; font-weight: 650; overflow-wrap: anywhere; }
[data-pr-row-meta], [data-pr-row-status], [data-pr-detail-meta], [data-pr-detail-repo] { font-size: 12px; opacity: .82; }
[data-pr-row-meta] { display: flex; align-items: center; gap: 5px; min-inline-size: 0; }
[data-pr-row-author], [data-pr-row-repository], [data-pr-row-label] > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
[data-pr-row-author] { flex: none; max-inline-size: 38%; }
[data-pr-row-repository] { min-inline-size: 0; }
[data-pr-row-label], [data-pr-row-more-labels] {
  padding: 0 4px; border-radius: 3px; background: var(--workspace-hover); font-size: 11px;
}
[data-pr-row-label] {
  display: inline-flex; min-inline-size: 0; max-inline-size: 42%;
  border-inline-start: 2px solid var(--pr-label-color, var(--workspace-line));
}
[data-pr-row-more-labels] { flex: none; font-variant-numeric: tabular-nums; }
[data-pr-row-signals] { display: flex; flex-wrap: wrap; gap: 2px 8px; font-size: 11px; }
[data-pr-row-signal] { min-inline-size: 0; overflow-wrap: anywhere; }
[data-pr-checks="Passing"] { color: var(--workspace-added-text); }
[data-pr-checks="Failing"], [data-pr-conflicts] { color: var(--workspace-removed-text); }
[data-pr-row-diff] { display: inline-flex; gap: 5px; font-variant-numeric: tabular-nums; }
[data-pr-row-status] { display: flex; flex-direction: column; align-items: end; gap: 2px; text-align: right; }
@container pr-list (max-width: 17rem) {
  [data-pr-filter-toolbar] { flex-wrap: wrap; }
  [data-pr-row] { grid-template-columns: auto minmax(0, 1fr); gap: 4px 8px; }
  [data-pr-row] > [data-pr-state] { align-self: start; margin-block-start: 2px; }
  [data-pr-row-status] {
    grid-column: 2; flex-direction: row; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; text-align: start;
  }
}
[data-pr-number], [data-pr-workspace] time, [data-pr-workspace] code { font-variant-numeric: tabular-nums; }
[data-pr-number] { color: var(--workspace-accent); }
[data-pr-state="Open"] { color: var(--workspace-added-text); }
[data-pr-state="Merged"] { color: var(--workspace-accent); }
[data-pr-state="Closed"] { color: var(--workspace-removed-text); }
[data-pr-detail-heading], [data-pr-detail-content] { padding: 12px clamp(12px, 2vw, 26px); }
[data-pr-detail-repo] { display: block; margin-block: 4px; }
[data-pr-detail-heading] h2 { font-size: clamp(18px, 1.75vw, 23px); line-height: 1.35; font-weight: 700; letter-spacing: -.015em; }
[data-pr-detail-meta], [data-pr-branches], [data-pr-detail-actions] { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; margin-block: 7px; }
[data-pr-branches], [data-pr-detail-actions] { font-size: 12px; }
[data-pr-branches] code { min-width: 0; overflow-wrap: anywhere; }
[data-pr-branch-behind] { color: var(--workspace-accent); }
[data-pr-detail-actions] a:not([data-pr-button]), [data-pr-pagination] a { color: var(--workspace-accent); text-decoration: underline; }
[data-pr-lifecycle] { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-inline-start: auto; scroll-margin-block: 10px; }
[data-pr-lifecycle-trigger] { gap: 6px; anchor-name: --pr-lifecycle; }
[data-pr-lifecycle-panel] { --pr-action-width: min(15rem, calc(100vw - 32px)); inset: auto; inset-block-start: min(250px, 32dvh); inset-inline-end: 16px; margin: 0; padding: 4px; width: var(--pr-action-width); max-block-size: min(12rem, calc(100dvh - 24px)); overflow: auto; color: inherit; background: var(--workspace-surface); border: 1px solid var(--workspace-line); border-radius: 6px; box-shadow: 0 8px 20px rgb(0 0 0 / .15); }
[data-pr-lifecycle-panel]:popover-open { display: grid; }
@supports (top: anchor(bottom)) {
  [data-pr-lifecycle-panel] { position-anchor: --pr-lifecycle; inset-block-start: clamp(12px, calc(anchor(bottom) + 4px), calc(100dvh - 13rem)); inset-inline-end: clamp(12px, anchor(end), calc(100vw - var(--pr-action-width) - 12px)); }
  [data-pr-close-trigger] { anchor-name: --pr-lifecycle-close; }
  [data-pr-close-confirmation] { position-anchor: --pr-lifecycle-close; }
  [data-pr-revert-trigger] { anchor-name: --pr-lifecycle-revert; }
  [data-pr-revert-confirmation] { position-anchor: --pr-lifecycle-revert; inset-block-start: clamp(12px, calc(anchor(bottom) + 4px), calc(100dvh - 16rem)); }
}
[data-pr-lifecycle-action] { min-height: 36px; width: 100%; padding: 8px; text-align: start; border-radius: 4px; cursor: pointer; }
[data-pr-lifecycle-action]:hover { background: var(--workspace-hover); }
[data-pr-close-trigger], [data-pr-close-confirm], [data-pr-delete-branch-trigger], [data-pr-delete-branch-confirm] { color: var(--workspace-removed-text); }
[data-pr-close-confirmation] { padding: 10px; gap: 8px; }
[data-pr-revert-confirmation] { --pr-action-width: min(17rem, calc(100vw - 32px)); max-block-size: min(15rem, calc(100dvh - 24px)); padding: 10px; gap: 8px; font-size: 13px; overflow-wrap: anywhere; }
[data-pr-revert-confirm] { color: var(--workspace-accent); }
[data-pr-delete-branch-dialog] { inset: 0; margin: auto; padding: 0; width: min(25rem, calc(100vw - 32px)); max-block-size: calc(100dvh - 32px); color: inherit; background: var(--workspace-surface); border: 1px solid var(--workspace-line); border-radius: 10px; box-shadow: 0 12px 32px rgb(0 0 0 / .18); }
[data-pr-delete-branch-dialog]::backdrop { background: rgb(0 0 0 / .44); }
[data-pr-delete-branch-dialog] form { display: grid; gap: 12px; padding: 16px; font-size: 13px; overflow-wrap: anywhere; }
[data-pr-delete-branch-dialog] h3 { font-size: max(1rem, 15px); font-weight: 650; }
[data-pr-delete-branch-dialog] [data-pr-delete-branch-confirm] { border-color: currentColor; }
:is([data-pr-merge-confirmation], [data-pr-branch-update-panel]) { --pr-action-width: min(17rem, calc(100vw - 32px)); max-block-size: min(18rem, calc(100dvh - 24px)); padding: 10px; gap: 8px; }
[data-pr-branch-update-panel] { max-block-size: min(21rem, calc(100dvh - 24px)); }
[data-pr-merge-trigger] { anchor-name: --pr-merge; }
[data-pr-branch-update-trigger] { anchor-name: --pr-branch-update; }
[data-pr-workflow-approval-trigger] { anchor-name: --pr-workflow-approval; }
[data-pr-workflow-approval-panel] { --pr-action-width: min(21rem, calc(100vw - 32px)); max-block-size: min(21rem, calc(100dvh - 24px)); padding: 10px; gap: 8px; overflow-wrap: anywhere; }
[data-pr-workflow-reviewed] { list-style: disc; padding-inline-start: 18px; max-block-size: min(8rem, 20dvh); overflow: auto; }
[data-pr-workflow-reviewed] span { opacity: .75; }
[data-pr-workflow-approval-confirm] { color: var(--workspace-accent); }
[data-pr-detail-actions] [data-pr-merge-trigger] { color: var(--workspace-accent); border-color: currentColor; font-weight: 650; }
@supports (top: anchor(bottom)) {
  :is([data-pr-merge-confirmation], [data-pr-branch-update-panel]) { inset-block-start: clamp(12px, calc(anchor(bottom) + 4px), calc(100dvh - 19rem)); }
  [data-pr-merge-confirmation] { position-anchor: --pr-merge; }
  [data-pr-branch-update-panel] { position-anchor: --pr-branch-update; inset-block-start: clamp(12px, calc(anchor(bottom) + 4px), calc(100dvh - 22rem)); }
  [data-pr-workflow-approval-panel] { position-anchor: --pr-workflow-approval; inset-block-start: clamp(12px, calc(anchor(bottom) + 4px), calc(100dvh - 22rem)); }
}
[data-pr-merge-target], [data-pr-merge-status] { font-size: 12px; }
[data-pr-merge-target] { display: flex; flex-wrap: wrap; gap: 4px 10px; overflow-wrap: anywhere; }
[data-pr-branch-update-target] { display: grid; gap: 4px; }
[data-pr-branch-update-target] > div { display: grid; grid-template-columns: 4em minmax(0, 1fr); column-gap: 4px; }
[data-pr-branch-update-target] dd { margin: 0; min-width: 0; }
:is([data-pr-merge-confirmation], [data-pr-branch-update-panel]) fieldset { padding: 4px 0 0; min-width: 0; }
:is([data-pr-merge-confirmation], [data-pr-branch-update-panel]) legend { font-size: 12px; }
:is([data-pr-merge-confirmation], [data-pr-branch-update-panel]) label { display: flex; align-items: center; gap: 8px; min-height: 32px; padding-inline: 4px; cursor: pointer; }
:is([data-pr-merge-confirmation], [data-pr-branch-update-panel]) label:hover { background: var(--workspace-hover); }
[data-pr-merge-confirm] { color: var(--workspace-accent); }
[data-pr-lifecycle-action]:focus-visible, [data-pr-close-confirm]:focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: -2px; }
[data-pr-lifecycle-message] { margin-block: 8px; font-size: 13px; }
@media (max-width: 759px) {
  [data-pr-lifecycle-action] { min-height: 44px; }
  [data-pr-delete-branch-dialog] { inset: auto 0 0; margin: 0; width: 100%; max-width: 100%; border-radius: 10px 10px 0 0; }
  [data-pr-delete-branch-dialog] form { padding-block-end: max(16px, env(safe-area-inset-bottom)); }
  [data-pr-delete-branch-dialog] [data-pr-review-actions] { display: grid; grid-template-columns: minmax(0, 1fr); }
  [data-pr-delete-branch-dialog] [data-pr-button] { justify-content: center; }
  [data-pr-delete-branch-confirm] { grid-row: 1; }
  :is([data-pr-merge-confirmation], [data-pr-branch-update-panel]) label { min-height: 44px; }
}
[data-pr-detail-tab-bar] { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; column-gap: 16px; padding-inline: clamp(12px, 2vw, 26px); border-block: 1px solid var(--workspace-line); }
[data-pr-tabs] { display: flex; flex-wrap: wrap; gap: 0 16px; }
[data-pr-tabs] a { display: inline-flex; align-items: center; min-height: 42px; color: inherit; font-size: 13px; }
[data-pr-tabs] a[aria-current] { box-shadow: inset 0 -2px var(--workspace-accent); font-weight: 650; }
[data-pr-check-rollup], [data-pr-change-totals] { display: inline-flex; flex-wrap: wrap; align-items: center; font-size: 12px; font-weight: 650; }
[data-pr-check-rollup] { min-height: 42px; }
[data-pr-change-totals] { column-gap: 8px; margin-inline-start: auto; }
#pr-detail-checks { scroll-margin-block-start: 12px; }
[data-pr-detail-content] { font-size: 13px; }
[data-pr-detail-content] h3 { font-size: 13px; font-weight: 650; margin-block: 8px; }
[data-pr-detail-content] h3:not(:first-child) { margin-block-start: 20px; }
[data-pr-reviewers] { margin-block-end: 14px; display: grid; gap: 6px; min-inline-size: 0; }
:is([data-pr-label-search], [data-pr-reviewer-search]) { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
:is([data-pr-label-search], [data-pr-reviewer-search]) label { flex: 1 1 10rem; min-inline-size: 0; }
[data-pr-reviewer-list] { display: flex; flex-wrap: wrap; gap: 6px 12px; }
[data-pr-reviewer-list] li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px; min-inline-size: 0; overflow-wrap: anywhere; }
[data-pr-review-decision] strong { margin-inline-start: 4px; }
[data-pr-review-outcome] { border: 1px solid var(--workspace-line); border-radius: 6px; padding-inline: 4px; font-size: 11px; }
:is([data-pr-reviewer-list], [data-pr-reviewer-option]) small { margin-inline-start: 3px; opacity: .75; }
[data-pr-labels] { display: flex; flex-wrap: wrap; gap: 6px; }
[data-pr-labels] li { display: inline-flex; align-items: center; gap: 6px; min-width: 0; padding: 2px 8px; border: 1px solid var(--workspace-line); border-radius: 12px; font-size: 12px; overflow-wrap: anywhere; }
[data-pr-labels] span { inline-size: 8px; block-size: 8px; flex: none; border-radius: 50%; }
[data-pr-label-section] { display: grid; gap: 6px; min-inline-size: 0; }
:is([data-pr-label-heading], [data-pr-reviewer-heading]) { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; }
:is([data-pr-label-editor], [data-pr-reviewer-editor]) { display: grid; gap: 8px; padding: 10px; max-inline-size: 26rem; min-inline-size: 0; border: 1px solid var(--workspace-line); border-radius: 8px; background: var(--workspace-surface); }
:is([data-pr-label-editor], [data-pr-reviewer-editor]) h4 { font-weight: 650; }
:is([data-pr-label-search], [data-pr-reviewer-search]) input { box-sizing: border-box; inline-size: 100%; min-block-size: 36px; padding: 6px 8px; background: var(--workspace-hover); border: 1px solid var(--workspace-line); border-radius: 6px; }
:is([data-pr-label-options], [data-pr-reviewer-options]) { max-block-size: min(17rem, 42dvh); min-inline-size: 0; overflow: auto; }
:is([data-pr-label-option], [data-pr-reviewer-option]) { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px; align-items: center; padding: 6px 8px; min-block-size: 36px; overflow-wrap: anywhere; cursor: pointer; border-radius: 6px; }
:is([data-pr-label-option], [data-pr-reviewer-option]):hover, :is([data-pr-label-option], [data-pr-reviewer-option]):focus-within { background: var(--workspace-hover); }
:is([data-pr-label-option], [data-pr-reviewer-option])[hidden] { display: none; }
:is([data-pr-label-description], [data-pr-reviewer-description]) { display: block; margin-block-start: 2px; opacity: .75; }
[data-pr-label-archive] { margin-inline-start: 4px; opacity: .75; }
:is([data-pr-label-save], [data-pr-reviewer-save]) { color: var(--workspace-accent); }
@media (max-width: 759px) {
  :is([data-pr-label-option], [data-pr-reviewer-option]), :is([data-pr-label-search], [data-pr-reviewer-search]) input { min-block-size: 44px; }
  :is([data-pr-label-search], [data-pr-reviewer-search]) input { font-size: 16px; }
}
[data-pr-result-list], [data-pr-activity], [data-pr-files] { list-style: none; padding: 0; margin: 0; }
[data-pr-result-list] li { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: 4px 10px; padding-block: 8px; border-block-end: 1px solid var(--workspace-line); }
[data-pr-result-list] [data-check-status] { font-size: 12px; font-weight: 650; }
[data-pr-result-list] p, [data-pr-file-patch] > p { opacity: .8; }
[data-pr-completed] > summary, [data-pr-list-problems] > summary, [data-pr-other-conversations] > summary { cursor: pointer; padding-block: 10px; font-size: 12px; }
[data-pr-activity] > li, [data-pr-files] > li { margin-block-end: 8px; padding: 10px; border: 1px solid var(--workspace-line); border-radius: 6px; }
[data-pr-activity] time { opacity: .7; font-size: 12px; }
[data-pr-files] > li { position: relative; }
[data-pr-file-patch] > summary { cursor: pointer; min-height: 28px; }
[data-pr-files] > li:has([data-pr-viewed-form]) [data-pr-file-patch] > summary { padding-inline-end: 80px; min-height: 42px; }
[data-pr-viewed-form] { position: absolute; inset-block-start: 8px; inset-inline-end: 8px; }
[data-pr-viewed-form] button[aria-pressed="true"] { color: var(--workspace-added-text); background: var(--workspace-hover); border-color: currentColor; }
[data-pr-viewed-summary], [data-pr-viewed-notice], [data-pr-file-revised] { margin-block-end: 9px; font-size: 12px; }
[data-pr-viewed-summary] span { opacity: .8; }
[data-pr-file-revised] { margin: 4px 0 0; }
[data-pr-file-patch] > summary > span { margin-inline-start: 8px; font-size: 12px; }
[data-pr-guide-running] { display: flex; align-items: center; gap: 8px; }
[data-pr-guide-running] span { flex: none; }
[data-pr-guide-write] { margin-block: 10px; }
[data-pr-guide-byline] { font-size: 12px; opacity: .8; }
:is([data-pr-guide-write], [data-pr-guide-files]) > summary { cursor: pointer; padding-block: 8px; font-size: 13px; }
[data-pr-guide-write] form { display: grid; justify-items: start; gap: 10px; max-inline-size: 34rem; padding: 12px; border: 1px solid var(--workspace-line); border-radius: 8px; }
[data-pr-guide-write] label { display: grid; gap: 4px; inline-size: 100%; font-size: 12px; font-weight: 650; }
[data-pr-guide-write] :is(select, textarea) { box-sizing: border-box; inline-size: 100%; min-block-size: 36px; padding: 6px 8px; background: var(--workspace-surface); color: inherit; border: 1px solid var(--workspace-line); border-radius: 6px; font-weight: 400; }
[data-pr-guide-write] p { font-size: 12px; opacity: .8; }
[data-pr-guide-outline] ol { display: grid; gap: 2px; margin: 12px 0; padding-inline-start: 1.6em; list-style: decimal; }
[data-pr-guide-outline] a { color: var(--workspace-accent); text-decoration: underline; }
[data-pr-guide-kind] { margin-inline-start: 8px; padding: 1px 7px; border: 1px solid var(--workspace-line); border-radius: 10px; font-size: 11px; font-weight: 650; }
[data-pr-guide-stop] { display: grid; gap: 10px; min-inline-size: 0; padding-block: 16px; border-block-start: 1px solid var(--workspace-line); scroll-margin-block-start: 8px; }
[data-pr-guide-stop] h4 { font-size: 13px; font-weight: 650; }
[data-pr-guide-attention] { padding: 8px 12px; border: 1px solid var(--workspace-line); border-radius: 6px; background: var(--workspace-hover); }
[data-pr-guide-excerpt] { min-inline-size: 0; margin: 0; border: 1px solid var(--workspace-line); border-radius: 6px; overflow: hidden; }
[data-pr-guide-excerpt] figcaption { display: grid; gap: 2px; padding: 6px 10px; background: var(--workspace-navigation); font-size: 12px; overflow-wrap: anywhere; }
[data-pr-guide-number] { padding-inline: 6px; text-align: end; opacity: .7; user-select: none; }
[data-pr-guide-marker] { display: inline-block; flex: none; margin-inline-start: 8px; padding: 0 6px; border: 1px solid currentColor; border-radius: 9px; font: 650 11px/1.5 var(--font-sans, sans-serif); }
[data-pr-guide-notes] { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
[data-pr-guide-notes] > li { display: flex; align-items: start; gap: 8px; min-inline-size: 0; }
[data-pr-guide-notes] [data-pr-guide-marker] { margin: 0; }
[data-pr-guide-questions] { margin: 0; padding-inline-start: 1.2em; list-style: disc; }
[data-pr-guide-files] ul { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; font-size: 12px; overflow-wrap: anywhere; }
[data-pr-guide-files] li span { display: block; opacity: .8; }
@media (max-width: 759px) { [data-pr-guide-write] :is(select, textarea) { min-block-size: 44px; font-size: 16px; } }
[data-pr-patch] { max-width: 100%; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--workspace-bg); padding: 8px; font-size: 12px; }
[data-pr-patch]:not(pre) { padding: 0; white-space: normal; font: 12px/1.55 var(--font-mono, monospace); }
[data-pr-patch-meta] { display: block; white-space: pre-wrap; padding: 3px 8px; background: var(--workspace-navigation); }
[data-pr-line-row] { display: grid; grid-template-columns: min(18%, 6ch) min(18%, 6ch) minmax(0, 1fr); }
[data-pr-whitespace-notice] { display: none; margin-block: 6px; font-size: 12px; }
[data-pr-files][data-ignore-whitespace="true"] [data-pr-line-row][data-pr-whitespace-only]:not([data-selected]):not(:has(:target)) { display: none; }
[data-pr-files][data-ignore-whitespace="true"] [data-pr-file-patch]:has([data-pr-whitespace-only]:not([data-selected])) > [data-pr-whitespace-notice] { display: block; }
[data-pr-diff-toggle][aria-pressed="true"] { background: var(--workspace-hover); }
[data-pr-diff-options] { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
[data-pr-layout-field] { position: relative; display: inline-flex; align-items: center; }
[data-pr-layout-field] span { position: absolute; inset-inline-end: 7px; pointer-events: none; }
[data-pr-layout-control] {
  appearance: none; min-height: 32px; padding-inline: 8px 24px; background: var(--workspace-surface); color: inherit;
  border: 1px solid var(--workspace-line); border-radius: 6px; font-size: 12px;
}
.dark [data-pr-layout-control] { color-scheme: dark; }
@media (max-width: 759px) { [data-pr-layout-control] { min-height: 44px; } }
[data-pr-file-diff-scroll] { max-width: 100%; overflow: auto; }
[data-pr-context-copy], [data-pr-split-headings] { display: none; }
[data-pr-files][data-diff-wrap="false"] [data-pr-patch]:not(pre) { min-width: max-content; overflow: visible; }
[data-pr-files][data-diff-wrap="false"] :is([data-pr-line-text], [data-pr-context-copy], pre[data-pr-patch]) { white-space: pre; }
[data-pr-files][data-diff-layout="split"] [data-pr-file-diff-grid] {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); min-width: 0;
  background: var(--workspace-bg);
}
[data-pr-files][data-diff-layout="split"][data-diff-wrap="false"] [data-pr-file-diff-grid] {
  grid-template-columns: repeat(2, minmax(max-content, 1fr)); width: max-content; min-width: 100%;
}
[data-pr-files][data-diff-layout="split"] [data-pr-split-headings] {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); grid-template-columns: subgrid;
  grid-column: 1 / -1; grid-row: 1; background: var(--workspace-navigation);
}
[data-pr-split-headings] span { padding: 4px 8px; font-size: 11px; }
[data-pr-files][data-diff-layout="split"] div[data-pr-patch] { display: contents; }
[data-pr-files][data-diff-layout="split"] [data-pr-file-diff-grid] :is([data-pr-patch-meta], [data-pr-line-row], [data-pr-conversation], pre[data-pr-patch]) {
  grid-column: 1 / -1; grid-row: var(--pr-split-row);
}
[data-pr-files][data-diff-layout="split"] [data-pr-file-diff-grid] [data-pr-line-row][data-kind="deletion"] { grid-column: 1 / 2; }
[data-pr-files][data-diff-layout="split"] [data-pr-file-diff-grid] [data-pr-line-row][data-kind="addition"] { grid-column: 2 / 3; }
[data-pr-files][data-diff-layout="split"] [data-pr-line-row]:is([data-kind="deletion"], [data-kind="addition"]) {
  grid-template-columns: min(12%, 4ch) minmax(0, 1fr);
}
[data-pr-files][data-diff-layout="split"] [data-pr-empty-line] { display: none; }
[data-pr-files][data-diff-layout="split"] [data-pr-line-row][data-kind="context"] {
  grid-template-columns: min(6%, 4ch) minmax(0, 1fr) min(6%, 4ch) minmax(0, 1fr);
}
[data-pr-files][data-diff-layout="split"] [data-pr-line-row][data-kind="context"] [data-pr-line-text] { grid-column: 2; grid-row: 1; }
[data-pr-files][data-diff-layout="split"] [data-pr-line-row][data-kind="context"] [data-pr-line="R"] { grid-column: 3; grid-row: 1; border-inline-start: 1px solid var(--workspace-line); }
[data-pr-files][data-diff-layout="split"] [data-pr-context-copy] { display: block; grid-column: 4; grid-row: 1; }
[data-pr-files][data-diff-layout="split"] [data-pr-line-row][data-kind="addition"] { border-inline-start: 1px solid var(--workspace-line); }
[data-pr-line-row] > code { padding-inline: 6px; white-space: pre-wrap; }
[data-pr-line-row][data-kind="addition"] { background: color-mix(in srgb, var(--diff-added-text) 10%, var(--workspace-bg)); }
[data-pr-line-row][data-kind="deletion"] { background: color-mix(in srgb, var(--diff-removed-text) 10%, var(--workspace-bg)); }
[data-pr-line-row][data-selected] { background: color-mix(in srgb, var(--workspace-accent) 18%, var(--workspace-bg)); }
[data-pr-line] { padding-inline: 4px; color: inherit; text-align: end; text-decoration: none; user-select: none; scroll-margin-block-start: 110px; }
[data-pr-line]:hover, [data-pr-line][aria-current] { text-decoration: underline; text-decoration-color: var(--workspace-accent); }
[data-pr-line]:focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: -2px; }
[data-pr-line-tools] { position: sticky; inset-block-start: 0; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 6px; background: var(--workspace-surface); border-block-end: 1px solid var(--workspace-line); }
[data-pr-line-tools][hidden] { display: none; }
[data-pr-review-controls] { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-block-end: 10px; scroll-margin-block-start: 8px; }
[data-pr-review-controls] [data-pr-review-open] { margin-inline-start: auto; }
[data-pr-review-open] { gap: 6px; margin-inline-start: auto; }
[data-pr-review-open] > span { font: 11px var(--font-mono, monospace); padding: 2px 4px; border-radius: 4px; background: var(--workspace-hover); }
[data-pr-review-composer] { display: grid; gap: 6px; margin: 4px 6px; padding: 10px; color: inherit; background: var(--workspace-surface); border: 1px solid var(--workspace-line); border-inline-start: 2px solid var(--workspace-accent); border-radius: 6px; font: 13px/1.4 var(--font-sans, system-ui); }
[data-pr-review-composer][hidden] { display: none; }
[data-pr-review-preview] { margin: 4px 6px; padding: 7px 10px; border-inline-start: 2px solid var(--workspace-accent); color: inherit; background: var(--workspace-surface); font: 12px/1.5 var(--font-sans, system-ui); }
[data-pr-review-preview] p { max-block-size: min(150px, 26dvh); overflow: auto; white-space: pre-wrap; }
[data-pr-review-composer] label > span, [data-pr-review-dialog] label > span { opacity: .8; font-size: 12px; }
:is([data-pr-review-composer], [data-pr-review-dialog]) textarea { width: 100%; min-width: 0; padding: 8px; resize: vertical; color: inherit; background: var(--workspace-bg); border: 1px solid var(--workspace-line); border-radius: 6px; }
:is([data-pr-review-composer], [data-pr-review-dialog]) :is(textarea, button):focus-visible,
:is([data-pr-review-add], [data-pr-review-open]):focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: 2px; }
[data-pr-review-actions] { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
[data-pr-review-primary]:not(:disabled) { background: var(--workspace-accent); color: var(--workspace-bg); border-color: var(--workspace-accent); }
[data-pr-review-primary]:disabled { opacity: .6; cursor: default; }
[data-pr-review-dialog] { box-sizing: border-box; margin: auto; padding: 0; width: min(560px, calc(100% - 32px)); max-height: min(90dvh, 760px); color: inherit; background: var(--workspace-surface); border: 1px solid var(--workspace-line); border-radius: 10px; overflow: hidden; }
[data-pr-review-dialog]::backdrop { background: rgb(0 0 0 / .5); }
[data-pr-review-dialog] > form { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; max-height: inherit; font-size: 13px; }
[data-pr-review-dialog-heading] { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 16px; border-block-end: 1px solid var(--workspace-line); }
[data-pr-review-dialog-heading] h3 { margin: 0; font-size: 16px; }
[data-pr-review-scroll] { display: grid; align-content: start; gap: 12px; overflow: auto; overscroll-behavior: contain; padding: 12px 16px; }
[data-pr-review-verdicts] { display: flex; flex-wrap: wrap; gap: 4px 14px; }
[data-pr-review-verdicts] legend { margin-block-end: 4px; font-weight: 650; }
[data-pr-review-verdicts] label { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; }
[data-pr-review-verdicts] input { accent-color: var(--workspace-accent); }
[data-pr-review-drafts] { padding: 0; margin: 0; list-style: none; }
[data-pr-review-drafts] li { padding-block: 8px; border-block-end: 1px solid var(--workspace-line); overflow-wrap: anywhere; }
[data-pr-review-drafts] li code { font-size: 12px; }
[data-pr-review-drafts] li p:first-child span { opacity: .8; font-size: 12px; }
[data-pr-review-comment-copy] { white-space: pre-wrap; margin-block: 4px; }
[data-pr-review-dialog] footer { padding: 9px 16px max(9px, env(safe-area-inset-bottom)); border-block-start: 1px solid var(--workspace-line); }
@media (max-width: 759px) {
  [data-pr-review-dialog] { margin: auto auto 0; width: 100%; max-width: 100%; border-radius: 10px 10px 0 0; }
  [data-pr-review-verdicts] label, [data-pr-review-close] { min-height: 44px; }
  :is([data-pr-review-composer], [data-pr-review-dialog]) textarea { font-size: 16px; }
}
[data-pr-conversation] { position: relative; margin-block: 4px 8px; border-inline-start: 2px solid var(--workspace-line); overflow-wrap: anywhere; }
[data-pr-conversation] > summary { cursor: pointer; padding: 9px 10px; font-weight: 650; }
[data-pr-conversation] > summary > span:not(:first-child), [data-pr-conversation] > summary > code { margin-inline-start: 8px; font-size: 12px; font-weight: 400; }
[data-pr-conversation-body] { padding: 0 10px 8px; }
[data-pr-conversation-comment] { padding-block: 6px; }
[data-pr-conversation-comment] + [data-pr-conversation-comment] { border-block-start: 1px solid var(--workspace-line); }
[data-pr-conversation-comment] header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; margin-block: 0 5px; }
[data-pr-conversation-comment] time, [data-pr-conversation-comment] a, [data-pr-conversation-message] { font-size: 12px; }
[data-pr-conversation-comment] a { color: var(--workspace-accent); }
[data-pr-conversation-comment]:focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: 2px; }
[data-pr-comment-pages] { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; margin-block: 6px; }
[data-pr-comments-status] { font-size: 12px; }
[data-pr-comment-pages] [aria-disabled="true"] { cursor: wait; }
[data-pr-conversation-form] { margin-block-end: 5px; }
[data-pr-conversation-message]:not(:empty) { margin-block-end: 5px; }
[data-pr-reply] { margin-block-start: 5px; }
[data-pr-reply] > summary { width: fit-content; min-height: 36px; padding: 8px 0; cursor: pointer; font-size: 12px; font-weight: 650; }
[data-pr-reply-form] { display: grid; gap: 6px; }
[data-pr-reply-form] label, [data-pr-reply-message] { font-size: 12px; }
[data-pr-reply-form] textarea { width: 100%; min-width: 0; padding: 8px; resize: vertical; color: inherit; background: var(--workspace-bg); border: 1px solid var(--workspace-line); border-radius: 6px; }
[data-pr-reply-form] textarea:focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: 2px; }
[data-pr-reply-actions] { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
[data-pr-reply-message]:not(:empty) { margin-block-start: 5px; }
@media (min-width: 760px) {
  [data-pr-conversation][open]:has([data-pr-conversation-form]:not([hidden])) > summary { padding-inline-end: 96px; min-height: 44px; }
  [data-pr-conversation-form] { position: absolute; inset-block-start: 4px; inset-inline-end: 8px; }
}
[data-pr-pagination] { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding-block: 12px; font-size: 12px; }
[data-pr-pagination] a[data-pr-button] { color: inherit; text-decoration: none; }
[data-pr-pagination] a[aria-disabled="true"] { cursor: wait; opacity: .72; }
[data-pr-page-status]:empty { display: none; }
[data-pr-empty] { color: inherit; opacity: .82; font-size: 13px; padding: clamp(32px, 12vh, 120px) 16px 16px; text-align: center; }
[data-pr-workspace] :is(input, select, summary, pre):focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: 2px; }
@media (max-width: 759px) {
  [data-pr-workspace-header] { padding-inline: 12px; }
  [data-pr-workspace-columns][data-detail="true"] [data-pr-workspace-list] { display: none; }
  [data-pr-workspace-detail] { flex: 1; border: 0; }
  [data-pr-filters] :is(input, select), [data-pr-button], [data-pr-back], [data-pr-tabs] a, [data-pr-check-rollup], [data-pr-change-totals] { min-height: 44px; }
  [data-pr-files] > li:has([data-pr-viewed-form]) [data-pr-file-patch] > summary { min-height: 48px; }
  [data-pr-conversation] > summary { min-height: 44px; }
  [data-pr-line] { min-height: 28px; display: grid; align-items: center; }
  [data-pr-reply] > summary { min-height: 44px; }
  [data-pr-other-conversations] > summary { min-height: 44px; }
  [data-pr-row] { gap: 7px; padding: 8px 4px; }
}
[data-diff]:not([hidden]) { display: flex; flex-direction: column; min-block-size: 0; container: harness-changes / inline-size; }
[data-diff-header] { padding: 5px 8px 5px 12px; border-block-end: 1px solid var(--workspace-line); }
[data-diff-content] { display: flex; flex: 1; flex-direction: column; min-block-size: 0; min-inline-size: 0; }
[data-diff-body] { flex: 1; min-block-size: 0; min-inline-size: 0; overflow: auto; }
[data-diff-tree] { flex: 0 1 auto; max-block-size: min(30vh, 13rem); overflow: auto; border-block-end: 1px solid var(--workspace-line); }
[data-diff-tree-header] {
  position: sticky; inset-block-start: 0; z-index: 1; display: flex; align-items: center; gap: 5px;
  min-block-size: 32px; padding-inline: 10px 4px; border-block-end: 1px solid var(--workspace-line);
  background: var(--workspace-surface); font-size: 12px; font-weight: 600;
}
[data-diff-tree-count] { margin-inline-start: auto; font-variant-numeric: tabular-nums; opacity: .75; }
[data-diff-tree-header] button { min-inline-size: 32px; min-block-size: 32px; }
[data-diff-tree] ul { margin: 0; padding: 4px; list-style: none; }
[data-diff-tree-node] {
  display: flex; align-items: center; gap: 6px; width: 100%; min-block-size: 28px;
  padding-inline: calc(6px + min(var(--diff-tree-depth), 8) * 10px) 6px;
  border-radius: 4px; text-align: start; font-size: 12px;
}
[data-diff-tree-node]:hover, [data-diff-tree-node][aria-selected="true"], [data-diff-tree-toggle][aria-expanded="true"] { background: var(--workspace-hover); }
[data-diff-tree-node][aria-selected="true"] { box-shadow: inset 2px 0 var(--workspace-accent); }
[data-diff-tree-node]:focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: -2px; }
[data-diff-tree-name] { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
[data-diff-tree-status] { margin-inline-start: auto; opacity: .75; font-size: 10px; }
[data-diff-tree-resize] { display: none; }
@container harness-changes (min-width: 32rem) {
  [data-diff-content][data-diff-tree-open="true"] {
    display: grid; grid-template-columns: minmax(0, 1fr) 6px minmax(0, var(--diff-tree-width));
    grid-template-areas: "patch resize tree"; grid-template-rows: minmax(0, 1fr);
  }
  [data-diff-content][data-diff-tree-open="true"] [data-diff-body] { grid-area: patch; }
  [data-diff-tree] { grid-area: tree; max-block-size: none; border: 0; }
  [data-diff-tree-resize]:not([hidden]) {
    display: block; grid-area: resize; cursor: col-resize; touch-action: none;
    border-inline-start: 1px solid var(--workspace-line);
  }
  [data-diff-tree-resize]:hover, [data-diff-tree-resize]:focus-visible { background: var(--workspace-hover); }
}
@media (pointer: coarse), (max-width: 47.999rem) {
  [data-diff-tree-node], [data-diff-tree-toggle], [data-diff-tree-header] button { min-block-size: 44px; }
  [data-diff-tree-header] button { min-inline-size: 44px; }
}
[data-pull-request-checks]:not([hidden]) {
  display: grid; gap: 6px; padding: 10px 12px; font-size: 12px; overflow-wrap: anywhere;
  border-block: 1px solid var(--workspace-line);
}
[data-pull-request-check] { border-block-start: 1px solid var(--workspace-line); }
[data-pull-request-check-description], [data-pull-request-checks] header p,
[data-pull-request-checks-summary] { opacity: .78; }
[data-pull-request-check] [data-check-status] { font-weight: 600; }
[data-check-status="failed"], [data-check-status="cancelled"] { color: #a3263d; }
[data-check-status="pending"], [data-check-status="action-required"] { color: #7b5014; }
[data-check-status="passed"] { color: #286448; }
.dark [data-check-status="failed"], .dark [data-check-status="cancelled"] { color: #ff9aa8; }
.dark [data-check-status="pending"], .dark [data-check-status="action-required"] { color: #efc074; }
.dark [data-check-status="passed"] { color: #85d0a7; }
[data-pull-request-checks] button { justify-self: start; }
[data-pull-request-checks] button:focus-visible, [data-pull-request-checks] a:focus-visible,
[data-pull-request-checks-toggle]:focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: 2px; }
[data-diff-layout-controls] { display: inline-flex; border: 1px solid var(--workspace-line); border-radius: 6px; padding: 2px; }
[data-diff-layout-controls] button, [data-diff-wrap-control], [data-diff-whitespace-control], [data-diff-test-control] {
  padding-inline: 8px; min-height: 26px; font-size: 12px; border-radius: 4px;
}
[data-diff-header] button[aria-pressed="true"], [data-diff-header] button:hover,
[data-diff-whitespace-control][aria-pressed="true"], [data-diff-whitespace-control]:hover,
[data-diff-test-control][aria-pressed="true"], [data-diff-test-control]:hover { background: var(--workspace-hover); }
[data-diff-comparison]:not([hidden]) {
  display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center; padding: 6px 12px;
  border-block-end: 1px solid var(--workspace-line); font-size: 12px;
}
[data-diff-comparison] label:not([hidden]) { display: flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; }
[data-diff-comparison] select {
  min-width: 0; max-width: min(16rem, 64vw); min-height: 28px; padding-inline: 6px;
  background: var(--workspace-surface); color: inherit; border: 1px solid var(--workspace-line); border-radius: 5px;
}
.dark [data-diff-comparison] select { color-scheme: dark; }
[data-diff-overview] {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px;
  padding: 7px 12px; border-block-end: 1px solid var(--workspace-line); font-size: 12px;
}
[data-diff-status] { margin: 0; opacity: .78; }
[data-diff-overview] button, [data-diff-more] { padding: 3px 6px; font-size: 12px; border-radius: 5px; }
[data-diff-overview] button[aria-disabled="true"] { opacity: .6; }
[data-diff-overview] button:hover, [data-diff-more]:hover { background: var(--workspace-hover); }
[data-diff-files] { margin: 0; padding: 0; }
[data-diff-file] { border-block-end: 1px solid var(--workspace-line); }
[data-diff-file-toggle] {
  display: flex; align-items: center; gap: 7px; width: 100%; min-height: 34px; min-width: 0;
  padding: 4px 10px; text-align: start; font-size: 12px;
}
[data-diff-file-toggle]:hover, [data-diff-file-toggle][aria-expanded="true"] { background: var(--workspace-hover); }
[data-diff-file-kind] { font-size: 11px; opacity: .8; flex-shrink: 0; }
[data-diff-lines] { overflow-x: auto; font: 12px/1.55 var(--font-mono, monospace); }
[data-diff-cell] {
  display: flex; min-width: 0; gap: 4px; padding-inline: 5px 7px;
  border-block-end: 1px solid transparent; tab-size: 4;
}
[data-diff-line-content] { min-width: 0; }
[data-diff-cell] code { font: inherit; white-space: pre; }
[data-diff][data-diff-wrap="true"] [data-diff-cell] code { white-space: pre-wrap; overflow-wrap: anywhere; }
[data-diff-line-number], [data-diff-mark] { flex-shrink: 0; color: inherit; opacity: .78; user-select: none; }
[data-diff-line-number] { align-self: flex-start; min-width: 3ch; text-align: end; border-radius: 3px; }
[data-diff-line-number]:enabled { cursor: pointer; }
[data-diff-line-number]:enabled:hover { background: var(--workspace-hover); opacity: 1; }
[data-diff-line-number][aria-pressed="true"] { background: var(--workspace-hover); opacity: 1; font-weight: 700; }
[data-diff-cell]:has([data-diff-line-number][aria-pressed="true"]:not([hidden])) { box-shadow: inset 0 -1px currentColor; }
[data-diff-line-number]:focus-visible, [data-diff-line-actions] :is(button, textarea):focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
[data-diff-line-actions]:not([hidden]) {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 5px 8px 5px 12px; font-size: 12px;
  border-block-start: 1px solid var(--workspace-line);
}
[data-diff-line-actions] p { margin: 0; }
[data-diff-line-actions] button { flex-shrink: 0; border: 1px solid var(--workspace-line); padding: 4px 8px; border-radius: 6px; }
[data-diff-line-actions] button:enabled:hover { background: var(--workspace-hover); }
[data-diff-file-heading] { display: flex; align-items: center; min-width: 0; }
[data-diff-file-heading] [data-diff-file-toggle] { flex: 1 1 0; min-width: 0; }
[data-diff-file-editor] { flex-shrink: 0; margin-inline-end: 2px; }
[data-workspace-editor] {
  box-sizing: border-box; margin: auto; padding: 0; overflow: auto;
  width: min(360px, calc(100% - 24px)); max-height: min(28rem, calc(100dvh - 28px));
  border: 1px solid var(--workspace-line); border-radius: 12px;
  background: var(--workspace-surface); color: inherit;
  box-shadow: 0 16px 56px rgb(0 0 0 / 24%);
}
@media (min-width: 48rem) {
  [data-workspace-editor][data-editor-edge] { inset: auto; left: var(--editor-inline); margin: 0; max-height: min(28rem, calc(100dvh - var(--editor-edge) - 12px)); }
  [data-workspace-editor][data-editor-edge="below"] { top: var(--editor-edge); }
  [data-workspace-editor][data-editor-edge="above"] { bottom: var(--editor-edge); }
}
[data-workspace-editor]::backdrop, #harness-project-scripts::backdrop { background: rgb(0 0 0 / 32%); }
#harness-project-scripts {
  box-sizing: border-box; margin: auto; padding: 0; overflow: auto;
  width: min(540px, calc(100% - 24px)); max-height: calc(100dvh - 28px);
  border: 1px solid var(--workspace-line); border-radius: 12px;
  background: var(--workspace-surface); color: inherit;
  box-shadow: 0 16px 56px rgb(0 0 0 / 24%);
}
[data-workspace-editor-choice] {
  display: flex; gap: 8px; align-items: center; width: 100%; min-height: 34px;
  text-align: start; border-radius: 6px; padding-inline: 7px; font-size: 13px;
}
[data-workspace-editor-choice]:hover { background: var(--workspace-hover); }
[data-workspace-editor-choice]:focus-visible { outline: 2px solid var(--workspace-accent); outline-offset: -2px; }
[data-workspace-editor-choice]:disabled { opacity: .55; }
[data-workspace-actions] [data-workspace-editor-menu] { display: none; }
[data-diff-mark] { width: 1ch; text-align: center; }
[data-diff-cell][data-kind="addition"] { background: var(--diff-addition); }
[data-diff-cell][data-kind="addition"] [data-diff-mark] { color: var(--diff-added-text); opacity: 1; }
[data-diff-cell][data-kind="deletion"] { background: var(--diff-deletion); }
[data-diff-cell][data-kind="deletion"] [data-diff-mark] { color: var(--diff-removed-text); opacity: 1; }
[data-diff-cell][data-kind="empty"] { background: var(--workspace-hover); }
[data-diff-newline-note]:not([hidden]) { display: block; font-size: 11px; font-style: italic; }
[data-diff-hunk], [data-diff-side-headings] { background: var(--workspace-hover); padding: 3px 8px; font-size: 11px; }
[data-diff-gap] { display: flex; align-items: center; gap: 3px; padding: 2px 4px; background: var(--workspace-hover); font-size: 11px; }
[data-diff-gap] button { display: inline-flex; align-items: center; min-height: 24px; padding-inline: 5px; border-radius: 4px; }
[data-diff-gap] button[hidden] { display: none; }
[data-diff-gap] button:hover { box-shadow: inset 0 0 0 1px var(--workspace-line); }
[data-diff-gap] button:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
[data-diff-layout="split"] [data-diff-grid] { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
[data-diff-layout="split"] :is([data-diff-hunk], [data-diff-gap]) { grid-column: 1 / -1; }
[data-diff-layout="split"] :is([data-diff-row], [data-diff-side-headings]):not([hidden]) {
  display: grid; grid-column: 1 / -1; grid-template-columns: subgrid;
}
[data-diff-layout="split"] [data-diff-cell]:only-child { grid-column: 1 / -1; }
[data-diff-layout="split"] [data-diff-cell] + [data-diff-cell] { border-inline-start: 1px solid var(--workspace-line); }
[data-diff][data-diff-wrap="false"] [data-diff-grid] { min-width: 100%; width: max-content; }
[data-diff-layout="split"][data-diff-wrap="false"] [data-diff-grid] { grid-template-columns: repeat(2, minmax(30ch, 1fr)); }
[data-diff-raw], [data-diff-empty-patch], [data-diff-more] { margin: 8px 12px; font-size: 12px; }
[data-diff-raw] pre { overflow-x: auto; max-height: 18rem; }
@media (pointer: coarse) {
  [data-pull-request-checks-toggle], [data-pull-request-checks] button,
  [data-diff-header] button, [data-diff-file-toggle], [data-diff-more], [data-diff-overview] button { min-height: 44px; }
}
@media (pointer: coarse), (max-width: 47.999rem) {
  [data-diff-gap] button { min-height: 44px; }
  [data-diff-gap] button:has(span) { justify-content: center; min-width: 44px; }
  [data-diff-line-actions] button { min-height: 44px; }
  [data-diff-file-editor], [data-workspace-file-editor], [data-workspace-editor-choice] { min-height: 44px; }
  [data-diff-file-editor], [data-workspace-file-editor] { min-width: 44px; }
  [data-diff-comparison] label { position: relative; }
  [data-diff-comparison] label::after {
    content: ''; pointer-events: none; position: absolute; inset-inline-end: 11px; inset-block-start: calc(50% - 4px);
    inline-size: 6px; block-size: 6px; border-inline-end: 1px solid; border-block-end: 1px solid; transform: rotate(45deg);
  }
  [data-diff-comparison] button { min-height: 44px; }
  [data-diff-comparison] select { appearance: none; min-height: 44px; padding-inline-end: 26px; font-size: 16px; }
}
[data-files]:not([hidden]) { display: flex; flex: 1; flex-direction: column; min-block-size: 0; overflow: hidden; }
[data-browser-pane]:not([hidden]) { display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden; }
[data-browser-pane][data-floating="true"]:not([hidden]) {
  --preview-float-width: min(27rem, calc(100vw - 24px));
  --preview-float-height: min(20rem, calc(100dvh - 72px));
  position: fixed; z-index: 50;
  width: var(--preview-float-width); height: var(--preview-float-height);
  left: clamp(12px, var(--preview-float-left, 100vw), calc(100vw - var(--preview-float-width) - 12px));
  top: clamp(60px, var(--preview-float-top, 72px), calc(100dvh - var(--preview-float-height) - 12px));
  box-shadow: 0 12px 32px rgb(0 0 0 / .25);
}
[data-preview-floating-controls] { border-bottom: 1px solid var(--workspace-line); }
[data-preview-float-handle] { cursor: grab; touch-action: none; }
[data-preview-float-handle]:active { cursor: grabbing; }
[data-preview-tabs] { display: flex; flex: 1 1 0; min-width: 0; gap: 3px; overflow-x: auto; }
[data-preview-tab] { display: flex; flex: 0 0 auto; gap: 2px; align-items: center; max-width: min(12rem, 100%); padding-inline-start: 6px; border: 1px solid transparent; border-radius: 7px; }
[data-preview-tab][data-active="true"] { border-color: var(--workspace-line); }
[data-preview-tab] > button:first-child { padding-block: 7px; text-align: start; font-size: 12px; }
[data-preview-address] { border-block: 1px solid var(--workspace-line); }
[data-preview-address] > input { min-height: 32px; appearance: none; background: transparent; color: inherit; border: 1px solid var(--workspace-line); font-size: 13px; }
@media (max-width: 47.99rem) {
  [data-browser-pane] header[data-preview-tools="true"] { flex-wrap: wrap; }
  [data-browser-pane] header[data-preview-tools="true"] [data-preview-tabs] { flex: 1 0 100%; min-width: 100%; }
}
[data-preview-element-overlay] { position: absolute; inset: 0; z-index: 2; cursor: crosshair; overflow: hidden; }
[data-preview-element-overlay][data-device="true"] { inset: 50% auto auto 50%; transform: translate(-50%, -50%); }
[data-preview-element-overlay]:focus-visible { outline-offset: -2px; }
[data-preview-element-overlay] > span { position: absolute; width: 22px; height: 22px; border: 2px solid #ffca57; outline: 1px solid #242028; border-radius: 50%; transform: translate(-50%, -50%); pointer-events: none; }
[data-preview-annotation-tools]:not([hidden]) { display: flex; flex-wrap: wrap; gap: 4px; }
[data-preview-annotation-tools] button { padding-inline: 8px; min-height: 36px; font-size: 12px; border: 1px solid rgb(128 128 128 / 35%); border-radius: 6px; }
[data-preview-annotation-tools] button[aria-pressed="true"] { background: rgb(120 120 120 / 22%); }
[data-preview-annotation-tools] button:disabled { opacity: .45; }
[data-preview-ink], [data-preview-annotation-region] { position: absolute; pointer-events: none; }
[data-preview-ink] { inset: 0; width: 100%; height: 100%; }
[data-preview-annotation-region] { border: 2px solid #ffca57; outline: 1px solid #242028; }
[data-preview-editor] { display: grid; grid-template-rows: minmax(0, 1fr) auto; max-height: calc(90dvh - 2px); }
[data-preview-editor-scroll] { min-height: 0; overflow-y: auto; grid-auto-rows: max-content; align-content: start; }
[data-preview-editor-actions] { border-top: 1px solid var(--workspace-line); }
[data-preview-selection-fields][hidden] { display: none; }
[data-preview-annotation-note]:not([hidden]) { display: grid; gap: 4px; font-size: 12px; }
[data-preview-annotation-note] textarea { padding: 8px; min-width: 0; background: transparent; color: inherit; border: 1px solid rgb(128 128 128 / 35%); border-radius: 6px; resize: vertical; }
@media (max-width: 47.99rem) {
  [data-preview-annotation-tools]:not([hidden]) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 47.99rem), (pointer: coarse) {
  [data-preview-annotation-tools] button { min-height: 44px; }
  [data-preview-annotation-note] textarea { font-size: 16px; }
}
[data-preview-record-button][data-recording="true"] { color: #b91c1c; }
.dark [data-preview-record-button][data-recording="true"] { color: #fca5a5; }
[data-preview-address] .harness-icon-button:disabled, [data-browser-pane] header button:disabled { opacity: .4; }
[data-preview-device-controls]:not([hidden]) { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 4px 8px; border-block-end: 1px solid var(--workspace-line); }
[data-preview-device-controls] input, [data-preview-device-controls] select {
  min-height: 32px; min-width: 0; padding-inline: 6px; color: inherit; background: var(--workspace-surface); font-size: 12px; border: 1px solid var(--workspace-line); border-radius: 6px;
}
[data-preview-device-controls] select { flex: 1 1 9rem; max-width: 100%; }
[data-preview-dimension-fields] { display: flex; align-items: center; gap: 3px; font-size: 12px; }
[data-preview-dimension-fields] input { width: 3.75rem; appearance: textfield; }
[data-preview-dimension-fields] input::-webkit-inner-spin-button { appearance: none; }
[data-preview-device-controls] button[aria-pressed="true"], [data-browser-pane] header button[aria-pressed="true"] { background: var(--workspace-hover); }
[data-preview-documents][data-device="true"] { overflow: hidden; background: var(--workspace-navigation); }
[data-preview-documents] iframe[data-device="true"] { position: absolute; left: 50%; top: 50%; transform-origin: center; box-shadow: 0 0 0 1px var(--workspace-line); }
[data-preview-resize-handles] { position: absolute; z-index: 1; left: 50%; top: 50%; transform: translate(-50%, -50%); pointer-events: none; }
[data-preview-resize] { position: absolute; pointer-events: auto; touch-action: none; display: grid; place-items: center; color: inherit; }
[data-preview-resize]:hover, [data-preview-resize]:focus-visible, [data-preview-resize]:active { background: var(--workspace-hover); }
[data-preview-resize]::after { content: ""; background: currentColor; opacity: .5; border-radius: 1px; }
[data-preview-resize="west"], [data-preview-resize="east"] { top: 0; height: 100%; width: var(--preview-resize-rail); cursor: ew-resize; }
[data-preview-resize="west"], [data-preview-resize="southwest"] { right: 100%; }
[data-preview-resize="east"], [data-preview-resize="southeast"] { left: 100%; }
[data-preview-resize="west"]::after, [data-preview-resize="east"]::after { width: 2px; height: 24px; }
[data-preview-resize="south"], [data-preview-resize="southwest"], [data-preview-resize="southeast"] { top: 100%; height: var(--preview-resize-rail); }
[data-preview-resize="south"] { left: 0; width: 100%; cursor: ns-resize; }
[data-preview-resize="south"]::after { width: 24px; height: 2px; }
[data-preview-resize="southwest"], [data-preview-resize="southeast"] { width: var(--preview-resize-rail); }
[data-preview-resize="southwest"] { cursor: nesw-resize; }
[data-preview-resize="southeast"] { cursor: nwse-resize; }
[data-preview-resize="southwest"]::after, [data-preview-resize="southeast"]::after { width: 12px; height: 2px; transform: rotate(-45deg); }
[data-preview-resize="southeast"]::after { transform: rotate(45deg); }
@media (max-width: 47.99rem) {
  [data-preview-device-controls]:not([hidden]) { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; }
  [data-preview-device-controls] select { grid-column: 1 / -1; }
}
@media (pointer: coarse), (max-width: 47.99rem) {
  [data-preview-device-controls] input, [data-preview-device-controls] select { min-height: 44px; font-size: 16px; }
  [data-preview-device-controls] .harness-icon-button { min-width: 44px; min-height: 44px; }
}
[data-preview-documents] iframe { display: block; width: 100%; height: 100%; border: none; background: white; }
[data-preview-documents] iframe[hidden], [data-preview-empty][hidden] { display: none; }
[data-host-preview-controls] { border-block-end: 1px solid var(--workspace-line); }
[data-host-preview-controls]:not([hidden]) { display: flex; }
[data-host-preview-input]:not([hidden]) { display: flex; }
[data-host-preview-frame]:not([hidden]) { display: block; width: 100%; height: 100%; object-fit: contain; background: var(--workspace-navigation); }
[data-host-preview-frame][data-device="true"] { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); box-shadow: 0 0 0 1px var(--workspace-line); }
[data-host-preview-frame][data-interactive="true"] { touch-action: none; }
[data-host-preview-frame]:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
@media (pointer: coarse) { [data-host-preview-controls] button { min-height: 44px; } }
@media (pointer: coarse) { [data-host-preview-input] input, [data-host-preview-input] button { min-height: 44px; } }
[data-preview-recent], [data-preview-server] { min-height: 44px; border: 1px solid var(--workspace-line); }
[data-preview-recent]:hover, [data-preview-server]:hover { background: var(--workspace-hover); }
[data-preview-recent] .harness-icon-button { min-width: 44px; min-height: 44px; }
@media (pointer: coarse) {
  [data-browser-pane] .harness-icon-button, [data-preview-address] > input { min-height: 44px; }
  [data-preview-address] > input { font-size: 16px; }
}
[data-workspace-files-header], [data-workspace-file-toolbar], [data-workspace-file-options] {
  border-block-end: 1px solid var(--workspace-line);
}
[data-workspace-files-body] { display: grid; flex: 1; min-block-size: 0; grid-template: minmax(0, 1fr) / minmax(0, 1fr); }
[data-workspace-files-tree], [data-workspace-file-detail]:not([hidden]) { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
[data-workspace-files-tree] input { min-height: 30px; }
[data-workspace-new-file-form]:not([hidden]) {
  display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 6px 8px;
  border-block-end: 1px solid var(--workspace-line); background: var(--workspace-navigation);
}
[data-workspace-new-file-form] button {
  transition: background-color 150ms ease-in-out, border-color 150ms ease-in-out, transform 150ms ease-in-out;
}
[data-workspace-new-file-form] button:hover { background: var(--workspace-hover); }
[data-workspace-new-file-form] button:active { transform: translateY(1px); }
[data-workspace-opened-folder]:not([hidden]) { display: flex; align-items: center; gap: 4px; padding: 4px 8px 0; }
[data-workspace-file-entries] { flex: 1; overflow: auto; margin: 0; padding: 0 4px 6px; }
[data-workspace-file-entries] li { position: relative; }
[data-workspace-path-copy]:not([hidden]) {
  position: absolute; inset-block: 0; inset-inline-end: 2px; margin-block: auto; background: var(--workspace-hover);
  transition: opacity 150ms ease-in-out, background-color 150ms ease-in-out;
}
@media (hover: hover) {
  [data-workspace-file-entries] li:not(:hover, :focus-within) [data-workspace-path-copy] { opacity: 0; }
}
@media (hover: none) { [data-workspace-file-entries] li [data-workspace-file-row] { padding-inline-end: 48px; } }
[data-workspace-file-row] {
  display: flex; align-items: center; gap: 5px; min-height: 30px; width: 100%; min-width: 0;
  padding-inline: calc(6px + min(var(--workspace-file-depth, 0), 8) * 10px) 6px;
  border-radius: 5px; font-size: 12px; text-align: start;
  transition: background-color 150ms ease-in-out, color 150ms ease-in-out;
}
[data-workspace-file-row]:hover, [data-workspace-file-row][data-selected="true"],
[data-workspace-file-options] button:hover, [data-workspace-file-options] button[aria-pressed="true"] { background: var(--workspace-hover); }
[data-git-badge]:not([hidden]) {
  margin-inline-start: auto; flex-shrink: 0; font-size: 10px; font-weight: 700;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  padding-inline: 4px; border-radius: 4px;
}
[data-git-badge][data-git-status="M"] { color: var(--workspace-accent); }
[data-git-badge][data-git-status="A"], [data-git-badge][data-git-status="?"] { color: var(--diff-added-text); }
[data-workspace-editor-tabs]:not([hidden]) {
  display: flex; align-items: stretch; gap: 2px; overflow-x: auto; scrollbar-width: thin;
  padding: 4px 6px 0; background: var(--workspace-navigation); border-block-end: 1px solid var(--workspace-line);
}
[data-workspace-tab-item] {
  position: relative; display: flex; align-items: center; flex: 0 0 auto; max-width: 12.5rem;
  border: 1px solid transparent; border-block-end: 0; border-radius: 6px 6px 0 0;
  transition: background-color 150ms ease-in-out, border-color 150ms ease-in-out, color 150ms ease-in-out;
}
[data-workspace-tab-item]:hover { background: var(--workspace-hover); }
[data-workspace-tab-item][data-active="true"] {
  background: var(--workspace-surface); border-color: var(--workspace-line);
  box-shadow: inset 0 2px 0 var(--workspace-accent);
}
[data-workspace-tab] {
  display: flex; align-items: center; gap: 5px; min-width: 0; min-height: 28px;
  padding: 4px 4px 4px 8px; font-size: 12px; color: inherit; opacity: .78;
  transition: color 150ms ease-in-out, opacity 150ms ease-in-out;
}
[data-workspace-tab-item][data-active="true"] [data-workspace-tab],
[data-workspace-tab-item]:hover [data-workspace-tab] { opacity: 1; }
[data-workspace-tab-item][data-active="true"] [data-workspace-tab-label] { font-weight: 600; }
[data-workspace-tab-dirty]:not([hidden]) {
  display: inline-block; flex-shrink: 0; inline-size: 7px; block-size: 7px; border-radius: 9999px;
  background: #d97706;
}
.dark [data-workspace-tab-dirty]:not([hidden]) { background: #fbbf24; }
[data-workspace-tab-git]:not([hidden]) {
  flex-shrink: 0; font-size: 10px; font-weight: 700;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--workspace-accent);
}
[data-workspace-tab-git][data-git-status="added"], [data-workspace-tab-git][data-git-status="untracked"] {
  color: var(--diff-added-text);
}
[data-workspace-tab-close] {
  display: inline-grid; place-items: center; flex-shrink: 0; inline-size: 22px; block-size: 22px;
  margin-inline-end: 3px; border-radius: 4px; opacity: .55;
  transition: opacity 150ms ease-in-out, background-color 150ms ease-in-out, transform 150ms ease-in-out;
}
[data-workspace-tab-close]:hover { opacity: 1; background: var(--workspace-hover); }
[data-workspace-tab-close]:active { transform: scale(0.92); }
@media (hover: hover) {
  [data-workspace-tab-item]:not([data-active="true"], :hover, :focus-within) [data-workspace-tab-close] { opacity: 0; }
}
[data-workspace-file-toolbar], [data-workspace-file-options]:not([hidden]) { display: flex; align-items: center; gap: 4px; padding: 5px 8px; }
[data-workspace-file-options]:not([hidden]) { justify-content: space-between; flex-wrap: wrap; }
[data-workspace-file-editing]:not([hidden]) { justify-content: space-between; gap: 8px; }
[data-workspace-file-options] :is(input, button) {
  border: 1px solid var(--workspace-line); border-radius: 5px; padding: 3px 7px;
  font-size: 12px; min-height: 28px; background-color: transparent;
  transition: background-color 150ms ease-in-out, border-color 150ms ease-in-out, color 150ms ease-in-out, transform 150ms ease-in-out;
}
[data-workspace-file-options] button:active:not(:disabled),
[data-workspace-file-conflict] button:active:not(:disabled),
[data-files] .harness-icon-button:active:not(:disabled) { transform: scale(0.96); }
[data-files] .harness-icon-button {
  transition: background-color 150ms ease-in-out, color 150ms ease-in-out, transform 150ms ease-in-out;
}
[data-workspace-save-button] { font-weight: 600; border-color: var(--workspace-accent); }
[data-workspace-edit-button] { font-weight: 600; }
[data-workspace-git-summary]:not([hidden]) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-weight: 600;
  color: var(--diff-added-text);
}
[data-workspace-editor-lang]:not([hidden]), [data-workspace-editor-cursor] {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
[data-workspace-file-options] input { width: 5em; }
[data-workspace-file-options] button:disabled { opacity: .6; }
[data-workspace-file-conflict]:not([hidden]) { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; border-block-end: 1px solid var(--workspace-line); }
[data-workspace-file-conflict] p { flex-basis: 100%; margin: 0; }
[data-workspace-file-conflict] button {
  border: 1px solid var(--workspace-line); border-radius: 5px; padding: 3px 6px; min-height: 28px;
  transition: background-color 150ms ease-in-out, transform 150ms ease-in-out;
}
[data-workspace-file-conflict] button:hover { background: var(--workspace-hover); }

/* Built-in multi-document CodeEditor surface (powered by @stacksjs/components/code-editor). */
[data-workspace-code-editor]:not([hidden]) {
  position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0; overflow: hidden;
  --stx-code-font: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace;
  --stx-code-font-size: 12px;
  --stx-code-line-height: 20px;
  --stx-code-padding-y: 8px;
  --stx-code-padding-x: 10px;
  --stx-code-tab-size: 2;
  --stx-code-bg: var(--workspace-surface);
  --stx-code-fg: inherit;
  --stx-code-gutter-fg: rgb(100 116 139 / 85%);
  --stx-code-gutter-active-fg: inherit;
  --stx-code-caret: var(--workspace-accent);
  --stx-code-selection: color-mix(in srgb, var(--workspace-accent) 26%, transparent);
  --stx-code-active-line: var(--workspace-hover);
  background: var(--stx-code-bg);
}
.dark [data-workspace-code-editor] {
  --stx-code-gutter-fg: rgb(148 163 184 / 72%);
}
[data-workspace-code-editor] .stx-ce-scroller { position: relative; flex: 1; min-height: 0; overflow: auto; }
[data-workspace-code-editor] .stx-ce-content { position: relative; display: flex; min-width: 100%; min-height: 100%; }
[data-workspace-code-editor] .stx-ce-gutter {
  position: sticky; left: 0; z-index: 3; flex-shrink: 0; user-select: none; box-sizing: border-box;
  padding-top: var(--stx-code-padding-y); background: var(--stx-code-bg);
  color: var(--stx-code-gutter-fg); text-align: right; border-inline-end: 1px solid var(--workspace-line);
}
[data-workspace-code-editor] .stx-ce-region { position: relative; flex: 1; min-width: 0; }
[data-workspace-code-editor] .stx-ce-active-line {
  position: absolute; top: 0; left: 0; right: 0; pointer-events: none;
  height: var(--stx-code-line-height); background: var(--stx-code-active-line);
}
[data-workspace-code-editor] .stx-ce-layer { position: absolute; top: 0; left: 0; pointer-events: none; }
[data-workspace-code-editor] .stx-ce-rows {
  position: absolute; top: var(--stx-code-padding-y); left: 0; right: 0; pointer-events: none;
  padding: 0 var(--stx-code-padding-x); box-sizing: border-box; white-space: pre;
}
[data-workspace-code-editor] .stx-ce-line { height: var(--stx-code-line-height); }
[data-workspace-code-editor] .stx-ce-measure {
  position: absolute; top: 0; left: 0; visibility: hidden; pointer-events: none; white-space: pre;
}
[data-workspace-code-editor] :is(.stx-ce-rows, .stx-ce-input, .stx-ce-gutter, .stx-ce-layer, .stx-ce-measure) {
  font-family: var(--stx-code-font);
  font-size: var(--stx-code-font-size);
  line-height: var(--stx-code-line-height);
  font-variant-ligatures: none;
  font-feature-settings: "liga" 0, "calt" 0;
  letter-spacing: 0;
  tab-size: var(--stx-code-tab-size);
}
[data-workspace-code-editor] .stx-ce-input {
  position: absolute; inset: 0; z-index: 2; display: block; width: 100%; height: 100%;
  margin: 0; padding: var(--stx-code-padding-y) var(--stx-code-padding-x); box-sizing: border-box;
  border: 0; border-radius: 0; outline: none; resize: none; overflow: hidden;
  background: transparent; color: inherit; caret-color: var(--stx-code-caret);
  white-space: pre; overflow-wrap: normal; word-break: normal;
}
[data-workspace-code-editor][data-ce-ready] .stx-ce-input {
  color: transparent; -webkit-text-fill-color: transparent;
}
[data-workspace-code-editor] .stx-ce-input::selection {
  background: var(--stx-code-selection); color: transparent; -webkit-text-fill-color: transparent;
}
[data-workspace-code-editor] .stx-ce-input:focus-visible { outline: none; }
[data-workspace-code-editor]:has(.stx-ce-input:focus-visible) {
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--workspace-accent) 45%, transparent);
}
[data-workspace-code-editor] .stx-ce-number {
  position: relative; height: var(--stx-code-line-height); padding-inline: 10px 8px;
  font-variant-numeric: tabular-nums;
}
[data-workspace-code-editor] .stx-ce-number[data-active] { color: var(--stx-code-gutter-active-fg); font-weight: 600; }
[data-workspace-code-editor] .stx-ce-number[data-git-diff]::before {
  content: ''; position: absolute; inset-block: 1px; inset-inline-start: 2px; inline-size: 3px; border-radius: 2px;
}
[data-workspace-code-editor] .stx-ce-number[data-git-diff="added"]::before { background: var(--diff-added-text); }
[data-workspace-code-editor] .stx-ce-number[data-git-diff="modified"]::before { background: var(--workspace-accent); }
[data-workspace-code-editor] .stx-ce-number[data-git-deleted-after]::after {
  content: ''; position: absolute; inset-block-end: -1px; inset-inline-start: 1px; inline-size: 6px; block-size: 2px;
  border-radius: 1px; background: var(--diff-removed-text);
}
[data-workspace-code-editor] .stx-ce-number[data-git-deleted-before]::after {
  content: ''; position: absolute; inset-block-start: -1px; inset-inline-start: 1px; inline-size: 6px; block-size: 2px;
  border-radius: 1px; background: var(--diff-removed-text);
}

/* Syntax highlight tokens for both live CodeEditor and read-only Source view (light + dark WCAG AA). */
:where(:root) {
  --stx-syntax-keyword: #b91c1c;
  --stx-syntax-string: #0f4c81;
  --stx-syntax-comment: #64748b;
  --stx-syntax-numeric: #0369a1;
  --stx-syntax-constant: #0369a1;
  --stx-syntax-function: #6d28d9;
  --stx-syntax-operator: #b91c1c;
  --stx-syntax-punctuation: #334155;
  --stx-syntax-type: #9a3412;
  --stx-syntax-variable: #9a3412;
  --stx-syntax-tag: #15803d;
  --stx-syntax-attribute: #0369a1;
}
:where(.dark) {
  --stx-syntax-keyword: #ff7b72;
  --stx-syntax-string: #a5d6ff;
  --stx-syntax-comment: #8b949e;
  --stx-syntax-numeric: #79c0ff;
  --stx-syntax-constant: #79c0ff;
  --stx-syntax-function: #d2a8ff;
  --stx-syntax-operator: #ff7b72;
  --stx-syntax-punctuation: #c9d1d9;
  --stx-syntax-type: #ffa657;
  --stx-syntax-variable: #ffa657;
  --stx-syntax-tag: #7ee787;
  --stx-syntax-attribute: #79c0ff;
}
.tok-keyword { color: var(--stx-syntax-keyword); }
.tok-string { color: var(--stx-syntax-string); }
.tok-comment { color: var(--stx-syntax-comment); font-style: italic; }
.tok-numeric { color: var(--stx-syntax-numeric); }
.tok-constant { color: var(--stx-syntax-constant); }
.tok-function { color: var(--stx-syntax-function); }
.tok-operator { color: var(--stx-syntax-operator); }
.tok-punctuation { color: var(--stx-syntax-punctuation); }
.tok-type { color: var(--stx-syntax-type); }
.tok-variable { color: var(--stx-syntax-variable); }
.tok-tag { color: var(--stx-syntax-tag); }
.tok-attribute { color: var(--stx-syntax-attribute); }
::highlight(ce-keyword) { color: var(--stx-syntax-keyword); }
::highlight(ce-string) { color: var(--stx-syntax-string); }
::highlight(ce-comment) { color: var(--stx-syntax-comment); }
::highlight(ce-numeric) { color: var(--stx-syntax-numeric); }
::highlight(ce-constant) { color: var(--stx-syntax-constant); }
::highlight(ce-function) { color: var(--stx-syntax-function); }
::highlight(ce-operator) { color: var(--stx-syntax-operator); }
::highlight(ce-punctuation) { color: var(--stx-syntax-punctuation); }
::highlight(ce-type) { color: var(--stx-syntax-type); }
::highlight(ce-variable) { color: var(--stx-syntax-variable); }
::highlight(ce-tag) { color: var(--stx-syntax-tag); }
::highlight(ce-attribute) { color: var(--stx-syntax-attribute); }

[data-workspace-source]:not([hidden]) { flex: 1; overflow: auto; }
[data-workspace-source-inner] { position: relative; display: flex; width: max-content; min-width: 100%; }
[data-workspace-source-git]:not([hidden]) {
  display: flex; flex-direction: column; flex-shrink: 0; inline-size: 6px; padding-block: 8px;
}
[data-workspace-git-line] { display: block; block-size: 19px; inline-size: 3px; margin-inline-start: 2px; border-radius: 1px; }
[data-workspace-git-line][data-git-diff="added"] { background: var(--diff-added-text); }
[data-workspace-git-line][data-git-diff="modified"] { background: var(--workspace-accent); }
[data-workspace-git-line][data-git-diff="deleted"] {
  block-size: 3px; margin-block: 8px; inline-size: 5px; margin-inline-start: 1px; background: var(--diff-removed-text);
}
[data-workspace-source-inner] pre {
  position: relative; margin: 0; padding: 8px; font-size: 12px; line-height: 19px; tab-size: 4; white-space: pre;
}
[data-workspace-source-numbers] { text-align: end; opacity: .6; user-select: none; border-inline-end: 1px solid var(--workspace-line); }
[data-workspace-source][data-view-line]:not([data-view-line="0"]) [data-workspace-source-inner]::before {
  content: ''; position: absolute; inset-inline: 0; height: 19px;
  top: calc(8px + (var(--workspace-file-line) - 1) * 19px); background: var(--workspace-hover);
}
[data-workspace-source][data-view-column]:not([data-view-column="0"]) [data-workspace-source-inner]::after {
  content: ''; position: absolute; pointer-events: none; inline-size: 1px; block-size: 15px;
  left: var(--workspace-file-column-offset, -1000px); top: calc(10px + (var(--workspace-file-line) - 1) * 19px); background: currentColor;
}
[data-workspace-file-frame], [data-workspace-file-image] { flex: 1; min-height: 0; width: 100%; border: 0; }
[data-workspace-file-frame][sandbox] { background-color: #fff; }
[data-workspace-file-image] { display: grid; place-items: start center; overflow: auto; padding: 12px; }
[data-workspace-file-image] img { max-width: 100%; height: auto; }
[data-workspace-file-notice] { border-block-start: 1px solid var(--workspace-line); }

/* Quick file picker modal (Cmd+P). */
[data-workspace-quick-open] {
  width: min(540px, calc(100% - 2rem)); max-height: calc(100dvh - 4rem);
  margin: min(12dvh, 96px) auto auto; padding: 0; border-radius: 12px;
  border: 1px solid var(--workspace-line); background: var(--workspace-surface); color: inherit;
  box-shadow: 0 20px 50px rgb(0 0 0 / 22%); overflow: hidden;
}
[data-workspace-quick-open]::backdrop { background: rgb(0 0 0 / 45%); }
[data-workspace-quick-open-shell] { display: flex; flex-direction: column; max-height: calc(100dvh - 4rem); }
[data-workspace-quick-open-bar] {
  display: flex; align-items: center; gap: 8px; padding: 10px 12px;
  border-block-end: 1px solid var(--workspace-line);
}
[data-workspace-quick-open-bar] input {
  flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: inherit; font-size: 13px;
}
[data-workspace-quick-open-kbd] {
  font-size: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  padding: 2px 5px; border-radius: 4px; border: 1px solid var(--workspace-line); opacity: .7;
}
[data-workspace-quick-open-list] {
  margin: 0; padding: 6px; list-style: none; overflow-y: auto; max-height: min(380px, 52dvh);
}
[data-workspace-quick-open-item] {
  display: flex; align-items: center; gap: 8px; width: 100%; min-height: 34px; padding: 6px 8px;
  border-radius: 6px; font-size: 12px; text-align: start;
  transition: background-color 150ms ease-in-out, color 150ms ease-in-out;
}
[data-workspace-quick-open-item]:hover, [data-workspace-quick-open-item][data-active="true"] {
  background: var(--workspace-hover);
}
@media (prefers-reduced-motion: reduce) {
  [data-files] :is(.harness-icon-button, [data-workspace-file-row], [data-workspace-tab-item], [data-workspace-tab], [data-workspace-tab-close], [data-workspace-file-options] button, [data-workspace-file-conflict] button, [data-workspace-new-file-form] button, [data-workspace-path-copy]),
  [data-workspace-quick-open-item] { transition: none; transform: none; }
}
@media (pointer: coarse), (max-width: 47.999rem) {
  [data-files] :is(.harness-icon-button, [data-workspace-file-row], [data-workspace-tab], [data-workspace-tab-close]), :is([data-workspace-file-options], [data-workspace-file-conflict]) :is(input, button) { min-height: 44px; }
  /* Smaller text makes a phone zoom into the field. */
  [data-workspace-code-editor] { --stx-code-font-size: 16px; --stx-code-line-height: 24px; }
  [data-workspace-file-text]:not([hidden]), [data-diff-comment] textarea { font-size: 16px; }
}
[data-project-dialog]::backdrop, [data-project-clone-dialog]::backdrop, [data-settings-modal]::backdrop,
[data-thread-search]::backdrop, [data-prompt-stash]::backdrop, [data-sent-image-dialog]::backdrop { background: rgb(0 0 0 / 45%); }
[data-sent-image-dialog] { width: max-content; min-width: min(90vw, 360px); max-width: min(90vw, 980px); }
[data-sent-image-dialog] img { min-width: min(100%, 128px); }
#harness-thread-actions {
  position: fixed; inset: auto; top: var(--thread-menu-top, 44px); left: var(--thread-menu-left, 8px);
  width: min(14rem, calc(100% - 16px)); max-height: calc(100dvh - var(--thread-menu-top, 44px) - 8px);
}
#harness-thread-actions::backdrop { background: transparent; }
[data-thread-action]:not([hidden]) {
  display: flex; gap: 8px; align-items: center; width: 100%; min-height: 30px;
  padding-inline: 8px; text-align: start; border-radius: 4px; font-size: 13px;
}
[data-thread-action] > span { display: inline-block; width: 14px; height: 14px; flex-shrink: 0; opacity: .65; }
[data-thread-action] > :is([data-snooze-label], [data-snooze-detail]) { width: auto; height: auto; }
[data-thread-action] > [data-snooze-label] { flex: 1; opacity: 1; }
[data-thread-action] > [data-snooze-detail] { font-size: 11px; font-variant-numeric: tabular-nums; }
[data-snooze-arrow] { margin-inline-start: auto; }
#thread-snooze-form { padding-inline-start: 8px; }
#harness-thread-actions[data-snooze-side="true"] #thread-snooze-form {
  position: fixed; top: var(--thread-snooze-top); left: var(--thread-snooze-left);
  width: 200px; max-height: calc(100dvh - var(--thread-snooze-top) - 8px); overflow: auto;
  padding: 4px; background: var(--workspace-surface); border: 1px solid var(--workspace-line);
  border-radius: 8px; box-shadow: 0 6px 20px rgb(0 0 0 / 12%);
}
[data-thread-action]:hover:not(:disabled), [data-thread-action]:focus-visible {
  background: color-mix(in srgb, currentColor 8%, transparent);
}
[data-thread-action]:disabled { opacity: .5; }
@media (pointer: coarse) {
  [data-thread-action]:not([hidden]), #harness-thread-actions form button { min-height: 44px; }
}
#harness-thread-actions [hidden] { display: none; }
[data-project-dialog], [data-project-clone-dialog] { width: min(480px, calc(100% - 2rem)); max-height: calc(100dvh - 2rem); }
[data-settings-modal] {
  width: min(78rem, calc(100% - 4rem)); height: min(51rem, calc(100dvh - 4rem));
  max-height: none; border-radius: 14px; background: var(--workspace-bg);
}
[data-settings-modal]::backdrop { background: rgb(19 26 40 / 29%); backdrop-filter: blur(2px); }
[data-settings-shell] {
  display: grid; grid-template: auto auto minmax(0, 1fr) / 14rem minmax(0, 1fr);
  height: 100%;
}
[data-settings-header] { grid-area: 1 / 2; padding: 8px 12px 8px 16px; border-bottom: 1px solid var(--workspace-line); }
[data-settings-navigation] { background: var(--workspace-navigation); grid-area: 1 / 1 / 4 / 2; display: flex; flex-direction: column; gap: 4px; padding: 12px 8px; min-height: 0; overflow: auto; border-inline-end: 1px solid var(--workspace-line); }
[data-settings-navigation] button:not([hidden]) { display: flex; align-items: center; gap: 8px; min-height: 36px; padding-inline: 8px; text-align: start; font-size: 13px; border-radius: 6px; }
[data-settings-navigation] button:is(:hover, :focus-visible, [aria-current="page"]) { background: var(--workspace-hover); }
[data-settings-search] {
  inline-size: min(13rem, 36%); min-inline-size: 0; min-block-size: 32px;
  padding-inline: 8px; font-size: 12px; color: inherit;
  background: var(--workspace-surface); border: 1px solid var(--workspace-line); border-radius: 6px;
}
[data-settings-empty] { padding: 6px; font-size: 12px; overflow-wrap: anywhere; }
[data-keybinding-status] { grid-area: 2 / 2; overflow-wrap: anywhere; }
[data-keybinding-status]:not(:empty) { padding: 8px 16px; background: var(--workspace-surface); border-block-end: 1px solid var(--workspace-line); }
[data-settings-panel] { grid-area: 3 / 2; min-height: 0; overflow: auto; padding: 20px 24px; }
[data-settings-pane] { max-width: 42rem; margin-inline: auto; }
[data-settings-section] { width: fit-content; margin-block-end: 16px; font-size: 18px; font-weight: 650; outline-offset: 3px; }
[data-settings-panel] select { min-height: 34px; }
[data-settings-fields] { border: 1px solid var(--workspace-line); border-radius: 9px; background: var(--workspace-surface); }
[data-settings-field] {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 16px;
  padding: 10px 12px; font-size: 13px; font-weight: 500;
}
[data-settings-field] + [data-settings-field] { border-block-start: 1px solid var(--workspace-line); }
[data-settings-field] select { min-inline-size: min(13rem, 100%); max-inline-size: 100%; }
[data-chat-select] { position: relative; min-inline-size: min(13rem, 100%); max-inline-size: 100%; }
[data-chat-select] select { appearance: none; padding-inline-end: 28px; inline-size: 100%; }
[data-chat-select] > span { position: absolute; inset-inline-end: 8px; inset-block-start: 50%; transform: translateY(-50%); pointer-events: none; }
@media (pointer: coarse) {
  :is([data-chat-select] select, [data-reset-send-shortcut], [data-chat-setting-reset]) { min-height: 44px; }
  :is([data-reset-send-shortcut], [data-chat-setting-reset]) { min-width: 44px; }
}
[data-snooze-row] { min-inline-size: 0; padding: 9px 12px; border-block-end: 1px solid var(--workspace-line); }
[data-snooze-row-controls] {
  display: grid; grid-template-columns: minmax(0, 1.45fr) minmax(0, .65fr) minmax(0, .9fr) minmax(7.5rem, 1fr) auto;
  gap: 6px; align-items: end;
}
[data-snooze-row-controls] label { display: grid; gap: 3px; min-inline-size: 0; font-size: 12px; }
[data-snooze-row-controls] label[hidden] { display: none; }
[data-snooze-clock] { grid-column: span 2; }
[data-snooze-row-controls] input, [data-snooze-row-controls] select, [data-snooze-settings] button {
  min-inline-size: 0; min-block-size: 36px; padding-inline: 8px; border: 1px solid var(--workspace-line);
  border-radius: 6px; background: var(--workspace-surface); color: inherit; font-size: 13px;
}
[data-snooze-row-controls] input, [data-snooze-row-controls] select { inline-size: 100%; }
[data-snooze-select] { position: relative; }
[data-snooze-select] select { appearance: none; padding-inline-end: 23px; }
[data-snooze-select]::after {
  content: ''; position: absolute; inset-inline-end: 10px; inset-block-end: 16px;
  width: 6px; height: 6px; border-inline-end: 1px solid; border-block-end: 1px solid;
  transform: rotate(45deg); pointer-events: none;
}
[data-snooze-preview] { align-self: end; display: flex; align-items: center; min-block-size: 36px; }
[data-snooze-settings] button:not(:disabled):hover { background: var(--workspace-hover); }
[data-snooze-settings] button:disabled { opacity: .55; }
[data-snooze-remove] { display: grid; place-items: center; inline-size: 36px; padding-inline: 0; }
@media (pointer: coarse) {
  [data-keybinding-list] button, [data-keybinding-reset-all] { min-inline-size: 44px; min-block-size: 44px; }
  [data-snooze-row-controls] input, [data-snooze-row-controls] select, [data-snooze-settings] button { min-block-size: 44px; }
  [data-snooze-select]::after { inset-block-end: 20px; }
  [data-snooze-remove] { inline-size: 44px; }
}
@media (max-width: 740px) {
  [data-snooze-row-controls] { grid-template-columns: minmax(0, 1.5fr) minmax(0, .7fr) minmax(0, 1fr) auto; }
  [data-snooze-preview] { grid-column: 1 / -1; grid-row: 2; min-block-size: 0; }
}
@media (max-width: 480px) {
  [data-snooze-row-controls] { grid-template-columns: repeat(2, minmax(0, 1fr)) auto; }
  [data-snooze-row-controls] label:first-child { grid-column: 1 / -1; }
  [data-snooze-preview] { grid-row: 3; }
}

[data-thread-search] { width: min(520px, calc(100% - 2rem)); max-height: calc(100dvh - 2rem); }
[data-thread-search-list] { max-height: min(410px, 54dvh); }
[data-recent-threads]:not([hidden]) { position: fixed; inset: 0; z-index: 60; display: grid; place-items: start center; padding: 10dvh 1rem 1rem; }
[data-recent-threads] > div { width: min(520px, 100%); padding: 6px; }
[data-recent-threads-list] { max-height: min(410px, 54dvh); overflow-y: auto; }
[data-question-card] {
  width: min(var(--workspace-content), calc(100% - 2 * var(--workspace-gutter)));
  margin-inline: auto;
  margin-block-end: max(12px, env(safe-area-inset-bottom));
}
@media (min-width: 75rem) {
  [data-workspace-layout] { --workspace-details-width: clamp(16.75rem, 22vw, 21rem); }
  [data-workspace-layout][data-details-open="true"] [data-workspace-rail],
  [data-workspace-layout][data-diff-open="true"] [data-workspace-rail],
  [data-workspace-layout][data-files-open="true"] [data-workspace-rail],
  [data-workspace-layout][data-preview-open="true"] [data-workspace-rail] {
    position: static; z-index: auto; flex: 0 0 var(--workspace-details-width); width: auto;
    padding: 12px 12px 12px 0; max-height: 100%; min-block-size: 0;
    overflow: hidden; display: flex; flex-direction: column; gap: 8px;
  }
  [data-workspace-layout]:is([data-details-open="true"], [data-diff-open="true"], [data-files-open="true"], [data-preview-open="true"])
    > [data-workspace-content]:has(> [data-transcript-find]:not([hidden]) ~ [data-workspace-rail]) { --harness-transcript-top: 24px; }
  [data-workspace-layout]:is([data-details-open="true"], [data-diff-open="true"], [data-files-open="true"], [data-preview-open="true"])
    > [data-workspace-content]:has(> [data-transcript-find]:not([hidden])) > [data-workspace-rail] { padding-block-start: var(--harness-find-clearance); }
  [data-workspace-layout][data-details-open="true"]:not([data-diff-open="true"], [data-files-open="true"], [data-preview-open="true"])
    > [data-workspace-content]:has(> [data-workspace-rail]) > [data-transcript-find] { width: min(330px, calc(var(--workspace-details-width) - 12px)); }
  [data-workspace-layout][data-details-open="true"] [data-workspace-actions] { display: flex; flex-shrink: 0; }
  [data-workspace-layout][data-details-open="false"] [data-workspace-actions] { display: none; }
  [data-workspace-layout][data-diff-open="true"] [data-diff] { flex: 1; }
  [data-workspace-layout][data-diff-open="true"] [data-workspace-rail] { flex-basis: clamp(27rem, 40vw, 43rem); }
  [data-workspace-layout][data-files-open="true"] [data-workspace-rail] { flex-basis: clamp(30rem, 42vw, 48rem); }
  [data-workspace-layout][data-preview-open="true"] [data-workspace-rail] { flex-basis: clamp(27rem, 38vw, 44rem); }
  [data-workspace-layout]:is([data-files-open="true"], [data-diff-open="true"], [data-preview-open="true"]) [data-workspace-actions] { display: none; }
  [data-files][data-file-selected="true"] [data-workspace-files-body] { grid-template-columns: minmax(8rem, 32%) minmax(0, 1fr); }
  [data-workspace-file-detail] { border-inline-start: 1px solid var(--workspace-line); }
  [data-workspace-file-back] { display: none; }
  [data-workspace-actions-scrim]:not([hidden]) { display: none; }
}
@media (max-width: 74.999rem) {
  [data-workspace-layout]:is([data-diff-open="true"], [data-files-open="true"], [data-preview-open="true"])
    :is([data-workspace-lane], [data-transcript-find], [data-workspace-actions], [data-header-terminal]) { display: none; }
  [data-workspace-layout][data-diff-open="true"] [data-workspace-actions-toggle] { display: none; }
  [data-workspace-layout]:is([data-diff-open="true"], [data-files-open="true"], [data-preview-open="true"]) [data-workspace-rail] {
    position: static; display: flex; flex: 1; max-height: 100%; overflow: hidden;
    padding: 8px var(--workspace-gutter) max(8px, env(safe-area-inset-bottom)); width: 100%;
  }
  [data-diff]:not([hidden]) { flex: 1; }
  [data-files][data-file-selected="true"] [data-workspace-files-tree] { display: none; }
}
@media (min-width: 64rem) and (max-width: 74.999rem) {
  [data-workspace-layout][data-preview-open="true"] [data-workspace-lane] { display: flex; }
  [data-workspace-layout][data-preview-open="true"] [data-transcript-find]:not([hidden]) { display: flex; }
  [data-workspace-layout][data-preview-open="true"] [data-workspace-content]:has(> [data-transcript-find]:not([hidden])) > [data-workspace-rail] { padding-block-start: var(--harness-find-clearance); }
  [data-workspace-layout][data-preview-open="true"] [data-workspace-rail] {
    flex: 0 0 clamp(22rem, 38vw, 31rem); width: auto; padding-inline: 0 var(--workspace-gutter);
  }
}
@media (max-width: 47.999rem) {
  [data-workspace-layout] { --workspace-header-height: auto; }
  [data-workspace-header] { gap: 4px; padding: 5px 6px; min-width: 0; min-block-size: 3.5rem; }
  [data-workspace-identity] {
    display: grid; grid-template: "title title" "project state" / minmax(0, 1fr) auto;
    gap: 2px 6px; min-width: 0;
  }
  [data-workspace-heading] { display: contents; }
  [data-workspace-title] { grid-area: title; justify-self: start; max-width: 100%; font-size: .875rem; line-height: 1.2; }
  [data-workspace-title-text] {
    display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
    overflow: hidden; white-space: normal; overflow-wrap: anywhere;
  }
  [data-workspace-project] { grid-area: project; max-width: 100%; font-size: .75rem; line-height: 1.2; }
  [data-workspace-folder] { width: 12px; height: 12px; }
  [data-workspace-separator] { display: none; }
  [data-workspace-identity] [data-session-state] {
    grid-area: state; justify-self: end; min-width: 0; padding: 0 4px; font-size: .6875rem; line-height: 1.25;
  }
  [data-workspace-identity]:not(:has([data-workspace-project])) [data-session-state] { grid-area: project; justify-self: start; }
  #harness-thread-actions { width: min(20rem, calc(100% - 16px)); }
  [data-thread-actions-identity] {
    display: flex; align-items: start; justify-content: space-between; gap: 8px; padding: 6px 8px 8px;
    border-block-end: 1px solid var(--workspace-line); font-size: .875rem; line-height: 1.3; overflow-wrap: anywhere;
  }
  [data-thread-actions-identity] .harness-icon-button { flex: 0 0 44px; height: 44px; }
  [data-header-actions] { gap: 1px; }
  [data-header-files], [data-header-editor], [data-header-project-scripts], [data-header-preview] { display: none; }
  [data-workspace-editor], #harness-project-scripts { inset-block: auto 0; margin-block: 0; width: 100%; max-width: none; border-radius: 12px 12px 0 0; padding-block-end: env(safe-area-inset-bottom); }
  #harness-project-scripts button, #harness-project-scripts label:has(input[type="checkbox"]) { min-height: 44px; }
  [data-project-setup-status] button { min-height: 44px; }
  #harness-project-scripts .harness-icon-button { min-width: 44px; }
  [data-workspace-actions] [data-workspace-editor-menu] { display: flex; min-height: 44px; }
  [data-workspace-layout]:has([data-workspace-actions-toggle]) :is([data-header-settings], [data-thread-search-toggle]) { display: none; }
  [data-workspace-header] .harness-icon-button { width: 36px; height: 40px; flex-basis: 36px; }
  [data-settings-modal] { inset: 0; width: 100%; height: 100dvh; max-width: none; border-radius: 0; }
  [data-settings-shell] { grid-template-columns: 3.5rem minmax(0, 1fr); }
  [data-settings-navigation] { padding: 8px 6px; }
  [data-settings-navigation] button:not([hidden]) { min-height: 44px; justify-content: center; }
  [data-settings-tab-label] { display: none; }
  [data-settings-header] { flex-wrap: wrap; gap: 5px; padding-inline: 10px; }
  [data-settings-search] { order: 1; inline-size: 100%; }
  [data-settings-panel] { padding: 16px; }
  [data-sidebar-toggle], [data-header-settings], [data-thread-search-toggle] { display: inline-grid; place-items: center; }
  [data-harness-sidebar], [data-sidebar-resize] { display: none; }
  [data-harness-shell] [data-harness-sidebar][data-open="true"] {
    display: flex; position: fixed; inset-block: 0; inset-inline-start: 0; z-index: 65;
    inline-size: calc(100% - 0.75rem);
    padding-block-start: env(safe-area-inset-top);
  }
  /* No pointer to hover with here, so the pages are named. */
  [data-navigation-links] { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; }
  [data-navigation-links] > .harness-nav-search { flex-direction: column; gap: 3px; min-height: 48px; justify-content: center; }
  [data-navigation-label] { display: block; font-size: 11px; line-height: 14px; }
  [data-nav-search-keys] { display: none; }
  [data-sidebar-scrim]:not([hidden]) { display: block; position: fixed; inset: 0; z-index: 64; background: rgb(0 0 0 / 45%); }
  [data-workspace-layout]:has([data-compact-thread-undo]:not([hidden]) [data-thread-undo]:not([hidden])) { grid-template-rows: var(--workspace-header-height) auto minmax(0, 1fr); }
  [data-compact-thread-undo]:not([hidden]):has([data-thread-undo]:not([hidden])) { display: block; }
  [data-workspace-branch] { display: none; }
  [data-transcript] { padding-block-start: var(--harness-transcript-top, 16px); }
  [data-composer] { padding: 8px 9px; }
  [data-prompt] { font-size: 16px; }
  [data-workspace-draft]:has([data-composer]) { padding-block-end: min(10dvh, 80px); }
}
@media (max-width: 47.999rem) and (pointer: coarse) {
  [data-workspace-header] .harness-icon-button { width: 44px; height: 44px; flex-basis: 44px; }
  [data-workspace-title][data-thread-actions-trigger] { min-height: 44px; }
  [data-navigation-chrome] button, [data-navigation-footer] :is(button, a) { min-height: 44px; }
  [data-navigation-content] :is([data-sidebar-item], [data-sidebar-section-header]) { min-height: 44px; }
  [data-navigation-content] [data-sidebar-section-action] { width: 44px !important; height: 44px !important; inset-block-start: 0 !important; }
  [data-brand-bar] .harness-icon-button { width: 44px; height: 44px; flex-basis: 44px; }
  [data-sidebar-row]:has(> [data-draft-discard-row]) > [data-sidebar-item], [data-navigation-content] [data-saved-draft-link] { min-height: 44px; padding-inline-end: 52px; }
  [data-sidebar-row] > [data-draft-discard-row], [data-saved-draft] > [data-draft-discard-row] { width: 44px; height: 44px; }
  [data-thread-undo] button, [data-navigation-undo] [data-thread-undo] button { min-height: 44px; }
  [data-composer-toolbar] button:not([hidden]), [data-composer-toolbar] select { min-height: 44px; }
  [data-send][data-primary-send="true"]:not([hidden]) { inline-size: 44px; }
}
`

/**
 * Tool-call rows. Three states, three colours: running, succeeded, failed —
 * a tool that is still going must not look like one that finished, or a hung
 * command reads as a completed one. Attribute-state selectors and keyframes
 * have no utility form, so they ship as a preflight.
 */
const TOOL_DOT = `
[data-tool-detail] {
  flex: 0 1 auto; min-width: 0; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
  overflow-wrap: anywhere; white-space: pre-wrap; font-size: 11px; opacity: .85;
}
[data-tool-detail][hidden] { display: none; }
[data-settings-tab-match]:not([hidden]) { display: block; overflow: hidden; text-overflow: ellipsis; font-size: 11px; opacity: .7; }
.tool-dot { flex: none; display: inline-block; width: 6px; height: 6px; border-radius: 9999px; background: currentColor; opacity: 0.35; }
[data-tool-state="running"] .tool-dot { background: rgb(245 158 11); opacity: 1; animation: tool-pulse 1.1s ease-in-out infinite; }
[data-tool-state="ok"] .tool-dot { background: rgb(34 197 94); opacity: 0.9; }
[data-tool-state="failed"] .tool-dot { background: rgb(239 68 68); opacity: 1; }
/* A failed tool is the one row worth reading twice. */
[data-tool-state="failed"] .font-mono { opacity: 1; }
[data-tool-state]:not([data-tool-state="failed"]) [data-tool-failure] { display: none; }
[data-tool-state]:not([data-tool-state="interrupted"]) [data-tool-interrupted] { display: none; }
[data-tool-visibility="hideSuccessful"] [data-tool-state="ok"] { display: none !important; }
[data-tool-visibility="zen"] [data-response-variant="full"],
[data-transcript]:not([data-tool-visibility="zen"]) [data-response-variant="answer"],
[data-tool-visibility="hideAll"] [data-tools],
[data-tool-visibility="zen"] [data-tools],
[data-tool-visibility="zen"] [data-response-pending] > :is([data-agent-label], [data-response], [data-thinking]),
[data-zen-working] { display: none; }
[data-transcript] [data-turn] > [data-response][data-quote-source] { display: block; }
[data-transcript] [data-turn]:has(> [data-quote-source]) > [data-response]:not([data-quote-source]) { display: none; }
[data-tool-visibility="zen"][data-transcript-state="running"] [data-response-pending] > [data-zen-working] { display: block; }
@keyframes tool-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
/* Respect the setting rather than animating regardless - this dot sits in a
  transcript people watch for minutes at a time. */
@media (prefers-reduced-motion: reduce) { [data-tool-state="running"] .tool-dot { animation: none; } }
`

/**
 * The wait between sending a prompt and the first token: three pulsing dots
 * under the Agent label, because a bare label over blank space reads as a
 * hang. Same reduced-motion respect as the tool dot.
 */
const THINKING_DOTS = `
.thinking-dots { display: inline-flex; gap: 4px; padding: 4px 0; }
.thinking-dots span { width: 5px; height: 5px; border-radius: 9999px; background: currentColor; opacity: 0.25; animation: thinking-pulse 1.2s ease-in-out infinite; }
.thinking-dots span:nth-child(2) { animation-delay: 0.15s; }
.thinking-dots span:nth-child(3) { animation-delay: 0.3s; }
@keyframes thinking-pulse { 0%, 100% { opacity: 0.25; } 50% { opacity: 0.9; } }
@media (prefers-reduced-motion: reduce) { .thinking-dots span { animation: none; opacity: 0.5; } }
`

/**
 * The terminal. One dark scheme regardless of page theme — a terminal is its
 * own surface, and shells assume a dark ground. The 16-color palette is the
 * app's token set for the t-fg-N and t-bg-N classes from `@buddy/ansi`
 * (whose own rules are the preflight below this one). The toggle lives in the
 * toolbar so it leaves space for the composer at phone widths.
 */
const TERMINAL_PANEL = `
.terminal-panel, [data-terminal-font-preview] {
  --terminal-default-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
[data-terminal-font-preview] {
  box-sizing: border-box; max-inline-size: 100%; min-block-size: 94px;
  overflow-x: auto; margin: 0; padding: 10px 12px;
  border-radius: 6px; background: #16181f; color: #d7dae0;
}
[data-terminal-font-preview] .terminal-preview-prompt { color: #a8c6ff; }
[data-terminal-font-control] { background: var(--workspace-surface); color: inherit; }
.dark [data-terminal-font-settings] { color-scheme: dark; }
.terminal-panel {
  flex: 0 0 max(120px, var(--terminal-dock-height, 31dvh)); min-width: 0; overflow: hidden;
  background: #16181f; border-block-start: 1px solid rgb(255 255 255 / 16%);
  display: flex; flex-direction: column; position: relative;
  --t-color-0: #1c1e26; --t-color-1: #e05561; --t-color-2: #8cc265;
  --t-color-3: #d18f52; --t-color-4: #4aa5f0; --t-color-5: #c162de;
  --t-color-6: #42b3c2; --t-color-7: #d7dae0; --t-color-8: #5f6672;
  --t-color-9: #ff616e; --t-color-10: #a5e075; --t-color-11: #f0a45d;
  --t-color-12: #4dc4ff; --t-color-13: #de73ff; --t-color-14: #4cd1e0;
  --t-color-15: #ffffff;
}
[data-agent-login-terminal] { block-size: min(24rem, 55dvh); }
[data-terminal-resize] {
  display: grid; place-items: center; flex: 0 0 7px; cursor: ns-resize; touch-action: none;
}
[data-terminal-resize]::after {
  content: ''; width: 30px; height: 2px; border-radius: 2px; background: #687285;
}
[data-terminal-resize]:focus-visible { outline: 1px solid #8db1ee; outline-offset: -1px; }
[data-terminal-toolbar] {
  display: flex; align-items: center; justify-content: space-between; gap: 4px; padding-inline: 4px;
  color: #d7dae0; font-size: 12px; border-block-end: 1px solid rgb(255 255 255 / 16%);
}
[data-terminal-tabs] {
  display: flex; flex: 1; gap: 2px; min-width: 0; overflow-x: auto; scrollbar-width: thin;
}
[data-terminal-tabs] [role="tab"] {
  flex: 0 0 auto; padding-inline: 9px; min-height: 32px; border-block-end: 2px solid transparent;
  white-space: nowrap; font-size: 12px; color: #aeb4c1;
}
[data-terminal-tabs] [role="tab"]:hover,
[data-terminal-tabs] [role="tab"][aria-selected="true"] {
  background: rgb(255 255 255 / 7%); color: #f3f4f6;
}
[data-terminal-tabs] [role="tab"][aria-selected="true"] { border-block-end-color: #8db1ee; }
[data-terminal-tabs] [role="tab"]:focus-visible,
[data-terminal-pane-picker] button:focus-visible,
.terminal-host:focus-visible { outline: 1px solid #8db1ee; outline-offset: -2px; }
[data-terminal-toolbar] button:disabled,
[data-terminal-keys] button:disabled { opacity: .46; cursor: default; }
[data-terminal-restart-icon] { display: none; }
[data-terminal-activity] { white-space: nowrap; }
[data-terminal-toolbar] [data-terminal-keyboard-toggle] { display: none; }
[data-terminal-keyboard-input] {
  position: absolute; inset: 10px 10px auto auto; width: 2px; height: 2px;
  opacity: 0; pointer-events: none; font-size: 16px;
}
[data-terminal-keyboard-visible="true"] [data-workspace-lane]:has(> [data-terminal]) > :not([data-terminal]),
[data-terminal-keyboard-visible="true"] [data-terminal-resize] { display: none; }
[data-terminal-keyboard-visible="true"] .terminal-panel { flex: 1 1 0; }
[data-terminal-keys] {
  display: flex; flex: 0 0 auto; gap: 2px;
  padding-inline: 4px; border-block-start: 1px solid rgb(255 255 255 / 16%);
}
[data-terminal-key-scroll] {
  display: flex; flex: 1 1 auto; gap: 2px; min-width: 0; overflow-x: auto; scrollbar-width: none;
}
[data-terminal-keys] button {
  min-width: 44px; min-height: 44px; padding-inline: 5px; flex: 0 0 auto;
  color: #d7dae0; font: 12px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
}
[data-terminal-keys] button:enabled:active,
[data-terminal-keys] button[aria-pressed="true"],
[data-terminal-toolbar] [data-terminal-keyboard-toggle][aria-expanded="true"] {
  color: #eef1f7; background: #353e4f;
}
[data-terminal-keys] > button:first-of-type { border-inline-start: 1px solid rgb(255 255 255 / 16%); }
[data-terminal-keys] button:focus-visible { outline: 1px solid #8db1ee; outline-offset: -2px; }
[data-terminal-find]:not([hidden]) {
  display: flex; flex: 0 0 auto; gap: 2px; align-items: center; padding: 3px 4px;
  color: #d7dae0; border-block-end: 1px solid rgb(255 255 255 / 16%);
}
[data-terminal-find] input {
  flex: 1; min-width: 0; max-width: 24rem; min-height: 28px; margin-inline-end: auto; padding-inline: 8px;
  color: #f3f4f6; font-size: 12px; background: rgb(255 255 255 / 7%); border-radius: 5px;
}
[data-terminal-find] input:focus-visible { outline: 1px solid #8db1ee; outline-offset: -1px; }
[data-terminal-find] button:disabled { opacity: .46; }
@media (pointer: coarse) {
  [data-terminal-find] :is(input, button) { min-block-size: 44px; }
  [data-terminal-find] input { font-size: 16px; }
  [data-terminal-find] button { min-inline-size: 44px; }
}
[data-terminal-output] {
  display: flex; flex: 1; min-width: 0; min-height: 0; overflow: hidden;
}
[data-terminal-output][data-direction="rows"] { flex-direction: column; }
[data-terminal-pane] {
  display: flex; flex-direction: column; flex: 1 1 0; min-width: 0; min-height: 0;
}
@media (min-width: 48rem) {
  [data-terminal-output][data-direction="columns"] [data-terminal-pane] + [data-terminal-pane] {
    border-inline-start: 1px solid rgb(255 255 255 / 18%);
  }
  [data-terminal-output][data-direction="rows"] [data-terminal-pane] + [data-terminal-pane] {
    border-block-start: 1px solid rgb(255 255 255 / 18%);
  }
}
[data-terminal-pane-picker] {
  display: flex; flex: 0 0 auto; gap: 2px; align-items: center; overflow-x: auto;
  padding-inline: 4px; border-block-end: 1px solid rgb(255 255 255 / 12%);
}
[data-terminal-pane-picker] button {
  flex: 0 0 auto; padding-inline: 7px; min-height: 26px; color: #aeb4c1; font-size: 11px;
}
[data-terminal-pane-picker] button[aria-pressed="true"] { color: #edf2fb; background: rgb(141 177 238 / 14%); }
.terminal-host, [data-terminal-font-preview] {
  font: var(--terminal-font-size, 12px)/1.35 var(--terminal-font-family, var(--terminal-default-family));
  font-variant-ligatures: none;
}
.terminal-host {
  flex: 1; min-width: 0; min-height: 0; overflow: auto; padding: 8px 10px;
  color: #d7dae0;
}
[data-terminal-grid] { position: relative; white-space: pre; }
[data-terminal-cursor] {
  position: absolute; pointer-events: none; user-select: none;
  inset-block-start: calc(var(--terminal-cursor-row, 0) * 1lh);
  left: calc(var(--terminal-cursor-column, 0) * 1ch);
  inline-size: calc(var(--terminal-cursor-width, 1) * 1ch); block-size: 1lh;
  box-shadow: inset 0 0 0 1px #a8c6ff;
}
[data-cursor-paused="true"] [data-terminal-cursor] { display: none; }
:is(.terminal-host:focus, [data-keyboard-focus="true"]) [data-terminal-cursor] {
  box-shadow: none; background: #c8dbff; mix-blend-mode: difference;
}
:is(.terminal-host:focus, [data-keyboard-focus="true"]) [data-terminal-cursor][data-shape="bar"] { inline-size: 2px; }
:is(.terminal-host:focus, [data-keyboard-focus="true"]) [data-terminal-cursor][data-shape="underline"] {
  inset-block-start: calc((var(--terminal-cursor-row, 0) + 1) * 1lh - 2px);
  block-size: 2px;
}
@media (prefers-reduced-motion: no-preference) {
  :is(.terminal-host:focus, [data-keyboard-focus="true"]) [data-terminal-cursor][data-blink="true"] {
    animation: terminal-cursor-blink 1.2s step-end infinite;
  }
}
@keyframes terminal-cursor-blink { 50% { opacity: 0; } }
[data-terminal-link] { color: #a8c6ff; text-decoration: underline; text-underline-offset: 2px; }
[data-terminal-file] { cursor: pointer; }
[data-terminal-link]:focus-visible { outline: 1px solid #a8c6ff; outline-offset: 1px; }
[data-terminal-actions] {
  position: fixed; inset: auto; margin: 0; padding: 4px; min-inline-size: 152px;
  max-inline-size: calc(100vw - 16px); max-block-size: calc(100dvh - 16px); overflow-y: auto;
  color: #eef1f7; background: #242933; border: 1px solid #4a5260; border-radius: 7px;
  box-shadow: 0 8px 20px rgb(0 0 0 / 29%);
}
[data-terminal-actions]:popover-open { display: grid; }
[data-terminal-actions] button {
  min-height: 34px; padding-inline: 9px; text-align: start; font-size: 13px; border-radius: 4px;
}
[data-terminal-actions] button:enabled:hover,
[data-terminal-actions] button:focus-visible { background: #353e4f; }
[data-terminal-actions] button:disabled { color: #a7b1c0; }
[data-terminal-action-status] {
  position: absolute; inset: auto 8px 8px auto; max-inline-size: calc(100% - 16px); margin: 0;
  padding: 4px 8px; color: #eef1f7; background: #242933; border: 1px solid #4a5260; border-radius: 5px;
  font-size: 12px; pointer-events: none;
}
[data-terminal-text-dialog] {
  box-sizing: border-box; position: fixed; inset: 0; margin: auto; padding: 12px;
  width: min(34rem, calc(100vw - 24px)); max-height: calc(100dvh - 24px); overflow: auto;
  color: #eef1f7; background: #1b202a; border: 1px solid #4a5260; border-radius: 10px;
}
[data-terminal-text-dialog]::backdrop { background: rgb(0 0 0 / 55%); }
[data-terminal-text-heading] { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
[data-terminal-text-heading] h2 { font-size: 14px; font-weight: 650; }
[data-terminal-text-heading] button { min-height: 44px; padding-inline: 9px; font-size: 13px; }
[data-terminal-text-dialog] textarea {
  width: 100%; height: min(42dvh, 18rem); margin-block-start: 6px; padding: 8px;
  color: inherit; background: #11151e; border: 1px solid #4a5260; border-radius: 5px;
  font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre; resize: vertical;
}
[data-terminal-paste-dialog] h2 { margin: 0; font-size: 15px; font-weight: 650; }
[data-terminal-paste-dialog] p { margin: 4px 0 0; font-size: 13px; color: #bdc7d6; }
[data-terminal-paste-dialog] textarea {
  height: min(20dvh, 8rem); font-size: 16px; white-space: pre-wrap; overflow-wrap: anywhere;
}
[data-terminal-paste-actions] { display: flex; justify-content: flex-end; gap: 8px; margin-block-start: 8px; }
[data-terminal-paste-actions] button { min-height: 44px; padding-inline: 12px; border-radius: 5px; font-size: 13px; }
[data-terminal-paste-actions] button[type="submit"] { color: #10151e; background: #a8c6ff; font-weight: 600; }
[data-terminal-paste-actions] button:disabled { opacity: .5; }
@media (pointer: coarse) {
  [data-terminal-actions] button { min-height: 44px; }
  [data-terminal-paste-dialog] { inset-block: max(12px, env(safe-area-inset-top)) auto; }
  [data-terminal-toolbar] [data-terminal-keyboard-toggle] {
    display: grid; width: 44px; height: 44px; flex-basis: 44px;
  }
}
@media (max-width: 47.999rem) {
  [data-terminal-output] [data-terminal-pane]:not([data-active="true"]) { display: none; }
  [data-terminal-pane-picker] button { min-height: 36px; padding-inline: 10px; }
  [data-terminal-toolbar] .harness-icon-button { width: 34px; height: 36px; flex-basis: 34px; }
  [data-terminal-toolbar] [data-terminal-actions-trigger],
  [data-terminal-toolbar] [data-terminal-keyboard-toggle] { width: 44px; height: 44px; flex-basis: 44px; }
  [data-terminal-restart] { width: 34px; height: 36px; padding: 0; }
  [data-terminal-restart-icon] { display: inline-block; vertical-align: middle; }
  [data-terminal-restart-label] { display: none; }
  [data-terminal-tabs] [role="tab"] { max-inline-size: 100%; overflow: hidden; text-overflow: ellipsis; }
}
@media (max-width: 36rem) {
  [data-terminal-toolbar] {
    display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 4px;
  }
  [data-terminal-tabs] [role="tab"] { min-block-size: 44px; }
  [data-terminal-activity] { grid-column: 2; max-inline-size: 45vw; overflow: hidden; text-overflow: ellipsis; }
  [data-terminal-toolbar-controls] {
    grid-column: 1 / -1; flex-wrap: wrap; justify-content: space-between;
  }
  [data-terminal-toolbar-controls] :is(.harness-icon-button, [data-terminal-restart]) {
    inline-size: 44px; min-block-size: 44px; flex-basis: 44px;
  }
}
.terminal-toggle {
  display: grid; place-items: center; flex: 0 0 32px; height: 32px;
  border-radius: 6px; cursor: pointer;
}
/* The measuring ruler: laid out in the host's font so its box is the truth
  about cell size, but invisible and out of flow. */
.term-metric {
  position: absolute; visibility: hidden; white-space: pre;
}
`

export default {
  content: [
    './resources/views/**/*.{stx,html}',
    './resources/**/*.{stx,html}',
    './storage/framework/defaults/resources/views/**/*.{stx,html}',
    './storage/framework/defaults/resources/components/**/*.{stx,html}',
    './storage/framework/core/error-handling/src/views/**/*.{stx,html}',
  ],
  preflights: [
    { getCSS: () => HIDDEN_PIN },
    { getCSS: () => RESPONSIVE_SHELL },
    { getCSS: () => TRANSCRIPT_MARKDOWN },
    syntaxColors,
    { getCSS: () => TOOL_DOT },
    { getCSS: () => THINKING_DOTS },
    { getCSS: () => TERMINAL_PANEL },
    { getCSS: () => TERMINAL_CSS },
  ],
} satisfies Partial<CrosswindConfig>
