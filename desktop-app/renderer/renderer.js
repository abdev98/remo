const PERMISSION_DEFS = [
  { key: 'view', label: 'View Screen', desc: 'See live desktop stream' },
  { key: 'control', label: 'Mouse & Keyboard', desc: 'Move cursor, click & type' },
  { key: 'clipboard', label: 'Clipboard Sync', desc: 'Copy & paste text across PCs' },
  { key: 'fileTransfer', label: 'File Transfer', desc: 'Send & receive files (up to 25 MB)' },
  { key: 'audio', label: 'System Audio', desc: 'Stream sound from host PC' },
  { key: 'system', label: 'System Actions', desc: 'Lock, restart or shut down PC' }
];

const state = {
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

async function handleRelayMessage(msg) {
  switch (msg.type) {
    case 'registered':
      setRelayStatus('online', 'Ready (Online)');
      break;

    case 'connect-request':
      await handleIncomingRequest(msg);
      break;

    case 'connect-accept':
      await handleViewerAccepted(msg);
      break;

    case 'connect-reject':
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
      if (state.viewerSession && state.viewerSession.sessionId === msg.sessionId) {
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
  await populateScreenSelect(state.el.reqScreenSelect);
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
    activeSourceId: session.activeSourceId || '',
    allowReselect: session.mode === 'wayland-portal'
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
    fallbackCanvas: null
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
  const session = state.hostSession;
  if (!msg) return;

  if (msg.type === 'ready') {
    if (!session || session.mode !== 'wayland-portal') return;
    session.screens = (msg.streams || []).map((s, idx) => ({
      id: s.id,
      display_id: String(s.node_id),
      index: s.index || idx + 1,
      isPrimary: Boolean(s.isPrimary),
      label: s.label || `Screen ${idx + 1}`
    }));
    const idx = Number(msg.activeStreamIndex || 0);
    session.activeSourceId = session.screens[idx]?.id || session.screens[0]?.id || '';
    await populateScreenSelect(state.el.hostScreenSelect, session.activeSourceId, session.screens, true);
    sendScreensListToPeer(session);
    state.el.incomingPeerMode.textContent = session.unattended
      ? 'Unattended • Wayland Portal'
      : 'Connected • Wayland Portal';
    if (msg.restoreToken && !msg.resumed) {
      toast('Wayland permission saved — future connections will auto-connect!');
    }
    return;
  }

  if (msg.type === 'frame') {
    if (!session || session.mode !== 'wayland-portal' || !session.permissions.view) return;
    const payload = { kind: 'frame', dataUrl: msg.dataUrl };
    if (session.dc && session.dc.readyState === 'open' && session.dc.bufferedAmount < 512000) {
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
    return;
  }

  if (msg.type === 'stream-changed') {
    if (!session || session.mode !== 'wayland-portal') return;
    const idx = Number(msg.activeStreamIndex || 0);
    if (session.screens[idx]) {
      session.activeSourceId = session.screens[idx].id;
      await populateScreenSelect(state.el.hostScreenSelect, session.activeSourceId, session.screens, true);
      sendScreensListToPeer(session);
    }
    return;
  }

  if (msg.type === 'error') {
    toast(`Wayland Portal error: ${msg.message || 'Unknown error'}`, 'error');
  }
}

async function startHostMediaAndRTC(session, preferredSourceId = null) {
  if (isWaylandPortalMode()) {
    session.mode = 'wayland-portal';
    const pc = new RTCPeerConnection({ iceServers: state.config.iceServers });
    session.pc = pc;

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
        state.el.incomingPeerMode.textContent = session.unattended
          ? 'Unattended • Direct P2P (Wayland Portal)'
          : 'Connected • Direct P2P (Wayland Portal)';
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        state.el.incomingPeerMode.textContent = 'Connected • Relay (Wayland Portal)';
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

    const started = await window.remoAPI.startWaylandPortal();
    if (!started || !started.ok) {
      toast(`Wayland Portal failed to start: ${started?.error || 'unknown'}`, 'error');
    }
    return;
  }

  try {
    const captured = await captureHostStream(Boolean(session.permissions.audio), preferredSourceId);
    session.stream = captured.stream;
    session.screens = serializeScreensList(captured.sources);
    session.activeSourceId = captured.activeSource.id;
    await window.remoAPI.setActiveDisplay(captured.activeSource.display_id);
    await populateScreenSelect(state.el.hostScreenSelect, session.activeSourceId, captured.sources);
  } catch (err) {
    toast(`Screen capture error: ${err.message}`, 'error');
    return;
  }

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
  sendWS({
    type: 'relay-data',
    targetId: session.peerId,
    sessionId: session.sessionId,
    payload: {
      kind: 'screens-list',
      screens: session.screens,
      activeSourceId: session.activeSourceId
    }
  });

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
        const res = await window.remoAPI.saveReceivedFile(payload.name, payload.base64Data);
        if (res.ok) {
          toast(`File saved: ${payload.name}`);
        }
      }
      break;

    case 'system-action':
      if (session.permissions.system) {
        await window.remoAPI.performSystemAction(payload.action);
      }
      break;

    case 'get-screens':
      if (session.permissions.view) {
        if (session.mode === 'wayland-portal') {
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

async function switchHostScreen(session, sourceId, requestedByViewer = false) {
  if (!session || !session.permissions.view) return;
  if (session.mode === 'wayland-portal') {
    if (sourceId === '__reselect__') {
      toast('Reopening screen picker on host…');
      await window.remoAPI.stopWaylandPortal();
      await window.remoAPI.resetWaylandToken();
      await window.remoAPI.startWaylandPortal();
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

function closeHostSession(notifyPeer = true) {
  const session = state.hostSession;
  if (!session) return;
  if (notifyPeer) {
    sendWS({
      type: 'session-end',
      targetId: session.peerId,
      sessionId: session.sessionId,
      reason: 'Host ended the session.'
    });
  }
  stopHostFallbackStream(session);
  if (session.mode === 'wayland-portal') {
    window.remoAPI.pauseWaylandPortal();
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
  if (data.kind === 'offer' && state.viewerSession && state.viewerSession.sessionId === sessionId) {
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
        state.el.viewerStatusOverlay.classList.add('hidden');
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
  if (data.kind === 'answer' && state.hostSession && state.hostSession.sessionId === sessionId && state.hostSession.pc) {
    await state.hostSession.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    return;
  }

  // ICE candidate for either side
  if (data.kind === 'ice' && data.candidate) {
    const targetPc =
      state.hostSession && state.hostSession.sessionId === sessionId
        ? state.hostSession.pc
        : state.viewerSession && state.viewerSession.sessionId === sessionId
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
  const { payload, sessionId } = msg;
  if (!payload) return;

  if (state.hostSession && state.hostSession.sessionId === sessionId) {
    await handleHostControlPayload(payload);
    return;
  }

  if (state.viewerSession && state.viewerSession.sessionId === sessionId) {
    await handleViewerDataPayload(payload);
  }
}

async function handleViewerDataPayload(payload) {
  if (!payload) return;
  if (payload.kind === 'frame') {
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
      if (payload.allowReselect) {
        const opt = document.createElement('option');
        opt.value = '__reselect__';
        opt.textContent = 'Change / Pick Screen…';
        sel.appendChild(opt);
      }
      if (payload.activeSourceId && screens.some((s) => s.id === payload.activeSourceId)) {
        sel.value = payload.activeSourceId;
      } else {
        sel.value = screens[0].id;
      }
      sel.disabled = !payload.allowReselect && screens.length <= 1;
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

  let lastMoveTs = 0;

  const sendInput = (event) => {
    const s = state.viewerSession;
    if (!s || !s.permissions.control || !s.controlEnabled) return;
    sendDataToPeer(s, { kind: 'input', event });
  };

  [state.el.remoteVideo, state.el.remoteFallbackImg].forEach((surface) => {
    surface.addEventListener('mousemove', (e) => {
      const now = Date.now();
      if (now - lastMoveTs < 12) return;
      lastMoveTs = now;
      const { nx, ny } = getNormalizedCoords(e, surface);
      sendInput({ kind: 'mousemove', nx, ny });
    });

    surface.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const { nx, ny } = getNormalizedCoords(e, surface);
      sendInput({ kind: 'mousedown', button: e.button, nx, ny });
    });

    surface.addEventListener('mouseup', (e) => {
      e.preventDefault();
      const { nx, ny } = getNormalizedCoords(e, surface);
      sendInput({ kind: 'mouseup', button: e.button, nx, ny });
    });

    surface.addEventListener('contextmenu', (e) => e.preventDefault());

    surface.addEventListener('wheel', (e) => {
      e.preventDefault();
      sendInput({ kind: 'wheel', deltaY: e.deltaY });
    }, { passive: false });
  });

  window.addEventListener('keydown', (e) => {
    if (!state.viewerSession || !state.viewerSession.permissions.control || !state.viewerSession.controlEnabled) return;
    if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
    sendInput({ kind: 'keydown', key: e.key });
  });

  window.addEventListener('keyup', (e) => {
    if (!state.viewerSession || !state.viewerSession.permissions.control || !state.viewerSession.controlEnabled) return;
    if (document.activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
    sendInput({ kind: 'keyup', key: e.key });
  });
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
    card.innerHTML = `
      <div class="recent-id">${formatId(item.id)}</div>
      <div class="recent-meta">${item.name || 'Remote PC'}</div>
    `;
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
  const items = [
    ['OS / Platform', `${diag.platform} (${diag.arch})`],
    ['Display Server', diag.sessionType],
    ['Input Backend', diag.inputBackend],
    ['Input Ready', diag.inputReady ? 'Yes' : 'Needs setup'],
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
    'viewerOverlay', 'viewerPeerName', 'viewerTransportBadge', 'viewerPermsSummary',
    'viewerScreenSelect', 'viewerFitBtn', 'viewerControlToggleBtn', 'viewerClipboardBtn', 'viewerSendFileBtn',
    'viewerSystemActionSelect', 'viewerFullscreenBtn', 'viewerDisconnectBtn', 'remoteVideo',
    'remoteFallbackImg', 'viewerStatusOverlay', 'viewerStatusOverlayText', 'requestModal',
    'reqPeerTitle', 'reqPeerMeta', 'reqScreenSelect', 'modalPermsGrid', 'rejectRequestBtn', 'acceptRequestBtn',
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
    sendWS({
      type: 'connect-request',
      targetId,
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
    const selectedScreenId = state.el.reqScreenSelect?.value || null;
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
    if (key === 'view' && !e.target.checked) {
      stopHostFallbackStream(state.hostSession);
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
    sendWS({
      type: 'relay-data',
      targetId: state.viewerSession.peerId,
      sessionId: state.viewerSession.sessionId,
      payload: { kind: 'file', name: file.name, base64Data: file.base64Data }
    });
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
