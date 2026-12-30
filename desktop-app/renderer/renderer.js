const PERMISSION_DEFS = [
  { key: 'view', label: 'See the screen', desc: 'Live picture of your desktop' },
  { key: 'control', label: 'Use mouse and keyboard', desc: 'Click and type on this PC' },
  { key: 'clipboard', label: 'Share clipboard', desc: 'Copy text in both directions' },
  { key: 'fileTransfer', label: 'Transfer files', desc: 'Up to 25 MB per file' },
  { key: 'audio', label: 'Hear sound', desc: 'Not available on Wayland' },
  { key: 'system', label: 'Power actions', desc: 'Lock, restart or shut down' }
];

// Limits for the outgoing video, chosen by the viewer
const QUALITY = {
  sharp: { maxBitrate: 12000000, scaleResolutionDownBy: 1, hint: 'detail' },
  balanced: { maxBitrate: 5000000, scaleResolutionDownBy: 1, hint: 'detail' },
  smooth: { maxBitrate: 1500000, scaleResolutionDownBy: 1.5, hint: 'motion' }
};

const REQUEST_TIMEOUT_MS = 60000;

// Changing networks breaks connections for a while. Sessions get this long to recover.
const SESSION_LOST_MS = 90000;
const RELAY_PING_MS = 5000;
const RELAY_SILENT_MS = 15000;
const OFFLINE_WAIT_MS = 45000; // how long a connect attempt waits for a PC that is changing networks

const MAX_FILE_BASE64 = 36 * 1024 * 1024; // 25 MB file, base64 encoded
const FILE_CHUNK_SIZE = 4 * 1024 * 1024; // relay rejects messages above 16 MB

const state = {
  pendingConnect: null, // { targetId, sessionId, password, startedAt } of the request we sent
  connectTimer: null,
  requestTimer: null,
  statsTimer: null,
  online: new Map(), // deviceId -> boolean, from the relay
  config: null,
  diagnostics: null,
  ws: null,
  wsConnected: false,
  reconnectTimer: null,
  pingTimer: null,
  pendingIncomingRequest: null,

  // Host session (someone connected to this PC)
  hostSession: null, // { sessionId, peerId, peerName, permissions, pc, dc, stream, fallbackTimer, unattended }

  // Viewer session (this PC connected to a remote PC)
  viewerSession: null, // { sessionId, peerId, peerName, permissions, pc, dc, controlEnabled, fitMode, transport }

  // UI refs cached on init
  el: {}
};

function formatId(id) {
  const digits = String(id || '').replace(/\D/g, '');
  return digits.replace(/(\d{3})(?=\d)/g, '$1 ').trim();
}

function normalizeId(id) {
  return String(id || '').replace(/\D/g, '');
}

function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function toast(message, type = 'info') {
  const div = document.createElement('div');
  div.className = `toast ${type === 'error' ? 'error' : ''}`;
  div.textContent = message;
  state.el.toastContainer.appendChild(div);
  setTimeout(() => div.remove(), 3600);
}

function buildPermissionGrid(container, values, dataAttr) {
  container.innerHTML = '';
  for (const def of PERMISSION_DEFS) {
    const label = document.createElement('label');
    label.className = 'perm-item';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = Boolean(values?.[def.key]);
    input.dataset[dataAttr] = def.key;

    const textWrap = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = def.label;
    const desc = document.createElement('small');
    desc.textContent = def.desc;
    textWrap.appendChild(title);
    textWrap.appendChild(desc);

    label.appendChild(input);
    label.appendChild(textWrap);
    container.appendChild(label);
  }
}

function readPermissionGrid(container, dataAttr) {
  const perms = {};
  for (const def of PERMISSION_DEFS) {
    const el = container.querySelector(`input[data-${dataAttr.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}="${def.key}"]`);
    perms[def.key] = Boolean(el?.checked);
  }
  return perms;
}

function switchTab(tabName) {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-view').forEach((view) => {
    view.classList.toggle('active', view.id === `tab-${tabName}`);
  });
}

function setRelayStatus(status, text) {
  state.el.relayStatusDot.className = `status-dot ${status}`;
  state.el.relayStatusText.textContent = text;
}

function sendWS(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

// After a network change a socket can look open for minutes although nothing arrives.
// Data still leaving the buffer means a slow upload, not a dead line.
function checkRelayAlive() {
  if (state.ws?.readyState !== WebSocket.OPEN) return;
  const buffered = state.ws.bufferedAmount;
  if (buffered < state.relayBuffered) state.relayHeardAt = Date.now();
  state.relayBuffered = buffered;
  if (Date.now() - state.relayHeardAt > RELAY_SILENT_MS) {
    connectRelay();
    return;
  }
  sendWS({ type: 'ping', ts: Date.now() });
}

// The system reported a network change: find out quickly whether the relay is still reachable
function probeRelay() {
  const ws = state.ws;
  if (ws?.readyState !== WebSocket.OPEN) {
    connectRelay();
    return;
  }
  const askedAt = Date.now();
  sendWS({ type: 'ping', ts: askedAt });
  setTimeout(() => {
    if (state.ws === ws && state.relayHeardAt < askedAt && ws.bufferedAmount === 0) connectRelay();
  }, 6000);
}

function connectRelay() {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.pingTimer) {
    clearInterval(state.pingTimer);
    state.pingTimer = null;
  }
  if (state.ws) {
    try {
      state.ws.onclose = null;
      state.ws.close();
    } catch {
      // ignore
    }
    state.ws = null;
  }

  const url = state.config.relayUrl || 'wss://remo.amiab.tech';
  state.el.homeRelayLabel.textContent = url;
  setRelayStatus('connecting', 'Connecting…');

  let ws;
  try {
    ws = new WebSocket(url);
  } catch (err) {
    setRelayStatus('offline', 'Relay address is invalid');
    return;
  }

  state.ws = ws;
  state.wsConnected = false;
  // Without a limit an attempt made while offline can hang for minutes. A hosted relay may
  // need a minute to wake up; one of the user's own PCs answers at once.
  const openTimer = setTimeout(() => state.ws === ws && connectRelay(), url.startsWith('wss:') ? 70000 : 10000);

  ws.onopen = () => {
    clearTimeout(openTimer);
    state.wsConnected = true;
    state.relayHeardAt = Date.now();
    state.relayBuffered = 0;
    sendWS({
      type: 'register',
      deviceId: state.config.deviceId,
      name: state.config.deviceName,
      platform: `${state.diagnostics.platform} (${state.diagnostics.sessionType})`
    });

    state.pingTimer = setInterval(checkRelayAlive, RELAY_PING_MS);
  };

  ws.onmessage = async (event) => {
    if (state.ws === ws) state.relayHeardAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    await handleRelayMessage(msg);
  };

  ws.onclose = () => {
    clearTimeout(openTimer);
    state.wsConnected = false;
    if (state.pingTimer) {
      clearInterval(state.pingTimer);
      state.pingTimer = null;
    }
    setRelayStatus('offline', 'Offline');
    state.reconnectTimer = setTimeout(connectRelay, 4000);
  };

  ws.onerror = () => {
    setRelayStatus('offline', 'Cannot reach relay');
  };
}

function isFromPeer(session, msg) {
  return Boolean(session && session.sessionId === msg.sessionId && session.peerId === msg.fromId);
}

async function handleRelayMessage(msg) {
  switch (msg.type) {
    case 'registered':
      setRelayStatus('online', 'Online');
      checkRecentsOnline();
      if (state.hostSession) restartIce(state.hostSession);
      // The request or its answer may have been lost with the old line
      if (state.pendingConnect) sendConnectRequest();
      break;

    case 'lookup-result':
      state.online.set(msg.targetId, Boolean(msg.online));
      renderRecents();
      break;

    case 'connect-request':
      await handleIncomingRequest(msg);
      break;

    case 'connect-accept':
      // Only the device we asked may open a session here
      if (
        !state.pendingConnect ||
        state.pendingConnect.targetId !== msg.fromId ||
        state.pendingConnect.sessionId !== msg.sessionId
      ) {
        break;
      }
      finishConnectAttempt();
      await handleViewerAccepted(msg);
      break;

    case 'connect-reject':
      if (!state.pendingConnect || state.pendingConnect.targetId !== msg.fromId) break;
      finishConnectAttempt(msg.reason || 'The request was declined.');
      break;

    case 'peer-offline':
      if (state.pendingConnect?.targetId === msg.targetId) {
        retryConnect();
      }
      // It may only be changing networks
      if (state.viewerSession?.peerId === msg.targetId) expectReturn(state.viewerSession);
      break;

    case 'permissions-update':
      if (isFromPeer(state.viewerSession, msg)) {
        state.viewerSession.permissions = msg.permissions || {};
        updateViewerPermissionsUI();
        toast('Your permissions were changed.');
      }
      break;

    case 'session-end':
      // Without a session id it is the relay reporting that a connection dropped. The direct
      // connection may still work, or the device is about to come back.
      if (!msg.sessionId) {
        for (const s of [state.hostSession, state.viewerSession]) {
          if (s?.peerId === msg.fromId) expectReturn(s);
        }
        break;
      }
      if (state.hostSession && state.hostSession.peerId === msg.fromId) {
        closeHostSession(false);
        toast('The other device disconnected.');
      }
      if (state.viewerSession && state.viewerSession.peerId === msg.fromId) {
        closeViewerSession(false);
        toast(msg.reason || 'Session ended.');
      }
      break;

    case 'signal':
      await handleSignalMessage(msg);
      break;

    case 'relay-data':
      await handleRelayData(msg);
      break;

    default:
      break;
  }
}

