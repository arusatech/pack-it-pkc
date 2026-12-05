import { STUDY_GAME_MODULE_VERSION } from "../games/assemble-game.js";
import type { StudyGameModule } from "../study-types.js";

export const RIDE_MODULE_VERSION = 2 as const;

export type RideRole = "rider" | "driver";

export type RideConfig = {
  /** Default role in the UI. Host may override via __PKC_GAME__.config. */
  role?: RideRole;
  /** Logged-in user id (required for request/accept). Host should inject. */
  userId?: string;
  displayName?: string;
  /** Nearby search radius hint (meters). Default 5000. */
  radiusM?: number;
  /** Soft request TTL (ms). Default 120000. */
  requestTtlMs?: number;
  /** Pre-seeded room when host opens a locked ride. */
  roomId?: string;
  requestId?: string;
};

const RIDE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #0f1412;
  --panel: #18211c;
  --text: #e7efea;
  --muted: #8fa396;
  --border: #2a3a32;
  --accent: #3dba7e;
  --accent-dim: #2a7a54;
  --warn: #e0a857;
  --danger: #e07070;
  --chip: #24332b;
  font-family: "IBM Plex Sans", ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  height: 100%;
}
body {
  display: flex;
  flex-direction: column;
  min-height: 100%;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
  flex-shrink: 0;
}
.title { font-weight: 650; font-size: 0.95rem; }
.status {
  flex: 1;
  min-width: 0;
  color: var(--muted);
  font-size: 0.78rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.btn, select, input {
  font: inherit;
  font-size: 0.8rem;
  color: var(--text);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
}
.btn {
  cursor: pointer;
  padding: 7px 10px;
  background: var(--chip);
}
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn.primary { background: var(--accent-dim); border-color: var(--accent); }
.btn.danger { border-color: var(--danger); color: #ffd0d0; }
.btn.ghost { background: transparent; }
.main {
  flex: 1;
  overflow: auto;
  padding: 12px;
  display: grid;
  gap: 12px;
}
.panel {
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel);
  padding: 12px;
  display: grid;
  gap: 10px;
}
.panel h2 {
  margin: 0;
  font-size: 0.82rem;
  font-weight: 650;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  color: var(--muted);
}
.row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.row label { font-size: 0.78rem; color: var(--muted); }
.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
@media (max-width: 520px) {
  .grid-2 { grid-template-columns: 1fr; }
}
.field {
  display: grid;
  gap: 4px;
}
.field span {
  font-size: 0.72rem;
  color: var(--muted);
}
.field input {
  padding: 8px 10px;
  width: 100%;
}
.list {
  display: grid;
  gap: 6px;
  max-height: 180px;
  overflow: auto;
}
.item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--bg);
  border: 1px solid var(--border);
  font-size: 0.8rem;
}
.item .meta { flex: 1; min-width: 0; }
.item .sub { color: var(--muted); font-size: 0.72rem; }
.pill {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--chip);
  font-size: 0.7rem;
  color: var(--accent);
}
.pill.warn { color: var(--warn); }
.pill.danger { color: var(--danger); }
.empty {
  color: var(--muted);
  font-size: 0.78rem;
  padding: 6px 0;
}
.coords {
  font-variant-numeric: tabular-nums;
  font-size: 0.78rem;
}
.hidden { display: none !important; }
`.trim();

const RIDE_HTML = `
<header class="toolbar">
  <span class="title" id="title">Ride</span>
  <span class="status" id="status">Connecting…</span>
  <button type="button" class="btn ghost" id="close" title="Close">Close</button>
