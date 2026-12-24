import { describe, expect, it } from 'vitest';
import { contentHash, evidenceUrl, keepsLive, loadable } from '../../src/modules/room/content-checks.js';

const RUN = '20261220T100000Z-abc123';
const DAY = '20261221T100000Z-d0a1';
const c = (checker: string, verdict = 'ok', content_hash = 'now', at = '2026-12-20T10:00:00Z') => ({
  checker, verdict, content_hash, checked_at: at, review_run: checker.endsWith('-blind') ? RUN : checker === 'codex' || checker === 'claude' ? DAY : null,
});

describe('loadable: may a Kick Off question load switched on', () => {
  it('needs two reviewers of different model families agreeing with it as it reads now', () => {
    expect(loadable([c('fable'), c('neon')], 'now', 'mcq')).toBe(true);
    expect(loadable([c('fable'), c('neon', 'ok', 'older')], 'now', 'mcq')).toBe(false);
    // Two names, one family.
    expect(loadable([c('claude'), c('opus-blind')], 'now', 'mcq')).toBe(false);
    expect(loadable([c('fable')], 'now', 'mcq')).toBe(false);
  });
  it('counts the question line\'s proof on pages beside a blind checker of another maker, never for a number', () => {
    expect(loadable([c('fable'), c('gpt-pages')], 'now', 'mcq')).toBe(true);
    expect(loadable([c('fable'), c('gpt-pages', 'ok', 'older')], 'now', 'mcq')).toBe(false);
    expect(loadable([c('fable'), c('gpt-pages')], 'now', 'stat')).toBe(false);
    // It never outvotes a checker who was not sure.
    expect(loadable([c('fable'), c('neon', 'ok'), c('gpt-pages')], 'now', 'mcq')).toBe(true);
    expect(loadable([c('fable'), c('neon', 'unsure'), c('gpt-pages')], 'now', 'mcq')).toBe(false);
  });
  it('takes a number two makers worked out without seeing ours', () => {
    expect(loadable([c('claude-number'), c('gemini-number')], 'now', 'stat')).toBe(true);
    expect(loadable([c('claude-number'), c('gpt-number')], 'now', 'stat')).toBe(true);
    expect(loadable([c('claude-number'), c('neon')], 'now', 'stat')).toBe(false);
    expect(loadable([c('claude-number'), c('gemini-number', 'other_answer')], 'now', 'stat')).toBe(false);
    // They say nothing about a four-option question.
    expect(loadable([c('fable'), c('gemini-number')], 'now', 'mcq')).toBe(false);
  });
  it('never counts an unknown or imported "reviewer"', () => {
    expect(loadable([c('fable'), c('someone')], 'now', 'mcq')).toBe(false);
    expect(loadable([c('neon'), c('constructor'), c('toString')], 'now', 'mcq')).toBe(false);
  });
  it('takes any objection as a no, unless a person kept it', () => {
    expect(loadable([c('fable'), c('neon'), c('codex', 'wrong')], 'now', 'mcq')).toBe(false);
    // A daily checker not sure: the daily pair decides from then on.
    expect(loadable([c('fable'), c('neon'), c('codex', 'unsure')], 'now', 'mcq')).toBe(false);
    expect(loadable([c('codex', 'wrong'), c('person')], 'now', 'mcq')).toBe(true);
  });
  it('counts only blind checks for a number question (the first review saw our number)', () => {
    expect(loadable([c('fable'), c('neon')], 'now', 'stat')).toBe(false);
    expect(loadable([c('astra-blind'), c('opus-blind')], 'now', 'stat')).toBe(true);
    expect(loadable([c('astra-blind'), c('neon')], 'now', 'stat')).toBe(false);
  });
  it('lets only the blind pair of one run decide a question the blind re-check took', () => {
    // An earlier reviewer cannot stand in for a blind checker that was not sure.
    expect(loadable([c('neon'), c('astra-blind'), c('opus-blind', 'unsure')], 'now', 'mcq')).toBe(false);
    expect(loadable([c('fable'), c('neon'), c('astra-blind'), c('opus-blind', 'unsure')], 'now', 'mcq')).toBe(false);
    // Two runs' answers never make a pair; nor do answers about two versions.
    expect(loadable([c('astra-blind'), { ...c('opus-blind'), review_run: '20261220T110000Z-def456' }], 'now', 'stat')).toBe(false);
    expect(loadable([c('astra-blind'), c('opus-blind', 'ok', 'older')], 'now', 'stat')).toBe(false);
    // The daily pair agreeing after the blind run does count; before it, it does not.
    expect(loadable([c('astra-blind'), c('opus-blind', 'unsure'), c('codex', 'ok', 'now', '2026-12-21T10:00:00Z'), c('claude', 'ok', 'now', '2026-12-21T10:00:00Z')], 'now', 'stat')).toBe(true);
    expect(loadable([c('astra-blind'), c('opus-blind', 'unsure'), c('codex', 'ok', 'now', '2026-12-19T10:00:00Z'), c('claude', 'ok', 'now', '2026-12-21T10:00:00Z')], 'now', 'stat')).toBe(false);
    // Only both of ONE daily round: two days' approvals, or records without a round, are no pair.
    const later = (who: string, run: string | null) => ({ ...c(who, 'ok', 'now', '2026-12-21T10:00:00Z'), review_run: run });
    expect(loadable([c('astra-blind'), c('opus-blind', 'unsure'), later('codex', DAY), later('claude', '20261222T100000Z-d0b2')], 'now', 'stat')).toBe(false);
    expect(loadable([c('astra-blind'), c('opus-blind', 'unsure'), later('codex', null), later('claude', null)], 'now', 'stat')).toBe(false);
  });
});

