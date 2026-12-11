const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, '../app.js'), 'utf8');

class Node {
  constructor(tag = '') { this.tagName = tag; this.children = []; this.listeners = {}; this.attrs = {}; this.value = ''; this.disabled = false; this._text = ''; }
  appendChild(node) { this.children.push(node); return node; }
  setAttribute(key, value) { this.attrs[key] = value; if (key === 'disabled') this.disabled = true; }
  addEventListener(event, fn) { (this.listeners[event] ||= []).push(fn); }
  async fire(event) { for (const fn of this.listeners[event] || []) await fn({ preventDefault() {} }); }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(n => n.textContent).join(''); }
  set innerHTML(value) { this._text = value; this.children = []; }
  get innerHTML() { return this._text; }
  querySelector(selector) { return this.selectors?.[selector] || null; }
  reset() { this.resets = (this.resets || 0) + 1; }
}
function nodes(root) { return [root, ...root.children.flatMap(nodes)]; }
function harness({ ids = [], storage = {}, fetch = async () => { throw Error('offline'); }, fields = {} } = {}) {
  const elements = Object.fromEntries(ids.map(id => [id, new Node()]));
  const values = new Map(Object.entries(storage));
  const timers = [];
  const context = vm.createContext({ console, Date, Math, Set, Map, URL, fetch,
    localStorage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) },
    document: { createElement: tag => new Node(tag), createTextNode: text => { const n = new Node(); n.textContent = text; return n; }, getElementById: id => elements[id] || null },
    location: { pathname: '/test', href: '', reload() {} }, setTimeout: fn => timers.push(fn),
    FormData: class { get(key) { return fields[key] ?? ''; } }, alert() {}, confirm: () => true
  });
  vm.runInContext(source, context);
  return { context, elements, values, timers, run: code => vm.runInContext(code, context) };
}
const sha = 'a'.repeat(40);
const checkedAt = '2026-12-03T12:34:56.000Z';
const app = { id: 'server_1', name: 'CI app', description: 'Example', languages: [], tags: [], status: 'approved', verification_status: 'passed', verification_sha: sha, verification_checked_at: checkedAt };
const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const tick = () => new Promise(resolve => setImmediate(resolve));

test('only server-sourced passed metadata produces a green GitHub badge with SHA and time', async () => {
  for (const metadata of [app, ...['blocked', 'missing', 'unavailable', 'invalid', undefined].map(status => ({ ...app, verification_status: status })), { ...app, verification_sha: 'abc' }, { ...app, verification_checked_at: null }]) {
    const h = harness({ fetch: async () => response({ items: [metadata] }) });
    h.context.out = new Node();
    await h.run('(async () => renderApps(await fetchBackendApps(), out, {enableLikes:false}))()');
    const badges = nodes(h.context.out).filter(n => n.textContent.startsWith('GitHub checks passed') && n.tagName === 'span');
    const valid = metadata.verification_status === 'passed' && metadata.verification_sha === sha && metadata.verification_checked_at;
    assert.equal(badges.length, valid ? 1 : 0);
    if (valid) {
      assert.match(badges[0].attrs.style, /#16a34a/);
      assert.match(badges[0].textContent, new RegExp(sha));
      assert.match(badges[0].textContent, new RegExp(checkedAt));
      assert.doesNotMatch(badges[0].textContent, /secure|safe/i);
    }
  }
  const h = harness();
  h.context.out = new Node(); h.context.local = app;
  h.run('renderApps([local], out, {enableLikes:false})');
  assert.doesNotMatch(h.context.out.textContent, /GitHub checks passed/);
});
