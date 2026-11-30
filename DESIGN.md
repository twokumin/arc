---
name: ARC
tokens:
  color:
    canvas: "#151613"
    surface: "#171E24"
    border: "rgba(222, 236, 245, .13)"
    border-strong: "rgba(222, 236, 245, .22)"
    text: "#F3F0E7"
    text-soft: "#D3CEC1"
    accent-lime: "#DCE49F"
    time-focus-blue: "#9DEAFF"
  typography:
    font-family: "Manrope, 'Noto Sans JP', sans-serif"
    body-size: "15px"
    action-label-size: "14px"
    time-format: "24-hour (HH:mm)"
  spacing:
    base: "4px"
    scale: ["4px", "8px", "12px", "16px", "24px", "32px"]
  layout:
    approach: "mobile-first, single-column"
    timeline: "horizontal 00:00–24:00 scale followed by a chronological log"
  interaction:
    minimum-target: "48px"
    focus-outline: "3px solid #9DEAFF"
    focus-offset: "3px"
  motion:
    state-feedback: "120ms ease-out"
    reduced-motion: "disable non-essential animation and transition"
---

# ARC design rationale

## Purpose

ARC is a quiet instrument for noticing how a day was spent. Keep the interface focused on starting an activity, reviewing the day, and understanding recorded time. Avoid rankings, streak pressure, and decorative score inflation.

## Color and type

Use the charcoal canvas and near-flat surface to keep attention on the timeline and activity labels. Separate content with spacing and a fine border instead of layered cards or gradients. Reserve lime for live activity, the selected state, and the primary action; use the cool blue for time markers and the keyboard focus ring. Keep essential text high-contrast and use Japanese for action labels.

## Timeline and layout

Show the full day from 00:00 to 24:00 on one horizontal scale. Place the ARC total immediately above it. Put names, start and end times, and any manual or edited status in a chronological list below. Make each finished record row an edit control.

## Interaction and accessibility

Keep the primary flow one tap: activity buttons start immediately and settings remain secondary. Make primary touch targets at least 48px high; keep icon-only controls at least 48px square and give each one an accessible Japanese label. Show a clear keyboard-focus outline, and honor reduced-motion preferences by removing non-essential motion while retaining immediate state feedback.

## Data and scoring boundaries

Local storage is suitable only for the single-device prototype; do not present it as account recovery or cross-user synchronization. Award one ARC per five eligible minutes. Group or event multipliers need a shared backend before they can be treated as authoritative.
