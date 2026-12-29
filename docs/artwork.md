# App Store artwork

The app and member images are original AI-generated photographs of fictional
fitness participants. They contain no SATS or Homey branding. The app image
depicts a group class; the member driver uses its own portrait on white.
The SVG app icon depicts a class calendar, and the driver icon depicts a member.

The widget picker uses original AI-generated conceptual artwork: a calendar,
three circular class markers, and a dumbbell. Both themes have a transparent
background. Keep them free of words, letters, numbers, dates, labels and UI
screenshots. The light theme uses a navy frame; the dark theme uses a pale frame
to stay visible in the picker. These are illustrations for the picker; the live
widget displays the member's class information.

Required export sizes:

| Asset | Small | Large | Extra large |
| --- | --- | --- | --- |
| App image | 250 × 175 | 500 × 350 | 1000 × 700 |
| Member image | 75 × 75 | 500 × 500 | 1000 × 1000 |
| Widget preview (each theme) | 1024 × 1024 | — | — |
| App and driver SVG icons | 960 × 960 canvas | — | — |

The widget previews were visually checked for text and screenshot content, and
Tesseract's sparse-text mode detected no text in either theme. When replacing
them, inspect both themes visually and optionally repeat the OCR check:

```bash
tesseract widgets/sats_classes/preview-light.png stdout --psm 11
tesseract widgets/sats_classes/preview-dark.png stdout --psm 11
```

OCR is an additional check; visual review is still required. Preserve the PNG
alpha channel and transparent margins when exporting previews.

See the [Homey App Store Guidelines](https://apps.developer.homey.app/app-store/guidelines),
sections 1.4–1.6 and 1.10. The reviewer email and the guidelines bundled with
Homey CLI 4.6.4 were used for this revision; that bundled copy was last synced
on 2026-06-29.
