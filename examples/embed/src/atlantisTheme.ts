import type { OrcaTheme } from "@lordbagel42/orca-react";

// The Hack Club Atlantis reviewer theme ("dark oceanic"). Each token follows the page's own --oc-*
// variable when the page defines it, and falls back to the same color when it does not.
export const atlantisTheme: OrcaTheme = {
  "bg-stage": "var(--oc-bg, #0b1724)",
  "bg-frame": "#0d1a28",
  "bg-panel": "var(--oc-surface, #111f30)",
  "bg-surface": "var(--oc-surface-2, #17273a)",
  "bg-hover": "#1d3148",
  "bg-active": "#223a54",
  "border-subtle": "var(--oc-line, #203549)",
  "border-default": "var(--oc-line-2, #2c4560)",
  "border-strong": "#3b5a7a",
  "text-primary": "var(--oc-ink, #e7eff7)",
  "text-secondary": "var(--oc-ink-2, #a4b9cd)",
  "text-muted": "var(--oc-ink-3, #6f889e)",
  accent: "var(--oc-btn, #1f74be)",
  "accent-hover": "var(--oc-btn-2, #2a86d4)",
  "accent-fg": "var(--oc-on-accent, #ffffff)",
  "accent-text": "var(--oc-tide, #4aa3e8)",
  "accent-tint": "var(--oc-tide-soft, #12283c)",
  success: "var(--oc-good, #3cc79e)",
  warning: "var(--oc-warn, #e2ab52)",
  danger: "var(--oc-bad, #f0776d)",
  "danger-text": "var(--oc-bad-strong, #ff9a93)",
  info: "var(--oc-lagoon, #2fb8c4)",
  scrim: "var(--oc-scrim, rgba(2, 7, 13, 0.72))",
  "shadow-lg": "var(--oc-shadow-modal, 0 24px 60px rgba(0, 0, 0, 0.6))",
  "viewport-top": "#14263a",
  "viewport-middle": "#0f1d2d",
  "viewport-bottom": "#0a141f",
  // The model color before slicing: a project color, so a plain hex value, not a page variable.
  filament: "#4aa3e8",
  "radius-md": "8px",
  "radius-lg": "10px",
  "radius-xl": "var(--oc-radius, 12px)",
};
