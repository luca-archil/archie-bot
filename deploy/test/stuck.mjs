// A program that is told to stop and doesn't.
import { stopWithLauncher } from '@archie/core';

stopWithLauncher({ afterMs: 200 });
process.on('SIGTERM', () => process.stdout.write('told to stop\n'));
setInterval(() => {}, 1000);
process.send('ready');
