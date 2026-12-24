/**
 * A typed colour to the hue it has, for the profile colour (1-360, as osu!'s own setting is).
 *
 * The browser reads the colour, so whatever CSS takes works: hex, rgb(), hsl(), oklch(), a name.
 * Hex without its # and bare "51, 102, 255" are taken as well, as other programs copy them so.
 */

/** The hue of an 8-bit colour, or null for a grey, which has none. */
export function hueOfRgb(r, g, b) {
  const max = Math.max(r, g, b);
  const span = max - Math.min(r, g, b);
  if (span === 0) return null;
  const sector = max === r ? ((g - b) / span + 6) % 6 : max === g ? (b - r) / span + 2 : (r - g) / span + 4;
  return Math.round(sector * 60) || 360;
}

/** What was typed, as CSS writes it. */
export function cssColour(text) {
  const typed = text.trim();
  if (/^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(typed)) return `#${typed}`;
  if (/^\d{1,3}(?:\s*,\s*|\s+)\d{1,3}(?:\s*,\s*|\s+)\d{1,3}$/.test(typed)) return `rgb(${typed.split(/[\s,]+/).join(', ')})`;
  return typed;
}

let pixel = null;

/** The hue of a typed colour, or null when it is not a colour or is a grey. */
export function hueOfColour(text) {
  const colour = cssColour(text);
  if (!colour) return null;
  pixel ??= new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
  // A canvas ignores what it cannot read, so only a colour gives the same answer from both.
  const read = ['#000', '#fff'].map((start) => {
    pixel.fillStyle = start;
    pixel.fillStyle = colour;
    return pixel.fillStyle;
  });
  if (read[0] !== read[1]) return null;
  pixel.clearRect(0, 0, 1, 1);
  pixel.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = pixel.getImageData(0, 0, 1, 1).data;
  return a === 0 ? null : hueOfRgb(r, g, b);
}
