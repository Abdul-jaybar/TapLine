// Chat rules. There is no chat server, so every browser applies these to what it sends and, because a
// modified page could skip that, again to everything it receives.

/** Strip control and direction-changing characters, squeeze spaces, cut to length. */
export const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

// Word lists are rot13 so the source isn't a wall of abuse.
const rot13 = (s) => s.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 84) % 26) + 97));
const words = (s) => new Set(rot13(s).split(" "));
/** Never shown. */
const BLOCKED = words("avttre avttn snttbg snt ergneq genaal xvxr fcvp puvax cnxv qlxr pbba tbbx jrgonpx enturnq");
/** Shown with everything after the first letter starred out. */
const MASKED = words("shpx shpxre shpxvat zbgureshpxre fuvg ohyyfuvg ovgpu phag nffubyr qvpx pbpx chffl onfgneq juber fyhg jnaxre");

const LOOKALIKE = { 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t", "@": "a", $: "s", "!": "i", "|": "i" };
/** The plain word behind "S.h.1.t" or "shiiit": every spelling worth checking. */
function readings(token) {
  const plain = token.normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f]/g, "").replace(/[013457@$!|]/g, (c) => LOOKALIKE[c]).replace(/[^a-z]/g, "");
  const once = plain.replace(/(.)\1+/g, "$1"), twice = plain.replace(/(.)\1{2,}/g, "$1$1");
  return [plain, once, twice].flatMap((w) => [w, w.replace(/(es|s|ed|er|ing)$/, "")]);
}
const isIn = (set, token) => readings(token).some((w) => set.has(w));

const LINK = /(https?:|www\.|\b[a-z0-9-]+\s?\.\s?(com|net|org|io|gg|xyz|co|me|app|ly|ru|link|site|shop|info|bet|finance|exchange)\b)/i;
const EMAIL = /\S+@\S+\.\S+/;
const PHONE = /(?:\+?\d[\s().-]*){9,}/;

/** Returns { ok: true, text } with swearing starred out, or { ok: false, reason } for the sender. */
export function review(text) {
  if (LINK.test(text) || EMAIL.test(text)) return { ok: false, reason: "Links and emails aren't allowed in chat." };
  if (PHONE.test(text)) return { ok: false, reason: "Phone numbers aren't allowed in chat." };
  // Read spaced-out letters ("s h i t") as one word.
  const joined = text.replace(/(?<!\S)\S(?:\s\S(?!\S)){2,}/g, (m) => {
    const word = m.replace(/\s/g, "");
    return isIn(BLOCKED, word) || isIn(MASKED, word) ? word : m;
  });
  const tokens = joined.split(/(\s+)/);
  if (tokens.some((t) => isIn(BLOCKED, t))) return { ok: false, reason: "That isn't allowed in chat." };
  return { ok: true, text: tokens.map((t) => (isIn(MASKED, t) ? t[0] + "*".repeat(Math.max(t.length - 1, 2)) : t)).join("") };
}

/** A name fit to show, or "" if it isn't. */
export function reviewName(name, max) {
  const n = clean(name, max).replace(/[^\p{L}\p{N} _.-]/gu, "").trim();
  const r = review(n);
  return r.ok && r.text === n ? n : "";
}

/** Lets each person post `max` messages per `windowMs`; drops the rest, and exact repeats. */
export function floodGate({ max = 5, windowMs = 10_000 } = {}) {
  const people = new Map();
  return (id, text, now = Date.now()) => {
    const p = people.get(id) ?? { times: [], last: "", lastAt: 0 };
    people.set(id, p);
    if (people.size > 500) people.delete(people.keys().next().value);
    p.times = p.times.filter((t) => now - t < windowMs);
    if (p.times.length >= max || (text === p.last && now - p.lastAt < 30_000)) return false;
    p.times.push(now); p.last = text; p.lastAt = now;
    return true;
  };
}
