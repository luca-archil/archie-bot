// Deletes what is in the files the owner sent on archie's page once nothing is to be done with their message any more (page_files_sweep in packages/db).
// A step of its own: nothing here waits for Slack or Discord.
import { dbError } from '@archie/db';

const EVERY_MS = 2000;

/** @type {import('@archie/core').CreateStep} */
export default function createPageFilesStep({ db, log }) {
  let busy = null;
  let at = 0;
  return {
    name: 'page-files',
    async tick() {
      if (busy || Date.now() < at) return;
      at = Date.now() + EVERY_MS;
      busy = db.query('SELECT page_files_sweep()').catch((err) => log('files not deleted', dbError(err))).finally(() => { busy = null; });
    },
  };
}
