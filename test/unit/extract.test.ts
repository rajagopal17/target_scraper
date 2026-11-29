import { describe, expect, it } from 'vitest';
import { cleanFragment, cleanHtml, htmlSkeleton } from '../../src/extract/cleaner.js';
import { contentHash, dedupHash, norm, normUrl } from '../../src/extract/dedup.js';
import { normalizeConsultantType, normalizeFields, normalizeLocation, parseDate, parseDurationMonths } from '../../src/extract/normalize.js';
import { Prefilter } from '../../src/extract/prefilter.js';
import { canonicalUrl, stripTracking } from '../../src/extract/url.js';
import { loadConfig } from '../../src/config/load.js';
import { fixture } from '../helpers/app.js';

describe('norm / normUrl golden (F11.6)', () => {
  it.each([
    ['RFP: Selection of Consulting Firm for Health Study', 'consulting firm for health study'],
    ['Request for Expressions of Interest – Gender Specialist', 'gender specialist'],
    ['Call for Proposals: Women’s Leadership (Ref No. 2026/11)', 'women s leadership 2026 11'],
    ['Recruitment of  National  Consultant', 'national consultant'],
    ['ＥＯＩ Climate Ｓｔｕｄｙ', 'climate study'],
  ])('norm(%s)', (input, expected) => expect(norm(input)).toBe(expected));

  it.each([
    ['https://CMS.ADB.org/notice/1/?utm_source=x&b=2&a=1#frag', 'https://cms.adb.org/notice/1/?a=1&b=2'],
    ['https://cms.adb.org/notice/1/', 'https://cms.adb.org/notice/1'],
    ['https://x.org/p;jsessionid=ABC?id=5&gclid=zz', 'https://x.org/p?id=5'],
    ['https://x.org/?fbclid=1', 'https://x.org'],
  ])('normUrl(%s)', (input, expected) => expect(normUrl(input)).toBe(expected));

  it('dedup hash ignores tracking params and noise words', () => {
    expect(dedupHash('s', 'RFP: Health Study', 'https://x.org/a?utm_medium=e')).toBe(dedupHash('s', 'Health Study', 'https://x.org/a'));
    expect(dedupHash('s1', 'Health Study', 'https://x.org/a')).not.toBe(dedupHash('s2', 'Health Study', 'https://x.org/a'));
  });

  it('content hash changes when a data field changes', () => {
    const base = { project_name: 'A project', location: null, sector: null, expertise: null, consultant_type: null, engagement_period_months: null, published_date: null, deadline: '2027-01-01', related_url: 'https://x.org' } as const;
    expect(contentHash(base)).not.toBe(contentHash({ ...base, deadline: '2027-02-01' }));
  });

  it('strips tracking and keeps fragments only for SPAs', () => {
    expect(stripTracking('https://x.org/a?utm_campaign=1&id=2')).toBe('https://x.org/a?id=2');
    expect(canonicalUrl('https://x.org/a#section')).toBe('https://x.org/a');
    expect(canonicalUrl('https://x.org/#/tender/5', { fragmentRouted: true })).toBe('https://x.org/#/tender/5');
  });
});

describe('normalizer (F11.3)', () => {
  it.each([
    ['15 Jan 2027', '2027-01-15'], ['15 January 2027', '2027-01-15'], ['January 15, 2027', '2027-01-15'],
    ['2027-01-15', '2027-01-15'], ['15/01/2027', '2027-01-15'], ['Deadline: 30 December 2026', '2026-12-30'],
    ['1st October 2026', '2026-10-01'], ['15-Jan-2027', '2027-01-15'],
    ['2026-12-31T23:30:00Z', '2027-01-01'],               // converted to Asia/Kolkata
    ['31 Dec 2026 23:00 GMT', '2027-01-01'],
    ['31 Dec 2026 10:00 (New York time)', '2026-12-31'],
    ['not a date', null], ['', null],
  ])('parseDate(%s) → %s', (input, expected) => expect(parseDate(input)).toBe(expected));

  it.each([
    ['6 weeks', 1.5], ['120 working days', 6], ['6 months', 6], ['1 year', 12], ['90 days', 3], ['18', 18], ['n/a', null],
  ])('parseDurationMonths(%s)', (input, expected) => expect(parseDurationMonths(input)).toBe(expected));

  it('title-cases country names', () => {
    expect(normalizeLocation('INDIA')).toBe('India');
    expect(normalizeLocation('viet nam')).toBe('Viet Nam');
    expect(normalizeLocation('india, Maharashtra')).toBe('India, Maharashtra');
    expect(normalizeLocation('  ')).toBeNull();
  });

  it('maps consultant types', () => {
    expect(normalizeConsultantType('Individual Consultant')).toBe('individual');
    expect(normalizeConsultantType('Consulting firm')).toBe('firm');
    expect(normalizeConsultantType('CSO / NGO')).toBe('ngo');
    expect(normalizeConsultantType('Individual or firm')).toBe('either');
  });

  it('normalizes a record', () => {
    const r = normalizeFields({ project_name: '  Gender   study ', related_url: 'https://x.org/a?utm_source=1#top', engagement_period_months: 1.55, deadline: '15 Jan 2027' });
    expect(r).toMatchObject({ project_name: 'Gender study', related_url: 'https://x.org/a', engagement_period_months: 1.6, deadline: '2027-01-15' });
  });
});

