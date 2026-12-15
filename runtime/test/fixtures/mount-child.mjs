// Runs inside `unshare -rm` (a private mount namespace) after the parent test set up bind mounts.
// Tries tool calls across them and prints the results as JSON.
import { createScope, runTool } from '@archie/runtime';

const [mode, botDir, ...calls] = process.argv.slice(2);
const out = {};
try {
  const scope = await createScope({ botDir, allowSharedFilesystem: mode === 'shared' });
  for (const c of calls) {
    const { name, input } = JSON.parse(c);
    out[`${name} ${input.path}`] = await runTool(scope, name, input);
  }
  await scope.close();
} catch (err) {
  out.error = err.message;
}
console.log(JSON.stringify(out));
