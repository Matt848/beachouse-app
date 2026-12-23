// Tests the matching rules and the wording.  Run: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import core from '../www/core.js';
const face = (x, y = 0) => { const f = new Array(128).fill(0); f[0] = x; f[1] = y; return f; };

test('matching: right person, stranger, look-alikes', () => {
  const m = [{ id: 1, face: face(0) }, { id: 2, face: face(1) }, { id: 3, face: null }];
  assert.equal(core.bestMatch(face(.1), m).id, 1);
  assert.equal(core.bestMatch(face(.5), m), null);
  assert.equal(core.bestMatch(face(0.02), [{ id: 1, face: face(0) }, { id: 2, face: face(.05) }]), null);
  assert.equal(core.bestMatch(face(0), []), null);
});
test('opt-outs leave memory, photos are redone daily', () => {
  const f = core.makeFaces(); f.sync([{ id: 1, name: 'A', hasPhoto: true }, { id: 2, name: 'B', hasPhoto: false }]);
  assert.deepEqual(f.todo().map(m => m.id), ['1']);
  f.set({ id: 1, face: face(0), madeAt: Date.now() }); assert.equal(f.todo().length, 0); assert.equal(f.todo(Date.now() + 21 * 3600e3).length, 1);
  f.sync([{ id: 2, name: 'B', hasPhoto: false }]); assert.deepEqual(f.all().map(m => m.id), ['2']);
  f.sync([{ id: 2, name: 'B2', hasPhoto: true }]); assert.equal(f.get(2).name, 'B2');
});
test('wording and sounds', () => {
  const say = (reason, extra) => { const v = core.verdict({ reason, name: 'Ana', ...extra }); return [v.title, v.sub, v.sound]; };
  assert.deepEqual(say('active', { plan: 'Week pass' }), ['Welcome, Ana', 'Has a membership: Week pass', 'ding']);
  assert.deepEqual(say('suspended'), ['Ana, your membership is suspended', 'Please see reception.', 'buzz']);
  assert.deepEqual(say('no_membership'), ['Ana does not have a membership', 'Please see reception.', 'buzz']);
  assert.deepEqual(say('not_member'), ['Ana is not currently a member', 'Please see reception.', 'buzz']);
  assert.deepEqual(say('not_started', { startsOn: '2026-12-27' })[0], 'Ana, your membership starts on Sunday 27 December');
  for (const r of ['no_match', 'check_plan', 'offline', 'error', undefined]) assert.equal(say(r)[2], 'none');
  assert.equal(core.verdict({ reason: 'suspended' }).title, 'Your membership is suspended');
});