describe('prefilter (F11.1)', () => {
  const pf = new Prefilter(loadConfig('config/scraper.config.yaml').prefilter);
  it('excludes capital-intensive keywords', () => expect(pf.check('Construction of bridge', '')).toMatchObject({ excluded: true, keyword: 'construction of' }));
  it('override keywords win', () => expect(pf.check('Construction of bridge – supervision consultant', '').excluded).toBe(false));
  it('word boundaries (EPC not inside other words)', () => expect(pf.check('Repcon study', '').excluded).toBe(false));
  it('passes neutral items', () => expect(pf.check('Gender assessment', '').excluded).toBe(false));
});

describe('page cleaner (F8)', () => {
  const html = fixture('adb_cms/listing_p1.html');
  const base = 'https://cms.adb.org/consulting?page=1';

  it('listing mode: no script text, no nav/footer, keeps tables and absolute links', () => {
    const c = cleanHtml(html, { baseUrl: base, mode: 'listing' });
    expect(c.markdown).not.toMatch(/window\.tracker|<script/);
    expect(c.markdown).not.toMatch(/We use cookies/);
    expect(c.markdown).not.toMatch(/© ADB/);
    expect(c.markdown).toMatch(/\| 12345 \|/);
    expect(c.links.find((l) => l.text.startsWith('Gender'))?.href).toBe('https://cms.adb.org/notice/12345');
  });

  it('snapshot: ADB listing', () => {
    expect(cleanHtml(html, { baseUrl: base, mode: 'listing' }).markdown).toMatchSnapshot();
  });

  it('snapshot: UN Women listing', () => {
    expect(cleanHtml(fixture('unwomen_pi/listing.html'), { baseUrl: 'https://www.unwomen.org/en/about-us/programme-implementation', mode: 'listing' }).markdown).toMatchSnapshot();
  });

  it('detail mode uses readability main content', () => {
    const c = cleanHtml(fixture('adb_cms/notice_12345.html'), { baseUrl: 'https://cms.adb.org/notice/12345', mode: 'detail' });
    expect(c.markdown).toMatch(/Expertise: gender analysis/);
    expect(c.markdown).not.toMatch(/Home/);
  });

  it('hash is stable for identical content', () => {
    const a = cleanHtml(html, { baseUrl: base, mode: 'listing' });
    const b = cleanHtml(html, { baseUrl: base, mode: 'listing' });
    expect(a.contentHash).toBe(b.contentHash);
  });

  it('truncates at a paragraph boundary', () => {
    const big = `<main>${Array.from({ length: 50 }, (_, i) => `<p>paragraph ${i} ${'x'.repeat(80)}</p>`).join('')}</main>`;
    const c = cleanHtml(big, { baseUrl: base, mode: 'listing', maxChars: 500 });
    expect(c.markdown.length).toBeLessThanOrEqual(500);
    expect(c.markdown.endsWith('x')).toBe(true);
  });

  it('renders a table row fragment inline', () => {
    const md = cleanFragment('<tr><td>1</td><td><a href="/a">Title here</a></td></tr>', base);
    expect(md).toBe('1 | [Title here](https://cms.adb.org/a)');
  });

  it('skeleton collapses repeated siblings', () => {
    const s = htmlSkeleton(`<main><ul>${'<li class="x">a</li>'.repeat(10)}</ul></main>`);
    expect(s).toMatch(/… 7 more li\.x/);
  });
});
