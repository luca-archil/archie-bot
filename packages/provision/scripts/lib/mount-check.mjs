// Every command the gate and the repro send into their sandbox first looks, from the inside, at which Archil disks
// are mounted, and runs only if this run created all of them. Archil changes mounts only through a stop and a start,
// which ends the command too, so the check and the work see the same disks.
//
// Inside a sandbox, /proc/self/mountinfo shows each disk as e.g. "... - fuse.archil dsk-0123[aws-us-west-2] rw,...".
// That is something we observed, not something Archil documents: if it looks different, nothing runs.

/** Exit code of a command that was not run because of its mounts. */
export const MOUNTS_REFUSED = 97;

// $1: the mountinfo file, $2: our disk ids, separated by spaces, then the command. Its variables are named so that
// they can't change one the command gets. A mount's type follows the first " - "; spaces in paths are escaped there.
const SCRIPT = `
_amc_no() { echo "mount check: $1; the command was not run" >&2; exit ${MOUNTS_REFUSED}; }
_amc_n=0
while IFS= read -r _amc_line || [ -n "$_amc_line" ]; do
  case $_amc_line in *" - "*) ;; *) _amc_no "unreadable line: $_amc_line" ;; esac
  _amc_rest=\${_amc_line#* - }
  case $_amc_rest in "fuse.archil "*) ;; fuse.archil) _amc_no "unreadable line: $_amc_line" ;; *) continue ;; esac
  _amc_src=\${_amc_rest#* }
  _amc_src=\${_amc_src%% *}
  _amc_id=\${_amc_src%%\\[*}
  case $_amc_src in dsk-?*\\[*\\]) ;; *) _amc_no "unreadable disk: $_amc_src" ;; esac
  case $_amc_id in *[!A-Za-z0-9-]*) _amc_no "unreadable disk: $_amc_src" ;; esac
  case " $2 " in *" $_amc_id "*) _amc_n=$((_amc_n + 1)) ;; *) _amc_no "$_amc_id is not a disk of this run" ;; esac
done < "$1"
[ "$_amc_n" -gt 0 ] || _amc_no "no Archil disk found"
shift 2
exec "$@"
`;

/** @param {string[]} ours  disk ids  @param {string[]} argv */
export const checkedArgv = (ours, argv, file = '/proc/self/mountinfo') => ['/bin/sh', '-c', SCRIPT, 'mount-check', file, ours.join(' '), ...argv];
/** The command inside a checked one, for fakes. */
export const uncheckedArgv = (argv) => argv.slice(checkedArgv([], []).length);

/**
 * The adapter with every command checked. Our disks are the ones created through it. The first refused command is
 * the last one sent: its sandbox is stopped, by our recorded id, and later commands, starts and resumes throw here (the
 * provisioner may not pass the first error on). Deleting still works.
 *
 * The provisioner can also take the stopped sandbox as proof that a run ended, and report that run's earlier success. So
 * a script's own verdict must ask mountProblem() at its very end: null only if every command sent was seen to pass.
 */
export function withMountCheck(api) {
  const ours = [];
  let refused = null;
  let unseen = 0; // commands sent whose exit code never came back: one of them may have been refused
  return {
    ...api,
    mountProblem: () => refused?.message ?? (unseen ? `mount check: no exit code seen for ${unseen} command(s)` : null),
    startSandbox: async (...a) => { if (refused) throw refused; return api.startSandbox(...a); },
    resumeSandbox: async (...a) => { if (refused) throw refused; return api.resumeSandbox(...a); },
    async createDisk(spec) {
      const disk = await api.createDisk(spec);
      ours.push(disk.id);
      return disk;
    },
    async run(id, argv, opts) {
      if (refused) throw refused;
      unseen++;
      const proc = await api.run(id, checkedArgv(ours, argv), opts);
      let seen = false;
      return {
        ...proc,
        async wait() {
          const r = await proc.wait();
          if (!seen && Number.isInteger(r.exitCode)) { seen = true; unseen--; }
          if (r.exitCode !== MOUNTS_REFUSED) return r;
          refused ??= new Error(`mount check: sandbox ${id} doesn't show only this run's disks; no more commands are sent`);
          await api.stopSandbox(id); // so cleanup can tell nothing runs there without another command
          throw refused;
        },
      };
    },
  };
}