describe('loadable after the daily check answered', () => {
  it('follows the daily pair of one round, never one daily checker with an earlier reviewer', () => {
    expect(loadable([c('fable'), c('neon', 'unsure'), c('codex'), c('claude', 'unsure')], 'now', 'mcq')).toBe(false);
    expect(loadable([c('fable'), c('neon', 'unsure'), c('codex'), c('claude')], 'now', 'mcq')).toBe(true);
    expect(loadable([c('fable'), c('codex', 'unsure'), { ...c('claude'), review_run: '20261222T100000Z-d0b2' }], 'now', 'mcq')).toBe(false);
    // Daily records count only as a whole pair of one round: one of them beside an earlier reviewer is not two families,
    // nor are two daily approvals from different rounds (numbers too).
    expect(loadable([c('fable'), c('codex')], 'now', 'mcq')).toBe(false);
    expect(loadable([c('codex'), { ...c('claude'), review_run: '20261222T100000Z-d0b2' }], 'now', 'mcq')).toBe(false);
    expect(loadable([c('codex'), { ...c('claude'), review_run: '20261222T100000Z-d0b2' }], 'now', 'stat')).toBe(false);
    expect(loadable([c('codex'), c('claude')], 'now', 'stat')).toBe(true);
    expect(loadable([c('fable'), c('neon'), c('codex')], 'now', 'mcq')).toBe(true);
  });
});

describe('keepsLive: does an unchanged live question stay live through a reload', () => {
  it('never switches one off on checkers\' objections: that is the daily check\'s, under its own daily limit', () => {
    expect(keepsLive([c('fable'), c('neon'), c('codex', 'wrong'), c('claude')], 'now', 'mcq')).toBe('keep');
    expect(keepsLive([c('fable'), c('neon'), c('codex', 'wrong'), c('claude', 'other_answer')], 'now', 'mcq')).toBe('keep');
    // Published by the daily pair, one of them later not sure or objecting: still the daily check's to decide.
    expect(keepsLive([c('codex', 'unsure'), c('claude')], 'now', 'mcq')).toBe('keep');
    expect(keepsLive([c('astra-blind'), c('opus-blind'), c('codex', 'wrong'), c('claude', 'unsure')], 'now', 'stat')).toBe('keep');
  });
  it('follows a person', () => {
    expect(keepsLive([c('fable'), c('neon'), c('person', 'wrong')], 'now', 'mcq')).toBe('off');
    expect(keepsLive([c('fable', 'wrong'), c('person')], 'now', 'mcq')).toBe('keep');
  });
  it('does not keep what nothing vouches for any more', () => {
    expect(keepsLive([], 'now', 'mcq')).toBe('off');
    expect(keepsLive([c('fable'), c('neon')], 'now', 'stat')).toBe('off');
    expect(keepsLive([c('astra-blind'), c('opus-blind', 'other_answer')], 'now', 'stat')).toBe('off');
    expect(keepsLive([c('fable'), c('neon'), c('astra-blind', 'unsure'), c('opus-blind')], 'now', 'mcq')).toBe('off');
  });
});
describe('evidenceUrl: a page a checker names as proof', () => {
  it('takes a real web address', () => {
    expect(evidenceUrl('https://stats.moonleague.org/club/1')).toBe('https://stats.moonleague.org/club/1');
    expect(evidenceUrl('http://xn--e1afmkfd.xn--p1ai/')).toBe('http://xn--e1afmkfd.xn--p1ai/');
  });
  it('takes only what the database keeps as written: lowercase http(s)://, real host labels', () => {
    expect(evidenceUrl('HTTPS://moonleague.org')).toBeNull();
    expect(evidenceUrl(`https://moonleague.org/${'a'.repeat(600)}`)).toBeNull();
    expect(evidenceUrl('https:moonleague.org')).toBeNull();
    expect(evidenceUrl('https://a..moonleague.org')).toBeNull();
    expect(evidenceUrl('https://-a.moonleague.org')).toBeNull();
    expect(evidenceUrl('https://moonleague.org:99999/')).toBeNull();
    expect(evidenceUrl('https://moonleague.org:8443/x')).toBe('https://moonleague.org:8443/x');
  });
  it('refuses placeholders, other schemes and text that is not one address', () => {
    for (const bad of ['https://…', 'https://example.com/x', 'https://www.example.org', 'https://localhost/a', 'ftp://moonleague.org/a',
      'https://moon league.org', 'https://moonleague', 'see https://moonleague.org', '', null, 42]) expect(evidenceUrl(bad)).toBeNull();
  });
});

describe('contentHash', () => {
  it('is another version when the precision a number is scored to changes, and the same for whole numbers as before', () => {
    const p = { prompt: { en: 'Invented moon goals?' }, value: 7, unit: { en: 'goals' }, category: { id: 'c1' } };
    expect(contentHash({ ...p, precision: 0 })).toBe(contentHash(p));
    expect(contentHash({ ...p, precision: 1 })).not.toBe(contentHash(p));
    // The private pipeline's hash of the same (kickoff/assemble.py) for a whole number, unchanged since v2.
    expect(contentHash(p)).toBe('f2ba977f47a461744dcd10737bae7eb9');
  });
});
