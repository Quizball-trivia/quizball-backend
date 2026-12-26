/**
 * How a Latin letter group is heard in each script a player may type in: what it is usually written as | what it sometimes
 * is. `-` is nothing at all. Every table is written in its script's folded letters (`fold`), so one entry covers the
 * spellings that only look different.
 */
export interface EarTable {
  /** The typed text (already without marks or capitals) in the letters the table is written in. */
  fold(typed: string): string;
  /** Only these letters, or it is not a name in this script. */
  letters: RegExp;
  heard: Record<string, string>;
  /** Groups whose last letters are silent, or heard otherwise, at a word's end. */
  ends: Record<string, string>;
  /** A case ending that is no part of the name. */
  ending?: string;
  /** Latin letters themselves: a vowel that opens the name is then typed as it is. */
  latin?: boolean;
}

const same = (typed: string): string => typed;

const GEORGIAN: EarTable = {
  fold: same,
  letters: /^[ა-ჰ ]+$/u,
  ending: 'ი',
  heard: {
    a: 'ა|ე ეი ო', aa: 'ა ო|', ae: 'ე ა აე|ეი', ai: 'აი ე|ეი', au: 'აუ ო|ავ უ', aw: 'ო აუ|ავ', ay: 'აი ეი|ე აი', ah: 'ა|', eau: 'ო|', eaux: 'ო|', aux: 'ო|', aoui: 'აუი|', ey: 'ეი ი|აი',
    b: 'ბ|პ ვ', c: 'კ ს ც|ჩ ქ წ ყ ჯ', ch: 'ჩ შ ხ კ ჭ|ქ ჰ', ck: 'კ ქ|ყ', cz: 'ჩ|ც ჭ', ci: 'ჩ ჩი სი|ცი', cc: 'კ ჩ ქს|კს', cqu: 'კ|', chi: 'ჩი კი ში|ხი',
    d: 'დ|ტ', dj: 'ჯ|დი', dz: 'ძ დზ|ჯ ზ', dt: 'ტ|თ დტ', dg: 'ჯ|',
    e: 'ე|ი ა -', ee: 'ი ე|ეე', ea: 'ი ეა|ე ეი', ei: 'აი ეი|ი ე', eu: 'ოი ეუ ე|იუ ო უ იო', ew: 'იუ უ|ევ', er: 'ერ|ა არ', eigh: 'ი ეი|',
    f: 'ფ|ვ', g: 'გ ჯ ხ ჟ ღ|ჰ კ -', gh: 'გ ღ|- ფ', gi: 'ჯ ჯი გი ხი ჟი|', gl: 'გლ ლ ლი|', gn: 'ნ ნი გნ|', gu: 'გ გუ გვ|', gg: 'გ ჯ|', ggi: 'ჯ ჯი|', ght: 'ტ|თ', gne: 'ნ ნი ნიე ნე|',
    h: 'ჰ - ხ|', i: 'ი|აი ე - ჯ', ie: 'ი იე|ე აი', ij: 'აი ეი|ი', ia: 'ია|აია', ill: 'ილ ი ი|', io: 'იო|ო', iu: 'იუ|უ',
    j: 'ჯ ხ ჟ ი|ჰ - ძ', k: 'კ ქ|ყ ხ', kh: 'ხ კ|ქ ყ', kn: 'ნ კნ|', l: 'ლ|უ ვ', ll: 'ლ ლი ი|იე ჟ ჯ', lh: 'ლ ლი|ი', ł: 'ლ|ვ', m: 'მ|', n: 'ნ|ნი მ', nn: 'ნ|', nh: 'ნ ნი|', ng: 'ნგ ნ|ნჟ ნჯ', nj: 'ნი ნ|ნჯ', mc: 'მაკ მაქ მკ|მა', mb: 'მბ|მ',
    o: 'ო უ|ა ე იო ოუ', oo: 'უ|ო', ou: 'უ აუ|ო ოუ ვ', ow: 'ოუ აუ|ო ოვ', oe: 'ო ე უ|იო ოე ოუ', oi: 'უა ოი|ოა ვა', oa: 'ოა ოუ|ო', oh: 'ო|', oy: 'ოი|უაი', ough: 'ო აფ|უ',
    p: 'პ|ბ', ph: 'ფ|პ', pf: 'ფ პფ|', q: 'კ ქ ყ|', qu: 'კ კვ ქუ კუ ქვ|ქ', que: 'კ კე კუე ქე|', r: 'რ|-', rz: 'ჟ|რზ შ', rh: 'რ|',
    s: 'ს შ ზ|ჟ ც', ss: 'ს|ზ შ', sh: 'შ|სჰ', sch: 'შ|სკ სხ', sz: 'შ ს|ზ', szcz: 'ჩ შჩ შ|სჩ ჩეს შეს', sc: 'სკ სც ს შ|', sci: 'ში ჩი|სი', st: 'სტ შტ|სთ', sp: 'სპ შპ|', sk: 'სკ|', skj: 'შ სკი|ხ', sj: 'შ სი|', ssi: 'სი|',
    t: 'ტ თ|- ც დ', tt: 'ტ თ|', th: 'თ ტ ზ|ს დ', ts: 'ც წ|ძ ტს', tz: 'ც|ტზ ძ', tch: 'ჩ ჭ|', tsch: 'ჩ|', ti: 'ტი თი|ცი ჩი', ty: 'ტი|', tj: 'ტი ჩ|ტჯ',
    u: 'უ|ა იუ ი ო ვ ე', ue: 'უ იუ უე|ე', ui: 'უი ვი|ი აუ აი ოი', uy: 'აუ უი აი|ოი', ü: 'უ იუ|ი', v: 'ვ|ფ ბ', w: 'ვ უ|ფ', wh: 'უ|ვ ჰ', wr: 'რ|ვრ',
    x: 'ქს შ კს|ს ჩ ხ ზ ჰ', y: 'ი|აი ჯ ჟ ე უ -', z: 'ზ ს ც|ძ ჟ წ', zz: 'ც ძ|ზ', zh: 'ჟ|ზ შ', zsch: 'ჩ ცშ|',
  },
  ends: {
    e: 'ე -|ი', es: 'ეს ს|- ის ეშ', ent: 'ენტ ენ ან|', et: 'ეტ|ე', ez: 'ეს ეზ|ე', er: 'ერ ე|ა ერი', d: 'დ|ტ -', t: 'ტ თ|-', s: 'ს შ ზ|', x: 'ქს კს შ|- ს', z: 'ზ ს ც|ში -', n: 'ნ|', in: 'ინ ან ენ|', ain: 'აინ ენ ან|ინ', aint: 'ენ ან|', on: 'ონ|ენ ან', en: 'ენ|ან ნ', g: 'გ|ჟ კ -', ng: 'ნგ|ნ ნკ', ns: 'ნს ნ|', nd: 'ნდ|ნ ნტ', rd: 'რდ რ|რტ', rt: 'რტ რ რთ|', ts: 'ც ტს|', le: 'ლ ლე|ელი', ll: 'ლ|ი', c: 'კ ჩ ც|ქ ს', ic: 'იჩ იკ იც|', ich: 'იხ იჩ|იშ იკ', y: 'ი|აი ე', ey: 'ი ეი|', o: 'ო უ|', os: 'ოს უშ|უს ოშ', as: 'ას აშ|', ão: 'აო აუ ან|', ao: 'აო აუ ან|', ães: 'აეს აიშ|', aes: 'აეს აიშ აესი|', nho: 'ნო ნიო ნიუ ნუ|',
  },
};

