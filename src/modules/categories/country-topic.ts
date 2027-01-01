import { ConflictError } from '../../core/errors.js';

/**
 * The category of a Kick Off topic of one country, and the hidden questions in it, are held by the database itself (triggers of
 * 20261231391200): its refusal, in its own words, as an answer for whoever tried.
 */
export async function countryTopicHolds<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) {
    const e = error as { constraint_name?: string; message?: string };
    if (e.constraint_name === 'country_topic') throw new ConflictError(e.message!);
    throw error;
  }
}
