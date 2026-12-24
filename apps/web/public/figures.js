// The drawn figures: one for each of a person's bots, and the machine they live on. Fixed drawings, no outside input.
const INK = '#1d1430';
const eye = (x, y, r) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#fff"/><circle cx="${x + r * 0.25}" cy="${y + r * 0.1}" r="${r * 0.52}" fill="${INK}"/>`;
const smile = (x, y, w) => `<path d="M${x - w / 2} ${y}q${w / 2} ${w * 0.55} ${w} 0" fill="none" stroke="${INK}" stroke-width="5" stroke-linecap="round"/>`;
const svg = (legsY, body) => `<svg viewBox="0 0 200 220" aria-hidden="true"><path d="M74 ${legsY}v26h12M118 ${legsY}v26h12" fill="none" stroke="currentColor" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>${body}</svg>`;
const computer = (face, light) => svg(184, `<rect x="22" y="42" width="156" height="146" rx="26" fill="#fff6e6"/><rect x="42" y="62" width="116" height="74" rx="14" fill="${INK}"/>${face}<path d="M52 162h52" stroke="${INK}" stroke-width="7" stroke-linecap="round"/><circle cx="146" cy="162" r="8" fill="${light}"/>`);

const page = svg(184, `<path d="M36 26a12 12 0 0 1 12-12H128L166 52V176a12 12 0 0 1-12 12H48a12 12 0 0 1-12-12Z" fill="#fff6e6"/><path d="M128 14V40a12 12 0 0 0 12 12h26Z" fill="${INK}"/>${eye(80, 84, 14)}${eye(122, 84, 14)}${smile(101, 110, 26)}<path d="M62 144h78M62 162h50" stroke="${INK}" stroke-width="6" stroke-linecap="round"/>`);
const sun = svg(180, `<g stroke="#ffd23f" stroke-width="13" stroke-linecap="round"><path d="M100 10v18M36 36l13 13M164 36l-13 13M8 100h18M174 100h18"/></g><path d="M30 112a70 70 0 0 1 140 0v62a10 10 0 0 1-10 10H40a10 10 0 0 1-10-10Z" fill="#ffd23f"/>${eye(78, 108, 15)}${eye(124, 108, 15)}${smile(101, 138, 34)}`);
const lookout = svg(184, `<path d="M100 22V8" stroke="currentColor" stroke-width="7" stroke-linecap="round"/><circle cx="100" cy="8" r="6" fill="currentColor"/><path d="M42 84a58 58 0 0 1 116 0v94a10 10 0 0 1-10 10H52a10 10 0 0 1-10-10Z" fill="#f3e9ff"/>${eye(100, 88, 36)}${smile(100, 146, 26)}`);

export const machine = computer('<circle cx="80" cy="98" r="9" fill="#fff"/><circle cx="120" cy="98" r="9" fill="#fff"/>', INK);
export const asleep = computer('<path d="M70 100h20M110 100h20" stroke="#fff" stroke-width="6" stroke-linecap="round"/>', INK);
export const oops = computer('<path d="M70 92l18 14M88 92l-18 14M112 92l18 14M130 92l-18 14" stroke="#fff" stroke-width="6" stroke-linecap="round"/>', '#ff6a45');
/** In the order a person's bots were made. */
export const bots = [{ figure: page, colour: 'lilac' }, { figure: sun, colour: 'coral' }, { figure: lookout, colour: 'mint' }];

