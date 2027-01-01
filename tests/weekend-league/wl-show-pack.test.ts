import { describe, expect, it } from 'vitest';
import { redactedIssues, showPackHash, showPackLayout, showPackSchema, showPackSlots } from '../../src/modules/weekend-league/show-packs/show-pack.js';
import { matchesAccepted, wlNextSlot, wlSlotSequence } from '../../src/modules/weekend-league/wl-live-engine.js';
import { WL_CLIP_ANSWER_HOLD_MS, WL_CLIP_LOAD_MS, wlClipRevealHoldMs } from '../../src/modules/weekend-league/wl-rules.js';
import { wlShowLayoutOf } from '../../src/modules/weekend-league/wl-config.js';

const opts = (...ids: string[]) => ids.map((id) => ({ id, text: { ka: `ვარიანტი ${id}` } }));

const pack = {
  slug: 'orshabatoba',
  eventDate: '2026-11-23',
  rounds: [
    { kind: 'true_false', questions: [
      { prompt: { ka: 'კითხვა 1' }, correct: 'false' },
      { prompt: { ka: 'კითხვა 2' }, correct: 'true' },
    ] },
    { kind: 'zoom_out', title: { ka: 'გადიდებული' }, questions: [
      { prompt: { ka: 'კითხვა 3' }, image: '/assets/orshabatoba/packs/x.webp', focus: { x: 0.3, y: 0.4 }, options: opts('a', 'b', 'c', 'd'), correct: 'b' },
    ] },
    { kind: 'evolution', questions: [
      { prompt: { ka: 'კითხვა 4' }, eras: [{ year: 1960, image: 'https://example.com/1.png' }, { year: 2000, image: 'https://example.com/2.png' }], options: opts('a', 'b', 'c'), correct: 'c' },
    ] },
    { kind: 'fake_fact', questions: [
      { prompt: { ka: 'კითხვა 5' }, subject: { name: { ka: 'მოთამაშე' } }, options: opts('a', 'b', 'c', 'd'), correct: 'd' },
    ] },
  ],
};

describe('show packs', () => {
  it('rejects a correct id that is not an option, true_false options, and image-less zoom_out', () => {
    const bad = structuredClone(pack) as any;
    bad.rounds[1].questions[0].correct = 'z';
    bad.rounds[0].questions[0].options = opts('a', 'b');
    delete bad.rounds[1].questions[0].image;
    const r = showPackSchema.safeParse(bad);
    expect(r.success).toBe(false);
    const msgs = r.success ? [] : r.error.issues.map((i) => i.message).join(' | ');
    expect(msgs).toContain('correct is not one of the option ids');
    expect(msgs).toContain('true_false takes no options');
    expect(msgs).toContain('zoom_out needs an image');
  });

  it('only accepts a Monday and a known show, and never echoes a rejected answer', () => {
    expect(showPackSchema.safeParse({ ...pack, eventDate: '2026-11-24' }).success).toBe(false);
    expect(showPackSchema.safeParse({ ...pack, eventDate: '2026-02-30' }).success).toBe(false);
    expect(showPackSchema.safeParse({ ...pack, slug: 'orshabatoaba' }).success).toBe(false);
    const leaky = structuredClone(pack) as any;
    leaky.rounds[1].questions[0].correct = 'SECRET-ANSWER-TEXT';
    const r = showPackSchema.safeParse(leaky);
    expect(r.success).toBe(false);
    const lines = r.success ? [] : redactedIssues(r.error.issues);
    expect(lines.join(' ')).toContain('correct is not one of the option ids');
    expect(lines.join(' ')).not.toContain('SECRET-ANSWER-TEXT');
  });

  it('turns rounds into game-0 slots scored as mcq / true_false', () => {
    const slots = showPackSlots(showPackSchema.parse(pack));
    expect(slots.map((s) => [s.roundIndex, s.questionIndex, s.kind])).toEqual([
      [0, 0, 'true_false'], [0, 1, 'true_false'], [1, 0, 'mcq'], [2, 0, 'mcq'], [3, 0, 'mcq'],
    ]);
    expect(slots.every((s) => s.gameIndex === 0 && s.reserveOrdinal === 0 && s.sourceQuestionId === null)).toBe(true);
    const zoom = slots[2]!;
    expect(zoom.evaluation).toEqual({ correct_id: 'b' });
    expect(zoom.payload['show']).toMatchObject({ kind: 'zoom_out', focus: { x: 0.3, y: 0.4 }, round_title: { ka: 'გადიდებული', en: 'გადიდებული' } });
    expect(zoom.payload['image']).toEqual({ url: '/assets/orshabatoba/packs/x.webp' });
    expect(slots[0]!.payload['options']).toBeUndefined();
    expect((slots[3]!.payload['show'] as any).eras[1]).toEqual({ year: 2000, image: { url: 'https://example.com/2.png' } });
  });

  it('layout + hash', () => {
    const parsed = showPackSchema.parse(pack);
    expect(showPackLayout(parsed).map(({ kind, count }) => ({ kind, count }))).toEqual([
      { kind: 'true_false', count: 2 }, { kind: 'zoom_out', count: 1 }, { kind: 'evolution', count: 1 }, { kind: 'fake_fact', count: 1 },
    ]);
    const changed = structuredClone(parsed); changed.rounds[0]!.questions[0]!.correct = 'true';
    expect(showPackHash(parsed)).not.toBe(showPackHash(changed));
  });
});

