/** A bot's picture from archie's own drawings: one of ours on one of our colours, so nothing sent in is ever decoded here. */
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { avatars, backgrounds } from '../public/figures.js';

/** The one a bot gets by itself: by its place among its owner's bots, so that they differ. */
export const defaultDrawing = (place) => {
  const [figures, colours] = [Object.keys(avatars), Object.keys(backgrounds)];
  return { figure: figures[place % figures.length], background: colours[place % colours.length] };
};

/**
 * The SHA-256 of every picture drawnAvatar makes, by drawing and colour. With these the database itself finds which drawing a kept
 * picture is, and no picture is opened for it. A test holds them to the drawings.
 */
export const drawnSums = Object.entries(JSON.parse(readFileSync(new URL('./avatars/sums.json', import.meta.url))))
  .flatMap(([figure, sums]) => Object.entries(sums).map(([background, sum]) => ({ figure, background, sum })));

/** @returns {Buffer|null}  a 512x512 PNG, or null if there is no such drawing or colour */
export function drawnAvatar(figure, background) {
  if (!Object.hasOwn(avatars, String(figure)) || !Object.hasOwn(backgrounds, String(background))) return null;
  const png = PNG.sync.read(readFileSync(new URL(`./avatars/${figure}.png`, import.meta.url)));
  const behind = [1, 3, 5].map((i) => parseInt(backgrounds[background][1].slice(i, i + 2), 16));
  for (let at = 0; at < png.data.length; at += 4) {
    const a = png.data[at + 3] / 255;
    for (let c = 0; c < 3; c++) png.data[at + c] = Math.round(png.data[at + c] * a + behind[c] * (1 - a));
    png.data[at + 3] = 255;
  }
  return PNG.sync.write(png, { colorType: 2 });
}
