# Frame assets (BETWEEN TAKES)

| File | Use |
|---|---|
| `between-takes-2x6-overlay.png` | Print overlay for Admin upload — canvas `600×1800`, transparent photo holes |
| `between-takes-strip-preview.png` | Marketing / sample strip mock (also at `web/kiosk/public/between-takes/strip-preview.png`) |

Layout preset key: `2x6-between-takes-3cut` in `src/server/defaults.mjs`.

Regenerate overlay:

```bash
node scripts/generate-between-takes-overlay.mjs
```
