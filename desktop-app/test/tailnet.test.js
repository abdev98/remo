const test = require('node:test');
const assert = require('node:assert');
const { parseStatus } = require('../tailnet');

test('only online devices of the same user can be the relay', () => {
  const peer = (UserID, Online, ip) => ({ UserID, Online, TailscaleIPs: [ip, 'fd7a::1'] });
  const status = parseStatus(JSON.stringify({
    BackendState: 'Running',
    Self: { UserID: 1, TailscaleIPs: ['fd7a::9', '100.64.0.1'] },
    Peer: { a: peer(1, true, '100.64.0.2'), b: peer(1, false, '100.64.0.3'), c: peer(2, true, '100.64.0.4') }
  }));
  assert.deepEqual(status, { running: true, ip: '100.64.0.1', peers: ['100.64.0.2'] });
});

test('a signed-out device has no peers', () => {
  assert.deepEqual(parseStatus('{"BackendState":"NeedsLogin","Self":{"TailscaleIPs":null},"Peer":null}'), {
    running: false, ip: null, peers: []
  });
});
