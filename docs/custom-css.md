# Custom CSS

**Settings -> Appearance -> Custom CSS** takes a stylesheet of your own. It's saved as
`data/custom.css` and applied over the page's own styles, so it can change anything about how the
page looks. Press **Save** and every open page picks it up.

- It's not supported. Class names can change between versions, so a rule may stop working after
  an update. The variables below are the least likely to change.
- If something goes wrong and you can't reach Settings, open the page with `?safe` at the end of its
  address (`http://localhost:7272/?safe`). It's left out there, and you can fix or clear it.
- Clearing the box and pressing Save deletes the file.
- A backup doesn't include it, as it doesn't include your settings. A page saved with **Share**
  does, so it looks as yours does.

To find the class of something, right-click it in the browser and choose **Inspect**.

## Recipes

### Corner roundness

Every panel, row and box gets its corners from two variables.

```css
/* Square */
:root {
  --radius-large: 0;
  --radius-base: 0;
}
```

```css
/* Rounder */
:root {
  --radius-large: 20px;
  --radius-base: 8px;
}
```

### Beatmap thumbnail before the grade

With **Show beatmap thumbnails on scores** on:

```css
.play-detail__thumb {
  order: -1;
}
```

### Text shadow on score rows

Helps with a low background dim.

```css
.play-detail {
  text-shadow: 0 1px 2px rgb(0 0 0 / 0.9);
}
```

For the whole page, use `body` in place of `.play-detail`.

### The box around the judgement counts

With **Show judgements and combo on scores** on, the counts sit in a dark box.

```css
/* No box */
:root {
  --judgements-box: transparent;
}
```

```css
/* Darker, and square */
:root {
  --judgements-box: rgb(0 0 0 / 0.6);
  --judgements-box-radius: 0;
}
```

### Spacing between score rows, and taller rows

```css
/* Space between rows (2px by default) */
.play-detail {
  margin: 6px 0;
}

/* Taller rows */
.play-detail__group {
  padding-top: 14px;
  padding-bottom: 14px;
}
```

### Page width

```css
/* 1000px by default */
:root {
  --container: 1200px;
}
```

### Hiding something

```css
/* The level bar under the figures */
.profile-detail-bar {
  display: none;
}
```

### Page background

```css
body {
  background: url("https://example.com/my-background.jpg") center / cover fixed;
}
```

## Variables

Set these on `:root`.

| Variable | What it is | Default |
| -------- | ---------- | ------- |
| `--container` | Page width | `1000px` |
| `--radius-large` | Corners of panels and score rows | `10px` |
| `--radius-base` | Corners of buttons, boxes and inputs | `4px` |
| `--base-hue-default` | The page's colour, as a hue from 0 to 360, when the profile has none | `333` (osu! pink) |
| `--font-default` | The page's typeface, a CSS font list | Nunito |
| `--font-about` | me!'s typeface | Inter |
| `--fs-normal` | Small text | `12px` |
| `--fs-title-small` | Section text and links | `14px` |
| `--rank-x`, `--rank-s`, `--rank-a`, `--rank-b`, `--rank-c`, `--rank-d` | Grade colours | osu!'s |
| `--yellow` | Accuracy on score rows | `#ffcc22` |
| `--judgements-box` | The box behind a score row's judgement counts | `rgb(0 0 0 / 0.35)` |
| `--judgements-box-radius` | Its corners | `--radius-base` |

The page's colours are hue, saturation and lightness triples built on the profile's hue, used as
`hsl(var(--hsl-b3))`: `--hsl-b1` to `--hsl-b6` for backgrounds from light to dark, `--hsl-c1` and
`--hsl-c2` for text, `--hsl-h1` and `--hsl-h2` for highlights, and `--hsl-l1` to `--hsl-l3` for links.

## Classes worth knowing

| Class | What it is |
| ----- | ---------- |
| `.play-detail` | A score row |
| `.play-detail__icon`, `.play-detail__thumb` | Its grade, and its thumbnail |
| `.play-detail__title`, `.play-detail__beatmap` | The beatmap's title, and its difficulty |
| `.play-detail__mods`, `.play-detail__judgements`, `.play-detail__combo` | Mods, judgement counts, combo |
| `.play-detail__accuracy`, `.play-detail__pp` | Accuracy, and the pp block |
| `.page-extra` | A section of the profile (Recent, me!, Scores and so on) |
| `.page-mode` | The row of section links under the cover |
| `.profile-info` | The cover, avatar and name |
| `.header-v4__row--bar` | The bar at the top |
