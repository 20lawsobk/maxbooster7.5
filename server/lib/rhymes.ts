/**
 * Rhymes grouped by sound.
 *
 * Each family holds words that end in the same stressed sound. A word may be in
 * more than one family when it has two common pronunciations ("live", "tear").
 * A word that is in no family gets words that end with the same letters, marked
 * as near rhymes because spelling is only a hint of sound.
 */

const FAMILIES: readonly string[] = [
  "love above dove glove shove",
  "heart start art apart smart part chart dart impart cart",
  "life wife knife strife rife afterlife",
  "night light right fight sight might bright white ignite unite delight tight height tonight invite write polite kite midnight spotlight moonlight",
  "day way say play stay away today okay lay pay ray sway relay pray gray delay display betray highway yesterday",
  "mind find blind kind behind defined grind remind bind signed designed rewind unwind combined resigned",
  "time rhyme climb prime dime crime sublime paradigm overtime lifetime chime mime",
  "fire desire higher wire inspire entire admire require empire liar tire choir",
  "real feel deal heal reveal appeal steel kneel conceal ideal steal wheel meal seal",
  "pain rain gain again remain insane chain vain strain contain refrain brain train plane explain lane champagne complain",
  "dream seem team stream scheme extreme gleam cream esteem regime scream beam theme redeem supreme",
  "shine mine fine line divine define nine wine spine resign combine sign design decline valentine sunshine",
  "soul whole role goal toll control scroll patrol console extol roll hole pole coal bowl",
  "flow know show grow glow below bestow although aglow go slow low throw ago radio so though snow blow hello",
  "game name fame claim flame came same blame frame proclaim reclaim shame tame aim",
  "rise eyes skies ties wise disguise surprise flies cries demise lies prize goodbyes realize",
  "wave save brave gave grave behave crave pave cave rave slave",
  "sound found ground bound around profound drowned surround rebound round pound underground hound",
  "sky fly high why try cry by my deny defy rely reply amplify supply goodbye die eye lullaby alibi",
  "gold bold told cold hold old sold unfold behold controlled untold fold rolled",
  "road code mode load ode showed slowed bestowed overflowed owed episode explode",
  "free be see me we tree key agree flee guarantee decree spree sea knee melody memory destiny",
  "run sun gun fun done one begun undone outrun spun won son none",
  "power hour tower flower shower our devour empower sour",
  "king bring ring sing thing spring wing string cling swing",
  "true you do through new blue grew knew pursue breakthrough renew who view too clue few drew crew overdue",
  "win begin within skin spin pin thin sin grin chin been",
  "gone on upon dawn drawn lawn",
  "strong long song along belong prolong wrong",
  "top drop stop hop rooftop shop pop raindrop nonstop crop laptop",
  "back track lack stack attack black crack setback flashback comeback pack soundtrack",
  "deep keep sleep leap weep reap steep creep sweep cheap",
  "speak seek week weak unique peak cheek mystique technique",
  "move prove groove improve approve remove",
  "world swirled hurled curled unfurled twirled",
  "girl pearl swirl curl whirl twirl",
  "alone known shown bone stone phone zone drone throne tone own overthrown microphone cornerstone loan grown",
  "floor more core score before restore explore adore ignore soar door shore war roar encore",
  "breath death",
  "beneath underneath teeth wreath",
  "wonder thunder under asunder blunder plunder",
  "number slumber lumber",
  "place face space grace race trace embrace replace chase base erase case pace",
  "money funny sunny honey bunny",
  "hate late fate great wait state rate create relate celebrate weight date gate straight elevate",
  "break take make shake wake fake lake sake heartache mistake ache snake",
  "hand stand land band sand understand demand expand planned command brand grand",
  "chance dance advance romance enhance glance trance circumstance",
  "better letter sweater setter",
  "together forever whether never ever clever endeavor weather feather",
  "fear near hear year clear here appear sincere career volunteer tear cheer disappear",
  "hard guard card regard scarred charred yard boulevard",
  "star far car scar guitar bar are bizarre",
  "born worn torn sworn corn horn scorn forlorn reborn thorn morn",
  "live give forgive outlive relive",
  "live drive alive five survive arrive thrive dive",
  "mad bad sad had glad dad add nomad",
  "man can plan fan ran began than van",
  "said red dead head bed instead ahead bread thread led shed",
  "friend end send spend defend pretend depend bend mend weekend",
  "best rest west chest test guest confessed blessed quest request stressed",
  "yes less mess stress success confess express bless guess address",
  "well tell fell hell spell bell sell farewell cell",
  "let get set bet regret forget yet sweat debt upset cassette",
  "street beat feet heat sweet complete repeat meet defeat seat concrete",
  "city pretty pity gritty witty",
  "kiss miss this bliss abyss reminisce dismiss",
  "still will hill until chill thrill fill kill skill ill",
  "hit it bit quit fit sit split commit admit",
  "trip slip lip grip ship flip skip relationship",
  "sick quick trick pick kick click brick thick",
  "hot got not shot spot lot forgot",
  "thought caught bought fought brought taught",
  "lost cost crossed frost exhaust tossed",
  "home chrome foam roam",
  "hope rope cope scope dope telescope",
  "ghost most coast toast host post",
  "vote wrote note boat float quote throat coat remote",
  "broke smoke joke woke spoke folk stroke provoke",
  "rose close those chose froze nose goes suppose",
  "room gloom bloom doom zoom perfume assume consume",
  "moon soon tune june noon balloon cocoon",
  "cool fool school rule pool jewel",
  "youth truth booth",
  "lose choose news shoes blues views use excuse",
  "loose juice truce excuse produce reduce",
  "luck stuck truck buck struck",
  "drum come some numb become overcome crumb",
  "trust dust rust must lust just adjust",
  "enough tough rough stuff bluff",
  "blood flood mud bud",
  "touch much clutch such",
  "hurt dirt shirt alert flirt desert concert",
  "burn turn learn return earn concern",
  "word heard bird third absurd blurred",
  "work jerk smirk network",
  "earth worth birth",
  "air there care where share bear prayer aware everywhere dare stare nightmare millionaire tear",
  "cash flash crash trash smash dash stash",
  "class glass pass mass grass",
  "fast last past blast cast contrast",
  "map trap rap clap snap gap wrap tap",
  "hail fail sail trail pale tale scale prevail detail",
  "stage age page rage cage engage",
  "voice choice rejoice",
  "boy joy toy destroy enjoy annoy",
  "crowd loud proud cloud allowed shroud",
  "down town crown drown frown renown",
  "now how wow somehow allow vow",
  "house mouse spouse",
  "out about shout doubt without scout",
  "call fall all wall small tall ball",
  "walk talk chalk hawk",
  "for pour your war",
  "motion ocean emotion devotion potion notion commotion",
  "nation station vacation creation temptation celebration foundation generation sensation",
  "story glory category territory",
  "feeling healing ceiling dealing revealing",
  "river deliver shiver giver",
  "lonely only",
  "crazy lazy hazy",
  "baby maybe",
  "summer drummer bummer",
  "winter splinter printer",
  "water daughter slaughter",
  "tomorrow sorrow borrow",
  "heaven seven eleven",
  "party hearty smarty",
  "body nobody somebody everybody embody",
  "broken spoken token woken unspoken",
  "stronger longer",
];

