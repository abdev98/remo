const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024; // 16 MB for file chunks / relay frames
const HEARTBEAT_INTERVAL_MS = 10000;

// Map<deviceId, { ws, deviceId, name, platform, connectedAt, activePeers: Set<string>, requests: Map<deviceId, sessionId> }>
const peers = new Map();

function normalizeId(raw) {
  return String(raw || '').replace(/\D/g, '').slice(0, 12);
}

function safeSend(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

// Requests that a lost device never answered: tell the senders, so that they can ask again
function returnRequests(entry) {
  for (const [requesterId, sessionId] of entry.requests) {
    safeSend(peers.get(requesterId)?.ws, {
      type: 'peer-offline',
      targetId: entry.deviceId,
      sessionId,
      message: 'Target device lost its connection.'
    });
  }
  entry.requests.clear();
}

function createServer() {
  const server = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    if (url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'remo-relay',
          onlinePeers: peers.size,
          uptimeSec: Math.round(process.uptime()),
          timestamp: new Date().toISOString()
        })
      );
      return;
    }

    if (url === '/') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          name: 'Remo Relay Server',
          status: 'running',
          onlinePeers: peers.size,
          wsEndpoint: `ws://${req.headers.host || 'localhost:' + PORT}`
        })
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  const wss = new WebSocketServer({
    server,
    maxPayload: MAX_PAYLOAD_BYTES
  });

  wss.on('connection', (ws, req) => {
    let currentId = null;
    ws.isAlive = true;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (data, isBinary) => {
      ws.isAlive = true;
      if (isBinary) {
        // Optional raw binary frame forwarding is not used in JSON mode, ignore safely
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        safeSend(ws, { type: 'error', message: 'Invalid JSON payload' });
        return;
      }

      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'ping') {
        safeSend(ws, { type: 'pong', ts: msg.ts || Date.now() });
        return;
      }

      if (msg.type === 'register') {
        const deviceId = normalizeId(msg.deviceId);
        if (!deviceId || deviceId.length < 6) {
          safeSend(ws, { type: 'error', message: 'Invalid device ID' });
          return;
        }

        // Replace existing stale connection with same ID if any
        const existing = peers.get(deviceId);
        if (existing && existing.ws !== ws) {
          try {
            safeSend(existing.ws, {
              type: 'replaced',
              message: 'Another instance connected with this device ID.'
            });
            existing.ws.close(1000, 'Replaced');
          } catch {
            // ignore
          }
        }

        currentId = deviceId;
        peers.set(deviceId, {
          ws,
          deviceId,
          name: String(msg.name || 'Remo Device').slice(0, 64),
          platform: String(msg.platform || 'unknown').slice(0, 32),
          connectedAt: Date.now(),
          activePeers: new Set(),
          requests: new Map()
        });
        if (existing) returnRequests(existing);

        safeSend(ws, {
          type: 'registered',
          deviceId,
          onlinePeers: peers.size
        });
        return;
      }

      if (!currentId || !peers.has(currentId)) {
        safeSend(ws, { type: 'error', message: 'Not registered yet' });
        return;
      }

      const sender = peers.get(currentId);
      const targetId = normalizeId(msg.targetId);
      const target = targetId ? peers.get(targetId) : null;

      if (msg.type === 'lookup') {
        safeSend(ws, {
          type: 'lookup-result',
          targetId,
          online: Boolean(target),
          name: target ? target.name : null,
          platform: target ? target.platform : null
        });
        return;
      }

      if (!target) {
        if (
          msg.type === 'connect-request' ||
          msg.type === 'signal' ||
          msg.type === 'relay-data'
        ) {
          safeSend(ws, {
            type: 'peer-offline',
            targetId,
            sessionId: msg.sessionId || null,
            message: 'Target device is offline or unreachable.'
          });
        }
        return;
      }

      switch (msg.type) {
        case 'connect-request': {
          const sessionId = msg.sessionId || crypto.randomBytes(12).toString('hex');
          target.requests.set(currentId, sessionId);
          safeSend(target.ws, {
            type: 'connect-request',
            sessionId,
            fromId: currentId,
            fromName: sender.name,
            fromPlatform: sender.platform,
            password: typeof msg.password === 'string' ? msg.password : '',
            requestedPermissions: msg.requestedPermissions || null
          });
          break;
        }

        case 'connect-accept': {
          sender.requests.delete(targetId);
          sender.activePeers.add(targetId);
          target.activePeers.add(currentId);
          safeSend(target.ws, {
            type: 'connect-accept',
            sessionId: msg.sessionId,
            fromId: currentId,
            fromName: sender.name,
            fromPlatform: sender.platform,
            permissions: msg.permissions || {},
            unattended: Boolean(msg.unattended)
          });
          break;
        }

        case 'connect-reject': {
          sender.requests.delete(targetId);
          safeSend(target.ws, {
            type: 'connect-reject',
            sessionId: msg.sessionId,
            fromId: currentId,
            reason: String(msg.reason || 'Connection rejected by remote user.').slice(0, 200)
          });
          break;
        }

        case 'permissions-update': {
          safeSend(target.ws, {
            type: 'permissions-update',
            sessionId: msg.sessionId,
            fromId: currentId,
            permissions: msg.permissions || {}
          });
          break;
        }

        case 'session-end': {
          sender.activePeers.delete(targetId);
          target.activePeers.delete(currentId);
          safeSend(target.ws, {
            type: 'session-end',
            sessionId: msg.sessionId,
            fromId: currentId,
            reason: String(msg.reason || 'Disconnected').slice(0, 120)
          });
          break;
        }

        case 'signal': {
          safeSend(target.ws, {
            type: 'signal',
            sessionId: msg.sessionId,
            fromId: currentId,
            data: msg.data
          });
          break;
        }

        case 'relay-data': {
          safeSend(target.ws, {
            type: 'relay-data',
            sessionId: msg.sessionId,
            fromId: currentId,
            payload: msg.payload
          });
          break;
        }

        default:
          break;
      }
    });

    ws.on('close', () => {
      if (!currentId) return;
      const entry = peers.get(currentId);
      if (entry && entry.ws === ws) {
        for (const peerId of entry.activePeers) {
          const peer = peers.get(peerId);
          if (peer) {
            peer.activePeers.delete(currentId);
            safeSend(peer.ws, {
              type: 'session-end',
              fromId: currentId,
              reason: 'Remote peer disconnected'
            });
          }
        }
        peers.delete(currentId);
        returnRequests(entry);
      }
    });

    ws.on('error', () => {
      // Close handler performs cleanup
    });
  });

  const interval = setInterval(() => {
    for (const [id, entry] of peers.entries()) {
      if (!entry.ws.isAlive) {
        try {
          entry.ws.terminate();
        } catch {
          // ignore
        }
        peers.delete(id);
        returnRequests(entry);
        continue;
      }
      entry.ws.isAlive = false;
      try {
        entry.ws.ping();
      } catch {
        // ignore
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  wss.on('close', () => clearInterval(interval));
  server.on('close', () => {
    clearInterval(interval);
    wss.close();
  });

  return { server, wss };
}

if (require.main === module) {
  const { server } = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`[Remo Relay] Listening on http://${HOST}:${PORT} (ws://${HOST}:${PORT})`);
  });
}

module.exports = { createServer };