// =======================
// HOST FLOW (Incoming)
// =======================
async function handleIncomingRequest(msg) {
  // Check unattended access password first!
  if (state.config.unattendedEnabled && state.config.hasPassword && msg.password) {
    const valid = await window.remoAPI.verifyPassword(msg.password);
    if (valid) {
      toast(`${msg.fromName} connected with the password.`);
      await acceptIncomingSession(msg, { ...state.config.unattendedPermissions }, true);
      return;
    }
  }

  // Only one request can be on screen. Swapping it would let a second device receive
  // the approval meant for the first.
  const pending = state.pendingIncomingRequest;
  if (pending && pending.fromId !== msg.fromId) {
    rejectRequest(msg, 'This PC is answering another request.');
    return;
  }

  state.pendingIncomingRequest = msg;
  state.el.reqPeerTitle.textContent = `${msg.fromName || 'A device'} wants to connect`;
  state.el.reqPeerMeta.textContent = `${formatId(msg.fromId)}, ${msg.fromPlatform || 'unknown system'}`;
  buildPermissionGrid(state.el.modalPermsGrid, state.config.defaultPermissions, 'modalPerm');
  // On Wayland, listing screens opens the system share dialog, so it popped up on every
  // request before anyone clicked Accept. The portal picks the screen there instead.
  const onWayland = state.diagnostics.sessionType === 'wayland';
  state.el.reqScreenField.classList.toggle('hidden', onWayland);
  if (!onWayland) await populateScreenSelect(state.el.reqScreenSelect);
  state.el.requestModal.classList.remove('hidden');
  window.remoAPI.requestAttention(state.el.reqPeerTitle.textContent, 'Open Remo to accept or decline.');
  clearTimeout(state.requestTimer);
  state.requestTimer = setTimeout(() => {
    const req = closeRequestModal();
    if (req) rejectRequest(req, 'Nobody answered the request.');
  }, REQUEST_TIMEOUT_MS);
}

function closeRequestModal() {
  clearTimeout(state.requestTimer);
  const req = state.pendingIncomingRequest;
  state.pendingIncomingRequest = null;
  state.el.requestModal.classList.add('hidden');
  return req;
}

function rejectRequest(req, reason) {
  sendWS({ type: 'connect-reject', targetId: req.fromId, sessionId: req.sessionId, reason });
}

function formatScreenLabel(src, idx) {
  const num = src.index || idx + 1;
  return src.isPrimary ? `Display ${num} (main)` : `Display ${num}`;
}

async function populateScreenSelect(selectEl, selectedId = null, preloadedSources = null, includeReselect = false) {
  if (!selectEl) return [];
  let sources = preloadedSources;
  if (!sources) {
    try {
      sources = await window.remoAPI.getScreenSources();
    } catch {
      sources = [];
    }
  }
  selectEl.innerHTML = '';
  if (!sources.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'Display 1';
    selectEl.appendChild(opt);
    return sources;
  }
  sources.forEach((s, idx) => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.label || formatScreenLabel(s, idx);
    selectEl.appendChild(opt);
  });
  if (includeReselect) {
    const opt = document.createElement('option');
    opt.value = '__reselect__';
    opt.textContent = 'Choose displays…';
    selectEl.appendChild(opt);
  }
  const target = selectedId && sources.some((s) => s.id === selectedId) ? selectedId : sources[0].id;
  selectEl.value = target;
  return sources;
}

function serializeScreensList(sources) {
  return (sources || []).map((s, idx) => ({
    id: s.id,
    display_id: s.display_id,
    index: s.index || idx + 1,
    isPrimary: Boolean(s.isPrimary),
    label: formatScreenLabel(s, idx)
  }));
}

function sendScreensListToPeer(session) {
  if (!session || !session.screens) return;
  sendDataToPeer(session, {
    kind: 'screens-list',
    screens: session.screens,
    activeSourceId: session.activeSourceId || '',
    // On Wayland only displays ticked in the system dialog are available
    totalDisplays: session.totalDisplays || session.screens.length
  });
}

async function acceptIncomingSession(req, permissions, unattended = false, preferredSourceId = null) {
  if (state.hostSession) {
    closeHostSession(true);
  }

  const session = {
    sessionId: req.sessionId,
    peerId: req.fromId,
    peerName: req.fromName || formatId(req.fromId),
    permissions: { ...permissions },
    unattended,
    pc: null,
    dc: null,
    stream: null,
    screens: [],
    activeSourceId: preferredSourceId || null,
    fallbackTimer: null,
    fallbackCanvas: null,
    pressed: new Map(),
    startedAt: Date.now(),
    quality: 'balanced',
    incomingFile: null,
    lock: null,
    heardAt: Date.now(),
    aliveTimer: null
  };
  state.hostSession = session;
  session.aliveTimer = setInterval(() => checkHostSession(session), 5000);

  sendWS({
    type: 'connect-accept',
    targetId: req.fromId,
    sessionId: req.sessionId,
    permissions: session.permissions,
    unattended
  });

  showIncomingBanner(session);

  const lock = await window.remoAPI.watchLock(true);
  if (state.hostSession !== session) return;
  session.lock = lock;
  sendLockState(session);

  if (session.permissions.view) {
    await startHostMediaAndRTC(session, preferredSourceId);
  }
}

// Has the other side been heard from recently? A crashed device never says goodbye.
function isPeerLost(session) {
  if (session.pc?.connectionState === 'connected') session.heardAt = Date.now();
  return Date.now() - session.heardAt > (session.lostAfter || SESSION_LOST_MS);
}

// The other side seems gone: wait less long, until it is heard from again
function expectReturn(session) {
  session.lostAfter = 30000;
}

// The session has to end when the viewer is gone, or a PC that was unlocked for it stays open
function checkHostSession(session) {
  if (isPeerLost(session)) {
    closeHostSession(true);
    toast('The other device lost its connection.');
    return;
  }
  restartIce(session);
}

// Look for a new network path. The picture and the input channel carry on where they stopped.
async function restartIce(session) {
  const pc = session.pc;
  if (!pc || !session.wasDirect || pc.connectionState === 'connected' || !state.wsConnected) return;
  if (Date.now() - (session.iceRestartAt || 0) < 9000) return; // give the last attempt time
  session.iceRestartAt = Date.now();
  try {
    if (pc.signalingState === 'have-local-offer') await pc.setLocalDescription({ type: 'rollback' });
    await pc.setLocalDescription(await pc.createOffer({ iceRestart: true }));
    sendWS({
      type: 'signal',
      targetId: session.peerId,
      sessionId: session.sessionId,
      data: { kind: 'offer', sdp: pc.localDescription }
    });
  } catch {
    // the session closed meanwhile, or the next check tries again
  }
}

function isScreenHidden(session) {
  return Boolean(session.lock?.locked && session.lock.hidesScreen);
}

function sendLockState(session) {
  if (!session.permissions.view) return;
  sendDataToPeer(session, {
    kind: 'lock-state',
    locked: isScreenHidden(session),
    supportsUnlock: Boolean(session.lock?.supportsUnlock),
    canUnlock: Boolean(session.lock?.canUnlock && session.permissions.control)
  });
}

async function handleLockChanged(lock) {
  const session = state.hostSession;
  if (!session) return;
  const wasHidden = isScreenHidden(session);
  session.lock = lock;
  sendLockState(session);
  if (!wasHidden || isScreenHidden(session) || !session.permissions.view) return;
  if (!session.pc) await startHostMediaAndRTC(session);
  else if (session.mode === 'wayland-portal') await window.remoAPI.startWaylandPortal();
}

function showIncomingBanner(session) {
  state.el.incomingPeerLabel.textContent = `${session.peerName} (${formatId(session.peerId)})`;
  state.el.incomingPeerMode.textContent = session.unattended ? 'Connected with the password' : 'Connected with your approval';
  state.el.livePermToggles.querySelectorAll('input[data-live-perm]').forEach((input) => {
    const key = input.dataset.livePerm;
    input.checked = Boolean(session.permissions[key]);
  });
  state.el.incomingSessionBanner.classList.remove('hidden');
}

async function captureHostStream(includeAudio, preferredSourceId = null) {
  const sources = await window.remoAPI.getScreenSources();
  if (!sources.length) {
    throw new Error('No screen source available to share.');
  }
  // Default to Screen 1 (sources[0], sorted primary first)
  const chosen =
    (preferredSourceId && sources.find((s) => s.id === preferredSourceId)) || sources[0];
  const constraints = {
    audio: includeAudio
      ? {
          mandatory: {
            chromeMediaSource: 'desktop'
          }
        }
      : false,
    video: {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: chosen.id,
        maxWidth: 1920,
        maxHeight: 1080,
        maxFrameRate: 30
      }
    }
  };
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  return { stream, sources, activeSource: chosen };
}

function isWaylandPortalMode() {
  return Boolean(
    state.diagnostics &&
    state.diagnostics.sessionType === 'wayland' &&
    state.diagnostics.waylandPortalAvailable
  );
}

async function handleWaylandPortalEvent(msg) {
  if (!msg) return;
  const session = state.hostSession?.mode === 'wayland-portal' ? state.hostSession : null;

  switch (msg.type) {
    case 'ready':
      if (!msg.resumed && msg.totalDisplays > msg.streams.length) {
        toast(`Sharing ${msg.streams.length} of ${msg.totalDisplays} displays. Use "Choose displays" to add the rest.`);
      } else if (msg.permissionSaved && !msg.resumed) {
        toast('Screen permission saved. Remo will not ask again.');
      }
      if (!session) {
        // Permission was set up in advance, or the viewer left while the dialog was open
        await window.remoAPI.pauseWaylandPortal();
        return;
      }
      session.totalDisplays = msg.totalDisplays;
      session.screens = (msg.streams || []).map((s, idx) => ({
        id: s.id,
        display_id: String(s.node_id),
        index: s.index || idx + 1,
        isPrimary: Boolean(s.isPrimary),
        label: s.label || `Display ${idx + 1}`
      }));
      await setActivePortalStream(session, msg.activeStreamIndex);
      break;

    case 'frame':
      if (session && session.permissions.view) await pushPortalFrame(session, msg.dataUrl);
      break;

    case 'stream-changed':
      if (session) await setActivePortalStream(session, msg.activeStreamIndex);
      break;

    case 'error':
      toast(`Screen sharing error: ${msg.message || 'Unknown error'}`, 'error');
      break;

    case 'stopped':
      if (session) {
        closeHostSession(true, 'Screen sharing was declined or stopped on the remote PC.');
      }
      break;

    case 'picker-cancelled':
      toast('Shared displays were not changed.');
      if (session) sendDataToPeer(session, { kind: 'notice', text: 'The display dialog was closed. Nothing changed.' });
      break;

    default:
      break;
  }
}

