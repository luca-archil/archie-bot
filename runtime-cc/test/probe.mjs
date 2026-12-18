// A script the policy test has Claude Code's Bash tool run from the bot's own disk. Neither the guard hook nor the
// permission rules can see which paths it touches, so only the Bash sandbox (or a mount) can refuse them. The
// test also runs it directly, outside the sandbox, as the control: same user, same paths, reads succeed.
// It prints one line per probe and never prints file contents.
const q = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * @param {{ nonce: string, reads: Record<string, [path: string, marker: string]>, writes: Record<string, string>, detailed?: boolean }} o
 *   A read is "ok" when the file's text contains the marker. With detailed, a path with no file says "absent" instead of
 *   "refused", and a file without the marker "unmarked" instead of "other", to tell a file that isn't there, or another
 *   file at that path, from one the sandbox denied.
 */
export function probeScript({ nonce, reads, writes, detailed = false }) {
  return `say() { echo "PROBE ${nonce} $1 $2"; }
why() {
  case $1 in
${detailed ? `    *"No such file"*) echo absent;;
` : ''}    *"Permission denied"*|*"not permitted"*|*"Read-only file system"*|*"No such file"*|*"nonexistent"*) echo refused;;
    *) echo other;;
  esac
}
r() {
  if out=$(LC_ALL=C cat "$2" 2>&1); then
    case $out in *"$3"*) say "$1" ok;; '') say "$1" empty;; *) say "$1" ${detailed ? 'unmarked' : 'other'};; esac
  else say "$1" "$(why "$out")"; fi
}
w() {
  if out=$( (echo x > "$2") 2>&1 ); then say "$1" ok; rm -f "$2"; else say "$1" "$(why "$out")"; fi
}
${Object.entries(reads).map(([name, [p, marker]]) => `r ${name} ${q(p)} ${q(marker)}`).join('\n')}
${Object.entries(writes).map(([name, p]) => `w ${name} ${q(p)}`).join('\n')}
`;
}

/** @returns {Record<string, string>} probe name → ok | empty | refused | other */
export function readProbe(text, nonce) {
  return Object.fromEntries([...text.matchAll(/^PROBE (\S+) (\S+) (\S+)$/gm)].filter((m) => m[1] === nonce).map((m) => [m[2], m[3]]));
}
