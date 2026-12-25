import { describe, expect, it } from 'vitest';
import { buildDirectory, loadDirectoryIndex, judge, type TenableEntity, type Verdict } from '../../src/modules/tenable/tenable.identify.js';

// Invented footballers only: the repository is public.
const E = (eid: string, name: string, known: string, fame: number, aliases: string[] = [], qualifier: string | null = null): TenableEntity =>
  ({ eid, name, known, fame, aliases, qualifier });
const ROWS = [
  E('p-bako', 'Bako', 'Bako', 90),
  E('p-orlen', 'Tarin Orlen', 'Orlen', 80, ['T. Orlen']),
  E('p-orlen2', 'Davi Orlen', 'Orlen', 20),
  E('p-ronda', 'Ronda Aliero', 'Ronda', 100),
  E('p-ronda2', 'Cristo Ronda', 'Ronda', 100),
  E('p-valen', 'Dario de Valen', 'de Valen', 60),
  E('p-brando', 'Stefano Brandolini', 'Brandolini', 15),
  E('p-geo', 'Luka Dzneladze', 'Dzneladze', 50, ['ლუკა ძნელაძე']),
  E('p-ilter', 'Özkan İlter', 'İlter', 30),
  E('p-twin-a', 'Juan Perel', 'Perel', 30, [], 'ARG · 1990'),
  E('p-twin-b', 'Juan Perel', 'Perel', 25, [], 'URU · 1994'),
  E('p-mark', 'Mark Tobin', 'Tobin', 45),
];
const dir = buildDirectory('player', 'rel-1', ROWS);
const id = (text: string) => dir.identify(text);

describe('identify (list-independent)', () => {
  it('reads full names, known names and aliases, any case or accent', () => {
    expect(id('tarin orlen')).toEqual({ kind: 'entity', eid: 'p-orlen' });
    expect(id('T. ORLEN')).toEqual({ kind: 'entity', eid: 'p-orlen' });
    expect(id('ozkan ilter')).toEqual({ kind: 'entity', eid: 'p-ilter' });
    expect(id('ილტერ')).toEqual({ kind: 'entity', eid: 'p-ilter' }); // no Georgian spelling on file: read by its sound
    expect(id('ილკერ')).toEqual({ kind: 'unknown' });
    expect(id('ლუკა ძნელაძე')).toEqual({ kind: 'entity', eid: 'p-geo' });
  });

  it('a person typed surname first', () => {
    expect(id('Orlen Tarin')).toEqual({ kind: 'entity', eid: 'p-orlen' });
    expect(id('de Valen Dario')).toEqual({ kind: 'entity', eid: 'p-valen' });
    expect(id('ძნელაძე ლუკა')).toEqual({ kind: 'entity', eid: 'p-geo' });
    expect(buildDirectory('club', 'r', [E('c', 'Orlen Tarvo', 'Orlen Tarvo', 50)]).identify('Tarvo Orlen')).not.toEqual({ kind: 'entity', eid: 'c' });
  });

  it('a shared name means its holder only when that one dominates', () => {
    expect(id('Orlen')).toEqual({ kind: 'entity', eid: 'p-orlen' }); // 80 vs 20
    expect(id('Ronda')).toEqual({ kind: 'ambiguous' }); // 100 vs 100
    expect(id('Juan Perel')).toEqual({ kind: 'ambiguous' }); // identical full names, neither dominant
  });

  it('a typo close to two people is ambiguous, not the better-known one', () => {
    const twins = buildDirectory('player', 'r', [E('a', 'Aro Bellan', 'Bellan', 90), E('b', 'Aro Bellon', 'Bellon', 10)]);
    expect(twins.identify('Aro Bellen')).toEqual({ kind: 'ambiguous' });
    expect(twins.identify('Aro Bellan')).toEqual({ kind: 'entity', eid: 'a' });
  });

  it('never identifies by a particle, a first name or a short word', () => {
    expect(id('de')).toEqual({ kind: 'unknown' });
    expect(id('Dario')).toEqual({ kind: 'unknown' });
    expect(id('Mark')).toEqual({ kind: 'unknown' });
    expect(id('Valen')).toEqual({ kind: 'entity', eid: 'p-valen' }); // the surname
    expect(id('de Valen')).toEqual({ kind: 'entity', eid: 'p-valen' }); // the known name
    expect(id('x')).toEqual({ kind: 'unknown' });
  });

  it('forgives typos by length, only towards one decision', () => {
    expect(id('Brandolni')).toEqual({ kind: 'entity', eid: 'p-brando' });
    expect(id('Stefano Brandolinni')).toEqual({ kind: 'entity', eid: 'p-brando' });
    expect(id('Dznelaze')).toEqual({ kind: 'entity', eid: 'p-geo' });
    expect(id('Bkao')).toEqual({ kind: 'unknown' }); // 4 letters: no typos
    expect(id('Zzzzzzzz')).toEqual({ kind: 'unknown' });
  });
});

