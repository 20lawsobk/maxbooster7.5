// What a customer wrote, sorted into what the new model needs: the name of the thing, and the facts that must be kept word for word.
const ORDER = /^\s*(?:please\s+)?(?:can you\s+|could you\s+|i (?:want|need)\s+(?:you to\s+)?)?(?:write|create|make|generate|draft|give me|post|announce|promote|share|launch|design|build)\b[^.!?\n]{0,90}?\b(?:about|for|announcing|promoting|called|titled|named|on)\s+/i;
const SHORT_ORDER = /^\s*(?:please\s+)?(?:announce|promote|share|launch|introduce|celebrate|tease)\s+/i;
const WORK = "single|song|track|album|ep|lp|mixtape|beat|instrumental|video|tape|record|project|remix|playlist|release|show|tour|merch|drop|anthem|freestyle";
const QUESTION = /^\s*(?:how|what|why|when|where|who|which|can|could|do|does|did|is|are|should|will|would)\b[^.!]*\?\s*$/i;
const NOT_COPY = /\b(?:answer|help ?desk|support ticket|customer question|assigned|work product|complete this|rewrite|rephrase|translate|translation|summari[sz]e|explain|analy[sz]e|diagnos|classif|return (?:only )?json|as an? (?:ai|assistant))\b/i;
const TROUBLE = /\b(?:(?:can't|cannot|can not|won't|doesn't|didn't|isn't|not) (?:work|working|load|loading|upload|open|play|log|sign|access|find|get paid)|error \d+|refund|password|log ?in|cancel my|my account|charged (?:me|twice))\b/i;
const JOIN = "of|the|and|in|to|for|a|an|on|my|at|from|&";

export class NotCopy extends Error {}

const tidy = (s) => String(s || "").replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'").replace(/https?:\/\/\S+/g, " ").replace(/#[\p{L}\p{N}_]+/gu, " ").replace(/\s+/g, " ").trim();
const strip = (s) => s.replace(/^[\s"'\-:,.]+|[\s"'\-:,;]+$/g, "").trim();
const words = (s) => s.split(/\s+/).filter(Boolean);

/** The name of the thing: in quotes, after "called", after "my new single", or the start of the request itself. */
function subjectOf(text) {
  let m = text.match(/"([^"]{2,60})"/) || text.match(/(?:^|\s)'([A-Z][^']{1,58})'(?=\s|[.,!?]|$)/);
  if (m) return { name: strip(m[1]), known: true };
  m = text.match(new RegExp(`\\b(?:called|titled|named|entitled)\\s+((?:[A-Z0-9][\\w'&.-]*)(?:\\s+(?:[A-Z0-9][\\w'&.-]*|${JOIN})(?=\\s|$|[.,!?]))*)`));
  if (m) return { name: strip(m[1]).replace(new RegExp(`\\s+(?:${JOIN})$`), ""), known: true };
  m = text.match(new RegExp(`\\b(?:${WORK})s?\\s*[:\\u2013\\u2014-]?\\s+((?:[A-Z0-9][\\w'&.-]*)(?:\\s+(?:[A-Z0-9][\\w'&.-]*|${JOIN})(?=\\s|$|[.,!?]))*)`));
  if (m && !/^(?:I|My|The|A|An|Out|On|In|Now|Available|This|It|Friday|Monday|Tuesday|Wednesday|Thursday|Saturday|Sunday)$/.test(strip(m[1])) && !/^\d+(?:\s*bpm)?\b/i.test(strip(m[1]))) return { name: strip(m[1]).replace(new RegExp(`\\s+(?:${JOIN}|[Oo]ut|[Nn]ow|Friday|Monday|Tuesday|Wednesday|Thursday|Saturday|Sunday)$`), ""), known: true };
  m = text.match(/^\s*([^".!?,;]{2,60}?)\s+by\s+(?=[A-Z0-9])/);
  if (m && words(m[1]).length <= 6) return { name: strip(m[1]), known: /^[A-Z0-9]/.test(strip(m[1])) };
  // A title inside a sentence: two or more words in capitals that do not begin it ("streams on Paper Lanterns").
  m = text.match(new RegExp(`[a-z0-9,]\\s+((?:[A-Z][\\w'&.-]*)(?:\\s+(?:[A-Z0-9][\\w'&.-]*|of|the|and|in)(?=\\s|$|[.,!?])){1,5})`));
  if (m && !/^(?:New York|Los Angeles|Apple Music|YouTube Music|Amazon Music|Max Booster|Black Friday|Sound ?Cloud)\b/.test(m[1])) return { name: strip(m[1]).replace(/\s+(?:of|the|and|in)$/, ""), known: true };
  const head = strip(text.split(/\s[\u2013\u2014|-]\s|[,.;:!?\n(]|\s(?:drops?|dropping|is out|out (?:now|on|this|today)|releases?|releasing|coming|arrives|with|feat\.?|featuring|about|because|which|that)\b/i)[0]);
  const w = words(head);
  if (!w.length || w.length > 7 || /^(?:i|we|you|they|he|she|it|there|thank|thanks|just|today|tonight|tomorrow)\b/i.test(head)) return { name: "", known: false };
  return { name: head, known: w.every((x) => /^[A-Z0-9]/.test(x) || new RegExp(`^(?:${JOIN})$`).test(x)) };
}

/** A name can stand in a sentence as it is. A plain noun needs a small word in front. */
function phrase(name, known) {
  if (!name) return "";
  if (known) return name;
  if (/^(?:my|our|the|this|these|a|an|your|his|her|their)\b/i.test(name)) return name[0].toLowerCase() + name.slice(1);
  return `my ${name[0].toLowerCase()}${name.slice(1)}`;
}

// Notes that MaxCore adds to a request for itself. They steer; they are never text.
const NOTES = [[/;\s*account-specific measured style themes:.*$/i, ""], [/\s*\([^()]*\b(?:tempo|bpm)\b[^()]*\)/gi, ""], [/^(?:content from url|(?:audio|image|video|text) asset):\s*/i, ""], [/^new angle for (.+) ad$/i, "$1"]];
const INTERNAL = /^[\w\s]+ campaign on \w+$|^(?:beat description|full track concept|catchy hook|song lyrics) /i;

export function brief(idea, { goal = "" } = {}) {
  const said = NOTES.reduce((t, [note, rest]) => t.replace(note, rest), tidy(idea)).trim();
  if (!said) throw new NotCopy("There is no topic to write about.");
  if (NOT_COPY.test(String(goal)) || QUESTION.test(said) || TROUBLE.test(said) || INTERNAL.test(said) || (NOT_COPY.test(said) && words(said).length > 12)) throw new NotCopy("This asks for an answer or a task, not for a text to post.");
  // A form with labels ("Release: Low Tide. Genre: soul. Mood: ..."): the title is the topic, the rest is for us and not for the reader.
  const labels = said.match(/\b[A-Z][a-z]+(?: [a-z]+){0,2}:\s/g) || [], title = said.match(/\b(?:release|source title|title|track|song|single|album|topic|product)(?: name| title)?:\s*"?([^".\n|]{2,80})/i);
  if (labels.length >= 2) {
    if (!title) throw new NotCopy("The request is a form without a title.");
    const name = strip(title[1]);
    return { said, core: name, name, known: true, subject: name, fact: "", wasOrder: true, facts: said.toLowerCase() };
  }
  const wasOrder = ORDER.test(said) || SHORT_ORDER.test(said);
  const asked = said.replace(ORDER, "").replace(SHORT_ORDER, "").replace(/^(?:a |an |the )?(?:promo(?:tional)?|social(?: media)?|instagram|tiktok|facebook|youtube|marketing)?\s*(?:card|post|caption|video|ad|flyer|clip|story)\s+(?:for|about)\s+/i, "");
  const { name, known } = subjectOf(asked), core = strip(asked) || said;
  // "Tour announcement" and "new single release" name the occasion; the thing itself is the tour and the single.
  const thing = known ? name : name.replace(/\s+(?:announcement|release|promo(?:tion)?|launch|update|news|teaser|post|campaign)$/i, "").replace(/^(release|launch|announce(?:ment)?|promo)\s+(?=\w)/i, "");
  // A long description is no name. It opens the text as the customer wrote it, and the song is "my album" if they said so, or just "this".
  const described = !known && words(thing).length > 3, mine = described && core.match(new RegExp(`\\b(?:my|our)\\s+(?:(?:new|next|first|debut|latest)\\s+)?(?:${WORK})\\b`, "i"));
  // "My dark trap beat pack for rappers" is about "my beat pack"; a text about "this" would leave the reader guessing.
  const kind = described && !mine && core.match(new RegExp(`\\b(?:(my|our)\\s+)?(?:[\\w'-]+\\s+){0,4}?((?:beat|sample|drum|loop|preset|vocal)\\s+(?:packs?|kits?|bundles?|presets?)|hoodies?|t-?shirts?|merch|${WORK})\\b`, "i"));
  const subject = described ? (mine ? mine[0].toLowerCase() : kind ? `${(kind[1] || "the").toLowerCase()} ${kind[2].toLowerCase()}` : "") : phrase(thing, known);
  // The customer's own facts (dates, guests, prices, places) go in as they wrote them.
  const extra = words(core.toLowerCase().replace(name.toLowerCase(), " ").replace(/[^\p{L}\p{N}$%'\s]/gu, " ")).filter((w) => !/^(?:my|our|the|this|a|an|new|is|and|for|of|to|by|song|single|track|album|music|promo|card|post|it)$/.test(w));
  let fact = "";
  if (described || (extra.length && (words(core).length >= 4 || /\d/.test(core)))) {
    fact = core.length > 220 ? strip(core.slice(0, 220).replace(/\s+\S*$/, "").replace(/([.!?])[^.!?]*$/, "$1")) : core;
    fact = fact[0].toUpperCase() + fact.slice(1);
    // Trimming took a closing quote with it.
    for (const q of ["'", '"']) if (new RegExp(`(?:^|\\s)${q}[^${q}]+$`).test(fact)) fact += q;
    if (!/[.!?\p{Extended_Pictographic}\uFE0F]$/u.test(fact)) fact += ".";
  }
  return { said, core, name, known, subject, fact, wasOrder, facts: said.toLowerCase() };
}