async function setActivePortalStream(session, streamIndex) {
  const active = session.screens[Number(streamIndex || 0)] || session.screens[0];
  session.activeSourceId = active?.id || '';
  await populateScreenSelect(state.el.hostScreenSelect, session.activeSourceId, session.screens, true);
  sendScreensListToPeer(session);
}

// The portal helper delivers JPEG frames. Feeding them into a real video track lets WebRTC
// compress and pace them. Sending them over the data channel exceeded its message size limit,
// which closed the channel and pushed mouse input onto the slower relay.
function createPortalTrack(session) {
  const track = new MediaStreamTrackGenerator({ kind: 'video' });
  track.contentHint = 'detail'; // keep text sharp
  session.frameWriter = track.writable.getWriter();
  session.frameBusy = false;
  return track;
}

async function pushPortalFrame(session, dataUrl) {
  if (!session.frameWriter || session.frameBusy) return; // drop frames rather than queue them
  session.frameBusy = true;
  try {
    const binary = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    const frame = new VideoFrame(bitmap, { timestamp: Math.round(performance.now() * 1000) });
    bitmap.close();
    await session.frameWriter.write(frame);
  } catch {
    // damaged frame, or the session closed meanwhile
  } finally {
    session.frameBusy = false;
  }
}

// Make the outgoing tracks match the granted permissions
function applyMediaPermissions(session) {
  if (!session.stream) return;
  session.stream.getVideoTracks().forEach((t) => { t.enabled = Boolean(session.permissions.view); });
  session.stream.getAudioTracks().forEach((t) => { t.enabled = Boolean(session.permissions.audio); });
}

async function startHostMediaAndRTC(session, preferredSourceId = null) {
  const portalMode = isWaylandPortalMode();
  if (portalMode) {
    session.mode = 'wayland-portal';
    session.stream = new MediaStream([createPortalTrack(session)]);
  } else if (state.diagnostics.sessionType === 'wayland' && isScreenHidden(session)) {
    return; // nothing can be captured yet; handleLockChanged starts it after the unlock
  } else {
    try {
      const captured = await captureHostStream(Boolean(session.permissions.audio), preferredSourceId);
      if (state.hostSession !== session) {
        captured.stream.getTracks().forEach((t) => t.stop());
        return;
      }
      session.stream = captured.stream;
      session.screens = serializeScreensList(captured.sources);
      session.activeSourceId = captured.activeSource.id;
      await window.remoAPI.setActiveDisplay(captured.activeSource.display_id);
      await populateScreenSelect(state.el.hostScreenSelect, session.activeSourceId, captured.sources);
    } catch (err) {
      toast(`Screen capture error: ${err.message}`, 'error');
      return;
    }
  }
  applyMediaPermissions(session);

  const pc = new RTCPeerConnection({ iceServers: state.config.iceServers });
  session.pc = pc;

  session.stream.getTracks().forEach((track) => {
    pc.addTrack(track, session.stream);
  });

  const dc = pc.createDataChannel('remo-data');
  session.dc = dc;
  dc.onopen = () => {
    sendScreensListToPeer(session);
    sendLockState(session);
  };
  dc.onmessage = (e) => {
    try {
      handleHostControlPayload(JSON.parse(e.data));
    } catch {
      // ignore
    }
  };

  // Send available screens list immediately over WS relay so viewer dropdown populates fast
  if (session.screens.length) sendScreensListToPeer(session);

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      sendWS({
        type: 'signal',
        targetId: session.peerId,
        sessionId: session.sessionId,
        data: { kind: 'ice', candidate: event.candidate }
      });
    }
  };

  pc.onconnectionstatechange = () => {
    if (!state.hostSession || state.hostSession.sessionId !== session.sessionId) return;
    if (pc.connectionState === 'connected') {
      session.wasDirect = true;
      stopHostFallbackStream(session);
      state.el.incomingPeerMode.textContent = 'Direct connection';
      applyQuality(session);
    } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
      releaseAllInput(session); // the key release may have been lost
      startHostFallbackStream(session);
      state.el.incomingPeerMode.textContent = 'Connected through the relay';
      restartIce(session);
    }
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  sendWS({
    type: 'signal',
    targetId: session.peerId,
    sessionId: session.sessionId,
    data: { kind: 'offer', sdp: pc.localDescription }
  });

  // While locked the desktop refuses to share; handleLockChanged starts it after the unlock
  if (portalMode && !isScreenHidden(session)) {
    const started = await window.remoAPI.startWaylandPortal();
    if (!started?.ok) {
      toast(`Wayland Portal failed to start: ${started?.error || 'unknown'}`, 'error');
    }
  }

  // Safety net: if WebRTC doesn't connect within 6s, start relay frame fallback automatically
  setTimeout(() => {
    if (
      state.hostSession &&
      state.hostSession.sessionId === session.sessionId &&
      pc.connectionState !== 'connected'
    ) {
      startHostFallbackStream(session);
    }
  }, 6000);
}

function startHostFallbackStream(session) {
  if (!session.stream || session.fallbackTimer || !session.permissions.view) return;
  const video = document.createElement('video');
  video.srcObject = session.stream;
  video.muted = true;
  video.play().catch(() => {});

  const canvas = document.createElement('canvas');
  session.fallbackCanvas = canvas;

  session.fallbackTimer = setInterval(() => {
    if (!state.hostSession || state.hostSession.sessionId !== session.sessionId) return;
    if (!session.permissions.view || isScreenHidden(session) || video.videoWidth === 0) return;
    // On a slow link skip frames instead of building up delay
    if (!state.ws || state.ws.bufferedAmount > 500000) return;

    const maxW = 1280;
    const scale = Math.min(1, maxW / video.videoWidth);
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.62);

    sendWS({
      type: 'relay-data',
      targetId: session.peerId,
      sessionId: session.sessionId,
      payload: { kind: 'frame', dataUrl }
    });
  }, 180);
}

function stopHostFallbackStream(session) {
  if (session.fallbackTimer) {
    clearInterval(session.fallbackTimer);
    session.fallbackTimer = null;
  }
}

async function handleHostControlPayload(payload) {
  const session = state.hostSession;
  if (!session || !payload) return;
  session.heardAt = Date.now();
  session.lostAfter = 0;

  switch (payload.kind) {
    case 'alive':
      sendDataToPeer(session, { kind: 'alive' });
      break;

    case 'input':
      if (session.permissions.control) {
        trackPressed(session, payload.event);
        window.remoAPI.sendInputEvent(payload.event);
      }
      break;

    case 'clipboard-set':
      if (session.permissions.clipboard) {
        await window.remoAPI.writeClipboard(payload.text);
        toast('The other device updated your clipboard.');
      }
      break;

    case 'clipboard-get':
      if (session.permissions.clipboard) {
        const text = await window.remoAPI.readClipboard();
        sendDataToPeer(session, { kind: 'clipboard-value', text });
      }
      break;

    case 'file':
      if (session.permissions.fileTransfer) {
        await saveIncomingFile(payload.name, payload.base64Data);
      }
      break;

    case 'file-chunk':
      if (session.permissions.fileTransfer) {
        await receiveFileChunk(session, payload);
      }
      break;

    case 'system-action':
      if (session.permissions.system) {
        await window.remoAPI.performSystemAction(payload.action);
      }
      break;

    case 'unlock':
      if (session.permissions.view && session.permissions.control) {
        const res = await window.remoAPI.unlockDesktop();
        if (!res.ok && state.hostSession === session) {
          sendDataToPeer(session, { kind: 'notice', text: res.error });
          sendLockState(session); // gives the viewer its button back
        }
      }
      break;

    case 'get-screens':
      if (session.permissions.view) {
        // On Wayland every new source query opens the system dialog
        if (state.diagnostics.sessionType === 'wayland') {
          sendScreensListToPeer(session);
        } else {
          const sources = await window.remoAPI.getScreenSources();
          session.screens = serializeScreensList(sources);
          sendScreensListToPeer(session);
        }
      }
      break;

    case 'set-quality':
      if (Object.hasOwn(QUALITY, payload.quality)) {
        session.quality = payload.quality;
        await applyQuality(session);
      }
      break;

    case 'switch-screen':
      if (session.permissions.view && payload.sourceId) {
        await switchHostScreen(session, payload.sourceId, true);
      }
      break;

    default:
      break;
  }
}

async function applyQuality(session) {
  const sender = session.pc?.getSenders().find((item) => item.track?.kind === 'video');
  if (!sender) return;
  const { hint, ...limits } = QUALITY[session.quality];
  sender.track.contentHint = hint;
  const params = sender.getParameters();
  if (!params.encodings?.length) return; // not negotiated yet; applied again once connected
  Object.assign(params.encodings[0], limits);
  try {
    await sender.setParameters(params);
  } catch {
    // the connection closed meanwhile
  }
}

async function sendFileToPeer(session, file) {
  const sendPayload = (payload) =>
    sendWS({ type: 'relay-data', targetId: session.peerId, sessionId: session.sessionId, payload });
  const { name, base64Data } = file;
  if (base64Data.length <= FILE_CHUNK_SIZE) {
    sendPayload({ kind: 'file', name, base64Data });
  } else {
    const transferId = randomHex(8);
    const total = Math.ceil(base64Data.length / FILE_CHUNK_SIZE);
    for (let index = 0; index < total; index++) {
      const data = base64Data.slice(index * FILE_CHUNK_SIZE, (index + 1) * FILE_CHUNK_SIZE);
      sendPayload({ kind: 'file-chunk', transferId, index, total, name, data });
    }
  }
  toast(`Sent ${name}`);
}

async function chooseAndSendFile(getSession) {
  if (!getSession()?.permissions.fileTransfer) return;
  const file = await window.remoAPI.chooseAndReadFile();
  if (!file) return;
  if (file.error) {
    toast(file.error, 'error');
    return;
  }
  const session = getSession(); // it may have ended while the dialog was open
  if (session) await sendFileToPeer(session, file);
}

async function saveIncomingFile(name, base64Data) {
  const res = await window.remoAPI.saveReceivedFile(name, base64Data);
  if (res.ok) toast(`Saved ${name}`);
}

