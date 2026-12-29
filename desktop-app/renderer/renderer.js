const PERMISSION_DEFS = [
  { key: 'view', label: 'View Screen', desc: 'See live desktop stream' },
  { key: 'control', label: 'Mouse & Keyboard', desc: 'Move cursor, click & type' },
  { key: 'clipboard', label: 'Clipboard Sync', desc: 'Copy & paste text across PCs' },
  { key: 'fileTransfer', label: 'File Transfer', desc: 'Send & receive files (up to 25 MB)' },
  { key: 'audio', label: 'System Audio', desc: 'Stream sound from host PC' },
  { key: 'system', label: 'System Actions', desc: 'Lock, restart or shut down PC' }
];

const MAX_FILE_BASE64 = 36 * 1024 * 1024; // 25 MB file, base64 encoded
const FILE_CHUNK_SIZE = 4 * 1024 * 1024; // relay rejects messages above 16 MB

const state = {
  pendingConnect: null, // { targetId, sessionId } of the request we sent
  portalPickerOpen: false,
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
    setRelayStatus('offline', 'Invalid Relay URL');
    return;
  }

  state.ws = ws;

  ws.onopen = () => {
    state.wsConnected = true;
    sendWS({
      type: 'register',
      deviceId: state.config.deviceId,
      name: state.config.deviceName,
      platform: `${state.diagnostics.platform} (${state.diagnostics.sessionType})`
    });

    state.pingTimer = setInterval(() => {
      sendWS({ type: 'ping', ts: Date.now() });
    }, 20000);
  };

  ws.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    await handleRelayMessage(msg);
  };

  ws.onclose = () => {
    state.wsConnected = false;
    if (state.pingTimer) {
      clearInterval(state.pingTimer);
      state.pingTimer = null;
    }
    setRelayStatus('offline', 'Relay Offline');
    state.reconnectTimer = setTimeout(connectRelay, 4000);
  };

  ws.onerror = () => {
    setRelayStatus('offline', 'Relay Error');
  };
}

function isFromPeer(session, msg) {
  return Boolean(session && session.sessionId === msg.sessionId && session.peerId === msg.fromId);
}

async function handleRelayMessage(msg) {
  switch (msg.type) {
    case 'registered':
      setRelayStatus('online', 'Ready (Online)');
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
      state.pendingConnect = null;
      await handleViewerAccepted(msg);
      break;

    case 'connect-reject':
      if (!state.pendingConnect || state.pendingConnect.targetId !== msg.fromId) break;
      state.pendingConnect = null;
      state.el.connectFeedback.textContent = msg.reason || 'Connection rejected.';
      toast(msg.reason || 'Connection rejected.', 'error');
      break;

    case 'peer-offline':
      state.el.connectFeedback.textContent = msg.message || 'Device is offline.';
      toast('Target device is offline or not connected to the same relay.', 'error');
      if (state.viewerSession && state.viewerSession.peerId === msg.targetId) {
        closeViewerSession(false);
      }
      break;

    case 'permissions-update':
      if (isFromPeer(state.viewerSession, msg)) {
        state.viewerSession.permissions = msg.permissions || {};
        updateViewerPermissionsUI();
        toast('Remote host updated your permissions.');
      }
      break;

    case 'session-end':
      if (state.hostSession && state.hostSession.peerId === msg.fromId) {
        closeHostSession(false);
        toast(msg.reason || 'Remote viewer disconnected.');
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
      toast(`Unattended access granted to ${msg.fromName} (${formatId(msg.fromId)})`);
      await acceptIncomingSession(msg, { ...state.config.unattendedPermissions }, true);
      return;
    }
  }

  // Otherwise show manual approval modal with customizable permissions
  state.pendingIncomingRequest = msg;
  state.el.reqPeerTitle.textContent = `${msg.fromName || 'Remote device'} wants to connect`;
  state.el.reqPeerMeta.textContent = `ID: ${formatId(msg.fromId)} • ${msg.fromPlatform || 'Unknown OS'}`;
  buildPermissionGrid(state.el.modalPermsGrid, state.config.defaultPermissions, 'modalPerm');
  // On Wayland, listing screens opens the system share dialog, so it popped up on every
  // request before anyone clicked Accept. The portal picks the screen there instead.
  const onWayland = state.diagnostics.sessionType === 'wayland';
  state.el.reqScreenField.classList.toggle('hidden', onWayland);
  if (!onWayland) await populateScreenSelect(state.el.reqScreenSelect);
  state.el.requestModal.classList.remove('hidden');
}

