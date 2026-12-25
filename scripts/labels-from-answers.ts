/**
 * Easy, medium and hard from players' answers (harness.labels.ts), by hand. Dry run unless --write: a dry run does the
 * same work and takes it back. Prints counts only.
 *
 *   npx tsx scripts/labels-from-answers.ts --target local|staging|production [--most 300] [--write]
 *   npx tsx scripts/labels-from-answers.ts --target … --undo --from 2026-12-26T00:00:00Z --to 2026-12-26T06:00:00Z [--write]
 *
 * Without --undo: corrects Kick Off now. --most: how many labels may change, when the nightly run says it is too many and
 * a person has looked at why. --undo puts back what the nightly runs changed between two moments, questions and Tic Tac
 * Toe boards; both must be off in HQ first (HQ, Content, Agents: Kick Off labels, Board labels), or the same labels come
 * back the next night.
 */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import postgres from 'postgres';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';

const { values } = parseArgs({ options: { target: { type: 'string' }, most: { type: 'string' }, undo: { type: 'boolean' }, from: { type: 'string' }, to: { type: 'string' }, write: { type: 'boolean' } } });
const wanted = values.target as PistasSeedTarget;
if (!SEED_TARGETS.includes(wanted)) throw new Error('--target must be local, staging or production');
if (values.undo ? values.most !== undefined : values.from !== undefined || values.to !== undefined) throw new Error('--most goes without --undo, --from and --to only with it');
const most = values.most === undefined ? undefined : Number(values.most);
if (most !== undefined && (!Number.isInteger(most) || most < 1)) throw new Error('--most must be a whole number above 0');
const moment = (text: string | undefined, name: string): Date => {
  const at = new Date(text ?? '');
  if (Number.isNaN(at.getTime())) throw new Error(`--${name} must be a time like 2026-12-26T00:00:00Z`);
  return at;
};
const span = values.undo ? { from: moment(values.from, 'from'), to: moment(values.to, 'to') } : null;
const target = resolvePistasSeedTarget(process.env.DATABASE_URL, wanted);
const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
const { BOARD_LABELS, correctKickOff, KICKOFF_LABELS, undoLabels } = await import('../src/modules/harness/harness.labels.js');

class DryRun extends Error {}
try {
  await sql.begin(async (t) => {
    const tx = t as unknown as Parameters<typeof correctKickOff>[0];
    if (span) {
      // No row means on: a maker is off only once somebody switched it off.
      const off = new Set((await tx<Array<{ id: string }>>`SELECT id FROM harness.makers WHERE NOT on_switch AND id = ANY(${[KICKOFF_LABELS, BOARD_LABELS]}::text[])`).map((m) => m.id));
      if (off.size < 2) throw new Error('Switch off Kick Off labels and Board labels in HQ first');
      console.log({ target: target.kind, putBack: await undoLabels(tx, span.from, span.to) });
    } else console.log({ target: target.kind, ...(await correctKickOff(tx, most)) });
    if (!values.write) throw new DryRun();
  }).catch((e: unknown) => { if (!(e instanceof DryRun)) throw e; });
  if (!values.write) console.log('Dry run: nothing changed. Add --write.');
} finally {
  await sql.end();
}
