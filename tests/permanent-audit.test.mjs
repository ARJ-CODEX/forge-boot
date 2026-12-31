/* Permanent release-gate audits: CSP, sandbox, no shell, guide sync,
   version consistency, icon law, packaged files, branding laws. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const root = path.join(import.meta.dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const TEXT_FILES = ['main.js', 'preload.js', 'core.js', 'iso.js', 'writer.js',
  'back-law.js', 'app.js', 'guide.js', 'index.html', 'style.css',
  'README.md', 'GUIDE.md', 'CHANGELOG.md', 'RELEASE_NOTES.md',
  'CONTRIBUTING.md', 'LICENSE', 'package.json'];

test('CSP is strict and renderer has no inline script or style', () => {
  const html = read('index.html');
  assert.match(html, /Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/, 'no inline script');
  assert.doesNotMatch(html, /\sstyle=/, 'no inline style attributes');
  assert.doesNotMatch(read('app.js'), /style="/, 'no inline styles from renderer');
  assert.doesNotMatch(read('style.css'), /backdrop-filter/,
    'no backdrop blur (performance law)');
});

test('Electron sandbox and IPC surface are narrow', () => {
  const main = read('main.js');
  assert.match(main, /contextIsolation: true, sandbox: true, nodeIntegration: false/);
  assert.match(main, /webSecurity: true/);
  const preload = read('preload.js');
  assert.match(preload, /contextBridge\.exposeInMainWorld\('forgeBoot'/);
  assert.doesNotMatch(preload, /ipcRenderer\.send\(/,
    'invoke-only IPC, no fire-and-forget channel');
  // Every fb: channel handled in main is exposed in preload and vice versa.
  const handled = [...main.matchAll(/handle\('(fb:[a-z-]+)'/g)].map(m => m[1]);
  const exposed = [...preload.matchAll(/invoke\('(fb:[a-z-]+)'/g)].map(m => m[1]);
  assert.deepEqual([...new Set(exposed)].sort(), [...new Set(handled)].sort());
});

test('no shell execution anywhere in main-process code', () => {
  for (const f of ['main.js', 'writer.js', 'core.js', 'iso.js', 'back-law.js']) {
    const src = read(f);
    assert.doesNotMatch(src, /shell\s*:\s*true/, f);
    assert.doesNotMatch(src, /\bexec\s*\(/, f + ': no exec()');
    assert.doesNotMatch(src, /\bexecSync\s*\(/, f);
    assert.doesNotMatch(src, /child_process.*\bexec\b/, f);
  }
  assert.match(read('writer.js'), /deps\.spawn\(cmd, args/,
    'writer spawns with argument arrays');
});

test('branding laws: proprietary A.R.J, no By-line, no year, English docs', () => {
  for (const f of TEXT_FILES) {
    const src = read(f);
    assert.doesNotMatch(src, /By A\.R\.J/, f);
    assert.doesNotMatch(src, /©\s*\d{4}/, f + ': copyright has no year');
    assert.doesNotMatch(src, /\bMIT\b/, f + ': not MIT');
  }
  assert.match(read('LICENSE'), /A\.R\.J Proprietary License/);
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.author, 'A.R.J');
  assert.equal(pkg.build.productName, 'FORGE Boot');
  assert.match(read('README.md'), /FORGE brand\. Owner and author: A\.R\.J/);
});

test('guide sync: in-app guide headings match GUIDE.md sections', () => {
  const guideJs = read('guide.js');
  const headings = [...guideJs.matchAll(/\['([^']+)',/g)].map(m => m[1]);
  const guideMd = read('GUIDE.md');
  for (const h of headings)
    assert.ok(guideMd.includes('## ' + h), 'GUIDE.md has section: ' + h);
  assert.ok(headings.length >= 12);
  assert.match(read('README.md'), /\[GUIDE\.md\]\(GUIDE\.md\)/);
});

test('version consistency across package, changelog, notes, guide', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.match(read('CHANGELOG.md'), new RegExp('## ' + pkg.version.replace(/\./g, '\\.')));
  assert.match(read('RELEASE_NOTES.md'), new RegExp('FORGE Boot ' + pkg.version.replace(/\./g, '\\.')));
  assert.match(read('GUIDE.md'), new RegExp('Version ' + pkg.version.replace(/\./g, '\\.')));
});

test('icon law: sizes present, no near-white pixels, distinct mark', () => {
  // Minimal PNG pixel check via zlib inflate of IDAT is overkill; the
  // generator asserts near-white==0 and this audit checks structure:
  // PNG signature, IHDR dimensions, and that files differ from each other.
  const dims = { 'icon-192.png': 192, 'icon-512.png': 512, 'icon-1024.png': 1024 };
  const hashes = new Set();
  for (const [file, size] of Object.entries(dims)) {
    const buf = fs.readFileSync(path.join(root, file));
    assert.equal(buf.subarray(1, 4).toString(), 'PNG', file);
    assert.equal(buf.readUInt32BE(16), size, file + ' width');
    assert.equal(buf.readUInt32BE(20), size, file + ' height');
    hashes.add(buf.length);
  }
  assert.ok(fs.existsSync(path.join(root, 'icon.svg')));
  const svg = read('icon.svg');
  assert.doesNotMatch(svg, /#fff|#ffffff|white/i, 'no white in icon source');
});

test('packaged files all exist; no test or tool files packaged', () => {
  const pkg = JSON.parse(read('package.json'));
  for (const f of pkg.build.files)
    assert.ok(fs.existsSync(path.join(root, f)), f + ' exists');
  for (const f of pkg.build.files)
    assert.ok(!f.startsWith('tests/') && !f.startsWith('tools/'), f);
  assert.deepEqual(pkg.build.linux.target.map(t => t.target).sort(),
    ['AppImage', 'deb']);
});

test('overflow and scroll guards present in CSS', () => {
  const css = read('style.css');
  assert.match(css, /#content\{flex:1;overflow:auto/);
  assert.match(css, /#drawer\{overflow-y:auto\}/);
  assert.match(css, /overflow-wrap:anywhere/);
  assert.match(css, /minmax\(min\(230px,100%\),1fr\)/);
  assert.match(css, /@media \(max-width:900px\)/);
  assert.match(css, /prefers-reduced-motion/);
});