describe('slot sequence with a show layout', () => {
  it('follows the layout instead of the WL round order', () => {
    const layout = wlShowLayoutOf({ show_rounds: [{ kind: 'true_false', count: 2 }, { kind: 'mcq', count: 1 }, { kind: 'zoom_out', count: 3 }] });
    expect(layout).toEqual([2, 1, 3]);
    const seq = wlSlotSequence(0, layout);
    expect(seq.map((s) => `${s.roundIndex}.${s.questionIndex}`)).toEqual(['0.0', '0.1', '1.0', '2.0', '2.1', '2.2']);
    expect(wlNextSlot({ gameIndex: 0, roundIndex: 0, questionIndex: 1 }, layout)).toEqual({ gameIndex: 0, roundIndex: 1, questionIndex: 0 });
    expect(wlNextSlot({ gameIndex: 0, roundIndex: 2, questionIndex: 2 }, layout)).toBeNull();
  });
});

describe('show pack cuts', () => {
  const base = { slug: 'orshabatoba', eventDate: '2026-11-23' };
  const tf = { kind: 'true_false', questions: [{ prompt: { ka: 'ა' }, correct: 'true' }] };
  it('carries a round cut into the layout', () => {
    const parsed = showPackSchema.parse({ ...base, rounds: [{ ...tf, cut: { keep_percent: 50 } }, { ...tf, cut: { keep_count: 10 } }, tf] });
    expect(showPackLayout(parsed).map((r) => r.cut ?? null)).toEqual([{ keep_percent: 50 }, { keep_count: 10 }, null]);
  });
  it('rejects a cut with both or neither keep field', () => {
    expect(showPackSchema.safeParse({ ...base, rounds: [{ ...tf, cut: { keep_percent: 50, keep_count: 3 } }] }).success).toBe(false);
    expect(showPackSchema.safeParse({ ...base, rounds: [{ ...tf, cut: {} }] }).success).toBe(false);
  });
});

