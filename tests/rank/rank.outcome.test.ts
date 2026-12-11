import { describe, expect, it } from 'vitest';
import { outcomeFromRoom } from '../../src/modules/rank/rank.outcome.js';
import type { AdmittedSeat } from '../../src/modules/rank/rank.types.js';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const admission = { seats: [{ userId: A, kind: 'user', mmr: 1000 }, { userId: B, kind: 'bot', mmr: 1000 }] as AdmittedSeat[] };
const seats = [{ user_id: A, seat: 0, admitted: true }, { user_id: B, seat: 1, admitted: true }];
const standing = (userId: string, seat: number, place: number, points: number, withdrawn = false) => ({ seat, userId, points, roundWins: 0, place, withdrawn });
const state = (...status: string[]) => ({ status, deadline: 0 });

describe('a room match as a rated outcome', () => {
  it('completed: the places decide', () => {
    const outcome = outcomeFromRoom(admission, { status: 'completed', state: state('in', 'in'), result: { reason: 'score', standings: [standing(B, 1, 1, 40), standing(A, 0, 2, 12)] } }, seats);
    expect(outcome).toEqual({ kind: 'result', cause: 'score', sides: [{ userId: B, result: 'win', forfeit: false, points: 40 }, { userId: A, result: 'loss', forfeit: false, points: 12 }] });
  });

  it('completed with equal places is a draw', () => {
    const outcome = outcomeFromRoom(admission, { status: 'completed', state: state('in', 'in'), result: { reason: 'score', standings: [standing(A, 0, 1, 20), standing(B, 1, 1, 20)] } }, seats);
    expect(outcome.kind === 'result' && outcome.sides.map((s) => s.result)).toEqual(['draw', 'draw']);
  });

  it('a seat that quit and was ranked last forfeits', () => {
    const outcome = outcomeFromRoom(admission, { status: 'completed', state: state('withdrawn', 'in'), result: { reason: 'score', standings: [standing(B, 1, 1, 5), standing(A, 0, 2, 30, true)] } }, seats);
    expect(outcome).toMatchObject({ kind: 'result', cause: 'forfeit', sides: [{ userId: B, result: 'win' }, { userId: A, result: 'loss', forfeit: true }] });
  });

  it('a winner who left after the match was decided keeps the win', () => {
    const outcome = outcomeFromRoom(admission, { status: 'completed', state: state('withdrawn', 'in'), result: { reason: 'score', standings: [standing(A, 0, 1, 30, true), standing(B, 1, 2, 5)] } }, seats);
    expect(outcome).toMatchObject({ kind: 'result', cause: 'score', sides: [{ userId: A, result: 'win', forfeit: false }, { userId: B, result: 'loss', forfeit: false }] });
  });

  it('cancelled after the start with one seat gone: that seat forfeits', () => {
    const outcome = outcomeFromRoom(admission, { status: 'cancelled', state: state('withdrawn', 'in'), result: { reason: 'cancelled', standings: [] } }, seats);
    expect(outcome).toMatchObject({ kind: 'result', cause: 'forfeit', sides: [{ userId: B, result: 'win' }, { userId: A, result: 'loss', forfeit: true }] });
  });

  it('never started: a no-show and a walk-out of the ready gate are both no contest, told apart', () => {
    const waiting = seats.map((s) => ({ ...s, seat: null, admitted: false }));
    expect(outcomeFromRoom(admission, { status: 'cancelled', state: null, result: { reason: 'cancelled', standings: [] } }, waiting)).toEqual({ kind: 'no_contest', cause: 'no_show' });
    expect(outcomeFromRoom(admission, { status: 'cancelled', state: null, result: { reason: 'cancelled', standings: [] } }, [{ ...waiting[0], left_at: new Date() }, waiting[1]])).toEqual({ kind: 'no_contest', cause: 'left_before_start' });
  });

  it('both gone, or ended by the server with both seated: no contest', () => {
    expect(outcomeFromRoom(admission, { status: 'cancelled', state: state('withdrawn', 'withdrawn'), result: { reason: 'cancelled', standings: [] } }, seats)).toEqual({ kind: 'no_contest', cause: 'both_left' });
    expect(outcomeFromRoom(admission, { status: 'cancelled', state: state('in', 'away'), result: { reason: 'cancelled', standings: [] } }, seats)).toEqual({ kind: 'no_contest', cause: 'cancelled' });
  });

  it('anything but two admitted seats is never rated', () => {
    expect(outcomeFromRoom({ seats: [admission.seats[0]] }, { status: 'completed', state: state('in'), result: { reason: 'score', standings: [standing(A, 0, 1, 1)] } }, [seats[0]])).toEqual({ kind: 'no_contest', cause: 'invalid' });
  });
});

describe('a database without the rank layer yet (a server started before its migration)', () => {
  it('the room runtime\'s hooks read nothing: ordinary rooms start and finish as before', async () => {
    const { setRankLayerKnownForTests } = await import('../../src/modules/rank/rank.db.js');
    const { recordRoomOutcomeTx } = await import('../../src/modules/rank/rank.outcome.js');
    const { onlineStartContext } = await import('../../src/modules/online/online-start.js');
    setRankLayerKnownForTests(false);
    // The only thing either hook may ask is whether the tables exist (a query that cannot fail); here they do not.
    const asked: string[] = [];
    const tx = ((strings: TemplateStringsArray) => { asked.push(strings.join('?')); return Promise.resolve([{ ok: false }]); }) as never;
    expect(await recordRoomOutcomeTx(tx, A, { status: 'completed', state: state('in', 'in'), result: { reason: 'score', standings: [] } })).toBe(false);
    expect(await onlineStartContext(tx, A, [{ userId: A }, { userId: B }])).toEqual({});
    expect(asked).toHaveLength(2);
    expect(asked.every((q) => q.includes('to_regclass'))).toBe(true);
  });

  it('a loser who left after the result was settled is not a forfeit when the engine says so', () => {
    const finish = { status: 'completed' as const, state: state('in', 'withdrawn'), result: { reason: 'score' as const, standings: [standing(A, 0, 1, 30), standing(B, 1, 2, 5, true)] } };
    expect(outcomeFromRoom(admission, finish, seats, [false, false])).toMatchObject({ cause: 'score', sides: [{ userId: A, result: 'win' }, { userId: B, result: 'loss', forfeit: false }] });
    expect(outcomeFromRoom(admission, finish, seats, [false, true])).toMatchObject({ cause: 'forfeit', sides: [{ userId: A }, { userId: B, forfeit: true }] });
  });
});