/** Soft and hard signs are often left out; э is е, ы is и, щ is ш (ё and й lost their marks before). */
const RUSSIAN: EarTable = {
  fold: (typed) => typed.replace(/[ьъ]/gu, '').replace(/э/gu, 'е').replace(/ы/gu, 'и').replace(/щ/gu, 'ш'),
  letters: /^[а-я ]+$/u,
  heard: {
    a: 'а|я е о еи', aa: 'а о|', ae: 'е ае а|ео', ai: 'аи е|а и', au: 'ау о|ав у', aw: 'о оу|ау ав', ah: 'а|ах', ay: 'аи еи|е а', aya: 'ая аиа|', aye: 'ае аие|', ayo: 'аио ае|', eau: 'о|', eaux: 'о|', aux: 'о|', aoui: 'ауи|', ey: 'еи и|аи е', eye: 'ее еие|',
    b: 'б|п в', c: 'к с ч ц|ш г дж', ch: 'ч ш х к|', ck: 'к|', cz: 'ч|ц', ci: 'чи си ч ци|', cc: 'к ч кк|кч', cqu: 'к|', chi: 'чи ки ши|хи',
    d: 'д|т', dj: 'дж ж|ди', dz: 'дз дж|з', dt: 'т|дт', dg: 'дж|',
    e: 'е|и а я -', ee: 'и е ее|', ea: 'и еа|е еи', ei: 'еи аи|и е', eu: 'еу е|ю о ои', ew: 'ю у|ев', eigh: 'и еи|',
    f: 'ф|в', g: 'г ж х дж|к -', gh: 'г|х - ф', gy: 'д ги джи дж|', gi: 'дж джи жи хи ги|', gl: 'гл л|', gn: 'н гн ни|', gu: 'г гу гв|', gg: 'г гг дж|', ggi: 'дж джи|', ght: 'т ит|', gne: 'н не|',
    h: 'х г -|', i: 'и|аи е -', ie: 'и ие е|аи', ij: 'еи аи и|', ia: 'иа ия я|', ya: 'я|иа', ja: 'я жа ха джа|а', ill: 'ил и иль|', io: 'ио|о е', iu: 'иу ю|', yu: 'ю|', ju: 'ю ху жу джу|', yo: 'е ио|', jo: 'е ио хо жо джо|', ye: 'е|ие', je: 'е хе же дже|ие',
    j: 'и дж ж х|- г з', k: 'к|х г', kh: 'х|к', kn: 'н кн|', l: 'л|', ll: 'л и лл|ж', lh: 'л ли|', m: 'м|', n: 'н|м', nn: 'н|', nh: 'н ни|', ng: 'нг н|нж ндж', nj: 'н|нж', ny: 'н ни|', nya: 'ня|', mc: 'мак мк|', mb: 'мб|м',
    o: 'о|а е у', oo: 'у|о оо', ou: 'у оу ау|о', ow: 'оу ау|о ов', oe: 'е у о|ое', oi: 'уа ои|', oa: 'оа оу|о', oh: 'о|ох', oy: 'ои|уаи', ough: 'о аф|у',
    p: 'п|б', ph: 'ф|п', pf: 'пф ф|', q: 'к|', qu: 'к кв ку|', que: 'к ке|', r: 'р|-', rz: 'ж ш|рз', rh: 'р|', rr: 'р|',
    s: 'с ш з|ж ц', ss: 'с|з ш', sh: 'ш|сх с', sch: 'ш|сх ск', sz: 'ш с|', szcz: 'ш шч|', sc: 'ск ш с|', sci: 'ши|', st: 'ст шт|', sp: 'сп шп|', sk: 'ск|', skj: 'ш ски|', sj: 'ш с си|', ssi: 'си|',
    t: 'т|- д ц', tt: 'т|', th: 'т|с з ф', ts: 'ц тс|', tz: 'ц тц|', tch: 'ч тч|', tsch: 'ч|', ti: 'ти|чи ци', tj: 'т ч ти|',
    u: 'у ю|а и о в -', ue: 'уе у ю е|', ui: 'уи ви аи|и', uy: 'уи аи|', v: 'в|ф б', w: 'в у|ф', wh: 'у|в', wr: 'р|вр', x: 'кс ш с х|з ч', tx: 'ч|', y: 'и|аи дж ж -', z: 'з с ц ж|дз', zz: 'ц з дз|', zh: 'ж|', zsch: 'ч цш|',
  },
  ends: {
    e: 'е -|и', es: 'ес с|- иш', ent: 'ент ан|', et: 'ет е|', ez: 'ес ез|', er: 'ер е|а', d: 'д|т -', t: 'т -|', s: 'с ш -|з', x: 'кс - ш|с', z: 'с з ш ц|', n: 'н|', in: 'ин ен ан|', ain: 'ен аин|ан', aint: 'ен|', on: 'он|', en: 'ен|н', g: 'г|ж к х', ng: 'нг|н нк', nd: 'нд|н нт', rd: 'рд р|рт', rt: 'рт р|', le: 'л ле|ел', ll: 'л ль|', c: 'к ч ц|', ic: 'ич ик иц|', ich: 'их ич|иш ик', y: 'и|аи е', ey: 'и еи|', o: 'о у|', os: 'ос уш|ус ош', as: 'ас аш|', ao: 'ан ао ау|', aes: 'аеш аеш аис|', nho: 'но ньо нио нио ню|', sky: 'ски скии|', ia: 'ия иа|',
  },
};

