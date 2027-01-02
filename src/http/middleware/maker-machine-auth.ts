import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../../core/config.js';
import { AuthenticationError, NotFoundError } from '../../core/errors.js';
import type { MakerHost } from '../../modules/harness/harness.makers.list.js';

/** shorts: the server that makes the Shorts. It reaches its own two addresses and nothing of the content makers. */
type Machine = MakerHost | 'shorts';
const MAKERS: readonly Machine[] = ['server', 'facts', 'desk'];
const MACHINES: ReadonlySet<string> = new Set<Machine>([...MAKERS, 'shorts']);

/** Pure: "server=<sha256>,facts=<sha256>" as machine → hash. */
export function machineTokens(value: string | undefined): Array<{ host: Machine; hash: Buffer }> {
  return (value ?? '').split(',').flatMap((part) => {
    const [host, hash] = part.trim().split('=');
    return MACHINES.has(host) && /^[a-f0-9]{64}$/.test(hash ?? '') ? [{ host: host as Machine, hash: Buffer.from(hash, 'hex') }] : [];
  });
}

/**
 * A machine that runs content makers: its own bearer token, whose sha256 is set per environment. It reaches
 * only what it ran and may run, for the makers that live on it, and the football database's copy from its computer.
 */
const machineAuth = (allowed: readonly Machine[]) => (req: Request, res: Response, next: NextFunction): void => {
  const machines = machineTokens(config.HQ_MACHINE_TOKENS_SHA256).filter((m) => allowed.includes(m.host));
  if (!machines.length) {
    next(new NotFoundError('Not found'));
    return;
  }
  const header = req.headers.authorization;
  const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const given = createHash('sha256').update(token).digest();
  const machine = token ? machines.filter((m) => timingSafeEqual(m.hash, given))[0] : undefined;
  if (!machine) {
    next(new AuthenticationError('Invalid machine token'));
    return;
  }
  res.locals.makerHost = machine.host;
  next();
};
export const makerMachineAuth = machineAuth(MAKERS);
/** What stands still is told to one machine only: the data server, whose watch sends the message. */
export const watchMachineAuth = machineAuth(['facts']);
export const shortsMachineAuth = machineAuth(['shorts']);
