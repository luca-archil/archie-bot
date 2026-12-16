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