</header>
<main class="main">
  <section class="panel" id="setup-panel">
    <h2>You</h2>
    <div class="row">
      <label for="role">Role</label>
      <select id="role" aria-label="Role">
        <option value="rider">Rider</option>
        <option value="driver">Driver</option>
      </select>
      <span class="pill" id="user-pill">user?</span>
      <button type="button" class="btn" id="use-location">Use my location</button>
      <button type="button" class="btn" id="refresh-presence">Refresh nearby</button>
    </div>
    <div class="coords" id="my-location">Location: waiting for host…</div>
  </section>

  <section class="panel" id="nearby-panel">
    <h2 id="nearby-title">Available riders</h2>
    <div class="list" id="nearby-list"><div class="empty">No nearby riders yet. Host must stream presence.</div></div>
  </section>

  <section class="panel" id="rider-panel">
    <h2>Request a ride</h2>
    <div class="grid-2">
      <div class="field">
        <span>Origin lat</span>
        <input id="origin-lat" type="number" step="any" placeholder="37.77" />
      </div>
      <div class="field">
        <span>Origin lng</span>
        <input id="origin-lng" type="number" step="any" placeholder="-122.42" />
      </div>
      <div class="field">
        <span>Destination lat</span>
        <input id="dest-lat" type="number" step="any" placeholder="37.78" />
      </div>
      <div class="field">
        <span>Destination lng</span>
        <input id="dest-lng" type="number" step="any" placeholder="-122.40" />
      </div>
      <div class="field">
        <span>Origin label (optional)</span>
        <input id="origin-label" type="text" placeholder="Pickup" />
      </div>
      <div class="field">
        <span>Destination label (optional)</span>
        <input id="dest-label" type="text" placeholder="Drop-off" />
      </div>
    </div>
    <div class="row">
      <button type="button" class="btn primary" id="request-ride">Broadcast ride request</button>
      <button type="button" class="btn danger" id="cancel-request" disabled>Cancel request</button>
    </div>
  </section>

  <section class="panel" id="driver-panel">
    <h2>Incoming ride requests</h2>
    <div class="list" id="offer-list"><div class="empty">Waiting for nearby ride requests…</div></div>
  </section>

  <section class="panel hidden" id="active-panel">
    <h2>Active ride</h2>
    <div id="active-summary" class="coords"></div>
    <div class="row">
      <span class="pill" id="phase-pill">to-pickup</span>
      <span class="pill warn" id="eta-pill">ETA —</span>
    </div>
    <div class="coords" id="peer-location">Waiting for live location…</div>
    <div class="row">
      <button type="button" class="btn primary" id="mark-pickup">Mark arrived / picked up</button>
      <button type="button" class="btn primary" id="mark-complete" disabled>Complete ride</button>
      <button type="button" class="btn danger" id="cancel-ride">Cancel ride</button>
    </div>
  </section>
