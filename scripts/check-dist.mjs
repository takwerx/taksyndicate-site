// Checks the built site in dist/ after `astro build`. Used by .github/workflows/build-check.yml,
// and safe to run by hand:  node scripts/check-dist.mjs
//
// It fails (exit 1) when a page is missing or empty, when the generated data is empty, or when
// a link inside the site points to a file that does not exist. It never deploys anything.
//
// The community list needs COMMUNITY_TOKEN, which the PR check does not have. An empty community
// list is a warning, not a failure.

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DIST = path.join(ROOT, 'dist');
const errors = [];
const warnings = [];
const fail = (m) => errors.push(m);

if (!fs.existsSync(DIST)) {
  console.error('dist/ does not exist. Run the build first.');
  process.exit(1);
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}
const files = walk(DIST);
const rel = (f) => path.relative(DIST, f).split(path.sep).join('/');
const fileSet = new Set(files.map(rel));
const htmlFiles = files.filter((f) => f.endsWith('.html'));

// 1. The main pages exist and are complete.
const PAGES = [
  '', 'faq', 'infra-tak', 'takwerx', 'plugins', 'cloudtak', 'community', 'geospatial-video',
  'uas', 'links', 'shields', 'atak-terminal', 'atlas-mdm', 'who-is-using-tak',
  'support', 'support/thanks',
];
for (const p of PAGES) {
  const f = p ? `${p}/index.html` : 'index.html';
  if (!fileSet.has(f)) fail(`missing page: ${f}`);
}
for (const f of ['sitemap-index.xml', 'robots.txt', '_headers', '_redirects']) {
  if (!fileSet.has(f)) fail(`missing file: ${f}`);
}

// 2. Every HTML page is whole: a title, a closing tag, and some content.
for (const f of htmlFiles) {
  const html = fs.readFileSync(f, 'utf8');
  if (html.length < 1000) fail(`${rel(f)}: only ${html.length} bytes`);
  if (!/<title>[^<]+<\/title>/i.test(html)) fail(`${rel(f)}: no <title>`);
  if (!/<\/html>\s*$/i.test(html)) fail(`${rel(f)}: no closing </html>`);
}

// Redirects from dist/_redirects (a plugin that moved to another page has no page of its own).
const redirects = fs.existsSync(path.join(DIST, '_redirects'))
  ? fs.readFileSync(path.join(DIST, '_redirects'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/)[0])
  : [];
const redirected = (p) => redirects.some((r) => (r.endsWith('/*') ? p.startsWith(r.slice(0, -1)) : p.replace(/\/$/, '') === r.replace(/\/$/, '')));
// 3. The generated data is not empty, and each plugin has its page.
function readJson(p) {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8')); } catch (e) { fail(`${p}: ${e.message}`); return null; }
}
const plugins = readJson('src/data/plugins.json');
if (plugins) {
  const list = plugins.plugins || [];
  if (list.length === 0) fail('src/data/plugins.json has no plugins');
  for (const pl of list) if (!redirected(`/plugins/${pl.slug}`) && !fileSet.has(`plugins/${pl.slug}/index.html`)) fail(`missing plugin page: plugins/${pl.slug}/index.html`);
  console.log(`plugins: ${list.length}`);
}
const cloudtak = readJson('src/data/cloudtak.json');
if (cloudtak) {
  const np = (cloudtak.plugins || []).length;
  const ne = (cloudtak.etls || []).length;
  if (np === 0) fail('src/data/cloudtak.json has no CloudTAK plugins (catalog not read?)');
  if (ne === 0) fail('src/data/cloudtak.json has no ETLs (catalog not read?)');
  console.log(`cloudtak plugins: ${np}, etls: ${ne}`);
}
const community = readJson('src/data/community.json');
if (community) {
  const n = (community.accounts || community.community || []).length;
  if (n === 0) warnings.push('community list is empty (no COMMUNITY_TOKEN here, as expected for a PR check)');
  console.log(`community accounts: ${n}`);
}

// 4. Links and files inside the site point to something that exists.
let linkCount = 0;
for (const f of htmlFiles) {
  const html = fs.readFileSync(f, 'utf8');
  for (const m of html.matchAll(/\b(?:href|src)="(\/[^"#?]*)(?:[?#][^"]*)?"/g)) {
    const target = decodeURIComponent(m[1]);
    if (target.startsWith('//')) continue;
    if (target.startsWith('/api/')) continue; // answered by the Worker, not a file
    linkCount++;
    const clean = target.replace(/^\//, '');
    const ok = clean === '' || fileSet.has(clean) || fileSet.has(`${clean.replace(/\/$/, '')}/index.html`) || redirected(target);
    if (!ok) fail(`${rel(f)}: link to ${target} points to nothing`);
  }
}
console.log(`pages: ${htmlFiles.length}, internal links checked: ${linkCount}`);

for (const w of warnings) console.warn(`warning: ${w}`);
if (errors.length) {
  const seen = [...new Set(errors)];
  console.error(`\n${seen.length} problem(s):`);
  for (const e of seen.slice(0, 50)) console.error(`  - ${e}`);
  process.exit(1);
}
console.log('dist check: OK');
