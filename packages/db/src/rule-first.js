// Changing a rule puts a new one in its place (apps/web/src/own-rules.js). What the old one has done counts for it as well: an app can be sent the same message
// again, and a change doesn't begin a new hour.
import { lockAll } from './rule-pass.js';
import { RULE_ROUTINES, ruleFireSql } from './rules.js';
import { routineGrantsSql } from './runtime.js';

const fires = (o) => ruleFireSql(undefined, { judged: true, passes: true, ...o }).replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');

/** Migration 0095. */
export const ruleFirstSql = () => `${lockAll(['LOCK TABLE triggers IN ACCESS EXCLUSIVE MODE;'])}

-- The first of the rules that took each other's place. Null: it is that one. No reference, as the first one is gone.
ALTER TABLE triggers ADD COLUMN first_id uuid, ADD CONSTRAINT triggers_first_check CHECK (first_id IS NULL OR kind = 'rule');

-- As before, but each message once for all of them, and they share the limit for an hour (packages/db/src/rules.js).
${fires({ firsts: true })}

${routineGrantsSql(RULE_ROUTINES)}`;

/** Undoing it: each rule counts for itself again, and no rule goes. */
export const ruleFirstUndoSql = () => `${lockAll(['LOCK TABLE triggers IN ACCESS EXCLUSIVE MODE;'])}
${fires()}

${routineGrantsSql(RULE_ROUTINES)}
ALTER TABLE triggers DROP COLUMN first_id;
`;
