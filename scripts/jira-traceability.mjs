import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const suites = [
  { name: 'functional', directory: 'src/test/functional/tests' },
  { name: 'routes', directory: 'src/test/routes' },
];
const output = path.join(root, 'test-results', 'jira-traceability.csv');

const STORY = /@(AMP-\d+)/g;
// A test's title follows `test(`, `test.skip(` and so on, or the `)(` that closes `test.each([...])`
const CALL = /\btest(?:\.\w+)?\(|\)\(/g;
const TITLE = /\s*(['`])(.*?)\1/sy;
const TAGS = /\s*,\s*\{\s*tag:([^}]*)\}/y;

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(entryPath);
    return entry.name.endsWith('.ts') ? [entryPath] : [];
  });
}

function readAt(pattern, source, index) {
  pattern.lastIndex = index;
  return pattern.exec(source);
}

function taggedTests(source) {
  const tests = [];
  for (const call of source.matchAll(CALL)) {
    const title = readAt(TITLE, source, call.index + call[0].length);
    if (!title) continue;
    const tags = readAt(TAGS, source, TITLE.lastIndex)?.[1] ?? '';
    const stories = [...new Set([...`${title[2]} ${tags}`.matchAll(STORY)].map(match => match[1]))];
    if (stories.length) tests.push({ title: title[2].replace(STORY, '').trim(), stories });
  }
  return tests;
}

function csvCell(value) {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function compareRows(left, right) {
  const [leftNumber, rightNumber] = [left, right].map(row => Number(row[0].slice(4)));
  return leftNumber - rightNumber || left.slice(1).join().localeCompare(right.slice(1).join());
}

const rows = suites.flatMap(suite =>
  sourceFiles(path.join(root, suite.directory)).flatMap(file =>
    taggedTests(readFileSync(file, 'utf8')).flatMap(test =>
      test.stories.map(story => [story, suite.name, path.relative(root, file), test.title])
    )
  )
);
rows.sort(compareRows);

mkdirSync(path.dirname(output), { recursive: true });
writeFileSync(
  output,
  [['story', 'suite', 'file', 'test'], ...rows].map(row => row.map(csvCell).join(',')).join('\n') + '\n'
);
console.log(
  `${rows.length} story links covering ${new Set(rows.map(row => row[0])).size} stories: ${path.relative(root, output)}`
);
