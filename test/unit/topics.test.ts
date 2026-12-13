import { describe, expect, it } from 'vitest';
import { clusterTopics, matchTopics, nearestTopic, normalize, seededRandom, topicCentre, topicCount } from '../../src/topics/cluster.js';
import { ctfidf, pickKeywords, terms } from '../../src/topics/keywords.js';
import { cleanName, keywordName } from '../../src/topics/naming.js';

/** Three tight groups around three directions in 8 dimensions, plus one point far from all of them. */
function groups(perGroup = 12): number[][] {
  const rand = seededRandom(7);
  const axes = [0, 3, 6];
  const out: number[][] = [];
  for (const a of axes) {
    for (let i = 0; i < perGroup; i++) {
      const v = Array.from({ length: 8 }, () => (rand() - 0.5) * 0.1);
      v[a] += 1;
      out.push(normalize(v));
    }
  }
  return out;
}

describe('topic clustering', () => {
  it('finds the groups, the same way every time', () => {
    const vs = groups();
    const a = clusterTopics(vs, { minTopicSize: 5, k: 3 });
    const b = clusterTopics(vs, { minTopicSize: 5, k: 3 });
    expect(a).toEqual(b);
    expect(a.topics).toBe(3);
    for (let g = 0; g < 3; g++) {
      const labels = new Set(a.labels.slice(g * 12, g * 12 + 12).filter((l) => l !== null));
      expect(labels.size).toBe(1); // each group lands in one topic
    }
  });

  it('leaves everything ungrouped when there are too few calls', () => {
    expect(clusterTopics(groups(1), { minTopicSize: 5 })).toEqual({ labels: [null, null, null], topics: 0 });
  });

  it('drops topics smaller than the minimum size', () => {
    const r = clusterTopics(groups(), { minTopicSize: 13, k: 3 });
    expect(r.topics).toBe(0);
    expect(r.labels.every((l) => l === null)).toBe(true);
  });

  it('sizes the number of topics to the number of calls', () => {
    expect(topicCount(10)).toBe(2);
    expect(topicCount(800)).toBe(20);
    expect(topicCount(100_000)).toBe(40);
  });

  it('assigns a new call to the nearest topic, or to none when it is far from all', () => {
    const vs = groups();
    const topics = [0, 1, 2].map((g) => ({ id: g + 10, ...topicCentre(vs.slice(g * 12, g * 12 + 12)) }));
    expect(nearestTopic(vs[13], topics)).toBe(11);
    const far = normalize([0, 0, 0, 0, 0, 0, 0, 0].map((_, i) => (i === 1 || i === 4 ? 1 : 0)));
    expect(nearestTopic(far, topics)).toBeNull();
  });

  it("keeps last week's id for a topic that is still there", () => {
    const vs = groups();
    const prev = [{ id: 5, centre: topicCentre(vs.slice(0, 12)).centre }, { id: 6, centre: topicCentre(vs.slice(24)).centre }];
    const next = [topicCentre(vs.slice(24)).centre, topicCentre(vs.slice(12, 24)).centre];
    expect([...matchTopics(next, prev)]).toEqual([[0, 6]]); // the middle group is new
  });
});

describe('topic keywords and names', () => {
  it('keeps words and two-word phrases, without stop words or numbers', () => {
    expect(terms('Call for Proposals: Maternal Health 2027')).toEqual(['maternal', 'health', 'maternal health']);
  });

  it('never makes phrases across fields, or of one word twice', () => {
    expect(terms('Cancer health research. Research; Health')).toEqual(['cancer', 'health', 'research', 'cancer health', 'health research', 'research', 'health']);
    expect(terms('Research research')).toEqual(['research', 'research']);
  });

  it('proposes words common in one topic and rare in the others', () => {
    const [health, arts] = ctfidf([
      ['Maternal health clinics', 'Maternal health training', 'Health clinics in Kenya'],
      ['Arts exchange programme', 'Cultural arts exchange', 'Arts festival'],
    ]);
    expect(health[0]).toBe('health');
    expect(health).toContain('maternal health');
    expect(arts[0]).toBe('arts');
    expect(health).not.toContain('arts');
  });

  it('keeps the candidates nearest the centre and skips overlapping ones', () => {
    const v = (x: number, y: number) => normalize([x, y]);
    const picked = pickKeywords(['genome', 'genome research', 'clinical', 'arts'], [v(1, 0.1), v(1, 0.12), v(0.6, 0.8), v(0, 1)], v(1, 0), 2);
    expect(picked).toEqual(['genome', 'clinical']);
  });

  it('cleans AI names and falls back to keywords', () => {
    expect(cleanName('"biomedical research."\n')).toBe('Biomedical research');
    expect(cleanName(' ')).toBeNull();
    expect(keywordName(['genome', 'clinical trials'])).toBe('genome · clinical trials');
    expect(keywordName([])).toBe('Unnamed topic');
  });
});
