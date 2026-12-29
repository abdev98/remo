const test = require('node:test');
const assert = require('node:assert');
const { InputController, eventToEvdev } = require('../input-control');

const controller = () => {
  const c = Object.create(InputController.prototype);
  c.sent = [];
  c.runWindowsCommand = (cmd) => c.sent.push(cmd);
  c.runTool = (_tool, args) => c.sent.push(args.join(' '));
  return c;
};

test('shifted symbols resolve to their physical key', () => {
  assert.equal(eventToEvdev({ key: '!', code: 'Digit1' }), 2);
  assert.equal(eventToEvdev({ key: '?', code: 'Slash' }), 53);
  assert.equal(eventToEvdev({ key: 'Q', code: 'KeyQ' }), 16);
});

test('older viewers that send only the key still work', () => {
  assert.equal(eventToEvdev({ key: 'a' }), 30);
  assert.equal(eventToEvdev({ key: 'constructor' }), null);
});

test('Windows types shifted symbols', () => {
  const c = controller();
  c.handleWindows({ kind: 'keydown', key: '!', code: 'Digit1' }, 0, 0);
  assert.match(c.sent[0], /keybd_event\(49,/);
});

test('wheel scrolls in the requested direction', () => {
  const c = controller();
  c.handleWindows({ kind: 'wheel', deltaY: 100 }, 0, 0);
  assert.match(c.sent[0], /0x0800, 0, 0, -120/);
  c.handleXdotool({ kind: 'wheel', deltaY: 200 }, 0, 0);
  assert.equal(c.sent[1], 'click --repeat 2 --delay 0 5');
});

test('queued pointer moves collapse but clicks are kept in order', () => {
  const c = Object.create(InputController.prototype);
  c.queue = [];
  c.toolRunning = true; // hold the queue
  c.runTool('x', ['move1'], true);
  c.runTool('x', ['move2'], true);
  c.runTool('x', ['click']);
  c.runTool('x', ['move3'], true);
  assert.deepEqual(c.queue.map((q) => q.args[0]), ['move2', 'click', 'move3']);
});
