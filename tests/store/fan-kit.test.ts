import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import '../setup.js';
import { FAN_KIT_SHIRT_SLUGS, drawFor, fanKitFor, picksOf, shirtsOf } from '../../src/modules/store/fan-kit.js';
import { chestMetadataSchema, claimKeyOf } from '../../src/modules/store/real-money.js';
import type { StoreProductRow } from '../../src/modules/store/store.types.js';

const slugs = (kit: ReturnType<typeof fanKitFor>) => kit.slots.map((slot) => slot.options.map((o) => o.slug.replace('avatar_jersey_', '')));

describe('Fan Kit: whose shirts', () => {
  it('club and country: one shirt of each, a version to pick where there are several', () => {
    const kit = fanKitFor('fc-barcelona', 'GE');
    expect(kit).toMatchObject({ kind: 'full', club: 'fc-barcelona', country: 'GE', claim: 'fan_kit_club_fc-barcelona' });
    expect(slugs(kit)).toEqual([['barcelona', 'barcelona_retro'], ['georgia_retro', 'georgia', 'georgia_90s']]);
    expect(picksOf(kit)).toHaveLength(6);
    // The London Red on sale since the start is Arsenal's retro.
    expect(slugs(fanKitFor('arsenal', 'NG'))).toEqual([['arsenal_current', 'arsenal'], ['nigeria']]);
  });

  it('a UK player gets the club shirt and all four home nations', () => {
    const kit = fanKitFor('liverpool', 'GB');
    expect(kit.kind).toBe('full');
    expect(slugs(kit)).toEqual([['liverpool', 'liverpool_retro'], ['england_home'], ['scotland'], ['wales'], ['northern_ireland']]);
    expect(picksOf(kit)).toEqual(['avatar_jersey_liverpool', 'avatar_jersey_liverpool_retro']);
    expect(shirtsOf(kit, 'avatar_jersey_liverpool_retro')).toHaveLength(5);
  });

  it('one side known: every version of it, nothing to pick; neither: two classics', () => {
    expect(fanKitFor('celtic', 'IE')).toMatchObject({ kind: 'club', country: null, claim: 'fan_kit_club_celtic' });
    expect(slugs(fanKitFor('chelsea', null))).toEqual([['chelsea'], ['chelsea_retro']]);
    expect(fanKitFor('everton', 'BR')).toMatchObject({ kind: 'nation', club: null, claim: 'fan_kit_nation_br' });
    expect(slugs(fanKitFor(null, 'BR'))).toEqual([['brazil'], ['brazil_retro']]);
    expect(fanKitFor(null, 'GB').slots).toHaveLength(4);
    for (const kit of [fanKitFor(null, null), fanKitFor('constructor', 'toString')]) {
      expect(kit).toMatchObject({ kind: 'classics', claim: 'fan_kit_classics' });
      expect(slugs(kit)).toEqual([['brazil_retro'], ['argentina_retro']]);
      expect(picksOf(kit)).toEqual([]);
      expect(shirtsOf(kit, null)).toHaveLength(2);
    }
  });

  it('refuses a pick that is not exactly one version per shirt, in order', () => {
    const kit = fanKitFor('fc-barcelona', 'GE');
    const [club, nation] = ['avatar_jersey_barcelona', 'avatar_jersey_georgia'];
    expect(shirtsOf(kit, `${club}+${nation}`)).toEqual([club, nation]);
    for (const pick of [null, '', club, `${nation}+${club}`, `${club}+${nation}+${nation}`, `${club}+avatar_jersey_brazil`]) expect(shirtsOf(kit, pick)).toBeNull();
  });

  it('every shirt is a product some migration adds', () => {
    const dir = join(import.meta.dirname, '../../supabase/migrations');
    const seeded = readdirSync(dir).filter((f) => f.endsWith('.sql') && !f.endsWith('_fan_kit.sql')).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    const added = readFileSync(join(dir, '20261225160000_fan_kit.sql'), 'utf8');
    expect(FAN_KIT_SHIRT_SLUGS.filter((slug) => !seeded.includes(`'${slug}'`) && !added.includes(`('${slug.replace('avatar_', '')}',`))).toEqual([]);
    const names = [...added.matchAll(/^ {4}\('(jersey_\w+)', '(.*)'::jsonb, \d+\)/gm)];
    expect(names).toHaveLength(56);
    for (const [, part, name] of names) expect([part, Object.keys(JSON.parse(name!.replaceAll("''", "'"))).sort().join()]).toEqual([part, 'ar,de,el,en,es,fr,id,it,ka,pt,ru,tr']);
  });
});

describe('Fan Kit: the celebration and the animation', () => {
  const rows = ['a', 'b', 'c', 'd', 'e'].map((slug) => ({ id: `id-${slug}`, slug }) as StoreProductRow);
  it('stays the same until it is owned, then is another one', () => {
    const first = drawFor('me:kit', rows, new Set())!;
    expect(drawFor('me:kit', [...rows].reverse(), new Set())).toBe(first);
    expect(drawFor('me:kit', rows, new Set(rows.filter((r) => r !== first).slice(0, 2).map((r) => r.id)))).toBe(first);
    expect(drawFor('me:kit', rows, new Set([first.id]))).not.toBe(first);
    expect(drawFor('me:kit', rows, new Set(rows.map((r) => r.id)))).toBe(first);
    expect(drawFor('me:kit', [], new Set())).toBeNull();
  });
});

it('a Fan Kit row never yields a claim by itself: its claim is its buyer\'s', () => {
  const metadata = { season: 3, chestId: 'fan_kit', fanKit: true, limit: 'club', coins: 10_000, reducedPriceCents: 299, contents: [] };
  expect(chestMetadataSchema.safeParse(metadata).success).toBe(true);
  expect(claimKeyOf({ type: 'chest', metadata })).toBeNull();
});