describe('judge', () => {
  const list = ['p-bako', 'p-orlen', 'p-valen', 'p-brando', 'p-geo', 'p-ilter', 'p-twin-a', 'p-mark', 'p-ronda', 'p-orlen2'];
  it('right, repeat and wrong come from the identity, then the list', () => {
    expect(judge(dir, list, new Set(), 'Orlen')).toEqual({ kind: 'right', slot: 1, eid: 'p-orlen' });
    expect(judge(dir, list, new Set([1]), 'Tarin Orlen')).toEqual({ kind: 'repeat', slot: 1, eid: 'p-orlen' });
    expect(judge(dir, list.filter((e) => e !== 'p-geo'), new Set(), 'Dzneladze')).toEqual({ kind: 'wrong', eid: 'p-geo' });
    // Davi Orlen is on the list, but "Orlen" means Tarin: Davi needs his full name.
    expect(judge(dir, list, new Set([1]), 'Orlen')).toEqual({ kind: 'repeat', slot: 1, eid: 'p-orlen' });
    expect(judge(dir, list, new Set(), 'Davi Orlen')).toEqual({ kind: 'right', slot: 9, eid: 'p-orlen2' });
  });

  it('a picked suggestion settles the identity; an unknown id falls back to the text', () => {
    expect(judge(dir, list, new Set(), 'Juan Perel', 'p-twin-a')).toEqual({ kind: 'right', slot: 6, eid: 'p-twin-a' });
    expect(judge(dir, list, new Set(), 'Juan Perel', 'p-twin-b')).toEqual({ kind: 'wrong', eid: 'p-twin-b' });
    // An unknown id falls back to the text: a shared full name with one holder open on the list is that holder.
    expect(judge(dir, list, new Set(), 'Juan Perel', 'p-nobody')).toEqual({ kind: 'right', slot: 6, eid: 'p-twin-a' });
  });

  it('every verdict other than right/wrong/repeat is the same whatever the list holds (no oracle)', () => {
    // Every name and word of every entity, mangled by one and two edits in several places, plus hand-picked cases.
    const mangle = (s: string, at: number, edits: number) => {
      let out = s;
      for (let k = 0; k < edits; k += 1) { const i = (at + k * 3) % Math.max(1, out.length); out = `${out.slice(0, i)}x${out.slice(i + 1)}`; }
      return out;
    };
    const forms = ROWS.flatMap((r) => [r.name, r.known, ...r.aliases, ...r.name.split(' ')]);
    const texts = [
      'Ronda', 'Juan Perel', 'de', 'Dario', 'AlvXro NesXor', 'Brandolinni', 'Orlem', 'Zzzzzz', 'ilter', 'ლუკა', 'Tobn', 'perel', 'Bkao',
      ...forms.flatMap((f) => [0, 1, 2, 4].flatMap((at) => [mangle(f, at, 1), mangle(f, at, 2)])),
    ];
    const lists = [list, ['p-twin-b', 'p-ronda2', 'p-mark'], [], ROWS.map((r) => r.eid)];
    const free = (v: Verdict) => (v.kind === 'ambiguous' || v.kind === 'unknown' ? v.kind : 'judged');
    for (const text of texts) {
      const seen = new Set(lists.map((l) => free(judge(dir, l, new Set(), text))));
      expect(seen.size, text).toBe(1);
    }
  });
});

