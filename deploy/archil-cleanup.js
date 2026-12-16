// The only CLI entry point that can delete hosting resources.
import { confirmedArgument, runHostingOperation } from './archil-operator.js';

async function main([action, settingsFile, recordFile, ...rest]) {
  if (!['plan', 'apply'].includes(action) || !settingsFile || !recordFile || (action === 'plan' && rest.length)) {
    throw new Error('Invalid cleanup command');
  }
  const result = await runHostingOperation({
    action: 'cleanup', settingsFile, recordFile, planOnly: action === 'plan',
    confirmed: action === 'apply' ? confirmedArgument(rest) : undefined,
    operate: ({ guard, state }) => guard.cleanup(state),
  });
  if (result) console.log(JSON.stringify(result, null, 2));
}

main(process.argv.slice(2)).catch(() => {
  console.error('Test cleanup refused or incomplete. Check the confirmed plan and recorded IDs before retrying.');
  process.exitCode = 1;
});