function formatScreenLabel(src, idx) {
  const num = src.index || idx + 1;
  return src.isPrimary ? `Screen ${num} (Primary)` : `Screen ${num}`;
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
    opt.textContent = 'Screen 1';
    selectEl.appendChild(opt);
    return sources;
  }
  sources.forEach((s, idx) => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = formatScreenLabel(s, idx);
    selectEl.appendChild(opt);
  });
  if (includeReselect) {
    const opt = document.createElement('option');
    opt.value = '__reselect__';
    opt.textContent = 'Change / Pick Screen…';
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
    activeSourceId: session.activeSourceId || ''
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
    incomingFile: null
  };
  state.hostSession = session;

  sendWS({
    type: 'connect-accept',
    targetId: req.fromId,
    sessionId: req.sessionId,
    permissions: session.permissions,
    unattended
  });

  showIncomingBanner(session);

  if (session.permissions.view) {
    await startHostMediaAndRTC(session, preferredSourceId);
  }
}

function showIncomingBanner(session) {
  state.el.incomingPeerLabel.textContent = `${session.peerName} (${formatId(session.peerId)})`;
  state.el.incomingPeerMode.textContent = session.unattended ? 'Unattended password login' : 'Manual approval session';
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
      state.portalPickerOpen = false;
      if (msg.permissionSaved && !msg.resumed) {
        toast('Screen permission saved. Remo will not ask again.');
      }
      if (!session) {
        // Permission was set up in advance, or the viewer left while the dialog was open
        await window.remoAPI.pauseWaylandPortal();
        return;
      }
      session.screens = (msg.streams || []).map((s, idx) => ({
        id: s.id,
        display_id: String(s.node_id),
        index: s.index || idx + 1,
        isPrimary: Boolean(s.isPrimary),
        label: s.label || `Screen ${idx + 1}`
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
      if (state.portalPickerOpen) {
        // The picker was cancelled: go back to the screen that was already approved
        state.portalPickerOpen = false;
        if (session) await window.remoAPI.startWaylandPortal();
      } else if (session) {
        closeHostSession(true, 'Screen sharing was declined or stopped on the remote PC.');
      }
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
      stopHostFallbackStream(session);
      state.el.incomingPeerMode.textContent = session.unattended
        ? 'Unattended • Direct P2P'
        : 'Connected • Direct P2P';
    } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
      startHostFallbackStream(session);
      state.el.incomingPeerMode.textContent = 'Connected • Relay Fallback';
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

  if (portalMode) {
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
    if (!session.permissions.view || video.videoWidth === 0) return;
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

  switch (payload.kind) {
    case 'input':
      if (session.permissions.control) {
        trackPressed(session, payload.event);
        window.remoAPI.sendInputEvent(payload.event);
      }
      break;

    case 'clipboard-set':
      if (session.permissions.clipboard) {
        await window.remoAPI.writeClipboard(payload.text);
        toast('Clipboard updated from remote device.');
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

    case 'switch-screen':
      if (session.permissions.view && payload.sourceId) {
        await switchHostScreen(session, payload.sourceId, true);
      }
      break;

    default:
      break;
  }
}

async function saveIncomingFile(name, base64Data) {
  const res = await window.remoAPI.saveReceivedFile(name, base64Data);
  if (res.ok) toast(`File saved: ${name}`);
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
      // Only from the host's own menu: a remote viewer cannot answer the dialog
      if (requestedByViewer) return;
      state.portalPickerOpen = true;
      await window.remoAPI.startWaylandPortal(true);
      return;
    }
    const idx = (session.screens || []).findIndex((s) => s.id === sourceId);
    if (idx < 0) return;
    await window.remoAPI.switchWaylandStream(idx);
    const label = session.screens[idx]?.label || `Screen ${idx + 1}`;
    toast(requestedByViewer ? `Remote switched to ${label}` : `Sharing ${label}`);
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
    toast(requestedByViewer ? `Remote switched to ${label}` : `Sharing ${label}`);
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
  releaseAllInput(session);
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
  state.el.connectFeedback.textContent = '';

  const session = {
    sessionId: msg.sessionId,
    peerId: msg.fromId,
    peerName: msg.fromName || formatId(msg.fromId),
    permissions: msg.permissions || {},
    pc: null,
    dc: null,
    controlEnabled: true,
    fitMode: true,
    transport: 'Negotiating…'
  };
  state.viewerSession = session;

  // Save to recents
  saveRecentDevice(session.peerId, session.peerName);

  // Open viewer overlay
  state.el.viewerPeerName.textContent = `${session.peerName} (${formatId(session.peerId)})`;
  state.el.viewerTransportBadge.textContent = msg.unattended ? 'Unattended • Connecting…' : 'Connecting…';
  state.el.remoteFallbackImg.classList.add('hidden');
  state.el.remoteVideo.classList.remove('hidden');
  state.el.viewerStatusOverlay.classList.remove('hidden');
  state.el.viewerStatusOverlayText.textContent = session.permissions.view
    ? 'Establishing video stream…'
    : 'Screen view permission was not granted by the host.';
  state.el.viewerOverlay.classList.remove('hidden');
  document.activeElement?.blur(); // otherwise keys keep going to the connect form
  updateViewerPermissionsUI();
}

function updateViewerPermissionsUI() {
  const s = state.viewerSession;
  if (!s) return;
  const p = s.permissions;
  const activeLabels = PERMISSION_DEFS.filter((d) => p[d.key]).map((d) => d.label);
  state.el.viewerPermsSummary.textContent = activeLabels.length
    ? `Allowed: ${activeLabels.join(', ')}`
    : 'No permissions granted';

  state.el.viewerStage.classList.toggle('controlling', Boolean(p.control && s.controlEnabled));
  state.el.viewerControlToggleBtn.disabled = !p.control;
  state.el.viewerControlToggleBtn.textContent = !p.control
    ? 'Control: Locked'
    : s.controlEnabled
      ? 'Control: ON'
      : 'Control: OFF';
  state.el.viewerClipboardBtn.disabled = !p.clipboard;
  state.el.viewerSendFileBtn.disabled = !p.fileTransfer;
  state.el.viewerSystemActionSelect.disabled = !p.system;
}

async function handleSignalMessage(msg) {
  const { data, fromId, sessionId } = msg;
  if (!data) return;

  // Viewer receives WebRTC offer from host
  if (data.kind === 'offer' && isFromPeer(state.viewerSession, msg)) {
    const session = state.viewerSession;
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
        state.el.remoteVideo.onloadeddata = () => state.el.viewerStatusOverlay.classList.add('hidden');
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
        session.transport = 'Direct P2P';
        state.el.viewerTransportBadge.textContent = 'Direct P2P';
        // Relay frames may have been showing; go back to the live video
        if (state.el.remoteVideo.srcObject) {
          state.el.remoteFallbackImg.classList.add('hidden');
          state.el.remoteVideo.classList.remove('hidden');
          state.el.viewerStatusOverlay.classList.add('hidden');
        }
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        session.transport = 'Relay Fallback';
        state.el.viewerTransportBadge.textContent = 'Relay Fallback';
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
    await state.hostSession.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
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
  if (!payload) return;
  if (payload.kind === 'frame') {
    // A late relay frame must not cover the live video
    if (state.viewerSession?.pc?.connectionState === 'connected' && state.el.remoteVideo.srcObject) return;
    state.el.remoteVideo.classList.add('hidden');
    state.el.remoteFallbackImg.classList.remove('hidden');
    state.el.remoteFallbackImg.src = payload.dataUrl;
    state.el.viewerStatusOverlay.classList.add('hidden');
    if (state.viewerSession && state.viewerSession.transport === 'Direct P2P') {
      state.el.viewerTransportBadge.textContent = 'Direct P2P';
    } else {
      state.el.viewerTransportBadge.textContent = 'Relay Fallback';
    }
  } else if (payload.kind === 'clipboard-value') {
    await window.remoAPI.writeClipboard(payload.text);
    toast('Clipboard synced from remote PC.');
  } else if (payload.kind === 'screens-list') {
    const screens = Array.isArray(payload.screens) ? payload.screens : [];
    const sel = state.el.viewerScreenSelect;
    if (sel && screens.length) {
      sel.innerHTML = '';
      screens.forEach((s, idx) => {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = s.label || `Screen ${s.index || idx + 1}`;
        sel.appendChild(opt);
      });
      if (payload.activeSourceId && screens.some((s) => s.id === payload.activeSourceId)) {
        sel.value = payload.activeSourceId;
      } else {
        sel.value = screens[0].id;
      }
      sel.disabled = screens.length <= 1;
    }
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
    return Boolean(s && s.permissions.control && s.controlEnabled);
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
async function saveRecentDevice(id, name) {
  const recents = (state.config.recentDevices || []).filter((r) => r.id !== id);
  recents.unshift({ id, name: name || 'Remo Device', lastUsed: new Date().toISOString() });
  state.config = await window.remoAPI.saveConfig({ recentDevices: recents.slice(0, 12) });
  renderRecents();
}

function renderRecents() {
  const list = state.config.recentDevices || [];
  if (!list.length) {
    state.el.recentsList.innerHTML = '<div class="empty-state">No recent connections yet. Enter a Remo ID above to connect.</div>';
    return;
  }
  state.el.recentsList.innerHTML = '';
  for (const item of list) {
    const card = document.createElement('div');
    card.className = 'recent-item';
    // The name comes from the other device: always insert it as text, never as HTML
    const idEl = document.createElement('div');
    idEl.className = 'recent-id';
    idEl.textContent = formatId(item.id);
    const nameEl = document.createElement('div');
    nameEl.className = 'recent-meta';
    nameEl.textContent = item.name || 'Remote PC';
    card.append(idEl, nameEl);
    card.addEventListener('click', () => {
      state.el.remoteIdInput.value = formatId(item.id);
      state.el.remotePasswordInput.focus();
    });
    state.el.recentsList.appendChild(card);
  }
}

async function renderDiagnostics() {
  const diag = await window.remoAPI.getDiagnostics();
  state.diagnostics = diag;
  state.el.waylandSetupBtn.classList.toggle('hidden', !diag.waylandPortalAvailable);
  const items = [
    ['OS / Platform', `${diag.platform} (${diag.arch})`],
    ['Display Server', diag.sessionType],
    ['Input Backend', diag.inputBackend],
    ['Input Ready', diag.inputReady ? 'Yes' : 'Needs setup'],
    ['Screen Permission', !diag.waylandPortalAvailable ? 'N/A' : diag.hasWaylandRestoreToken ? 'Saved' : 'Not saved yet'],
    ['PipeWire Wayland', diag.waylandPipeWireEnabled ? 'Enabled' : 'N/A'],
    ['Local LAN IP', (diag.localIps && diag.localIps.join(', ')) || 'None'],
    ['Electron', diag.electronVersion],
    ['App Version', diag.appVersion]
  ];
  state.el.diagnosticsGrid.innerHTML = items
    .map(
      ([k, v]) =>
        `<div class="mini-stat"><span class="mini-label">${k}</span><span class="mini-value">${v}</span></div>`
    )
    .join('');

  state.el.diagnosticsHints.innerHTML = (diag.hints || [])
    .map((h) => `<div class="hint-box">${h}</div>`)
    .join('');
}

async function refreshLocalRelayStatus() {
  const status = await window.remoAPI.getLocalRelayStatus();
  if (status.running) {
    state.el.toggleLocalRelayBtn.textContent = 'Stop Built-in LAN Relay';
    const lanList = status.ips && status.ips.length
      ? status.ips.map((ip) => `ws://${ip}:${status.port}`).join('  |  ')
      : `ws://127.0.0.1:${status.port}`;
    state.el.localRelayInfo.textContent = `Running! Connect other PCs to: ${lanList}`;
  } else {
    state.el.toggleLocalRelayBtn.textContent = 'Start Built-in LAN Relay';
    state.el.localRelayInfo.textContent = 'Built-in LAN relay is stopped.';
  }
}

function hydrateUI() {
  const c = state.config;
  state.el.myDeviceId.textContent = formatId(c.deviceId);
  state.el.myDeviceName.textContent = c.deviceName;
  state.el.myPlatformTag.textContent = `${state.diagnostics.platform} • ${state.diagnostics.sessionType}`;
  state.el.homeRelayLabel.textContent = c.relayUrl;
  state.el.homeAutostartLabel.textContent = c.autoStartOnBoot ? 'On' : 'Off';

  if (c.unattendedEnabled && c.hasPassword) {
    state.el.unattendedBadge.textContent = 'Password Access ON';
    state.el.unattendedBadge.className = 'badge badge-success';
  } else {
    state.el.unattendedBadge.textContent = 'Manual Approval';
    state.el.unattendedBadge.className = 'badge';
  }

  state.el.settingDeviceName.value = c.deviceName;
  state.el.settingRelayUrl.value = c.relayUrl;
  state.el.settingIceServers.value = JSON.stringify(c.iceServers, null, 2);
  state.el.settingAutoLocalRelay.checked = Boolean(c.autoStartLocalRelay);
  state.el.settingAutoStart.checked = Boolean(c.autoStartOnBoot);
  state.el.settingMinimizeToTray.checked = Boolean(c.minimizeToTray);
  state.el.settingUnattendedEnabled.checked = Boolean(c.unattendedEnabled);
  state.el.passwordStatusText.textContent = c.hasPassword
    ? 'A password is set (stored securely with scrypt hash).'
    : 'No password configured.';

  buildPermissionGrid(state.el.defaultPermsGrid, c.defaultPermissions, 'defaultPerm');
  buildPermissionGrid(state.el.unattendedPermsGrid, c.unattendedPermissions, 'unattendedPerm');
  renderRecents();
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
    'viewerOverlay', 'viewerStage', 'viewerPeerName', 'viewerTransportBadge', 'viewerPermsSummary',
    'viewerScreenSelect', 'viewerFitBtn', 'viewerControlToggleBtn', 'viewerClipboardBtn', 'viewerSendFileBtn',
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

  state.el.goSettingsBtn.addEventListener('click', () => switchTab('settings'));

  state.el.copyIdBtn.addEventListener('click', async () => {
    await window.remoAPI.writeClipboard(state.config.deviceId);
    toast('Remo ID copied to clipboard!');
  });

  state.el.reconnectRelayBtn.addEventListener('click', () => {
    connectRelay();
    toast('Reconnecting to relay server…');
  });

  // Connect form
  state.el.connectForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const targetId = normalizeId(state.el.remoteIdInput.value);
    if (targetId.length < 6) {
      state.el.connectFeedback.textContent = 'Please enter a valid Remo Device ID.';
      return;
    }
    if (targetId === state.config.deviceId) {
      state.el.connectFeedback.textContent = 'You cannot connect to your own device ID.';
      return;
    }
    if (!state.wsConnected) {
      state.el.connectFeedback.textContent = 'Not connected to Relay Server. Check Settings → Relay Server URL.';
      return;
    }
    state.el.connectFeedback.textContent = 'Sending connection request…';
    state.pendingConnect = { targetId, sessionId: randomHex(12) };
    sendWS({
      type: 'connect-request',
      targetId,
      sessionId: state.pendingConnect.sessionId,
      password: state.el.remotePasswordInput.value || ''
    });
  });

  state.el.clearRecentsBtn.addEventListener('click', async () => {
    state.config = await window.remoAPI.saveConfig({ recentDevices: [] });
    renderRecents();
  });

  // Incoming modal buttons
  state.el.acceptRequestBtn.addEventListener('click', async () => {
    const req = state.pendingIncomingRequest;
    state.pendingIncomingRequest = null;
    state.el.requestModal.classList.add('hidden');
    if (!req) return;
    const perms = readPermissionGrid(state.el.modalPermsGrid, 'modalPerm');
    const selectedScreenId =
      state.diagnostics.sessionType === 'wayland' ? null : state.el.reqScreenSelect.value || null;
    await acceptIncomingSession(req, perms, false, selectedScreenId);
  });

  state.el.rejectRequestBtn.addEventListener('click', () => {
    const req = state.pendingIncomingRequest;
    state.pendingIncomingRequest = null;
    state.el.requestModal.classList.add('hidden');
    if (!req) return;
    sendWS({
      type: 'connect-reject',
      targetId: req.fromId,
      sessionId: req.sessionId,
      reason: 'Connection declined by user.'
    });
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
    await switchHostScreen(state.hostSession, e.target.value, false);
  });

  state.el.endIncomingBtn.addEventListener('click', () => closeHostSession(true));

  // Viewer toolbar buttons
  state.el.viewerScreenSelect.addEventListener('change', (e) => {
    const sourceId = e.target.value;
    if (!sourceId || !state.viewerSession || !state.viewerSession.permissions.view) return;
    sendDataToPeer(state.viewerSession, { kind: 'switch-screen', sourceId });
    toast('Switching remote screen…');
  });

  state.el.viewerDisconnectBtn.addEventListener('click', () => closeViewerSession(true));
  state.el.viewerFitBtn.addEventListener('click', () => {
    if (!state.viewerSession) return;
    state.viewerSession.fitMode = !state.viewerSession.fitMode;
    state.el.remoteVideo.classList.toggle('original-size', !state.viewerSession.fitMode);
    state.el.remoteFallbackImg.classList.toggle('original-size', !state.viewerSession.fitMode);
    state.el.viewerFitBtn.textContent = state.viewerSession.fitMode ? 'Fit' : '1:1';
  });

  state.el.viewerControlToggleBtn.addEventListener('click', () => {
    if (!state.viewerSession || !state.viewerSession.permissions.control) return;
    state.releaseHeldInput();
    state.viewerSession.controlEnabled = !state.viewerSession.controlEnabled;
    updateViewerPermissionsUI();
  });

  state.el.viewerClipboardBtn.addEventListener('click', async () => {
    if (!state.viewerSession || !state.viewerSession.permissions.clipboard) return;
    const text = await window.remoAPI.readClipboard();
    sendDataToPeer(state.viewerSession, { kind: 'clipboard-set', text });
    toast('Sent your clipboard text to remote PC.');
  });

  state.el.viewerSendFileBtn.addEventListener('click', async () => {
    if (!state.viewerSession || !state.viewerSession.permissions.fileTransfer) return;
    const file = await window.remoAPI.chooseAndReadFile();
    if (!file) return;
    if (file.error) {
      toast(file.error, 'error');
      return;
    }
    const viewer = state.viewerSession;
    if (!viewer) return;
    const sendPayload = (payload) =>
      sendWS({ type: 'relay-data', targetId: viewer.peerId, sessionId: viewer.sessionId, payload });
    if (file.base64Data.length <= FILE_CHUNK_SIZE) {
      sendPayload({ kind: 'file', name: file.name, base64Data: file.base64Data });
    } else {
      const transferId = randomHex(8);
      const total = Math.ceil(file.base64Data.length / FILE_CHUNK_SIZE);
      for (let index = 0; index < total; index++) {
        const data = file.base64Data.slice(index * FILE_CHUNK_SIZE, (index + 1) * FILE_CHUNK_SIZE);
        sendPayload({ kind: 'file-chunk', transferId, index, total, name: file.name, data });
      }
    }
    toast(`Sent file: ${file.name}`);
  });

  state.el.viewerSystemActionSelect.addEventListener('change', (e) => {
    const action = e.target.value;
    e.target.value = '';
    if (!action || !state.viewerSession || !state.viewerSession.permissions.system) return;
    sendDataToPeer(state.viewerSession, { kind: 'system-action', action });
    toast(`Sent system action: ${action}`);
  });

  state.el.viewerFullscreenBtn.addEventListener('click', () => {
    if (!document.fullscreenElement) {
      state.el.viewerOverlay.requestFullscreen?.();
    } else {
      document.exitFullscreen?.();
    }
  });

  // Settings actions
  state.el.useLocalRelayPresetBtn.addEventListener('click', () => {
    state.el.settingRelayUrl.value = 'ws://127.0.0.1:8080';
  });

  state.el.toggleLocalRelayBtn.addEventListener('click', async () => {
    const cur = await window.remoAPI.getLocalRelayStatus();
    if (cur.running) {
      await window.remoAPI.stopLocalRelay();
      toast('Built-in LAN relay stopped.');
    } else {
      const res = await window.remoAPI.startLocalRelay();
      if (res.running) {
        toast('Built-in LAN relay started on port 8080!');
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
      toast('STUN/TURN Servers must be a valid JSON array.', 'error');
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
    toast('Network settings saved.');
  });

  state.el.settingAutoStart.addEventListener('change', async (e) => {
    const res = await window.remoAPI.setAutoStart(e.target.checked);
    state.config.autoStartOnBoot = res.enabled;
    state.el.homeAutostartLabel.textContent = res.enabled ? 'On' : 'Off';
    toast(res.enabled ? 'Auto-run on PC boot enabled.' : 'Auto-run on PC boot disabled.');
  });

  state.el.settingMinimizeToTray.addEventListener('change', async (e) => {
    state.config = await window.remoAPI.saveConfig({ minimizeToTray: e.target.checked });
    toast('Tray behavior updated.');
  });

  state.el.settingUnattendedEnabled.addEventListener('change', async (e) => {
    if (e.target.checked && !state.config.hasPassword) {
      e.target.checked = false;
      toast('Set a password first to enable unattended access.', 'error');
      return;
    }
    state.config = await window.remoAPI.saveConfig({ unattendedEnabled: e.target.checked });
    hydrateUI();
    toast(e.target.checked ? 'Unattended password access enabled.' : 'Manual approval mode enabled.');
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
    toast('Unattended password saved & enabled!');
  });

  state.el.clearPasswordBtn.addEventListener('click', async () => {
    await window.remoAPI.clearPassword();
    state.config = await window.remoAPI.getConfig();
    hydrateUI();
    toast('Password removed. Manual approval is now required.');
  });

  state.el.saveDefaultPermsBtn.addEventListener('click', async () => {
    const perms = readPermissionGrid(state.el.defaultPermsGrid, 'defaultPerm');
    state.config = await window.remoAPI.saveConfig({ defaultPermissions: perms });
    toast('Default permissions saved.');
  });

  state.el.saveUnattendedPermsBtn.addEventListener('click', async () => {
    const perms = readPermissionGrid(state.el.unattendedPermsGrid, 'unattendedPerm');
    state.config = await window.remoAPI.saveConfig({ unattendedPermissions: perms });
    toast('Unattended permissions saved.');
  });

  // Approve once while sitting at this PC, so the first remote connection needs nobody here
  state.el.waylandSetupBtn.addEventListener('click', async () => {
    const res = await window.remoAPI.startWaylandPortal();
    if (!res?.ok) toast(res?.error || 'Could not open the screen permission dialog.', 'error');
  });

  state.el.refreshDiagBtn.addEventListener('click', () => renderDiagnostics());

  window.remoAPI.onWindowShowTab((tab) => switchTab(tab));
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
}

window.addEventListener('DOMContentLoaded', init);