async function receiveFileChunk(session, { transferId, index, total, name, data }) {
  if (index === 0) session.incomingFile = { transferId, parts: [], size: 0 };
  const file = session.incomingFile;
  if (!file || file.transferId !== transferId || index !== file.parts.length || typeof data !== 'string') return;
  file.parts.push(data);
  file.size += data.length;
  if (file.size > MAX_FILE_BASE64) {
    session.incomingFile = null;
    return;
  }
  if (file.parts.length === total) {
    session.incomingFile = null;
    await saveIncomingFile(name, file.parts.join(''));
  }
}

async function switchHostScreen(session, sourceId, requestedByViewer = false) {
  if (!session || !session.permissions.view) return;
  if (session.mode === 'wayland-portal') {
    if (sourceId === '__reselect__') {
      // The current displays stay shared while the dialog is open, so a viewer with control
      // sees the dialog and can answer it. A view-only viewer may not open it.
      if (requestedByViewer && !session.permissions.control) return;
      await window.remoAPI.startWaylandPortal(true);
      return;
    }
    const idx = (session.screens || []).findIndex((s) => s.id === sourceId);
    if (idx < 0) return;
    await window.remoAPI.switchWaylandStream(idx);
    toast(`Sharing ${session.screens[idx].label}`);
    return;
  }
  try {
    const captured = await captureHostStream(false, sourceId);
    const newVideoTrack = captured.stream.getVideoTracks()[0];
    if (!newVideoTrack) {
      throw new Error('Could not capture selected screen.');
    }

    // Replace WebRTC sender track seamlessly without reconnecting
    if (session.pc) {
      const videoSender = session.pc
        .getSenders()
        .find((s) => s.track && s.track.kind === 'video');
      if (videoSender) {
        await videoSender.replaceTrack(newVideoTrack);
      }
    }

    // Stop previous video track and keep audio track if present
    const audioTracks = session.stream ? session.stream.getAudioTracks() : [];
    if (session.stream) {
      session.stream.getVideoTracks().forEach((t) => t.stop());
    }
    session.stream = new MediaStream([newVideoTrack, ...audioTracks]);
    applyMediaPermissions(session);
    applyQuality(session);

    session.screens = serializeScreensList(captured.sources);
    session.activeSourceId = captured.activeSource.id;
    await window.remoAPI.setActiveDisplay(captured.activeSource.display_id);
    await populateScreenSelect(state.el.hostScreenSelect, session.activeSourceId, captured.sources);

    // If relay fallback is active, restart it so it streams from the new MediaStream
    if (session.fallbackTimer) {
      stopHostFallbackStream(session);
      startHostFallbackStream(session);
    }

    sendScreensListToPeer(session);
    const label = formatScreenLabel(captured.activeSource, (captured.activeSource.index || 1) - 1);
    toast(`Sharing ${label}`);
  } catch (err) {
    toast(`Failed to switch screen: ${err.message}`, 'error');
  }
}

// Track what the viewer holds down, so a dropped connection cannot leave a key or button stuck
function trackPressed(session, event) {
  if (!event) return;
  const id = event.kind?.startsWith('key') ? `key:${event.code || event.key}` : `button:${event.button}`;
  if (event.kind === 'keydown' || event.kind === 'mousedown') session.pressed.set(id, event);
  if (event.kind === 'keyup' || event.kind === 'mouseup') session.pressed.delete(id);
}

function releaseAllInput(session) {
  for (const event of session.pressed.values()) {
    window.remoAPI.sendInputEvent({ ...event, kind: event.kind === 'keydown' ? 'keyup' : 'mouseup' });
  }
  session.pressed.clear();
}

function closeHostSession(notifyPeer = true, reason = 'Host ended the session.') {
  const session = state.hostSession;
  if (!session) return;
  clearInterval(session.aliveTimer);
  releaseAllInput(session);
  window.remoAPI.watchLock(false); // also locks the PC again if it was unlocked remotely
  addHistory(session);
  if (notifyPeer) {
    sendWS({
      type: 'session-end',
      targetId: session.peerId,
      sessionId: session.sessionId,
      reason
    });
  }
  stopHostFallbackStream(session);
  if (session.mode === 'wayland-portal') {
    window.remoAPI.pauseWaylandPortal();
    session.frameWriter?.close().catch(() => {});
    session.frameWriter = null;
  }
  window.remoAPI.setActiveDisplay(null);
  if (session.stream) {
    session.stream.getTracks().forEach((t) => t.stop());
  }
  if (session.pc) {
    try {
      session.pc.close();
    } catch {
      // ignore
    }
  }
  state.hostSession = null;
  state.el.incomingSessionBanner.classList.add('hidden');
}

// =======================
// VIEWER FLOW (Outgoing)
// =======================
async function handleViewerAccepted(msg) {
  const session = {
    sessionId: msg.sessionId,
    peerId: msg.fromId,
    peerName: msg.fromName || formatId(msg.fromId),
    permissions: msg.permissions || {},
    pc: null,
    dc: null,
    controlEnabled: true,
    fitMode: true,
    transport: 'Connecting',
    heardAt: Date.now()
  };
  state.viewerSession = session;

  // Save to recents
  saveRecentDevice(session.peerId, session.peerName);

  // Open viewer overlay
  state.el.viewerPeerName.textContent = session.peerName;
  state.el.viewerTransportBadge.textContent = 'Connecting';
  state.el.viewerStats.textContent = '';
  state.el.viewerDisplays.replaceChildren();
  state.el.viewerMoreDisplaysBtn.classList.add('hidden');
  state.el.viewerQualitySelect.value = 'balanced';
  state.el.remoteFallbackImg.classList.add('hidden');
  state.el.remoteVideo.classList.remove('hidden');
  showViewerStatus(
    session.permissions.view ? 'Waiting for the picture…' : 'The other PC did not allow viewing its screen.'
  );
  state.el.viewerOverlay.classList.remove('hidden');
  document.activeElement?.blur(); // otherwise keys keep going to the connect form
  updateViewerPermissionsUI();
  clearInterval(state.statsTimer);
  state.statsTimer = setInterval(updateViewerStats, 1000);
  clearInterval(state.aliveTimer);
  state.aliveTimer = setInterval(() => {
    if (isPeerLost(session)) {
      closeViewerSession(true);
      toast('Lost the connection to the remote PC.', 'error');
      return;
    }
    sendDataToPeer(session, { kind: 'alive' });
    const waiting = session.wasDirect && session.pc.connectionState !== 'connected' && Date.now() - session.heardAt > 8000;
    if (waiting && !session.remoteLocked) showViewerStatus('Connection lost. Reconnecting…');
  }, 5000);
}

function showViewerStatus(text, canUnlock = false) {
  state.el.viewerStatusOverlayText.textContent = text;
  state.el.viewerUnlockBtn.classList.toggle('hidden', !canUnlock);
  state.el.viewerUnlockBtn.disabled = false;
  state.el.viewerStatusOverlay.classList.remove('hidden');
}

// The last picture before the lock is stale, so the notice stays until a new one arrives
function hideViewerStatus() {
  if (!state.viewerSession?.remoteLocked) state.el.viewerStatusOverlay.classList.add('hidden');
}

function handleRemoteLock({ locked, canUnlock, supportsUnlock }) {
  const s = state.viewerSession;
  const wasLocked = Boolean(s.remoteLocked);
  s.remoteLocked = Boolean(locked);
  if (locked) {
    state.releaseHeldInput();
    let help = '';
    if (!supportsUnlock) help = ' Someone has to unlock it there.';
    else if (!canUnlock) help = ' To unlock it from here, turn on "Unlock this PC remotely" under Access on that PC and allow control.';
    showViewerStatus(`The remote PC is locked.${help}`, canUnlock);
  } else if (wasLocked) {
    showViewerStatus('Unlocked. Waiting for the picture…');
    state.el.remoteVideo.requestVideoFrameCallback(hideViewerStatus);
  }
}

function updateViewerPermissionsUI() {
  const s = state.viewerSession;
  if (!s) return;
  const p = s.permissions;
  state.el.viewerStage.classList.toggle('controlling', Boolean(p.control && s.controlEnabled));
  state.el.viewerControlToggleBtn.disabled = !p.control;
  state.el.viewerControlToggleBtn.textContent = p.control && s.controlEnabled ? 'Control on' : 'View only';
  state.el.viewerKeysSelect.disabled = !p.control;
  state.el.viewerClipboardSelect.disabled = !p.clipboard;
  state.el.viewerSendFileBtn.disabled = !p.fileTransfer;
  state.el.viewerSystemActionSelect.disabled = !p.system;
}

async function updateViewerStats() {
  const pc = state.viewerSession?.pc;
  if (!pc || pc.connectionState !== 'connected') {
    state.el.viewerStats.textContent = '';
    return;
  }
  const parts = [];
  for (const stat of (await pc.getStats()).values()) {
    if (stat.type === 'candidate-pair' && stat.nominated && stat.currentRoundTripTime !== undefined) {
      parts.unshift(`${Math.round(stat.currentRoundTripTime * 1000)} ms`);
    }
    if (stat.type === 'inbound-rtp' && stat.kind === 'video' && stat.frameWidth) {
      parts.push(`${Math.round(stat.framesPerSecond || 0)} fps`, `${stat.frameWidth} × ${stat.frameHeight}`);
    }
  }
  state.el.viewerStats.textContent = parts.map((part) => `, ${part}`).join('');
}

function switchRemoteDisplay(sourceId) {
  const s = state.viewerSession;
  if (!s || !s.permissions.view) return;
  state.releaseHeldInput(); // a held button must not carry over to the other display
  sendDataToPeer(s, { kind: 'switch-screen', sourceId });
}

function renderRemoteDisplays(payload) {
  const s = state.viewerSession;
  s.screens = Array.isArray(payload.screens) ? payload.screens : [];
  state.el.viewerDisplays.replaceChildren(
    ...s.screens.map((screenInfo, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = s.screens.length > 3 ? String(idx + 1) : `Display ${idx + 1}`;
      btn.title = `${screenInfo.label || btn.textContent} (Ctrl+Alt+${idx + 1})`;
      btn.setAttribute('aria-pressed', String(screenInfo.id === payload.activeSourceId));
      btn.addEventListener('click', () => switchRemoteDisplay(screenInfo.id));
      return btn;
    })
  );
  const missing = Number(payload.totalDisplays) > s.screens.length;
  state.el.viewerMoreDisplaysBtn.classList.toggle('hidden', !missing || !s.permissions.control);
}