describe('show pack native kinds', () => {
  const base = { slug: 'orshabatoba', eventDate: '2026-11-23' };
  it('rejects a native question with no playable content or answer key', () => {
    for (const kind of ['put_in_order', 'career_path', 'who_am_i']) {
      const pack = { ...base, rounds: [{ kind, questions: [{ prompt: { ka: 'ა' }, wl: { payload: {}, evaluation: {} } }] }] };
      expect(showPackSchema.safeParse(pack).success).toBe(false);
    }
  });

  it('keeps a clip with the answer key, never in what players get before the reveal', () => {
    const clip = { youtube: 'Vu-N7uoVY6U', start: 120, end: 138 };
    const withClip = structuredClone(pack) as any;
    withClip.rounds[0].questions[0].clip = clip;
    const [first, second] = showPackSlots(showPackSchema.parse(withClip));
    expect(first!.evaluation).toEqual({ correct_id: 'false', clip });
    expect(JSON.stringify(first!.payload)).not.toContain(clip.youtube);
    expect(first!.payload['show']).toMatchObject({ clip: true });
    expect(second!.evaluation).toEqual({ correct_id: 'true' });
    expect((second!.payload['show'] as any).clip).toBeUndefined();
  });

  it('refuses a clip that is too long, runs backwards, has two sources, or sits on a rare-answer question', () => {
    const ok = (clip: unknown) => {
      const p = structuredClone(pack) as any;
      p.rounds[0].questions[0].clip = clip;
      return showPackSchema.safeParse(p).success;
    };
    expect(ok({ youtube: 'Vu-N7uoVY6U', start: 0, end: 40 })).toBe(true);
    expect(ok({ url: 'https://example.com/a.mp4', start: 0, end: 12.5 })).toBe(true);
    expect(ok({ youtube: 'Vu-N7uoVY6U', start: 0, end: 41 })).toBe(false);
    expect(ok({ url: 'https://example.com/a.mp4', start: 0, end: 5 })).toBe(true);
    for (const url of ['https:///', 'https:///a.mp4', 'https://a.mp4', 'http://example.com/a.mp4']) expect(ok({ url, start: 0, end: 5 }), url).toBe(false);
    expect(ok({ youtube: 'Vu-N7uoVY6U', start: 9, end: 3 })).toBe(false);
    expect(ok({ youtube: 'Vu-N7uoVY6U', url: 'https://example.com/a.mp4', start: 0, end: 5 })).toBe(false);
    expect(ok({ start: 0, end: 5 })).toBe(false);
    const sky = { ...pack, rounds: [{ kind: 'sky_shot', questions: [{
      prompt: { ka: 'კითხვა' }, clip: { youtube: 'Vu-N7uoVY6U', start: 0, end: 5 },
      sky: { answers: ['ა', 'ბ', 'გ'].map((ka) => ({ n: { ka }, t: 0 })) },
    }] }] };
    expect(showPackSchema.safeParse(sky).success).toBe(false);
  });

  it('plays a typed question as a typed name, scored against its accepted spellings', () => {
    const typed = { ...pack, rounds: [{ kind: 'typed', questions: [
      { prompt: { ka: 'რამდენი კლუბი?' }, answer: { accepted: ['12', 'თორმეტი', '12 კლუბს'], display: { ka: '12 კლუბი', en: '12 clubs' } } },
    ] }] };
    const [slot] = showPackSlots(showPackSchema.parse(typed));
    expect(slot!.kind).toBe('career_path');
    expect(slot!.payload).toMatchObject({ prompt: { ka: 'რამდენი კლუბი?' }, show: { kind: 'typed' } });
    for (const right of ['12', 'თორმეტი', ' 12 კლუბს ', '12 კლუბი']) expect(matchesAccepted(right, slot!.evaluation)).toBe(true);
    for (const slip of ['12 კლუბო', '12 clubz']) expect(matchesAccepted(slip, slot!.evaluation)).toBe(true);
    for (const wrong of ['13', '120', 'ორი', '', '13 კლუბს', '13 კლუბი', '120 clubs', '1 კლუბი', 'კლუბი', 'clubs']) expect(matchesAccepted(wrong, slot!.evaluation)).toBe(false);
    const only = (answer: string) => ({ accepted_answers: [answer], display_answer: { ka: answer, en: answer } });
    for (const [answer, guess, ok] of [['1.2', '1.2', true], ['1.2', '12', false], ['4-3', '4:3', true], ['4-3', '43', false], ['7400', '7,400', true], ['7400', '7 400', true], ['7400', '740', false], ['12', '１2', true], ['7 400 km', '7 400 kn', true]] as const) {
      expect(matchesAccepted(guess, only(answer)), `${guess} for ${answer}`).toBe(ok);
    }
    const missing = structuredClone(typed) as any;
    delete missing.rounds[0].questions[0].answer;
    expect(showPackSchema.safeParse(missing).success).toBe(false);
  });

  it('holds the next question until the clip has played and the answer was read', () => {
    expect(wlClipRevealHoldMs({ start: 10, end: 28 })).toBe(18_000 + WL_CLIP_LOAD_MS + WL_CLIP_ANSWER_HOLD_MS);
    for (const none of [null, undefined, {}, { start: 5, end: 5 }, { start: 9, end: 1 }]) expect(wlClipRevealHoldMs(none)).toBe(0);
  });
});