const BY_WORD = new Map<string, Set<string>>();
for (const line of FAMILIES) {
  const family = line.split(" ");
  for (const word of family) {
    const known = BY_WORD.get(word) ?? new Set<string>();
    for (const other of family) if (other !== word) known.add(other);
    BY_WORD.set(word, known);
  }
}
const VOCABULARY = [...BY_WORD.keys()];

export interface RhymeResult {
  word: string;
  rhymes: string[];
  /** `near` when only the spelling matches, `none` when nothing fits. */
  match: "sound" | "near" | "none";
}

export function normalizeRhymeWord(value: string): string {
  return value.normalize("NFKD").toLowerCase().replace(/[^a-z']/g, "").replace(/^'+|'+$/g, "");
}

export function findRhymes(value: string, limit = 12): RhymeResult {
  const word = normalizeRhymeWord(value);
  if (word.length < 2) return { word, rhymes: [], match: "none" };
  // "dreams" and "runnin'" rhyme with the families of "dream" and "running".
  const forms = [word, word.replace(/in'?$/, "ing"), word.replace(/s$/, ""), word.replace(/ed$/, "")];
  for (const form of forms) {
    const family = BY_WORD.get(form);
    if (family) return { word, rhymes: [...family].filter((item) => item !== word).slice(0, limit), match: "sound" };
  }
  for (let size = Math.min(5, word.length - 1); size >= 3; size--) {
    const ending = word.slice(-size);
    if (!/[aeiouy]/.test(ending)) continue;
    const near = VOCABULARY.filter((item) => item !== word && item.endsWith(ending));
    if (near.length > 0) return { word, rhymes: near.slice(0, limit), match: "near" };
  }
  return { word, rhymes: [], match: "none" };
}

const FILLER = new Set(("a an the and or but of to in on at by for with about into from is are was were be it its " +
  "that this these those my your our their his her me you i we they he she song verse hook chorus lyrics lyric " +
  "write make please something line lines rhyme rhymes words word").split(" "));

/** The word a writer most likely wants to rhyme: the last meaningful one. */
export function rhymeTarget(prompt: string, existing = ""): string {
  const lastWord = (text: string): string | undefined => {
    const words = text.split(/\s+/).map(normalizeRhymeWord).filter(Boolean);
    return words.reverse().find((word) => word.length > 1 && !FILLER.has(word));
  };
  const lastLine = existing.trim().split(/\n/).at(-1) ?? "";
  return lastWord(prompt) ?? lastWord(lastLine) ?? "";
}