/** Greek writes one sound many ways (η ι υ ει οι, ο ω, ε αι) and b, d, g, j, ts with two letters: each sound is one letter here. */
const GREEK: EarTable = {
  fold: (typed) => typed.replace(/ς/gu, 'σ').replace(/ου/gu, 'u').replace(/τζ/gu, 'j').replace(/τσ/gu, 'c').replace(/μπ/gu, 'b').replace(/ντ/gu, 'd').replace(/γ[κγ]/gu, 'g')
    .replace(/αυ/gu, 'αβ').replace(/ευ/gu, 'εβ').replace(/αι/gu, 'ε').replace(/[εου]ι|υι/gu, 'ι').replace(/[ηυ]/gu, 'ι').replace(/ω/gu, 'ο').replace(/(.)\1+/gu, '$1'),
  letters: /^[α-ωbcdgju ]+$/u,
  heard: {
    a: 'α|ε ο ι', aa: 'α ο|', ae: 'ε αε α|', ai: 'ε αι ι|α', au: 'αβ αu ο|αο α', aw: 'ο αu|αβ', ah: 'α|', ay: 'ε αγι ι|α', eau: 'ο|', eaux: 'ο|', aux: 'ο|', aoui: 'αuι|', ey: 'ι ε|εγι',
    b: 'b|β π μ', c: 'κ σ c j|', ch: 'c σ χ κ|', ck: 'κ|', cz: 'c|', ci: 'cι σι c|jι', cc: 'κ c|', cqu: 'κ|', chi: 'cι κι σι|χι',
    d: 'd δ|τ', dj: 'j|dι', dz: 'j dζ|c ζ', dt: 'τ|d', dg: 'j|',
    e: 'ε|ι α -', ee: 'ι ε|', ea: 'ι εα|ε', ei: 'ε ι|', eu: 'ε εβ ο ι|εu', ew: 'ιu u|', eigh: 'ι ε|',
    f: 'φ|β', g: 'g γ j ζ χ|κ', gh: 'g γ|χ', gy: 'γι g j|d', gi: 'j jι ζι χι gι|', gl: 'gλ λ|', gn: 'νι ν gν|', gu: 'g gu|γ', gg: 'g|', ggi: 'jι j|', ght: 'τ ιτ|', gne: 'νι ν νιε|',
    h: 'χ -|', i: 'ι|ε -', ie: 'ι ιε|ε', ij: 'ε ι|', ia: 'ια|', ya: 'για ια|', ja: 'για ια χα ζα|', io: 'ιο|ο', iu: 'ιu|', yu: 'γιu ιu|', ju: 'γιu χu ζu ju|', yo: 'γιο ιο|', jo: 'γιο χο ζο jο ο|', ye: 'γιε ιε|', je: 'γιε χε ζε jε ιε|',
    j: 'j γ γι ι ζ χ|σ -', k: 'κ|g χ', kh: 'χ|κ', kn: 'ν κν|', l: 'λ|', ll: 'λ γι ι λι|j', lh: 'λι λ|', m: 'μ|', n: 'ν|', nn: 'ν|', nh: 'νι ν|', ng: 'g νg|ν', nk: 'g νκ|', nt: 'd|ντ', nd: 'd νd|ν', nj: 'νι ν|', ny: 'νι|', mc: 'μακ|', mb: 'b μb|μ', mp: 'b μπ|',
    o: 'ο|u α ε', oo: 'u|ο', ou: 'u|ο αu', ow: 'οu αu ο|οβ', oe: 'ε u ο οε|', oi: 'uα ι|οι', oa: 'οα ο|', oh: 'ο|', oy: 'ι οι|uα', ough: 'ο αφ|u',
    p: 'π|b', ph: 'φ|', pf: 'πφ φ|', q: 'κ|', qu: 'κ κι κu κβ|', que: 'κ κε|', r: 'ρ|-', rz: 'ζ σ|ρζ', rh: 'ρ|', rr: 'ρ|',
    s: 'σ ζ|', ss: 'σ|', sh: 'σ|', sch: 'σ|σχ σκ', sz: 'σ|', szcz: 'σc σ c|', sc: 'σκ σ|', sci: 'σι|', st: 'στ|', sp: 'σπ|', sk: 'σκ|', skj: 'σ σκι|', sj: 'σ σι|', ssi: 'σι|',
    t: 'τ|- θ d', tt: 'τ|', th: 'θ τ|σ δ', ts: 'c|', tz: 'c j|τζ', tch: 'c|', tsch: 'c|', ti: 'τι|c', tj: 'τ τι c|', ps: 'ψ|', ks: 'ξ|', cks: 'ξ|',
    u: 'u|α ι ο β -', ue: 'ε u ι|uε', ui: 'uι ι|β', uy: 'ε uι|', v: 'β|φ b', w: 'β u γu|', wh: 'u γu|', wr: 'ρ|', x: 'ξ σ χ|ζ c', tx: 'c|', y: 'ι|γ ε -', z: 'ζ σ c|j θ', zz: 'c j|ζ', zh: 'ζ|', zsch: 'c|',
  },
  ends: {
    e: 'ε - |ι', es: 'εσ σ|-', ent: 'εντ εν αν εd|', et: 'ετ ε|', ez: 'εζ εσ εθ|', er: 'ερ|α', d: 'd ντ δ|τ -', t: 'τ -|', s: 'σ -|ζ', x: 'ξ -|σ', z: 'ζ σ c θ|', n: 'ν|', in: 'ιν εν αν|', ain: 'εν|', aint: 'εν|', on: 'ον|', en: 'εν|ν', g: 'g|κ γ ζ', ng: 'νg g|ν', nd: 'd νd|ν', rd: 'ρd ρ|', rt: 'ρτ ρ|', le: 'λ λε|ελ', c: 'κ c|', ic: 'ιc ικ|', ich: 'ιχ ιc|ικ', y: 'ι|ε', o: 'ο u|', os: 'οσ|uσ', as: 'ασ|', ao: 'αο αν|', aes: 'αεσ αισ|', nho: 'νιο νιu|',
  },
};