const line = (d, w = 6, colour = INK) => `<path d="${d}" fill="none" stroke="${colour}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
const pair = (y, r = 14, x = 100, gap = 42) => eye(x - gap / 2, y, r) + eye(x + gap / 2, y, r);
const cat = svg(184, `<path d="M36 34l40 24h48l40-24v110a44 44 0 0 1-44 44H80a44 44 0 0 1-44-44Z" fill="#ffb067"/>${pair(104, 16, 100, 52)}<path d="M92 128h16l-8 9Z" fill="${INK}"/>${line('M86 146q7 7 14-2q7 9 14 2M34 126l-18-5M34 142l-18 4M166 126l18-5M166 142l18 4', 5)}`);
const ghost = svg(180, `<path d="M38 92a62 62 0 0 1 124 0v94l-21-15-20 15-21-15-21 15-20-15-21 15Z" fill="#fff"/>${pair(90, 15)}<ellipse cx="100" cy="128" rx="10" ry="13" fill="${INK}"/><circle cx="62" cy="116" r="8" fill="#ffb3c7"/><circle cx="138" cy="116" r="8" fill="#ffb3c7"/>`);
const mug = svg(184, `${line('M86 34q-9-10 0-20M118 34q-9-10 0-20', 6, 'currentColor')}<path d="M142 84h16a26 26 0 0 1 0 60h-16" fill="none" stroke="#fff6e6" stroke-width="14"/><path d="M30 54h118v104a30 30 0 0 1-30 30H60a30 30 0 0 1-30-30Z" fill="#fff6e6"/><path d="M30 54h118v16H30Z" fill="#7a4326"/>${pair(106, 14, 89)}${smile(89, 132, 28)}`);
const cactus = svg(186, `<path d="M58 106H44a16 16 0 0 1-16-16V74M142 92h14a16 16 0 0 0 16-16V60" fill="none" stroke="#2f9e6b" stroke-width="22" stroke-linecap="round"/><path d="M56 62a44 44 0 0 1 88 0v92H56Z" fill="#2f9e6b"/>${pair(78, 14, 100, 40)}${smile(100, 104, 26)}<path d="M44 140h112l-10 42a8 8 0 0 1-8 6H62a8 8 0 0 1-8-6Z" fill="#ff8f5e"/><circle cx="100" cy="18" r="11" fill="#ff7fae"/>`);
const bulb = svg(186, `<path d="M100 12a64 64 0 0 1 36 117v23H64v-23A64 64 0 0 1 100 12Z" fill="#fff2a8"/>${pair(76, 15)}${smile(100, 104, 30)}<path d="M64 146h72v30a12 12 0 0 1-12 12H76a12 12 0 0 1-12-12Z" fill="${INK}"/>${line('M66 162h68', 5, '#fff6e6')}`);
const rocket = svg(172, `<path d="M56 116l-30 34v30l34-14ZM144 116l30 34v30l-34-14Z" fill="#e5484d"/><path d="M100 4c34 26 48 62 48 100 0 28-6 52-14 72H66c-8-20-14-44-14-72 0-38 14-74 48-100Z" fill="#fff"/><path d="M100 4c14 11 25 24 33 40H67c8-16 19-29 33-40Z" fill="#e5484d"/>${pair(90, 15, 100, 40)}${smile(100, 118, 26)}${line('M80 152h40', 6)}`);
const clock = svg(184, `<path d="M40 40a22 22 0 0 1 34-17M160 40a22 22 0 0 0-34-17" fill="none" stroke="#e5484d" stroke-width="15" stroke-linecap="round"/><circle cx="100" cy="112" r="78" fill="#4d8dff"/><circle cx="100" cy="112" r="60" fill="#fff"/>${line('M100 60v8M100 156v8M48 112h8M144 112h8', 6)}${pair(106, 13, 100, 38)}${smile(100, 130, 26)}`);
const mushroom = svg(184, `<path d="M62 104h76v66a18 18 0 0 1-18 18H80a18 18 0 0 1-18-18Z" fill="#fff6e6"/><path d="M16 104a84 84 0 0 1 168 0 10 10 0 0 1-10 10H26a10 10 0 0 1-10-10Z" fill="#e5484d"/><circle cx="62" cy="72" r="14" fill="#fff"/><circle cx="108" cy="48" r="15" fill="#fff"/><circle cx="148" cy="82" r="12" fill="#fff"/>${pair(136, 12, 100, 36)}${smile(100, 158, 22)}`);
const moon = svg(180, `<path d="M128 16a88 88 0 1 0 50 122A74 74 0 0 1 128 16Z" fill="#fff2a8"/>${pair(110, 13, 74, 38)}${smile(76, 136, 26)}<path d="M160 44l5 13 13 5-13 5-5 13-5-13-13-5 13-5Z" fill="#fff"/>`);
const letter = svg(172, `<rect x="16" y="50" width="168" height="126" rx="16" fill="#fff6e6"/>${line('M22 60l78 56 78-56', 7)}<circle cx="164" cy="50" r="17" fill="#e5484d"/>${pair(132, 13, 100, 40)}${smile(100, 154, 22)}`);
const cloud = svg(168, `<path d="M52 172a38 38 0 0 1-6-75 54 54 0 0 1 104-14 45 45 0 0 1 2 89Z" fill="#fff"/>${pair(116, 15)}${smile(100, 142, 30)}`);
const toast = svg(184, `<path d="M38 92a34 34 0 0 1 14-64h96a34 34 0 0 1 14 64v84a12 12 0 0 1-12 12H50a12 12 0 0 1-12-12Z" fill="#b8692f"/><path d="M52 84a22 22 0 0 1 6-42h84a22 22 0 0 1 6 42v84a6 6 0 0 1-6 6H58a6 6 0 0 1-6-6Z" fill="#ffd9a0"/>${pair(98, 15)}${smile(100, 126, 30)}`);

/** Together, over Connections: the ones that stand out on its yellow. */
export const crew = [page, cat, machine, lookout].join('');

/**
 * The pictures a person can give a bot. src/avatars/<name>.png is the same drawing as a see-through 512x512 PNG (this viewBox
 * widened to -30 -20 260 260, with INK as the text colour): draw it again when one changes here.
 */
export const avatars = {
  page: ['Page', page], sun: ['Sun', sun], lookout: ['Lookout', lookout], computer: ['Computer', machine],
  cat: ['Cat', cat], ghost: ['Ghost', ghost], mug: ['Mug', mug], cactus: ['Cactus', cactus],
  bulb: ['Light bulb', bulb], rocket: ['Rocket', rocket], clock: ['Clock', clock], mushroom: ['Mushroom', mushroom],
  moon: ['Moon', moon], letter: ['Letter', letter], cloud: ['Cloud', cloud], toast: ['Toast', toast],
};
/** What can go behind them. The same in light and dark: it becomes part of the picture. */
export const backgrounds = { lilac: ['Lilac', '#b7a2ff'], coral: ['Coral', '#ff7a59'], mint: ['Mint', '#5fd0a5'], sun: ['Yellow', '#ffc83a'], sky: ['Sky blue', '#8fd0ff'], pink: ['Pink', '#ffa8cf'] };