function sendKeyCombo(combo) {
  const s = state.viewerSession;
  if (!s || !s.permissions.control) return;
  const codes = { Alt: 'AltLeft', Meta: 'MetaLeft', Control: 'ControlLeft', Shift: 'ShiftLeft' };
  const keys = combo.split('+').map((key) => ({ key, code: codes[key] || key }));
  keys.forEach((k) => sendDataToPeer(s, { kind: 'input', event: { kind: 'keydown', ...k } }));
  keys.reverse().forEach((k) => sendDataToPeer(s, { kind: 'input', event: { kind: 'keyup', ...k } }));
}

async function handleSignalMessage(msg) {
  const { data, fromId, sessionId } = msg;
  if (!data) return;

  // Viewer receives WebRTC offer from host
  if (data.kind === 'offer' && isFromPeer(state.viewerSession, msg)) {
    const session = state.viewerSession;
    if (session.pc) {
      // The host is looking for a new network path for the same session
      await session.pc.setRemoteDescription(data.sdp);
      await session.pc.setLocalDescription(await session.pc.createAnswer());
      sendWS({ type: 'signal', targetId: fromId, sessionId, data: { kind: 'answer', sdp: session.pc.localDescription } });
      return;
    }
    const pc = new RTCPeerConnection({ iceServers: state.config.iceServers });
    session.pc = pc;

    pc.ondatachannel = (event) => {
      session.dc = event.channel;
      session.dc.onmessage = async (e) => {
        try {
          const payload = JSON.parse(e.data);
          await handleViewerDataPayload(payload);
        } catch {
          // ignore
        }
      };
    };

    pc.ontrack = (event) => {
      if (state.el.remoteVideo.srcObject !== event.streams[0]) {
        state.el.remoteVideo.srcObject = event.streams[0];
        state.el.remoteFallbackImg.classList.add('hidden');
        state.el.remoteVideo.classList.remove('hidden');
        // Hide the "connecting" notice only once a picture really arrives
        state.el.remoteVideo.onloadeddata = hideViewerStatus;
      }
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendWS({
          type: 'signal',
          targetId: fromId,
          sessionId,
          data: { kind: 'ice', candidate: event.candidate }
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (!state.viewerSession || state.viewerSession.sessionId !== sessionId) return;
      if (pc.connectionState === 'connected') {
        session.transport = 'Direct';
        session.wasDirect = true;
        state.el.viewerTransportBadge.textContent = 'Direct';
        // Relay frames may have been showing; go back to the live video
        if (state.el.remoteVideo.srcObject) {
          state.el.remoteFallbackImg.classList.add('hidden');
          state.el.remoteVideo.classList.remove('hidden');
          // Without a decoded frame there is only black to show; onloadeddata takes over
          if (state.el.remoteVideo.videoWidth) hideViewerStatus();
        }
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        session.transport = 'Relay';
        state.el.viewerTransportBadge.textContent = 'Relay';
      }
    };

    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    sendWS({
      type: 'signal',
      targetId: fromId,
      sessionId,
      data: { kind: 'answer', sdp: pc.localDescription }
    });
    return;
  }

  // Host receives answer from viewer
  if (data.kind === 'answer' && isFromPeer(state.hostSession, msg) && state.hostSession.pc) {
    try {
      await state.hostSession.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    } catch {
      // an answer to an offer that was replaced meanwhile
    }
    return;
  }

  // ICE candidate for either side
  if (data.kind === 'ice' && data.candidate) {
    const targetPc =
      isFromPeer(state.hostSession, msg)
        ? state.hostSession.pc
        : isFromPeer(state.viewerSession, msg)
          ? state.viewerSession.pc
          : null;
    if (targetPc) {
      try {
        await targetPc.addIceCandidate(new RTCIceCandidate(data.candidate));
      } catch {
        // ignore late ICE candidates
      }
    }
  }
}

async function handleRelayData(msg) {
  const { payload } = msg;
  if (!payload) return;

  if (isFromPeer(state.hostSession, msg)) {
    await handleHostControlPayload(payload);
    return;
  }

  if (isFromPeer(state.viewerSession, msg)) {
    await handleViewerDataPayload(payload);
  }
}

async function handleViewerDataPayload(payload) {
  if (!payload || !state.viewerSession) return;
  state.viewerSession.heardAt = Date.now();
  state.viewerSession.lostAfter = 0;
  if (payload.kind === 'frame') {
    // A late relay frame must not cover the live video
    if (state.viewerSession?.pc?.connectionState === 'connected' && state.el.remoteVideo.srcObject) return;
    state.el.remoteVideo.classList.add('hidden');
    state.el.remoteFallbackImg.classList.remove('hidden');
    state.el.remoteFallbackImg.src = payload.dataUrl;
    hideViewerStatus();
    state.el.viewerTransportBadge.textContent = 'Relay';
  } else if (payload.kind === 'clipboard-value') {
    // Only when we asked: the other PC must not overwrite our clipboard on its own
    const s = state.viewerSession;
    if (!s?.clipboardRequested) return;
    s.clipboardRequested = false;
    await window.remoAPI.writeClipboard(payload.text);
    toast('Remote clipboard copied to this PC.');
  } else if (payload.kind === 'screens-list') {
    renderRemoteDisplays(payload);
  } else if (payload.kind === 'lock-state') {
    handleRemoteLock(payload);
  } else if (payload.kind === 'notice') {
    toast(String(payload.text || '').slice(0, 200));
  } else if (payload.kind === 'file' && state.viewerSession.permissions.fileTransfer) {
    await saveIncomingFile(payload.name, payload.base64Data);
  } else if (payload.kind === 'file-chunk' && state.viewerSession.permissions.fileTransfer) {
    await receiveFileChunk(state.viewerSession, payload);
  }
}

function sendDataToPeer(session, payload) {
  if (!session) return;
  if (session.dc && session.dc.readyState === 'open' && payload.kind !== 'file') {
    try {
      session.dc.send(JSON.stringify(payload));
      return;
    } catch {
      // fall through to WS relay
    }
  }
  sendWS({
    type: 'relay-data',
    targetId: session.peerId,
    sessionId: session.sessionId,
    payload
  });
}

function closeViewerSession(notifyPeer = true) {
  const s = state.viewerSession;
  if (!s) return;
  state.releaseHeldInput();
  clearInterval(state.statsTimer);
  clearInterval(state.aliveTimer);
  if (document.fullscreenElement) document.exitFullscreen();
  if (notifyPeer) {
    sendWS({
      type: 'session-end',
      targetId: s.peerId,
      sessionId: s.sessionId,
      reason: 'Viewer disconnected.'
    });
  }
  if (s.pc) {
    try {
      s.pc.close();
    } catch {
      // ignore
    }
  }
  state.el.remoteVideo.srcObject = null;
  state.el.remoteFallbackImg.src = '';
  state.el.viewerOverlay.classList.add('hidden');
  state.viewerSession = null;
}

// Remote input capture on viewer stage
function bindRemoteInputEvents() {
  const getNormalizedCoords = (e, target) => {
    const rect = target.getBoundingClientRect();
    if (!rect.width || !rect.height) return { nx: 0, ny: 0 };

    // Account for `object-fit: contain` letterboxing/pillarboxing so local & remote cursors align 1:1
    const isVideo = target.tagName === 'VIDEO';
    const mediaW = isVideo ? target.videoWidth : target.naturalWidth;
    const mediaH = isVideo ? target.videoHeight : target.naturalHeight;

    let renderW = rect.width;
    let renderH = rect.height;
    let offsetX = 0;
    let offsetY = 0;

    if (mediaW > 0 && mediaH > 0 && (!state.viewerSession || state.viewerSession.fitMode)) {
      const mediaRatio = mediaW / mediaH;
      const elemRatio = rect.width / rect.height;
      if (mediaRatio > elemRatio) {
        // Horizontal fit — black bars on top & bottom
        renderW = rect.width;
        renderH = rect.width / mediaRatio;
        offsetX = 0;
        offsetY = (rect.height - renderH) / 2;
      } else {
        // Vertical fit — black bars on left & right
        renderH = rect.height;
        renderW = rect.height * mediaRatio;
        offsetX = (rect.width - renderW) / 2;
        offsetY = 0;
      }
    }

    return {
      nx: Math.max(0, Math.min(1, (e.clientX - rect.left - offsetX) / renderW)),
      ny: Math.max(0, Math.min(1, (e.clientY - rect.top - offsetY) / renderH))
    };
  };

  const canControl = () => {
    const s = state.viewerSession;
    return Boolean(s && s.permissions.control && s.controlEnabled && !s.remoteLocked);
  };
  const sendInput = (event) => {
    if (canControl()) sendDataToPeer(state.viewerSession, { kind: 'input', event });
  };

  // Send at most one move per 8 ms, but always deliver the last one. Dropping it left the
  // remote pointer short of where the local pointer had stopped.
  const MOVE_INTERVAL_MS = 8;
  let pendingMove = null;
  let moveTimer = null;
  let lastMoveTs = 0;
  const flushMove = () => {
    clearTimeout(moveTimer);
    moveTimer = null;
    if (!pendingMove) return;
    lastMoveTs = performance.now();
    sendInput({ kind: 'mousemove', ...pendingMove });
    pendingMove = null;
  };
  const queueMove = (coords) => {
    pendingMove = coords;
    if (moveTimer) return;
    const wait = MOVE_INTERVAL_MS - (performance.now() - lastMoveTs);
    if (wait <= 0) flushMove();
    else moveTimer = setTimeout(flushMove, wait);
  };

  const heldButtons = new Map(); // button -> surface where it was pressed
  const heldKeys = new Map(); // code -> key
  let lastCoords = { nx: 0, ny: 0 };

  const releaseHeld = () => {
    for (const button of heldButtons.keys()) sendInput({ kind: 'mouseup', button, ...lastCoords });
    for (const [code, key] of heldKeys) sendInput({ kind: 'keyup', key, code });
    heldButtons.clear();
    heldKeys.clear();
  };

  // One wheel notch is 100 units. Touchpads send many tiny deltas, so add those up.
  const WHEEL_THRESHOLD = 40;
  const wheelRest = { x: 0, y: 0 };
  const wheelNotches = (axis, delta) => {
    if (Math.abs(delta) >= WHEEL_THRESHOLD) {
      wheelRest[axis] = 0;
      return Math.sign(delta) * Math.max(1, Math.round(Math.abs(delta) / 100));
    }
    wheelRest[axis] += delta;
    if (Math.abs(wheelRest[axis]) < WHEEL_THRESHOLD) return 0;
    const direction = Math.sign(wheelRest[axis]);
    wheelRest[axis] = 0;
    return direction;
  };

  [state.el.remoteVideo, state.el.remoteFallbackImg].forEach((surface) => {
    surface.addEventListener('mousedown', (e) => {
      e.preventDefault();
      document.activeElement?.blur(); // give the keyboard back to the remote PC
      if (!canControl()) return;
      lastCoords = getNormalizedCoords(e, surface);
      flushMove();
      heldButtons.set(e.button, surface);
      sendInput({ kind: 'mousedown', button: e.button, ...lastCoords });
    });

    surface.addEventListener('contextmenu', (e) => e.preventDefault());
    surface.addEventListener('dragstart', (e) => e.preventDefault());

    surface.addEventListener('wheel', (e) => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 300 : 1;
      const deltaX = wheelNotches('x', e.deltaX * unit) * 100;
      const deltaY = wheelNotches('y', e.deltaY * unit) * 100;
      if (deltaX || deltaY) sendInput({ kind: 'wheel', deltaX, deltaY });
    }, { passive: false });
  });

  // Listen on the window so a drag keeps tracking outside the picture and always gets its mouseup
  window.addEventListener('mousemove', (e) => {
    const dragSurface = heldButtons.values().next().value;
    const overSurface = e.target === state.el.remoteVideo || e.target === state.el.remoteFallbackImg;
    const surface = dragSurface || (overSurface ? e.target : null);
    if (!surface || !canControl()) return;
    lastCoords = getNormalizedCoords(e, surface);
    queueMove(lastCoords);
  });

  window.addEventListener('mouseup', (e) => {
    const surface = heldButtons.get(e.button);
    if (!surface) return;
    heldButtons.delete(e.button);
    lastCoords = getNormalizedCoords(e, surface);
    flushMove();
    sendInput({ kind: 'mouseup', button: e.button, ...lastCoords });
  });

  const typingLocally = () =>
    document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);

  window.addEventListener('keydown', (e) => {
    if (!canControl() || typingLocally()) return;
    e.preventDefault();
    const digit = /^Digit([1-9])$/.exec(e.code);
    if (digit && e.ctrlKey && e.altKey) {
      const target = state.viewerSession.screens?.[digit[1] - 1];
      if (target) switchRemoteDisplay(target.id);
      return;
    }
    heldKeys.set(e.code, e.key);
    sendInput({ kind: 'keydown', key: e.key, code: e.code });
  });

  window.addEventListener('keyup', (e) => {
    if (!heldKeys.delete(e.code)) return;
    e.preventDefault();
    sendInput({ kind: 'keyup', key: e.key, code: e.code });
  });

  // Alt+Tab away hides the keyup from us; without this, Alt stays pressed remotely
  window.addEventListener('blur', releaseHeld);
  state.releaseHeldInput = releaseHeld;
}