/** Short vowels are often not written; ة and ه, and the hamza's seats, are one letter here. */
const ARABIC: EarTable = {
  fold: (typed) => typed.replace(/ة/gu, 'ه').replace(/ؤ/gu, 'و').replace(/ئ/gu, 'ي').replace(/ء/gu, '').replace(/چ/gu, 'ج').replace(/پ/gu, 'ب').replace(/ڤ/gu, 'ف').replace(/گ/gu, 'غ'),
  letters: /^[ا-ي ]+$/u,
  heard: {
    a: 'ا|- ه ع ي اي', aa: 'ا|و', ae: 'اي ي ا|', ai: 'اي ي|ا', au: 'او و|ا', aw: 'و او|', ah: 'ا اه|', ay: 'اي ي|', eau: 'و|', eaux: 'و|', aux: 'و|', aoui: 'اوي|', ey: 'ي اي|',
    b: 'ب|', c: 'ك س تش ج|ق ش', ch: 'تش ش خ|ك ج', ck: 'ك|ق', cz: 'تش|', ci: 'تشي سي تش|', cc: 'ك تش|', cqu: 'ك|', chi: 'تشي كي شي|',
    d: 'د|ض ط', dj: 'ج|دي', dz: 'دز|ز ج', dt: 'ت|د', dg: 'ج|',
    e: 'ي -|ا اي', ee: 'ي|', ea: 'ي يا|ا', ei: 'اي ي|', eu: 'و او|ي يو', ew: 'يو و|', eigh: 'ي اي|',
    f: 'ف|', g: 'غ ج ق|ك خ', gh: 'غ|ج', gi: 'جي ج خي|', gl: 'غل جل ل|', gn: 'ني ن غن|', gu: 'غ غو ج جو|ق', gg: 'غ ج|', ggi: 'جي|', ght: 'ت|', gne: 'ن ني|',
    h: 'ه ح|- خ', i: 'ي|- اي ا', ie: 'ي|يي اي', ij: 'اي ي|', ia: 'يا|', ya: 'يا|', ja: 'يا جا خا|', io: 'يو|و', iu: 'يو|', yu: 'يو|', ju: 'يو جو خو|', yo: 'يو|', jo: 'يو جو خو|', ye: 'يي ي|', je: 'يي ي جي ج خي|',
    j: 'ج ي خ|', k: 'ك|ق', kh: 'خ|ك', kn: 'ن كن|', l: 'ل|', ll: 'ل ي|', lh: 'لي ل|', m: 'م|', n: 'ن|', nn: 'ن|', nh: 'ني ن|', ng: 'نغ نج|ن', nj: 'ني|نج', ny: 'ني|', mc: 'ماك مك|', mb: 'مب|',
    o: 'و او|- ا', oo: 'و|', ou: 'و او|ع عو', ow: 'او و|', oe: 'و ي|وي', oi: 'وا وي|', oa: 'وا و|', oh: 'و|', oy: 'وي|', ough: 'و|',
    p: 'ب|', ph: 'ف|', pf: 'بف ف|', q: 'ق ك|', qu: 'ك كي كو|ق', que: 'ك كي|', r: 'ر|', rz: 'ز ج ش|رز', rh: 'ر|', rr: 'ر|',
    s: 'س ش|ز ص', ss: 'س|', sh: 'ش|', sch: 'ش|', sz: 'ش س|', szcz: 'شتش ش|', sc: 'سك ش س|', sci: 'شي|', st: 'ست شت|', sp: 'سب شب|', sk: 'سك|', skj: 'ش|', sj: 'ش|', ssi: 'سي|',
    t: 'ت|ط د -', tt: 'ت|ط', th: 'ث ت|ذ د', ts: 'تس|ت', tz: 'تس تز|ز', tch: 'تش|', tsch: 'تش|', ti: 'تي|تش', tj: 'تي تش|',
    u: 'و|- ا ي او', ue: 'و وي ي|', ui: 'وي ي|', uy: 'اي وي|', v: 'ف|و ب', w: 'و ف|', wh: 'و|', wr: 'ر|', x: 'كس ش خ تش|س', tx: 'تش|', y: 'ي|اي', z: 'ز س|تس ث', zz: 'تس تز ز|', zh: 'ج|ز ش', zsch: 'تش|',
  },
  ends: {
    a: 'ا ه|-', e: 'ي - ه|', es: 'يس س|ز', ent: 'نت ان|', et: 'يت ي|ت', ez: 'يز يس|ز س', er: 'ر ير|', d: 'د -|', t: 'ت -|', s: 'س ش -|ز', x: 'كس -|', z: 'ز س ش تس|', in: 'ين ان|', ain: 'ان ين|', on: 'ون|ن ان', en: 'ين ن|', g: 'غ ج|', ng: 'نغ نج|', nd: 'ند|ن', rd: 'رد ر|', rt: 'رت ر|', c: 'ك تش|', ic: 'يتش يك تش|', ich: 'يتش يش يخ|تش', y: 'ي|', o: 'و|', os: 'وس|س وش', as: 'اس|ش', ao: 'او اون|', nho: 'نيو ينيو|', ia: 'يا|',
  },
};

