import type { TransactionSql } from '../../db/index.js';
import { dayEndsAt } from '../daily/daily.calendar.js';
import type { DailyPlayer, DailyRunRowBase } from '../daily/daily.repo.js';

const asStored = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
type Row = DailyRunRowBase<unknown> & Record<string, unknown>;

/**
 * A daily game's runs table in memory, for its own service to play on (the database is read only). A state is kept as the
 * database would keep it: written to JSON and read back.
 */
export class MemoryRuns {
  private readonly rows = new Map<string, Row>();
  /** The clock of the game and of its "database". */
  now: number;

  /** `versionOf`: the stored version of the day, as the content has it. `stat`: the game's second board column. */
  constructor(day: string, private readonly versionOf: (day: string) => Promise<number | null>, private readonly stat: string) {
    this.now = Date.parse(`${day}T15:00:00Z`);
  }
  wait(ms: number): void { this.now += ms; }

  readonly member: DailyPlayer = { kind: 'member', userId: '00000000-0000-4000-8000-0000000d9a11' };

  /** Everything a daily service asks of its repo, in the shape of the kit's own. */
  get repo(): never {
    const tx = { savepoint: async (...args: unknown[]) => (args.at(-1) as (t: unknown) => unknown)(tx) } as unknown as TransactionSql;
    const copy = (row: Row | undefined): Row | null => (row ? { ...row, state: asStored(row.state), closed: this.now >= row.closes_at.getTime() } : null);
    const own = (player: DailyPlayer, day: string) => [...this.rows.values()].find((r) => r.day === day && (player.kind === 'member' ? r.user_id === player.userId : r.guest_id === player.guestId));
    const change = (id: string, data: Partial<Row>) => { const row = this.rows.get(id); if (row) Object.assign(row, data); return copy(row); };
    const repo = {
      withTx: <T>(fn: (t: TransactionSql) => Promise<T>) => fn(tx),
      lockDay: (_t: unknown, day: string) => this.versionOf(day),
      dayVersion: (_t: unknown, day: string) => this.versionOf(day),
      insertRun: async (_t: unknown, d: { id: string; player?: DailyPlayer; day: string; ranked: boolean; contentVersion: number; state: unknown; closesAt?: Date }) => {
        const player = d.player ?? this.member;
        if (own(player, d.day)) return null;
        this.rows.set(d.id, {
          id: d.id, user_id: player.kind === 'member' ? player.userId : null, guest_id: player.kind === 'guest' ? player.guestId : null, day: d.day, ranked: d.ranked,
          content_version: d.contentVersion, state: asStored(d.state), state_version: 0, done: false, score: null, [this.stat]: null, completed_at: null,
          closes_at: d.closesAt ?? dayEndsAt(d.day), closed: false, created_at: new Date(this.now),
        });
        return copy(this.rows.get(d.id));
      },
      lockOwnRun: async (_t: unknown, player: DailyPlayer, day: string) => copy(own(player, day)),
      lockRun: async (_t: unknown, id: string) => copy(this.rows.get(id)),
      runDay: async (_t: unknown, id: string) => this.rows.get(id)?.day ?? null,
      lockMove: async (_t: unknown, id: string) => {
        const row = copy(this.rows.get(id));
        return row && { row, dayVersion: await this.versionOf(row.day), at: this.now };
      },
      getRun: async (player: DailyPlayer, day: string) => copy(own(player, day)),
      saveState: async (_t: unknown, id: string, d: { state: unknown; stateVersion: number; contentVersion: number; completion: Record<string, number> | null }) => {
        const { score = null, ...stat } = d.completion ?? {};
        return change(id, {
          state: asStored(d.state), state_version: d.stateVersion, content_version: d.contentVersion,
          ...(d.completion ? { done: true, score, completed_at: new Date(this.now), [this.stat]: Object.values(stat)[0] ?? null } : {}),
        });
      },
      clock: async () => this.now,
      unrankClosedRun: async (_t: unknown, id: string) => change(id, { ranked: false }),
      rebaseRun: async (_t: unknown, id: string, contentVersion: number, state: unknown) => change(id, { content_version: contentVersion, state: asStored(state), ranked: false }),
      isClosed: async (closesAt: Date) => this.now >= closesAt.getTime(),
      rankOf: async () => null,
      leaderboard: async () => ({ players: 0, top: [] }),
      commonStateValue: async () => null,
      overdueRuns: async () => [],
    };
    return repo as unknown as never;
  }
}