// =======================
// RECENTS & SETTINGS UI
// =======================
async function updateRecents(recentDevices) {
  state.config = await window.remoAPI.saveConfig({ recentDevices });
  renderRecents();
}

async function saveRecentDevice(id, name) {
  const all = state.config.recentDevices || [];
  const alias = all.find((r) => r.id === id)?.alias;
  await updateRecents([{ id, name, alias, lastUsed: new Date().toISOString() }, ...all.filter((r) => r.id !== id)]);
}

function checkRecentsOnline() {
  for (const { id } of state.config.recentDevices || []) sendWS({ type: 'lookup', targetId: id });
}

function formatWhen(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === new Date().toDateString()) return `today ${time}`;
  return `${date.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })} ${time}`;
}

function showEmpty(list, text) {
  const div = document.createElement('div');
  div.className = 'empty-state';
  div.textContent = text;
  list.replaceChildren(div);
}

// Device names come from other computers: always insert them as text, never as HTML
function listRow(title, detail) {
  const row = document.createElement('div');
  row.className = 'list-row';
  const main = document.createElement('div');
  main.className = 'list-main';
  const strong = document.createElement('strong');
  strong.textContent = title;
  const span = document.createElement('span');
  span.textContent = detail;
  main.append(strong, span);
  row.append(main);
  return { row, main, strong };
}

function smallButton(text, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn-sm';
  btn.textContent = text;
  btn.addEventListener('click', onClick);
  return btn;
}

function renderRecents() {
  const list = state.el.recentsList;
  if (list.querySelector('input')) return; // a name is being edited
  const recents = state.config.recentDevices || [];
  state.el.clearRecentsBtn.classList.toggle('hidden', !recents.length);
  if (!recents.length) {
    showEmpty(list, 'Devices you connect to appear here.');
    return;
  }
  list.replaceChildren(
    ...recents.map((item) => {
      const name = item.alias || item.name || 'Unnamed device';
      const { row, main, strong } = listRow(name, `${formatId(item.id)}, last used ${formatWhen(item.lastUsed)}`);
      const dot = document.createElement('span');
      const online = state.online.get(item.id);
      dot.className = `status-dot ${online ? 'online' : 'unknown'}`;
      dot.title = online === undefined ? 'Status unknown' : online ? 'Online' : 'Offline';
      row.prepend(dot);
      row.append(
        smallButton('Rename', () => {
          const input = document.createElement('input');
          input.type = 'text';
          input.maxLength = 64;
          input.value = name;
          strong.replaceWith(input);
          input.select();
          let done = false;
          const finish = (save) => {
            if (done) return;
            done = true;
            input.remove();
            const alias = input.value.trim();
            if (save && alias !== name) {
              updateRecents(state.config.recentDevices.map((r) => (r.id === item.id ? { ...r, alias } : r)));
            } else {
              renderRecents();
            }
          };
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') finish(true);
            if (e.key === 'Escape') finish(false);
          });
          input.addEventListener('blur', () => finish(true));
          main.prepend(input);
          input.focus();
        }),
        smallButton('Remove', () => updateRecents(state.config.recentDevices.filter((r) => r.id !== item.id))),
        smallButton('Connect', () => {
          state.el.remoteIdInput.value = formatId(item.id);
          startConnect(item.id);
        })
      );
      return row;
    })
  );
}

async function addHistory(session) {
  const entry = {
    id: session.peerId,
    name: session.peerName,
    unattended: session.unattended,
    start: session.startedAt,
    end: Date.now()
  };
  state.config = await window.remoAPI.saveConfig({ accessHistory: [entry, ...(state.config.accessHistory || [])] });
  renderHistory();
}

function renderHistory() {
  const history = state.config.accessHistory || [];
  state.el.clearHistoryBtn.classList.toggle('hidden', !history.length);
  if (!history.length) {
    showEmpty(state.el.historyList, 'Nobody has connected to this PC yet.');
    return;
  }
  state.el.historyList.replaceChildren(
    ...history.map((h) => {
      const minutes = Math.max(1, Math.round((h.end - h.start) / 60000));
      const how = h.unattended ? 'with password' : 'approved by you';
      return listRow(h.name, `${formatId(h.id)}, ${formatWhen(h.start)}, ${minutes} min, ${how}`).row;
    })
  );
}

function applyTheme() {
  const theme = state.config.theme || 'system';
  const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

function startConnect(targetId) {
  const fail = (text) => { state.el.connectFeedback.textContent = text; };
  if (targetId.length < 6) return fail('Enter the 9-digit ID shown on the other PC.');
  if (targetId === state.config.deviceId) return fail('This is the ID of this PC.');
  if (!state.wsConnected) return fail('Not connected to the relay. Check Settings, then Reconnect.');

  state.pendingConnect = {
    targetId,
    sessionId: randomHex(12),
    password: state.el.remotePasswordInput.value || '',
    startedAt: Date.now()
  };
  sendConnectRequest();
  state.el.connectBtn.disabled = true;
  state.el.cancelConnectBtn.classList.remove('hidden');
  clearTimeout(state.connectTimer);
  state.connectTimer = setTimeout(() => finishConnectAttempt('The other PC did not answer.'), REQUEST_TIMEOUT_MS + 5000);
}

function sendConnectRequest() {
  clearTimeout(state.retryTimer);
  const { targetId, sessionId, password } = state.pendingConnect;
  // When this fails, the request goes out once this PC is registered again
  if (sendWS({ type: 'connect-request', targetId, sessionId, password })) {
    state.el.connectFeedback.textContent = 'Waiting for the other PC to accept…';
  }
}

// After a network change a PC is missing from the relay until it has reconnected
function retryConnect() {
  if (Date.now() - state.pendingConnect.startedAt > OFFLINE_WAIT_MS) {
    finishConnectAttempt('That PC is not online. Check the ID, that Remo is running there, and that both PCs use the same relay in Settings.');
    return;
  }
  state.el.connectFeedback.textContent = 'That PC is not online yet. Trying again…';
  clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(sendConnectRequest, 3000);
}

function finishConnectAttempt(message = '') {
  clearTimeout(state.connectTimer);
  clearTimeout(state.retryTimer);
  state.pendingConnect = null;
  state.el.connectFeedback.textContent = message;
  state.el.connectBtn.disabled = false;
  state.el.cancelConnectBtn.classList.add('hidden');
}

async function renderDiagnostics() {
  const diag = await window.remoAPI.getDiagnostics();
  state.diagnostics = diag;
  state.el.waylandSetupBtn.classList.toggle('hidden', !diag.waylandPortalAvailable);
  const items = [
    ['Remo version', diag.appVersion],
    ['Electron version', diag.electronVersion],
    ['System', `${diag.platform} ${diag.arch}, ${diag.sessionType}`],
    ['Displays', diag.displayCount],
    ['Mouse and keyboard control', diag.inputReady ? `Ready (${diag.inputBackend})` : 'Needs setup'],
    ['Local network address', (diag.localIps || []).join(', ') || 'None']
  ];
  if (diag.waylandPortalAvailable) {
    items.push(['Screen sharing permission', diag.hasWaylandRestoreToken ? 'Saved' : 'Will ask on first connection']);
  }
  state.el.diagnosticsGrid.replaceChildren(
    ...items.map(([label, value]) => {
      const row = document.createElement('div');
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');
      dt.textContent = label;
      dd.textContent = value;
      row.append(dt, dd);
      return row;
    })
  );
  state.el.diagnosticsHints.replaceChildren(
    ...(diag.hints || []).map((hint) => {
      const p = document.createElement('p');
      p.className = 'hint-box';
      p.textContent = hint;
      return p;
    })
  );
}

async function refreshLocalRelayStatus() {
  const status = await window.remoAPI.getLocalRelayStatus();
  if (status.running) {
    state.el.toggleLocalRelayBtn.textContent = 'Stop local relay';
    const ips = status.ips || [];
    // Tailscale addresses (100.64.0.0/10) stay the same on every network
    const anywhere = ips.find((ip) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip));
    const lan = ips.filter((ip) => ip !== anywhere).map((ip) => `ws://${ip}:${status.port}`).join(' or ');
    state.el.localRelayInfo.textContent = anywhere
      ? `Relay server for your other PC, from any network: ws://${anywhere}:${status.port}`
      : `Relay server for other PCs on this network: ${lan || 'no network'}. For any network, install Tailscale on both PCs.`;
  } else {
    state.el.toggleLocalRelayBtn.textContent = 'Start local relay';
    state.el.localRelayInfo.textContent = '';
  }
}