export const EAR_TABLES: readonly EarTable[] = [GEORGIAN, RUSSIAN, GREEK, ARABIC];

/**
 * Latin letters typed for what is heard ("varnua" for "Varnois", "shmolden" for "Schmolden"): the Georgian table, one letter a sound. S is sh, C ch,
 * J the sound of j and zh, T ts, D dz, x kh; c is typed for several of them.
 */
const SOUND_OF: Record<string, string> = {
  ა: 'a', ბ: 'b', გ: 'g', დ: 'd', ე: 'e', ვ: 'v', ზ: 'z', თ: 't', ი: 'i', კ: 'k', ლ: 'l', მ: 'm', ნ: 'n', ო: 'o', პ: 'p', ჟ: 'J', რ: 'r', ს: 's', ტ: 't', უ: 'u',
  ფ: 'f', ქ: 'k', ღ: 'g', ყ: 'k', შ: 'S', ჩ: 'C', ც: 'T', ძ: 'D', წ: 'T', ჭ: 'C', ხ: 'x', ჯ: 'J', ჰ: 'h',
};
const TYPED_AS: ReadonlyArray<readonly [sound: RegExp, typed: string]> = [[/ks/g, 'x'], [/[CTk]/g, 'c'], [/J/g, 'g'], [/x/g, 'h'], [/f/g, 'p']];
const RARELY_TYPED_AS: ReadonlyArray<readonly [sound: RegExp, typed: string]> = [[/S/g, 's'], [/J/g, 'c'], [/J/g, 'z']];
const inLatin = (specs: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(specs).map(([group, spec]) => {
  const [often, rare] = spec.split('|').map((part) => part.split(' ').filter(Boolean).map((text) => [...text].map((letter) => SOUND_OF[letter] ?? letter).join('')));
  const other = (texts: readonly string[], ways: typeof TYPED_AS) => texts.flatMap((text) => ways.flatMap(([sound, typed]) => (text.search(sound) < 0 ? [] : [text.replace(sound, typed)])));
  const all = new Set([...often, ...other(often, TYPED_AS)]);
  const less = new Set([...rare, ...other(rare, TYPED_AS), ...other(often, RARELY_TYPED_AS)]);
  return [group, `${[...all].join(' ')}|${[...less].filter((text) => !all.has(text)).join(' ')}`];
}));
const SPELT: ReadonlyArray<readonly [RegExp, string]> = [[/tsch|tch/g, 'C'], [/sch|sh/g, 'S'], [/ch/g, 'C'], [/dzh|zh|dj|j/g, 'J'], [/dz/g, 'D'], [/t[sz]/g, 'T'], [/kh/g, 'x'], [/gh/g, 'g'], [/ph/g, 'f'], [/th/g, 't'], [/ck|q/g, 'k'], [/oo/g, 'u'], [/ee|y/g, 'i'], [/w/g, 'v']];
export const LATIN_BY_EAR: EarTable = {
  fold: (typed) => SPELT.reduce((text, [spelt, sound]) => text.replace(spelt, sound), typed),
  letters: /^[a-zSCJTD ]+$/,
  ending: 'i',
  latin: true,
  heard: inLatin(GEORGIAN.heard),
  ends: inLatin(GEORGIAN.ends),
};