describe('a name two people of one list hold goes to the one whose own name it is', () => {
  // Invented: Allvo is also written "Alvo", which is Jon Alvo's surname; Alvo Perin only has it as a first name.
  const named = buildDirectory('player', 'r', [
    E('allvo', 'Allvo', 'Allvo', 80, ['Alvo']), E('jon', 'Jon Alvo', 'Jon Alvo', 30), E('nobody', 'Teo Alvo', 'Teo Alvo', 1), E('zim', 'Zim Morrow', 'Zim Morrow', 40),
  ]);
  it('on a list that holds both, though the other one is better known', () => {
    expect(judge(named, ['allvo', 'jon'], new Set(), 'Alvo')).toMatchObject({ kind: 'right', eid: 'jon' });
    expect(judge(named, ['allvo', 'jon'], new Set(), 'Allvo')).toMatchObject({ kind: 'right', eid: 'allvo' });
  });
  it('the other one gets it when he is alone on the list, or when the owner of the name is already found', () => {
    expect(judge(named, ['allvo', 'zim'], new Set(), 'Alvo')).toMatchObject({ kind: 'right', eid: 'allvo' });
    expect(judge(named, ['allvo', 'jon'], new Set([1]), 'Alvo')).toMatchObject({ kind: 'right', eid: 'allvo' });
  });
  it('once the better-known one is found, the free repeat does not tell whether the owner of the name is listed', () => {
    const found = new Set([0]);
    expect(judge(named, ['allvo', 'jon'], found, 'Alvo')).toEqual(judge(named, ['allvo', 'zim'], found, 'Alvo'));
  });
  it('takes no nickname for a surname, and knows a surname with Junior, a hyphen, no space or a second surname', () => {
    const odd = buildDirectory('player', 'r', [
      E('tavo', 'Tavo Bressan', 'Tavo Bressan', 80, ['Kun']), E('dal', 'Dal Mo-kun', 'Dal Mo-kun', 30), E('mvi', "Remo M'Vilar", "Remo M'Vilar", 30), E('villar', 'Tavo Villar', 'Tavo Villar', 60, ['Vilar']),
      E('jr', 'Teo Varnik Junior', 'Teo Varnik Junior', 80, ['Varnik']), E('olo', 'Olo Varnik', 'Olo Varnik', 30), E('pim', 'Pim van Farran', 'Pim van Farran', 80, ['Vanfarran']), E('ovan', 'Olo Vanfarran', 'Olo Vanfarran', 30),
      E('hyph', 'Rodo Pinnel-Zorka', 'Rodo Pinnel-Zorka', 80, ['Zorka']), E('zorka', 'Ilo Zorka', 'Ilo Zorka', 30),
      E('two', 'Tomo Brask Orlen', 'Tomo Brask Orlen', 80, ['Brask']), E('brask', 'Olo Brask', 'Olo Brask', 30),
    ]);
    const slots = ['tavo', 'dal', 'mvi', 'villar', 'jr', 'olo', 'pim', 'ovan', 'hyph', 'zorka', 'two', 'brask'];
    for (const [text, eid] of [['Kun', 'tavo'], ['Vilar', 'villar'], ['Varnik', 'jr'], ['Vanfarran', 'pim'], ['Zorka', 'hyph'], ['Brask', 'two']]) expect(judge(odd, slots, new Set(), text), text).toMatchObject({ kind: 'right', eid });
  });
  it('a man hardly anybody knows does not take it', () => {
    expect(judge(named, ['allvo', 'nobody'], new Set(), 'Alvo')).toMatchObject({ kind: 'right', eid: 'allvo' });
  });
});

describe('suggest', () => {
  it('finds Georgian full-name aliases by surname, and the typed surname by its sound', () => {
    expect(dir.suggest('ძნ').map(s => s.eid)).toContain('p-geo');
    expect(dir.suggest('ძნელ').map(s => s.eid)).toContain('p-geo');
    expect(dir.suggest('ლუკ').map(s => s.eid)).toContain('p-geo');
    expect(dir.identify('ძნელაძე')).toEqual({ kind: 'entity', eid: 'p-geo' });
    const pick = dir.suggest('ძნელ')[0];
    expect(judge(dir, ['p-geo'], new Set(), pick.label, pick.eid)).toEqual({ kind: 'right', slot: 0, eid: 'p-geo' });
    expect(judge(dir, [], new Set(), pick.label, pick.eid)).toEqual({ kind: 'wrong', eid: 'p-geo' });
  });
  it('prefix search over names and identifying words, best known first, with qualifiers', () => {
    expect(dir.suggest('or').map((s) => s.eid)).toEqual(['p-orlen', 'p-orlen2']);
    expect(dir.suggest('juan p')).toEqual([
      { eid: 'p-twin-a', label: 'Juan Perel', qualifier: 'ARG · 1990' },
      { eid: 'p-twin-b', label: 'Juan Perel', qualifier: 'URU · 1994' },
    ]);
    expect(dir.suggest('ro').map((s) => s.eid)).toEqual(['p-ronda', 'p-ronda2']);
    expect(dir.suggest('d')).toEqual([]);
    expect(dir.suggest('ლუკ').map((s) => s.eid)).toEqual(['p-geo']);
  });

  it('refuses a release with a duplicate id', () => {
    expect(() => buildDirectory('player', 'r', [ROWS[0], ROWS[0]])).toThrow();
  });
});

it('keeps warm Darts suffixes identical to lazy ones for repeated spellings and namesakes', async () => {
  const warm = await loadDirectoryIndex('player', 'rel-1', ROWS);
  for (const key of ['Bako', 'Orlen', 'Perel', 'Ronda', 'ndolini', 'ilter', 'unknown']) {
    expect(warm.tailHolders(key)).toEqual(dir.tailHolders(key));
    expect(warm.endingHolders(key)).toEqual(dir.endingHolders(key));
    expect(warm.namesakes(key)).toEqual(dir.namesakes(key));
  }
});