function hydrateUI() {
  const c = state.config;
  state.el.myDeviceId.textContent = formatId(c.deviceId);
  state.el.myDeviceName.textContent = c.deviceName;
  state.el.myPlatformTag.textContent = `${state.diagnostics.platform} ${state.diagnostics.sessionType}`;
  state.el.homeRelayLabel.textContent = c.relayUrl;
  state.el.homeAutostartLabel.textContent = c.autoStartOnBoot ? 'On' : 'Off';

  state.el.unattendedBadge.textContent = c.unattendedEnabled && c.hasPassword ? 'On' : 'Off';
  state.el.settingTheme.value = c.theme || 'system';
  applyTheme();

  state.el.settingDeviceName.value = c.deviceName;
  state.el.settingRelayUrl.value = c.relayUrl;
  state.el.settingIceServers.value = JSON.stringify(c.iceServers, null, 2);
  state.el.settingAutoLocalRelay.checked = Boolean(c.autoStartLocalRelay);
  state.el.settingAutoStart.checked = Boolean(c.autoStartOnBoot);
  state.el.settingMinimizeToTray.checked = Boolean(c.minimizeToTray);
  state.el.settingUnattendedEnabled.checked = Boolean(c.unattendedEnabled);
  state.el.settingRemoteUnlock.checked = Boolean(c.allowRemoteUnlock);
  state.el.remoteUnlockRow.classList.toggle('hidden', state.diagnostics.platform !== 'linux');
  state.el.passwordStatusText.textContent = c.hasPassword ? 'A password is set.' : 'No password set.';

  buildPermissionGrid(state.el.defaultPermsGrid, c.defaultPermissions, 'defaultPerm');
  buildPermissionGrid(state.el.unattendedPermsGrid, c.unattendedPermissions, 'unattendedPerm');
  renderRecents();
  renderHistory();
}

function cacheElements() {
  const ids = [
    'relayStatusDot', 'relayStatusText', 'incomingSessionBanner', 'incomingPeerLabel',
    'incomingPeerMode', 'livePermToggles', 'hostScreenSelect', 'endIncomingBtn', 'myDeviceId', 'copyIdBtn',
    'myDeviceName', 'myPlatformTag', 'homeRelayLabel', 'homeAutostartLabel', 'unattendedBadge',
    'reconnectRelayBtn', 'goSettingsBtn', 'connectForm', 'remoteIdInput', 'remotePasswordInput',
    'connectFeedback', 'recentsList', 'clearRecentsBtn', 'settingDeviceName', 'settingRelayUrl',
    'useLocalRelayPresetBtn', 'toggleLocalRelayBtn', 'localRelayInfo', 'settingIceServers',
    'settingAutoLocalRelay', 'saveNetworkBtn', 'settingAutoStart', 'settingMinimizeToTray',
    'settingUnattendedEnabled', 'settingNewPassword', 'savePasswordBtn', 'clearPasswordBtn',
    'passwordStatusText', 'defaultPermsGrid', 'saveDefaultPermsBtn', 'unattendedPermsGrid',
    'saveUnattendedPermsBtn', 'diagnosticsGrid', 'diagnosticsHints', 'refreshDiagBtn',
    'viewerOverlay', 'viewerStage', 'viewerPeerName', 'viewerTransportBadge', 'viewerStats', 'viewerDisplays',
    'networkSetupBtn', 'networkSetupStatus', 'viewerUnlockBtn', 'settingRemoteUnlock', 'remoteUnlockRow',
    'viewerMoreDisplaysBtn', 'viewerKeysSelect', 'viewerQualitySelect', 'connectBtn', 'cancelConnectBtn',
    'hostSendFileBtn', 'historyList', 'clearHistoryBtn', 'settingTheme', 'viewerFitBtn', 'viewerControlToggleBtn', 'viewerClipboardSelect', 'viewerSendFileBtn',
    'viewerSystemActionSelect', 'viewerFullscreenBtn', 'viewerDisconnectBtn', 'remoteVideo',
    'remoteFallbackImg', 'viewerStatusOverlay', 'viewerStatusOverlayText', 'requestModal',
    'reqPeerTitle', 'reqPeerMeta', 'reqScreenSelect', 'reqScreenField', 'waylandSetupBtn', 'modalPermsGrid', 'rejectRequestBtn', 'acceptRequestBtn',
    'toastContainer'
  ];
  for (const id of ids) {
    state.el[id] = document.getElementById(id);
  }
}