</main>
`.trim();

const RIDE_JS = `
(function () {
  var boot = window.__PKC_GAME__ || {};
  var CFG = boot.config || {};
  var titleEl = document.getElementById("title");
  var statusEl = document.getElementById("status");
  var roleSelect = document.getElementById("role");
  var userPill = document.getElementById("user-pill");
  var myLocationEl = document.getElementById("my-location");
  var nearbyList = document.getElementById("nearby-list");
  var offerList = document.getElementById("offer-list");
  var riderPanel = document.getElementById("rider-panel");
  var driverPanel = document.getElementById("driver-panel");
  var activePanel = document.getElementById("active-panel");
  var activeSummary = document.getElementById("active-summary");
  var phasePill = document.getElementById("phase-pill");
  var etaPill = document.getElementById("eta-pill");
  var peerLocationEl = document.getElementById("peer-location");
  var nearbyTitle = document.getElementById("nearby-title");
  var requestBtn = document.getElementById("request-ride");
  var cancelRequestBtn = document.getElementById("cancel-request");
  var markPickupBtn = document.getElementById("mark-pickup");
  var markCompleteBtn = document.getElementById("mark-complete");
  var cancelRideBtn = document.getElementById("cancel-ride");

  var userId = typeof CFG.userId === "string" && CFG.userId ? CFG.userId : "local-user";
  var displayName = typeof CFG.displayName === "string" ? CFG.displayName : userId;
  var role = CFG.role === "driver" ? "driver" : "rider";
  var radiusM = Number(CFG.radiusM) > 0 ? Number(CFG.radiusM) : 5000;
  var requestTtlMs = Number(CFG.requestTtlMs) > 0 ? Number(CFG.requestTtlMs) : 120000;
  var DEFAULT_SPEED_MPS = 30000 / 3600;

  var myLoc = null;
  var mySpeed = null;
  var nearby = [];
  var offers = {};
  var pendingRequest = null;
  var active = null;
  var shareTimer = null;

  titleEl.textContent = (boot.title || CFG.title || "Ride");
  roleSelect.value = role;
  userPill.textContent = displayName;

  function haversineM(a, b) {
    var R = 6371000;
    var toRad = function (d) { return (d * Math.PI) / 180; };
    var dLat = toRad(b.lat - a.lat);
    var dLng = toRad(b.lng - a.lng);
    var lat1 = toRad(a.lat);
    var lat2 = toRad(b.lat);
    var h =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function estimateEta(from, to, speedMps) {
    var distanceM = haversineM(from, to);
    var speed =
      typeof speedMps === "number" && speedMps >= 1 ? speedMps : DEFAULT_SPEED_MPS;
    var etaSec = distanceM <= 0 ? 0 : Math.max(0, Math.ceil(distanceM / speed));
    return { distanceM: distanceM, etaSec: etaSec };
  }

  function formatEta(etaSec) {
    if (!Number.isFinite(etaSec) || etaSec < 0) return "—";
    if (etaSec < 45) return "Arriving";
    if (etaSec < 90) return "1 min";
    var mins = Math.round(etaSec / 60);
    if (mins < 60) return mins + " min";
    var h = Math.floor(mins / 60);
    var m = mins % 60;
    return m ? h + " h " + m + " min" : h + " h";
  }

  function phaseTarget() {
    if (!active) return null;
    return active.phase === "to-pickup" ? active.origin : active.destination;
  }

  function post(type, payload) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ source: "pkc-game", type: type, ...(payload || {}) }, "*");
      }
    } catch (_) {}
  }

  function setStatus(text) {
    statusEl.textContent = text;
  }

  function fmtPoint(p) {
    if (!p) return "—";
    var label = p.label ? " · " + p.label : "";
    return p.lat.toFixed(5) + ", " + p.lng.toFixed(5) + label;
  }

  function readPoint(latId, lngId, labelId) {
    var lat = Number(document.getElementById(latId).value);
    var lng = Number(document.getElementById(lngId).value);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    var labelEl = document.getElementById(labelId);
    var label = labelEl && labelEl.value ? String(labelEl.value).trim() : "";
    return label ? { lat: lat, lng: lng, label: label } : { lat: lat, lng: lng };
  }

  function setPointInputs(prefix, point) {
    if (!point) return;
    document.getElementById(prefix + "-lat").value = String(point.lat);
    document.getElementById(prefix + "-lng").value = String(point.lng);
    if (point.label) {
      var labelEl = document.getElementById(prefix === "origin" ? "origin-label" : "dest-label");
      if (labelEl) labelEl.value = point.label;
    }
  }

  function syncRoleUi() {
    role = roleSelect.value === "driver" ? "driver" : "rider";
    riderPanel.classList.toggle("hidden", role !== "rider" || !!active);
    driverPanel.classList.toggle("hidden", role !== "driver" || !!active);
    if (nearbyTitle) {
      nearbyTitle.textContent =
        role === "rider" ? "Available riders" : "Nearby passengers / peers";
    }
  }

  function renderNearby() {
    nearbyList.innerHTML = "";
    var list =
      role === "rider"
        ? nearby.filter(function (u) {
            return !u.role || u.role === "driver" || u.role === "any";
          })
        : nearby;
    if (!list.length) {
      nearbyList.innerHTML =
        role === "rider"
          ? '<div class="empty">No nearby riders online yet. Host must stream presence.</div>'
          : '<div class="empty">No nearby peers yet. Host must stream presence.</div>';
      return;
    }
    list.forEach(function (u) {
      var el = document.createElement("div");
      el.className = "item";
      var dist =
        typeof u.distanceM === "number" ? Math.round(u.distanceM) + " m" : "distance ?";
      var etaHint = "";
      if (myLoc && typeof u.lat === "number" && typeof u.lng === "number") {
        etaHint = " · ~" + formatEta(estimateEta(myLoc, { lat: u.lat, lng: u.lng }).etaSec);
      } else if (typeof u.distanceM === "number") {
        etaHint = " · ~" + formatEta(Math.ceil(u.distanceM / DEFAULT_SPEED_MPS));
      }
      el.innerHTML =
        '<div class="meta"><div>' +
        escapeHtml(u.displayName || u.id) +
        '</div><div class="sub">' +
        escapeHtml(u.id) +
        " · " +
        dist +
        etaHint +
        (u.role ? " · " + u.role : "") +
        "</div></div>";
      nearbyList.appendChild(el);
    });
  }

  function renderOffers() {
    offerList.innerHTML = "";
    var keys = Object.keys(offers);
    if (!keys.length) {
      offerList.innerHTML = '<div class="empty">Waiting for nearby ride requests…</div>';
      return;
    }
    keys.forEach(function (id) {
      var req = offers[id];
      var el = document.createElement("div");
      el.className = "item";
      var meta = document.createElement("div");
      meta.className = "meta";
      meta.innerHTML =
        "<div>" +
        escapeHtml(req.riderName || req.riderId) +
        '</div><div class="sub">Pickup ' +
        escapeHtml(fmtPoint(req.origin)) +
        " → " +
        escapeHtml(fmtPoint(req.destination)) +
        "</div>";
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn primary";
      btn.textContent = "Accept";
      btn.addEventListener("click", function () {
        acceptOffer(req);
      });
      el.appendChild(meta);
      el.appendChild(btn);
      offerList.appendChild(el);
    });
  }

  function updateEtaDisplay() {
    if (!active || !etaPill) return;
    var etaSec = null;
    var distanceM = null;
    if (active.peerLoc && (active.peerLoc.etaSec != null || active.peerLoc.distanceM != null)) {
      etaSec = active.peerLoc.etaSec;
      distanceM = active.peerLoc.distanceM;
    } else if (active.peerLoc) {
      var target = phaseTarget();
      if (target) {
        var est = estimateEta(active.peerLoc, target, active.peerLoc.speed);
        etaSec = est.etaSec;
        distanceM = est.distanceM;
      }
    }
    if (etaSec == null) {
      etaPill.textContent = "ETA —";
      return;
    }
    var label =
      active.phase === "to-pickup"
        ? role === "rider"
          ? "Rider ETA " + formatEta(etaSec)
          : "Pickup ETA " + formatEta(etaSec)
        : "Dest ETA " + formatEta(etaSec);
    if (typeof distanceM === "number") {
      label +=
        " · " +
        (distanceM >= 1000
          ? (distanceM / 1000).toFixed(1) + " km"
          : Math.round(distanceM) + " m");
    }
    etaPill.textContent = label;
    setStatus(
      active.phase === "to-pickup"
        ? role === "rider"
          ? "Rider on the way · " + formatEta(etaSec)
          : "Heading to pickup · " + formatEta(etaSec)
        : "En route to destination · " + formatEta(etaSec)
    );
  }

  function renderActive() {
    if (!active) {
      activePanel.classList.add("hidden");
      syncRoleUi();
      return;
    }
    activePanel.classList.remove("hidden");
    riderPanel.classList.add("hidden");
    driverPanel.classList.add("hidden");
    phasePill.textContent =
      active.phase === "to-pickup" ? "To pickup" : "To destination";
    phasePill.className = "pill" + (active.phase === "to-dest" ? " warn" : "");
    activeSummary.textContent =
      "Room " +
      active.roomId +
      " · passenger " +
      active.riderId +
      " · rider " +
      active.driverId +
      "\\nPickup: " +
      fmtPoint(active.origin) +
      "\\nDestination: " +
      fmtPoint(active.destination);
    markPickupBtn.disabled = active.phase !== "to-pickup";
    markCompleteBtn.disabled = active.phase !== "to-dest";
    if (active.peerLoc) {
      peerLocationEl.textContent =
        "Live: " +
        active.peerLoc.lat.toFixed(5) +
        ", " +
        active.peerLoc.lng.toFixed(5);
    } else {
      peerLocationEl.textContent = "Waiting for live location…";
    }
    updateEtaDisplay();
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function makeRequestId() {
    return "ride_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
  }

  function startLocationShare() {
    stopLocationShare();
    shareTimer = setInterval(function () {
      if (!active || !myLoc) return;
      var target = phaseTarget();
      var est = target ? estimateEta(myLoc, target, mySpeed) : null;
      var payload = {
        v: 1,
        kind: "location",
        phase: active.phase,
        lat: myLoc.lat,
        lng: myLoc.lng,
        t: Date.now(),
        fromUserId: userId,
      };
      if (typeof mySpeed === "number") payload.speed = mySpeed;
      if (est) {
        payload.distanceM = est.distanceM;
        payload.etaSec = est.etaSec;
      }
      post("session-send", { roomId: active.roomId, payload: payload });
    }, 2000);
  }

  function stopLocationShare() {
    if (shareTimer) {
      clearInterval(shareTimer);
      shareTimer = null;
    }
  }

  function enterLocked(lock) {
    active = {
      requestId: lock.requestId,
      roomId: lock.roomId,
      riderId: lock.riderId,
      driverId: lock.driverId,
      origin: lock.origin,
      destination: lock.destination,
      phase: "to-pickup",
      peerLoc: null,
    };
    pendingRequest = null;
    cancelRequestBtn.disabled = true;
    offers = {};
    renderOffers();
    renderActive();
    startLocationShare();
    setStatus(
      role === "rider"
        ? "Ride accepted · tracking rider to pickup"
        : "Ride locked · navigate to pickup"
    );
  }

  function clearActive(message) {
    stopLocationShare();
    active = null;
    renderActive();
    setStatus(message || "Idle");
  }

  function broadcastRequest() {
    if (role !== "rider") {
      setStatus("Switch to Rider to request a ride");
      return;
    }
    var origin = readPoint("origin-lat", "origin-lng", "origin-label");
    var destination = readPoint("dest-lat", "dest-lng", "dest-label");
    if (!origin || !destination) {
      setStatus("Enter valid origin and destination coordinates");
      return;
    }
    var createdAt = Date.now();
    var payload = {
      v: 1,
      kind: "ride-request",
      requestId: makeRequestId(),
      riderId: userId,
      riderName: displayName,
      origin: origin,
      destination: destination,
      createdAt: createdAt,
      expiresAt: createdAt + requestTtlMs,
    };
    pendingRequest = payload;
    cancelRequestBtn.disabled = false;
    post("ride-broadcast", {
      payload: payload,
      radiusM: radiusM,
    });
    // Also push via session-send so hosts that only relay sessions still see it.
    post("session-send", { payload: payload });
    setStatus("Ride request broadcast · waiting for first accept");
  }

  function cancelPending() {
    if (!pendingRequest && !active) return;
    var requestId = (active && active.requestId) || (pendingRequest && pendingRequest.requestId);
    var roomId = active && active.roomId;
    var payload = {
      v: 1,
      kind: "cancel",
      requestId: requestId,
      roomId: roomId,
      reason: "user-cancel",
      t: Date.now(),
    };
    post("ride-cancel", { requestId: requestId, roomId: roomId, payload: payload });
    if (roomId) post("session-send", { roomId: roomId, payload: payload });
    pendingRequest = null;
    cancelRequestBtn.disabled = true;
    clearActive("Ride cancelled");
  }

  function acceptOffer(req) {
    if (role !== "driver") {
      setStatus("Switch to Driver to accept");
      return;
    }
    if (req.riderId === userId) {
      setStatus("Cannot accept your own request");
      return;
    }
    post("ride-accept", {
      requestId: req.requestId,
      riderId: req.riderId,
      payload: {
        v: 1,
        kind: "ride-accept",
        requestId: req.requestId,
        driverId: userId,
        driverName: displayName,
      },
      request: req,
    });
    setStatus("Accept sent · waiting for host lock");
  }

  function onHostMessage(event) {
    var data = event && event.data;
    if (!data || data.source !== "pkc-game" || typeof data.type !== "string") return;

    if (data.type === "close") {
      post("close");
      return;
    }

    if (data.type === "location") {
      if (typeof data.lat === "number" && typeof data.lng === "number") {
        myLoc = { lat: data.lat, lng: data.lng };
        if (typeof data.speed === "number") mySpeed = data.speed;
        myLocationEl.textContent =
          "Location: " + data.lat.toFixed(5) + ", " + data.lng.toFixed(5);
        if (!document.getElementById("origin-lat").value) {
          setPointInputs("origin", myLoc);
        }
        if (active && role === "driver") updateEtaDisplay();
        renderNearby();
      }
      return;
    }

    if (data.type === "presence") {
      nearby = Array.isArray(data.users) ? data.users : [];
      renderNearby();
      setStatus("Nearby: " + nearby.length + " user(s)");
      return;
    }

    if (data.type === "ride-offer") {
      var offer = data.payload || data.request;
      if (offer && offer.kind === "ride-request" && offer.requestId) {
        if (offer.expiresAt && Date.now() > offer.expiresAt) return;
        offers[offer.requestId] = offer;
        renderOffers();
        if (role === "driver") setStatus("New ride offer from " + (offer.riderName || offer.riderId));
      }
      return;
    }

    if (data.type === "ride-locked") {
      var lock = data.payload || data;
      if (!lock || !lock.roomId || !lock.requestId) return;
      delete offers[lock.requestId];
      renderOffers();
      enterLocked(lock);
      return;
    }

    if (data.type === "ride-rejected") {
      var reason = data.reason || "taken";
      if (pendingRequest && data.requestId === pendingRequest.requestId) {
        setStatus("Request still open · peer accept rejected (" + reason + ")");
      } else {
        setStatus("Accept rejected: " + reason);
      }
      return;
    }

    if (data.type === "session-message") {
      handleSessionPayload(data.payload, data.fromUserId);
      return;
    }

    if (data.type === "invite-accepted" && data.roomId && !active) {
      var origin = data.origin || (pendingRequest && pendingRequest.origin);
      var destination =
        data.destination || (pendingRequest && pendingRequest.destination);
      if (!origin || !destination) {
        setStatus("Room ready: " + data.roomId + " · waiting for ride-locked");
        return;
      }
      enterLocked({
        requestId:
          data.requestId ||
          (pendingRequest && pendingRequest.requestId) ||
          data.roomId,
        roomId: data.roomId,
        riderId:
          data.riderId || (pendingRequest && pendingRequest.riderId) || userId,
        driverId: data.driverId || data.peerUserId || "",
        origin: origin,
        destination: destination,
      });
    }
  }

  function handleSessionPayload(payload, fromUserId) {
    if (!payload || payload.v !== 1) return;

    if (payload.kind === "ride-request") {
      if (payload.riderId === userId) return;
      if (payload.expiresAt && Date.now() > payload.expiresAt) return;
      offers[payload.requestId] = payload;
      renderOffers();
      return;
    }

    if (payload.kind === "ride-locked") {
      enterLocked(payload);
      return;
    }

    if (payload.kind === "location") {
      if (!active) return;
      if (fromUserId && fromUserId === userId) return;
      if (payload.fromUserId && payload.fromUserId === userId) return;
      active.peerLoc = {
        lat: payload.lat,
        lng: payload.lng,
        speed: payload.speed,
        distanceM: payload.distanceM,
        etaSec: payload.etaSec,
      };
      renderActive();
      return;
    }

    if (payload.kind === "picked-up") {
      if (!active || (payload.roomId && payload.roomId !== active.roomId)) return;
      active.phase = "to-dest";
      renderActive();
      setStatus("Picked up · navigating to destination");
      return;
    }

    if (payload.kind === "completed") {
      if (!active || (payload.roomId && payload.roomId !== active.roomId)) return;
      clearActive("Ride completed");
      return;
    }

    if (payload.kind === "cancel") {
      if (pendingRequest && payload.requestId === pendingRequest.requestId) {
        pendingRequest = null;
        cancelRequestBtn.disabled = true;
      }
      if (payload.requestId) delete offers[payload.requestId];
      renderOffers();
      if (active && (!payload.roomId || payload.roomId === active.roomId)) {
        clearActive("Ride cancelled");
      }
    }
  }

  document.getElementById("close").addEventListener("click", function () {
    post("close");
  });
  roleSelect.addEventListener("change", function () {
    syncRoleUi();
    setStatus("Role: " + role);
  });
  document.getElementById("use-location").addEventListener("click", function () {
    post("location-get");
    if (myLoc) setPointInputs("origin", myLoc);
  });
  document.getElementById("refresh-presence").addEventListener("click", function () {
    post("presence-subscribe", { radiusM: radiusM });
  });
  requestBtn.addEventListener("click", broadcastRequest);
  cancelRequestBtn.addEventListener("click", cancelPending);
  cancelRideBtn.addEventListener("click", cancelPending);
  markPickupBtn.addEventListener("click", function () {
    if (!active || active.phase !== "to-pickup") return;
    active.phase = "to-dest";
    var payload = { v: 1, kind: "picked-up", roomId: active.roomId, t: Date.now() };
    post("session-send", { roomId: active.roomId, payload: payload });
    renderActive();
    setStatus("Picked up · destination active");
  });
  markCompleteBtn.addEventListener("click", function () {
    if (!active || active.phase !== "to-dest") return;
    var payload = { v: 1, kind: "completed", roomId: active.roomId, t: Date.now() };
    post("session-send", { roomId: active.roomId, payload: payload });
    clearActive("Ride completed");
  });

  window.addEventListener("message", onHostMessage);
  syncRoleUi();
  renderNearby();
  renderOffers();
  renderActive();

  // Host may open cartridge already locked.
  if (CFG.roomId && CFG.requestId && CFG.origin && CFG.destination) {
    enterLocked({
      requestId: CFG.requestId,
      roomId: CFG.roomId,
      riderId: CFG.riderId || userId,
      driverId: CFG.driverId || "",
      origin: CFG.origin,
      destination: CFG.destination,
    });
  }

  post("ready", { title: titleEl.textContent, kind: "ride" });
  post("presence-subscribe", { radiusM: radiusM });
  post("location-subscribe", { highAccuracy: true, intervalMs: 2000 });
  post("location-get");
  setStatus("Ready · " + role);
})();
`.trim();

/**
 * Build the first-party ride cartridge as stitchable module parts.
 */
export function buildRideModule(): StudyGameModule {
  return {
    version: STUDY_GAME_MODULE_VERSION,
    html: RIDE_HTML,
    css: RIDE_CSS,
    js: RIDE_JS,
  };
}
