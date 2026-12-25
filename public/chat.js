// Live chat for each game, over Supabase Realtime broadcast.
// No database: messages go straight from browser to browser through one channel per game.
// A newcomer asks the room for recent messages and one person already there answers,
// so the room isn't empty on arrival. Only the publishable (browser) key is used here.
// The same channel's presence list carries everyone's score for the leaderboard.

import { clean, floodGate, review, reviewName } from "./moderate.js";
import { readScore } from "./scores.js";

const SUPABASE_URL = "https://ddgcesjnfmkuptprukmj.supabase.co";
const SUPABASE_KEY = "sb_publishable_b_EiU_XpNl08O0SXMfMY_Q_jVFO6TQ-";
const LIB = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm";

const MAX_LEN = 200;
const KEEP = 60;          // messages kept per room
const SEND_GAP_MS = 1200; // one message per 1.2 s per person
const NAME_MAX = 16;
const SCORE_GAP_MS = 5000; // at most one score update per 5 s per person

const ADJ = ["Lucky", "Quick", "Bold", "Sharp", "Steady", "Clutch", "Hot", "Cool", "Late", "Early", "Swift", "Calm"];
const NOUN = ["Fox", "Hawk", "Bull", "Bear", "Wolf", "Owl", "Lynx", "Otter", "Shark", "Tiger", "Comet", "Rook"];

export function createChat({ store, onMessage, onPeople, onStatus }) {
  let name = reviewName(store.get("tapline.name"), NAME_MAX);
  if (!name) {
    name = ADJ[Math.floor(Math.random() * ADJ.length)] + NOUN[Math.floor(Math.random() * NOUN.length)] + Math.floor(10 + Math.random() * 90);
    store.set("tapline.name", name);
  }
  const me = crypto.randomUUID().slice(0, 12);
  let client = null, channel = null, room = null, lastSent = 0, answerTimer = null;
  let score = null, scoreTimer = null, scoreSentAt = 0;
  const muted = new Set();
  let gate = floodGate();
  const log = [];
  const seen = new Set();

  const status = (s) => onStatus?.(s);

  function add(m, fromHistory = false) {
    if (!m || typeof m !== "object" || seen.has(m.id)) return;
    const checked = review(clean(m.text, MAX_LEN));
    if (!checked.ok) return;
    const msg = {
      id: clean(m.id, 40), from: clean(m.from, 20), name: reviewName(m.name, NAME_MAX) || "Someone",
      text: checked.text, kind: m.kind === "hit" ? "hit" : "chat",
      t: Number.isFinite(m.t) ? Math.min(m.t, Date.now()) : Date.now(),
    };
    if (!msg.id || !msg.text || muted.has(msg.from)) return;
    // Recent messages handed over on arrival come all at once; everything else is rate-limited per person.
    if (!fromHistory && msg.from !== me && !gate(msg.from, msg.text)) return;
    seen.add(msg.id);
    log.push(msg);
    log.sort((a, b) => a.t - b.t);
    if (log.length > KEEP) log.splice(0, log.length - KEEP);
    onMessage?.(msg, { mine: msg.from === me, fromHistory });
  }

  async function lib() {
    const { createClient } = await import(LIB);
    client ??= createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false } });
    return client;
  }

  async function join(roomId) {
    if (room === roomId) return;
    await leave();
    room = roomId;
    log.length = 0; seen.clear(); gate = floodGate();
    onMessage?.(null, { reset: true });
    status("connecting");
    let sb;
    try { sb = await lib(); } catch { status("offline"); return; }
    if (room !== roomId) return;
    const ch = sb.channel("tapline:" + roomId, { config: { broadcast: { self: false }, presence: { key: me } } });
    channel = ch;
    ch.on("broadcast", { event: "msg" }, ({ payload }) => add(payload));
    // Someone new asked for recent messages: wait a moment, and answer unless another person did first.
    ch.on("broadcast", { event: "history?" }, () => {
      if (!log.length) return;
      clearTimeout(answerTimer);
      answerTimer = setTimeout(() => {
        answerTimer = null;
        ch.send({ type: "broadcast", event: "history", payload: { msgs: log.slice(-30) } });
      }, 150 + Math.random() * 600);
    });
    ch.on("broadcast", { event: "history" }, ({ payload }) => {
      clearTimeout(answerTimer); answerTimer = null;
      const msgs = Array.isArray(payload?.msgs) ? payload.msgs.slice(-30) : [];
      for (const m of msgs) add(m, true);
    });
    ch.on("presence", { event: "sync" }, () => {
      const people = Object.entries(ch.presenceState()).map(([id, v]) => ({
        id, me: id === me, name: reviewName(v[0]?.name, NAME_MAX) || "Someone", score: readScore(v[0]?.score),
      }));
      onPeople?.(people);
    });
    ch.subscribe(async (s) => {
      if (channel !== ch) return;
      if (s === "SUBSCRIBED") {
        status("live");
        await ch.track(presence());
        ch.send({ type: "broadcast", event: "history?", payload: {} });
      } else if (s === "CHANNEL_ERROR" || s === "TIMED_OUT") status("offline");
      else if (s === "CLOSED") status("closed");
    });
  }

  async function leave() {
    clearTimeout(answerTimer); answerTimer = null;
    clearTimeout(scoreTimer); scoreTimer = null; score = null;
    const ch = channel; channel = null; room = null;
    if (ch && client) { try { await client.removeChannel(ch); } catch {} }
    onPeople?.([]);
  }

  /** Returns an error string, or "" when sent. */
  function send(text, kind = "chat") {
    text = clean(text, MAX_LEN);
    if (!text) return "";
    if (!channel) return "Chat isn't connected yet.";
    const checked = review(text);
    if (!checked.ok) return checked.reason;
    text = checked.text;
    const t = Date.now();
    if (kind === "chat" && t - lastSent < SEND_GAP_MS) return "Slow down a little.";
    if (kind === "chat") lastSent = t;
    const msg = { id: me + "-" + t.toString(36) + Math.random().toString(36).slice(2, 6), from: me, name, text, kind, t };
    add(msg);
    channel.send({ type: "broadcast", event: "msg", payload: msg });
    return "";
  }

  function setName(n) {
    n = reviewName(n, NAME_MAX);
    if (!n) return name;
    name = n; store.set("tapline.name", n);
    channel?.track(presence());
    return name;
  }

  const presence = () => (score ? { name, score } : { name });

  /** Share this account's score with the room, or null to stay off the leaderboard. */
  function setScore(next) {
    if (JSON.stringify(next) === JSON.stringify(score)) return;
    score = next;
    if (scoreTimer) return; // the waiting update will send the newest score
    scoreTimer = setTimeout(() => {
      scoreTimer = null; scoreSentAt = Date.now();
      channel?.track(presence());
    }, Math.max(0, scoreSentAt + SCORE_GAP_MS - Date.now()));
  }

  /** Hide someone for the rest of this visit. Their id lasts as long as their page does. */
  function mute(id) {
    if (id === me) return;
    muted.add(id);
    for (let i = log.length - 1; i >= 0; i--) if (log[i].from === id) log.splice(i, 1);
  }

  return { join, leave, send, setName, setScore, mute, get name() { return name; }, get room() { return room; }, messages: () => log.slice() };
}