function bindEvents() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  state.el.goSettingsBtn.addEventListener('click', () => switchTab('access'));

  state.el.copyIdBtn.addEventListener('click', async () => {
    await window.remoAPI.writeClipboard(state.config.deviceId);
    toast('ID copied.');
  });

  state.el.reconnectRelayBtn.addEventListener('click', () => {
    connectRelay();
  });

  // Connect form
  state.el.connectForm.addEventListener('submit', (e) => {
    e.preventDefault();
    startConnect(normalizeId(state.el.remoteIdInput.value));
  });

  state.el.cancelConnectBtn.addEventListener('click', () => finishConnectAttempt());

  state.el.clearRecentsBtn.addEventListener('click', () => updateRecents([]));

  state.el.clearHistoryBtn.addEventListener('click', async () => {
    state.config = await window.remoAPI.saveConfig({ accessHistory: [] });
    renderHistory();
  });

  // Incoming modal buttons
  state.el.acceptRequestBtn.addEventListener('click', async () => {
    const req = closeRequestModal();
    if (!req) return;
    const perms = readPermissionGrid(state.el.modalPermsGrid, 'modalPerm');
    const selectedScreenId =
      state.diagnostics.sessionType === 'wayland' ? null : state.el.reqScreenSelect.value || null;
    await acceptIncomingSession(req, perms, false, selectedScreenId);
  });

  state.el.rejectRequestBtn.addEventListener('click', () => {
    const req = closeRequestModal();
    if (req) rejectRequest(req, 'The request was declined.');
  });

  // Live host permission toggles
  state.el.livePermToggles.addEventListener('change', (e) => {
    if (!state.hostSession || !e.target.dataset.livePerm) return;
    const key = e.target.dataset.livePerm;
    state.hostSession.permissions[key] = e.target.checked;
    sendWS({
      type: 'permissions-update',
      targetId: state.hostSession.peerId,
      sessionId: state.hostSession.sessionId,
      permissions: state.hostSession.permissions
    });
    const session = state.hostSession;
    if (key === 'control' && !e.target.checked) releaseAllInput(session);
    applyMediaPermissions(session);
    sendLockState(session);
    if (key === 'view') {
      if (!e.target.checked) {
        stopHostFallbackStream(session);
      } else if (!session.pc) {
        startHostMediaAndRTC(session);
      } else if (session.pc.connectionState !== 'connected') {
        startHostFallbackStream(session);
      }
    }
  });

  state.el.hostScreenSelect.addEventListener('change', async (e) => {
    if (!state.hostSession || !e.target.value) return;
    const session = state.hostSession;
    const choice = e.target.value;
    if (choice === '__reselect__') e.target.value = session.activeSourceId;
    await switchHostScreen(session, choice, false);
  });

  state.el.endIncomingBtn.addEventListener('click', () => closeHostSession(true));
  state.el.hostSendFileBtn.addEventListener('click', () => chooseAndSendFile(() => state.hostSession));

  // Viewer toolbar buttons
  state.el.viewerUnlockBtn.addEventListener('click', () => {
    if (!state.viewerSession) return;
    state.el.viewerUnlockBtn.blur();
    state.el.viewerUnlockBtn.disabled = true;
    sendDataToPeer(state.viewerSession, { kind: 'unlock' });
  });

  state.el.viewerMoreDisplaysBtn.addEventListener('click', () => {
    if (!state.viewerSession) return;
    sendDataToPeer(state.viewerSession, { kind: 'switch-screen', sourceId: '__reselect__' });
    toast('A dialog opened on the remote PC. Select every display there, then share.');
  });

  state.el.viewerKeysSelect.addEventListener('change', (e) => {
    const combo = e.target.value;
    e.target.value = '';
    e.target.blur();
    if (combo) sendKeyCombo(combo);
  });

  state.el.viewerQualitySelect.addEventListener('change', (e) => {
    e.target.blur();
    if (state.viewerSession) sendDataToPeer(state.viewerSession, { kind: 'set-quality', quality: e.target.value });
  });

  state.el.viewerDisconnectBtn.addEventListener('click', () => closeViewerSession(true));
  state.el.viewerFitBtn.addEventListener('click', () => {
    if (!state.viewerSession) return;
    state.viewerSession.fitMode = !state.viewerSession.fitMode;
    state.el.remoteVideo.classList.toggle('original-size', !state.viewerSession.fitMode);
    state.el.remoteFallbackImg.classList.toggle('original-size', !state.viewerSession.fitMode);
    state.el.viewerFitBtn.textContent = state.viewerSession.fitMode ? 'Fit' : 'Full size';
  });

  state.el.viewerControlToggleBtn.addEventListener('click', () => {
    if (!state.viewerSession || !state.viewerSession.permissions.control) return;
    state.releaseHeldInput();
    state.viewerSession.controlEnabled = !state.viewerSession.controlEnabled;
    updateViewerPermissionsUI();
  });

  state.el.viewerClipboardSelect.addEventListener('change', async (e) => {
    const action = e.target.value;
    e.target.value = '';
    e.target.blur();
    const s = state.viewerSession;
    if (!action || !s || !s.permissions.clipboard) return;
    if (action === 'get') {
      s.clipboardRequested = true;
      sendDataToPeer(s, { kind: 'clipboard-get' });
      return;
    }
    sendDataToPeer(s, { kind: 'clipboard-set', text: await window.remoAPI.readClipboard() });
    toast('Clipboard sent.');
  });

  state.el.viewerSendFileBtn.addEventListener('click', () => chooseAndSendFile(() => state.viewerSession));

  // Without this, dropping a file anywhere would navigate the window to it
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    const allowed = Boolean(state.viewerSession?.permissions.fileTransfer);
    e.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
    state.el.viewerStage.classList.toggle('dropping', allowed);
  });
  window.addEventListener('dragleave', () => state.el.viewerStage.classList.remove('dropping'));
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    state.el.viewerStage.classList.remove('dropping');
    const session = state.viewerSession;
    if (!session?.permissions.fileTransfer) return;
    for (const file of [...e.dataTransfer.files]) {
      if (file.size > 25 * 1024 * 1024) {
        toast(`${file.name} is larger than 25 MB.`, 'error');
        continue;
      }
      try {
        const url = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        if (state.viewerSession !== session) return;
        await sendFileToPeer(session, { name: file.name, base64Data: url.slice(url.indexOf(',') + 1) });
      } catch {
        toast(`Could not read ${file.name}.`, 'error'); // for example a folder
      }
    }
  });

  state.el.viewerSystemActionSelect.addEventListener('change', (e) => {
    const action = e.target.value;
    e.target.value = '';
    e.target.blur();
    if (!action || !state.viewerSession || !state.viewerSession.permissions.system) return;
    if (action !== 'lock' && !window.confirm(`${action === 'restart' ? 'Restart' : 'Shut down'} the remote PC?`)) return;
    sendDataToPeer(state.viewerSession, { kind: 'system-action', action });
  });

  state.el.viewerFullscreenBtn.addEventListener('click', () => {
    if (!document.fullscreenElement) {
      state.el.viewerOverlay.requestFullscreen?.();
    } else {
      document.exitFullscreen?.();
    }
  });

  // In full screen, let Alt+Tab, Super and Esc reach the remote PC. Holding Esc leaves full screen.
  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement) {
      navigator.keyboard?.lock?.().catch(() => {});
      toast('Hold Esc to leave full screen.');
    } else {
      navigator.keyboard?.unlock?.();
    }
  });

  // Settings actions
  state.el.settingTheme.addEventListener('change', async (e) => {
    state.config = await window.remoAPI.saveConfig({ theme: e.target.value });
    applyTheme();
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

  window.remoAPI.onNetworkStep((text) => { state.el.networkSetupStatus.textContent = text; });
  state.el.networkSetupBtn.addEventListener('click', async () => {
    state.el.networkSetupBtn.disabled = true;
    const res = await window.remoAPI.setUpNetwork();
    state.el.networkSetupBtn.disabled = false;
    if (!res.ok) {
      state.el.networkSetupStatus.textContent = res.error;
      return;
    }
    state.config = await window.remoAPI.getConfig();
    hydrateUI();
    await refreshLocalRelayStatus();
    connectRelay();
    state.el.networkSetupStatus.textContent = res.isRelay
      ? 'This PC is ready. Now open Remo on your other PC and click Set up there.'
      : 'Ready. Found your other PC. Connect with its device ID.';
  });

  state.el.useLocalRelayPresetBtn.addEventListener('click', async () => {
    const res = await window.remoAPI.startLocalRelay();
    if (!res.running) {
      toast(res.error || 'Could not start local relay.', 'error');
      return;
    }
    state.config = await window.remoAPI.saveConfig({
      relayUrl: `ws://127.0.0.1:${res.port}`,
      autoStartLocalRelay: true
    });
    hydrateUI();
    await refreshLocalRelayStatus();
    connectRelay();
    toast('This PC is now the relay.');
  });

  state.el.toggleLocalRelayBtn.addEventListener('click', async () => {
    const cur = await window.remoAPI.getLocalRelayStatus();
    if (cur.running) {
      await window.remoAPI.stopLocalRelay();
      toast('Local relay stopped.');
    } else {
      const res = await window.remoAPI.startLocalRelay();
      if (res.running) {
        toast('Local relay started.');
      } else {
        toast(res.error || 'Could not start local relay.', 'error');
      }
    }
    await refreshLocalRelayStatus();
  });

  state.el.saveNetworkBtn.addEventListener('click', async () => {
    let iceServers;
    try {
      iceServers = JSON.parse(state.el.settingIceServers.value);
      if (!Array.isArray(iceServers)) throw new Error('Must be a JSON array');
    } catch {
      toast('STUN and TURN servers must be a JSON array.', 'error');
      return;
    }

    state.config = await window.remoAPI.saveConfig({
      deviceName: state.el.settingDeviceName.value,
      relayUrl: state.el.settingRelayUrl.value,
      autoStartLocalRelay: state.el.settingAutoLocalRelay.checked,
      iceServers
    });
    hydrateUI();
    connectRelay();
    toast('Saved.');
  });

  state.el.settingAutoStart.addEventListener('change', async (e) => {
    const res = await window.remoAPI.setAutoStart(e.target.checked);
    state.config.autoStartOnBoot = res.enabled;
    state.el.homeAutostartLabel.textContent = res.enabled ? 'On' : 'Off';
    toast(res.enabled ? 'Remo will start with this PC.' : 'Remo will not start with this PC.');
  });

  state.el.settingMinimizeToTray.addEventListener('change', async (e) => {
    state.config = await window.remoAPI.saveConfig({ minimizeToTray: e.target.checked });
  });

  state.el.settingUnattendedEnabled.addEventListener('change', async (e) => {
    if (e.target.checked && !state.config.hasPassword) {
      e.target.checked = false;
      toast('Save a password first.', 'error');
      return;
    }
    state.config = await window.remoAPI.saveConfig({ unattendedEnabled: e.target.checked });
    hydrateUI();
    toast(e.target.checked ? 'Password access is on.' : 'Password access is off.');
  });

  state.el.settingRemoteUnlock.addEventListener('change', async (e) => {
    state.config = await window.remoAPI.saveConfig({ allowRemoteUnlock: e.target.checked });
    toast(e.target.checked ? 'Remote unlock is on.' : 'Remote unlock is off.');
  });

  state.el.savePasswordBtn.addEventListener('click', async () => {
    const pw = state.el.settingNewPassword.value;
    const res = await window.remoAPI.setPassword(pw);
    if (!res.ok) {
      toast(res.error, 'error');
      return;
    }
    state.el.settingNewPassword.value = '';
    state.config = await window.remoAPI.getConfig();
    hydrateUI();
    toast('Password saved. Password access is on.');
  });

  state.el.clearPasswordBtn.addEventListener('click', async () => {
    await window.remoAPI.clearPassword();
    state.config = await window.remoAPI.getConfig();
    hydrateUI();
    toast('Password removed. Connections now need your approval.');
  });

  state.el.saveDefaultPermsBtn.addEventListener('click', async () => {
    const perms = readPermissionGrid(state.el.defaultPermsGrid, 'defaultPerm');
    state.config = await window.remoAPI.saveConfig({ defaultPermissions: perms });
    toast('Saved.');
  });

  state.el.saveUnattendedPermsBtn.addEventListener('click', async () => {
    const perms = readPermissionGrid(state.el.unattendedPermsGrid, 'unattendedPerm');
    state.config = await window.remoAPI.saveConfig({ unattendedPermissions: perms });
    toast('Saved.');
  });

  // Approve once while sitting at this PC, so the first remote connection needs nobody here
  state.el.waylandSetupBtn.addEventListener('click', async () => {
    const res = await window.remoAPI.startWaylandPortal(true);
    if (!res?.ok) toast(res?.error || 'Could not open the screen permission dialog.', 'error');
  });

  state.el.refreshDiagBtn.addEventListener('click', () => renderDiagnostics());

  window.remoAPI.onWindowShowTab((tab) => switchTab(tab));
  window.remoAPI.onLockChanged(handleLockChanged);
  window.remoAPI.onWaylandPortalEvent((msg) => handleWaylandPortalEvent(msg));

  bindRemoteInputEvents();
}

async function init() {
  cacheElements();
  state.config = await window.remoAPI.getConfig();
  const auto = await window.remoAPI.getAutoStart();
  state.config.autoStartOnBoot = auto.enabled;
  await renderDiagnostics();
  hydrateUI();
  bindEvents();
  await refreshLocalRelayStatus();
  connectRelay();
  setInterval(checkRecentsOnline, 30000);
  setInterval(() => {
    // Shows the Tailscale address as soon as it exists
    if (state.el.toggleLocalRelayBtn.offsetParent) refreshLocalRelayStatus();
  }, 5000);
  window.addEventListener('online', probeRelay);
  window.remoAPI.onNetworkChanged(probeRelay);
  navigator.connection?.addEventListener('change', probeRelay);
  // Quitting should end sessions at once, not after the other side gives up waiting
  window.addEventListener('beforeunload', () => {
    closeViewerSession(true);
    closeHostSession(true);
  });
}

window.addEventListener('DOMContentLoaded', init);
