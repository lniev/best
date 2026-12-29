import { describe, expect, it } from "vitest";
import {
  advance,
  arrive,
  prefix,
  settled,
  type Reveal,
} from "../../../../../src/renderer/src/agent/stream-reveal";

const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function boundaries(text: string): number[] {
  const out = [0];
  for (const s of seg.segment(text))
    out.push(out[out.length - 1]! + s.segment.length);
  return out;
}
const at = (state: Reveal, now: number) => prefix(advance(state, now));

describe("stream-reveal", () => {
  it("reveals 100 Chinese chars gradually, complete by 300ms", () => {
    const text = "中".repeat(100);
    const s = arrive(settled(""), text, 0, false);
    const p50 = at(s, 50);
    expect(p50.length).toBeGreaterThan(0);
    expect(p50.length).toBeLessThan(text.length);
    expect(at(s, 100).length).toBeGreaterThan(p50.length);
    expect(at(s, 300)).toBe(text);
  });

  it("keeps output monotonic and deadlines unpostponed under continuous batches", () => {
    let source = "";
    let state = settled("");
    let last = "";
    for (let i = 1; i <= 30; i++) {
      source += "x".repeat(20);
      const now = i * 15;
      const deadlines = state.arrivals.map((a) => ({
        from: a.from,
        deadline: a.deadline,
      }));
      state = arrive(state, source, now, false);
      for (const d of deadlines) {
        expect(
          state.arrivals.find((a) => a.from === d.from)!.deadline,
        ).toBeLessThanOrEqual(d.deadline);
      }
      const shown = at(state, now);
      expect(shown.startsWith(last)).toBe(true);
      last = shown;
    }
    expect(at(state, 30 * 15 + 300)).toBe(source);
  });

  it("advances 10k English text every 50ms and is caught up by 120ms", () => {
    const text = "a".repeat(10_000);
    const s = arrive(settled(""), text, 0, false);
    const p50 = at(s, 50);
    expect(p50.length).toBeGreaterThan(0);
    expect(p50.length).toBeLessThan(text.length);
    expect(at(s, 120)).toBe(text);
  });

  it("shows the entire final answer immediately even with a burst pending", () => {
    const text = "终".repeat(200);
    const pending = arrive(settled(""), text, 0, false);
    expect(prefix(arrive(pending, text, 5, true))).toBe(text);
    expect(arrive(pending, text + "！", 5, true)).toEqual(settled(text + "！"));
  });

  it.each(["中", "word"])("keeps up with 300 tokens/s of %s on display frames", (token) => {
    let state = settled("");
    for (let frame = 1; frame <= 120; frame++) {
      const now = frame * 1000 / 60;
      const text = token.repeat(frame * 5);
      state = arrive(state, text, now, false);
      state = advance(state, now + 1);
      expect(prefix(state)).toBe(text);
      expect(state.arrivals).toHaveLength(0);
    }
  });

  it("coalesces high-frequency arrivals while the main thread is busy", () => {
    let state = settled("");
    for (let i = 0; i < 300; i++) {
      state = arrive(state, state.source + "word", i * 1000 / 300, false);
    }
    expect(state.arrivals).toHaveLength(1);
    expect(at(state, 1000)).toBe("word".repeat(300));
  });

  it("smooths sparse provider batches and catches up before another 90 ms burst", () => {
    const start = advance(arrive(settled(""), "A", 0, false), 16);
    const text = "A" + "字".repeat(27);
    const next = arrive(start, text, 90, false);
    expect(at(next, 107).length).toBeGreaterThan(1);
    expect(at(next, 140).length).toBeLessThan(text.length);
    expect(at(next, 165)).toBe(text);
  });

  it("rewrites non-prefix text synchronously", () => {
    const s0 = advance(arrive(settled(""), "hello world", 0, false), 30);
    expect(prefix(arrive(s0, "completely new", 40, false))).toBe(
      "completely new",
    );
  });

  it("keeps grapheme boundaries and exact final characters for emoji, ZWJ, marks, newlines", () => {
    const text = "👨‍👩‍👧‍👦e\u0301\n🇨🇳👍🏽a\r\n字";
    const bounds = boundaries(text);
    const s = arrive(settled(""), text, 0, false);
    let seen = 0;
    for (let t = 0; t <= 300; t += 5) {
      const st = advance(s, t);
      expect(st.shown).toBeGreaterThanOrEqual(seen);
      seen = st.shown;
      expect(bounds).toContain(st.shown);
      expect(text.startsWith(prefix(st))).toBe(true);
    }
    expect(at(s, 300)).toBe(text);
  });

  it("holds a lone high surrogate until its low half arrives", () => {
    const [high, low] = ["😀"[0]!, "😀"[1]!];
    const s0 = arrive(settled(""), `a${high}`, 0, false);
    expect(at(s0, 500)).toBe("a");
    const s1 = arrive(s0, `a${high}${low}`, 10, false);
    expect(at(s1, 400)).toBe(`a${high}${low}`);
  });

  it("shows 1-2 char fragments by 35ms", () => {
    for (const fragment of ["a", "字", "ab"]) {
      expect(at(arrive(settled(""), fragment, 0, false), 35)).toBe(fragment);
    }
  });

  it("keeps a small late fragment from jumping a large earlier batch", () => {
    const big = "中".repeat(100);
    const s0 = arrive(settled(""), big, 0, false);
    const s1 = arrive(s0, `${big}a`, 10, false);
    const p50 = at(s1, 50);
    expect(p50.length).toBeGreaterThan(0);
    expect(p50.length).toBeLessThan(101);
    expect(at(s1, 200)).toBe(`${big}a`);
  });

  it("settles a finished source hold on a lone high surrogate with no more arrivals", () => {
    const [high, low] = ["😀"[0]!, "😀"[1]!];
    const source = `a${high}`;
    const held = advance(arrive(settled(""), source, 0, false), 500);
    expect(prefix(held)).toBe("a");
    expect(held.arrivals).toEqual([]);
    const done = arrive(held, source, 600, true);
    expect(prefix(done)).toBe(source);
    const completed = arrive(done, `a${high}${low}`, 700, true);
    expect(at(completed, 1000)).toBe(`a${high}${low}`);
  });
});
