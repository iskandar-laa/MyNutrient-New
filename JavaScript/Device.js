import { auth, db } from "./Firebase.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
// Updated import to include collection, query, orderBy, limit
// Added: where, getDocs, runTransaction, serverTimestamp — needed for the
// multi-device claim/list logic against the authorized_devices collection.
import {
    doc, getDoc, onSnapshot, setDoc, collection, query, orderBy, limit,
    where, getDocs, runTransaction, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

const MIN_VOLTAGE = 12.0; 

// If the ESP32 hasn't posted a heartbeat within this window, the device is
// treated as offline. Your ESP32 sketch uploads every 15 minutes
// (900,000ms), so this gives it one full cycle of slack plus a buffer for
// WiFi reconnect time (~10s) and a slow RS485 read — adjust to match if
// you change the upload interval in the sketch.
const HEARTBEAT_STALE_MS = 20 * 60 * 1000; // 20 minutes

let currentUser = null;         
let pendingPhotoDataUrl = null; 
let liveCheckInterval = null;       // periodic timer that re-evaluates staleness even with no new snapshot

// --- Multi-device support ---
// Every device this account owns gets its OWN card, rendered by
// renderDeviceGrid() — not a single card with a dropdown switcher anymore.
// Each card runs its own independent pair of listeners, tracked in these
// Maps (keyed by device code) so one device's updates never touch another
// card's DOM.
let userDevices = [];                          // [{ id: "Test123", isUsed: true, owner: "...", addedAt: ... }, ...]
const deviceStatusUnsubs = new Map();          // deviceCode -> unsubscribe fn (device_status listener)
const deviceAlertsUnsubs = new Map();          // deviceCode -> unsubscribe fn (sensor_data listener)
const deviceLastSeen = new Map();              // deviceCode -> JS Date | null, used by the staleness timer
const latestReadings = new Map();              // deviceCode -> latest sensor_data doc, feeds the combined alert bell

onAuthStateChanged(auth, async (user) => {
    if (!user) {
        window.location.href = "Login.html";
        return;
    }

    currentUser = user;

    // Runs independently of any Firestore listener — this is what actually
    // notices "the ESP32 stopped sending," since a device going silent
    // produces no new snapshot event to react to. Re-checks every card.
    if (!liveCheckInterval) {
        liveCheckInterval = setInterval(() => {
            document.querySelectorAll('.hardware-card[data-device-code]').forEach((card) => {
                refreshCardLiveState(card, card.dataset.deviceCode);
            });
        }, 5000);
    }

    onSnapshot(doc(db, "users", user.uid), (snap) => {
        if (!snap.exists()) return;

        const data = snap.data();

        const nameElement = document.getElementById("userName");
        if (nameElement) {
            nameElement.innerText = data.fullName || data.name || "User";
        }

        const avatarElement = document.getElementById("userAvatar");
        if (avatarElement && data.profilePic) {
            avatarElement.style.backgroundImage = `url('${data.profilePic}')`;
            avatarElement.style.backgroundSize = "cover";
            avatarElement.style.backgroundPosition = "center";
            avatarElement.style.backgroundColor = "transparent";
        }
    });

    // Every device owned by this account is loaded and rendered as its own
    // card — see renderDeviceGrid(). Re-run after a successful claim/unlink
    // in the settings modal.
    loadUserDevices(user.uid);
});

/**
 * Queries authorized_devices for every doc owned by this user, then
 * (re)draws one card per device. Called once on login, and again after a
 * successful claim/unlink in the settings modal.
 */
async function loadUserDevices(uid) {
    const q = query(
        collection(db, "authorized_devices"),
        where("owner", "==", uid)
    );
    const snap = await getDocs(q);
    userDevices = snap.docs.map((d) => ({ id: d.id, ...d.data() }));

    renderSettingsDeviceList();
    renderDeviceGrid();
}

/**
 * Builds one .hardware-card per owned device inside #deviceGrid, tears
 * down listeners for any device that's no longer owned (e.g. just
 * unlinked), then (re)subscribes each remaining card to its own live
 * device_status + latest sensor_data.
 */
function renderDeviceGrid() {
    const grid = document.getElementById('deviceGrid');
    if (!grid) return;

    const stillOwned = (code) => userDevices.some((dev) => dev.id === code);

    for (const code of [...deviceStatusUnsubs.keys()]) {
        if (stillOwned(code)) continue;
        deviceStatusUnsubs.get(code)?.();
        deviceStatusUnsubs.delete(code);
        deviceAlertsUnsubs.get(code)?.();
        deviceAlertsUnsubs.delete(code);
        deviceLastSeen.delete(code);
        latestReadings.delete(code);
    }

    if (!userDevices.length) {
        grid.innerHTML = `
            <div class="card hardware-card empty-state">
                <p>No devices linked yet — add one from Settings.</p>
            </div>
        `;
        refreshAlertsList();
        return;
    }

    grid.innerHTML = userDevices.map((dev, i) => `
        <div class="card hardware-card" data-device-code="${dev.id}">
            <div class="card-top">
                <div class="info-group">
                    <h4>Soil Node Sensor #${i + 1}</h4>
                    <p class="device-id">Device Code: <span class="display-device-code">${dev.id}</span></p>
                    <div class="offline-notice" hidden>Sensor not sending data.</div>
                </div>
                <div class="status-tag live-status-tag">Checking...</div>
            </div>

            <div class="metrics-list">
                <div class="metric-row">
                    <div class="metric-label">
                        <span>Battery Health</span>
                        <span class="metric-value">--</span>
                    </div>
                    <div class="bar-container">
                        <div class="bar-fill battery" style="width: 0%;"></div>
                    </div>
                </div>

                <div class="metric-row">
                    <div class="metric-label">
                        <span>WiFi Strength</span>
                        <span class="metric-value">--</span>
                    </div>
                    <div class="bar-container">
                        <div class="bar-fill signal" style="width: 0%;"></div>
                    </div>
                </div>
            </div>

            <div class="card-bottom">
                <div class="sync-info">
                    <small class="last-update-text">Last update: --</small>
                </div>
                <button class="action-btn ping-btn" type="button">Ping Hardware</button>
            </div>
        </div>
    `).join('');

    userDevices.forEach((dev) => {
        subscribeToDeviceStatus(dev.id);
        subscribeToSensorAlerts(dev.id, dev.addedAt || null);
    });
}

/**
 * Claims an authorized_devices doc for the given user: fails if the code
 * doesn't exist or is already claimed by someone else. Wrapped in a
 * transaction so two people can't grab the same code at the same instant.
 */
async function claimDevice(deviceCode, uid) {
    const trimmed = deviceCode.trim();
    if (!trimmed) throw new Error("Please enter a device code.");

    const deviceRef = doc(db, "authorized_devices", trimmed);

    await runTransaction(db, async (transaction) => {
        const snap = await transaction.get(deviceRef);

        if (!snap.exists()) {
            throw new Error("Invalid device code. Please check and try again.");
        }

        const data = snap.data();

        if (data.isUsed) {
            if (data.owner === uid) {
                throw new Error("This device is already linked to your account.");
            }
            throw new Error("This device code is already in use.");
        }

        transaction.update(deviceRef, {
            isUsed: true,
            owner: uid,
            addedAt: serverTimestamp(),
        });
    });
}

/**
 * Releases a device the given user currently owns, clearing it back to
 * isUsed:false, owner:"" so a different Gmail account can claim it next
 * (e.g. the physical device changed hands). Only the current owner can
 * do this — enforced both here and in firestore.rules.
 */
async function releaseDevice(deviceCode, uid) {
    const deviceRef = doc(db, "authorized_devices", deviceCode);

    await runTransaction(db, async (transaction) => {
        const snap = await transaction.get(deviceRef);

        if (!snap.exists()) {
            throw new Error("Device not found.");
        }

        const data = snap.data();

        if (data.owner !== uid) {
            throw new Error("You don't own this device.");
        }

        transaction.update(deviceRef, {
            isUsed: false,
            owner: "",
        });
    });
}

/**
 * Builds (once) a "My Devices" section inside the settings modal — a list
 * of claimed device codes plus an input + button to claim a new one.
 * Appended to the end of .modal-body (after the existing name/photo
 * fields), so it can't get squeezed into the Cancel/Save button row.
 */
function renderSettingsDeviceList() {
    let section = document.getElementById('settingsDeviceSection');
    const modalBody = document.querySelector('#settingsOverlay .modal-body');

    if (!section) {
        if (!modalBody) return; // settings modal not on this page
        section = document.createElement('div');
        section.id = 'settingsDeviceSection';
        section.style.marginTop = '16px';
        section.style.paddingTop = '16px';
        section.style.borderTop = '1px solid rgba(0,0,0,0.1)';

        section.innerHTML = `
            <label style="font-size:12px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;opacity:0.7;">My Devices</label>
            <ul id="settingsDeviceListItems" style="list-style:none;padding:0;margin:8px 0;font-size:13px;"></ul>
            <div style="display:flex;gap:8px;">
                <input id="settingsDeviceCodeInput" type="text" placeholder="Enter device code"
                    style="flex:1;padding:6px 8px;border-radius:6px;border:1px solid #ccc;" />
                <button id="settingsAddDeviceBtn" type="button">Add Device</button>
            </div>
            <p id="settingsDeviceStatus" style="font-size:12px;margin-top:6px;"></p>
        `;

        modalBody.appendChild(section);

        document.getElementById('settingsAddDeviceBtn').addEventListener('click', async () => {
            const input = document.getElementById('settingsDeviceCodeInput');
            const status = document.getElementById('settingsDeviceStatus');
            if (!currentUser || !input) return;

            status.style.color = '';
            status.textContent = 'Adding...';

            try {
                await claimDevice(input.value, currentUser.uid);
                status.style.color = '#1aae70';
                status.textContent = 'Device added.';
                input.value = '';
                await loadUserDevices(currentUser.uid);
            } catch (error) {
                status.style.color = '#ff5e5e';
                status.textContent = error.message;
            }
        });
    }

    const listEl = document.getElementById('settingsDeviceListItems');
    if (listEl) {
        listEl.innerHTML = userDevices.length
            ? userDevices.map((dev) => `
                <li style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;">
                    <span>${dev.id}</span>
                    <button type="button" class="unlink-device-btn" data-device-id="${dev.id}"
                        style="font-size:11px;padding:2px 8px;color:#ff5e5e;background:none;border:1px solid #ff5e5e;border-radius:6px;cursor:pointer;">
                        Unlink
                    </button>
                </li>
            `).join('')
            : '<li style="opacity:0.6;">No devices linked yet.</li>';

        listEl.querySelectorAll('.unlink-device-btn').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const deviceId = btn.dataset.deviceId;
                if (!currentUser) return;
                if (!confirm(`Unlink ${deviceId}? Anyone with this device code will be able to claim it after this.`)) return;

                const status = document.getElementById('settingsDeviceStatus');
                try {
                    await releaseDevice(deviceId, currentUser.uid);
                    if (status) {
                        status.style.color = '#1aae70';
                        status.textContent = `${deviceId} unlinked.`;
                    }
                    await loadUserDevices(currentUser.uid);
                } catch (error) {
                    if (status) {
                        status.style.color = '#ff5e5e';
                        status.textContent = error.message;
                    }
                }
            });
        });
    }
}

/**
 * Listens live to device_status/{deviceCode} — the doc your backend's
 * heartbeat endpoint upserts every time the ESP32 checks in. One of these
 * runs per device now, so each card updates independently. Guarded against
 * double-subscribing the same device (renderDeviceGrid can re-run without
 * that device actually changing).
 */
function subscribeToDeviceStatus(deviceCode) {
    if (deviceStatusUnsubs.has(deviceCode)) return;

    const unsub = onSnapshot(
        doc(db, "device_status", deviceCode),
        (snap) => {
            const card = document.querySelector(`.hardware-card[data-device-code="${deviceCode}"]`);
            if (!card) return;

            if (!snap.exists()) {
                deviceLastSeen.set(deviceCode, null);
                refreshCardLiveState(card, deviceCode);
                return;
            }

            const status = snap.data();
            deviceLastSeen.set(deviceCode, status.last_seen?.toDate ? status.last_seen.toDate() : null);

            if (status.wifi_rssi !== undefined && status.wifi_rssi !== null) {
                const rssi = status.wifi_rssi;
                const quality = rssi < 0 ? rssiToQuality(rssi) : rssi;
                updateMetricBar(card, 'signal', quality, rssi < 0 ? `${rssi} dBm` : null);
            }

            if (status.voltage !== undefined && status.voltage !== null) {
                updateVoltage(card, status.voltage);
            }

            refreshCardLiveState(card, deviceCode);
        },
        (error) => {
            console.error(`device_status listener error (${deviceCode}):`, error);
        }
    );

    deviceStatusUnsubs.set(deviceCode, unsub);
}

/**
 * Listens for the latest sensor_data reading for ONE device. Readings live
 * in authorized_devices/{deviceCode}/sensor_data (a subcollection), not a
 * flat top-level collection — matches the security rules, which check read
 * access via the parent device's owner. `since` (the device's
 * authorized_devices.addedAt) means a newly-claimed device shows no alerts
 * from before this user owned it. Feeds both this card's "last update"
 * text and the shared topbar alert bell (via latestReadings + refreshAlertsList).
 */
function subscribeToSensorAlerts(deviceCode, since) {
    if (deviceAlertsUnsubs.has(deviceCode)) return;

    const constraints = [
        collection(db, "authorized_devices", deviceCode, "sensor_data"),
    ];
    if (since) {
        constraints.push(where("created_at", ">=", since));
    }
    constraints.push(orderBy("created_at", "desc"), limit(1));

    const unsub = onSnapshot(
        query(...constraints),
        (snapshot) => {
            const reading = snapshot.empty ? null : snapshot.docs[0].data();
            latestReadings.set(deviceCode, reading);

            const card = document.querySelector(`.hardware-card[data-device-code="${deviceCode}"]`);
            const lastUpdateEl = card?.querySelector('.last-update-text');
            if (lastUpdateEl) {
                const ts = reading?.created_at?.toDate ? reading.created_at.toDate() : null;
                lastUpdateEl.textContent = ts ? `Last update: ${formatRelativeTime(ts)}` : 'Last update: no data yet';
            }

            refreshAlertsList();
        },
        (error) => {
            console.error(`sensor_data alerts listener error (${deviceCode}):`, error);
        }
    );

    deviceAlertsUnsubs.set(deviceCode, unsub);
}

/**
 * Re-evaluates one card's live/offline state based on how long it's been
 * since its last heartbeat. Called both when that device's status doc
 * updates and on a 5s timer for every card, since a device going silent
 * doesn't fire a new Firestore snapshot on its own.
 */
function refreshCardLiveState(card, deviceCode) {
    const lastSeen = deviceLastSeen.get(deviceCode);
    const isLive = !!lastSeen && (Date.now() - lastSeen.getTime()) < HEARTBEAT_STALE_MS;

    const tag = card.querySelector('.live-status-tag');
    if (tag) {
        tag.textContent = isLive ? 'Connected' : 'Offline';
        tag.classList.toggle('status-tag-offline', !isLive);
    }

    card.querySelectorAll('.bar-fill').forEach((bar) => {
        bar.style.opacity = isLive ? "1" : "0.35";
    });

    const notice = card.querySelector('.offline-notice');
    if (notice) notice.hidden = isLive;
}

function rssiToQuality(rssi) {
    if (rssi <= -100) return 0;
    if (rssi >= -50) return 100;
    return 2 * (rssi + 100);
}

function updateMetricBar(card, type, value, rawLabel = null) {
    const bar = card.querySelector(`.bar-fill.${type}`);
    const textValue = bar?.closest('.metric-row')?.querySelector('.metric-value');

    if (bar && textValue) {
        bar.style.width = `${value}%`;

        if (type === 'battery') {
            textValue.textContent = `${value}%`;
        } else {
            let label;
            if (value > 80) label = "Excellent";
            else if (value > 50) label = "Good";
            else label = "Weak";

            textValue.textContent = rawLabel ? `${label} (${rawLabel})` : label;
        }
    }
}

function updateVoltage(card, voltage) {
    const bar = card.querySelector('.bar-fill.battery');
    const row = bar?.closest('.metric-row');
    const textValue = row?.querySelector('.metric-value');

    if (!bar || !textValue) return;

    const isLow = voltage < MIN_VOLTAGE;

    const percent = Math.min(Math.max(((voltage - 10) / 4) * 100, 0), 100);
    bar.style.width = `${percent}%`;

    textValue.textContent = `${voltage.toFixed(1)} V`;
    bar.style.backgroundColor = isLow ? "#ff5e5e" : "";

    if (row) {
        let warningEl = row.querySelector('.power-warning');
        if (isLow) {
            if (!warningEl) {
                warningEl = document.createElement('span');
                warningEl.className = 'power-warning';
                row.appendChild(warningEl);
            }
            warningEl.textContent = `⚠ Below ${MIN_VOLTAGE}V minimum`;
        } else if (warningEl) {
            warningEl.remove();
        }
    }
}

function formatRelativeTime(date) {
    const mins = Math.round((Date.now() - date.getTime()) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`;
    const hrs = Math.round(mins / 60);
    if (hrs < 24) return `${hrs} hour${hrs === 1 ? '' : 's'} ago`;
    const days = Math.round(hrs / 24);
    return `${days} day${days === 1 ? '' : 's'} ago`;
}

/**
 * The REAL ping: no way to reach out and wake a sleeping ESP32 from a
 * webpage — there's no push channel to the device. What this can honestly
 * do is fetch the freshest device_status + sensor_data straight from
 * Firestore right now (bypassing any cached listener state) and report
 * what's actually there, instead of the old fake "always reachable" alert.
 */
async function pingDevice(deviceCode, button) {
    const originalText = button.textContent;
    button.textContent = 'Pinging...';
    button.disabled = true;

    try {
        const statusSnap = await getDoc(doc(db, "device_status", deviceCode));
        const lastSeen = statusSnap.exists() && statusSnap.data().last_seen?.toDate
            ? statusSnap.data().last_seen.toDate()
            : null;
        const isLive = !!lastSeen && (Date.now() - lastSeen.getTime()) < HEARTBEAT_STALE_MS;

        const sensorSnap = await getDocs(query(
            collection(db, "authorized_devices", deviceCode, "sensor_data"),
            orderBy("created_at", "desc"),
            limit(1)
        ));
        const reading = sensorSnap.empty ? null : sensorSnap.docs[0].data();

        if (isLive && reading) {
            alert(
                `${deviceCode} is reachable.\n` +
                `Last heartbeat: ${formatRelativeTime(lastSeen)}\n` +
                `Latest reading — pH: ${reading.soil_ph ?? '--'}, Moisture: ${reading.moisture ?? '--'}%, Temp: ${reading.soil_temp ?? '--'}°C`
            );
        } else if (reading) {
            const ts = reading.created_at?.toDate ? reading.created_at.toDate() : null;
            alert(
                `${deviceCode} hasn't sent a heartbeat recently and may be offline.\n` +
                (ts ? `Its last known reading was ${formatRelativeTime(ts)}.` : 'No timestamp on its last reading.')
            );
        } else {
            alert(`${deviceCode} hasn't sent any sensor data yet.`);
        }
    } catch (error) {
        console.error("Ping error:", error);
        alert(`Couldn't check ${deviceCode} — ${error.message}`);
    } finally {
        button.textContent = originalText;
        button.disabled = false;
    }
}

function resizeImageFile(file, maxSize = 160) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (event) => {
            const img = new Image();
            img.onload = () => {
                let { width, height } = img;

                if (width > height) {
                    if (width > maxSize) {
                        height *= maxSize / width;
                        width = maxSize;
                    }
                } else if (height > maxSize) {
                    width *= maxSize / height;
                    height = maxSize;
                }

                const canvas = document.createElement("canvas");
                canvas.width = width;
                canvas.height = height;
                canvas.getContext("2d").drawImage(img, 0, 0, width, height);
                resolve(canvas.toDataURL("image/jpeg", 0.85));
            };
            img.onerror = () => reject(new Error("Could not load image"));
            img.src = event.target.result;
        };
        reader.onerror = () => reject(new Error("Could not read file"));
        reader.readAsDataURL(file);
    });
}

document.addEventListener('DOMContentLoaded', () => {
    const notificationBtn = document.getElementById("notificationBtn");
    const notificationPanel = document.getElementById("notificationPanel");

    notificationBtn?.addEventListener("click", (event) => {
        event.stopPropagation();
        if (notificationPanel) notificationPanel.hidden = !notificationPanel.hidden;
    });

    document.addEventListener("click", (event) => {
        if (!notificationPanel || notificationPanel.hidden) return;
        if (!notificationPanel.contains(event.target) && event.target !== notificationBtn) {
            notificationPanel.hidden = true;
        }
    });

    const profileTrigger = document.getElementById("profileTrigger");
    const profileMenu = document.getElementById("profileMenu");

    profileTrigger?.addEventListener("click", (event) => {
        event.stopPropagation();
        if (profileMenu) profileMenu.hidden = !profileMenu.hidden;
    });

    document.addEventListener("click", (event) => {
        if (!profileMenu || profileMenu.hidden) return;
        if (!profileMenu.contains(event.target) && !profileTrigger?.contains(event.target)) {
            profileMenu.hidden = true;
        }
    });

    const settingsOverlay = document.getElementById("settingsOverlay");
    const settingsNameInput = document.getElementById("settingsNameInput");
    const settingsAvatarPreview = document.getElementById("settingsAvatarPreview");
    const settingsStatus = document.getElementById("settingsStatus");
    const settingsPhotoInput = document.getElementById("settingsPhotoInput");

    function closeSettingsModal() {
        if (settingsOverlay) settingsOverlay.hidden = true;
    }

    function openSettingsModal() {
        if (profileMenu) profileMenu.hidden = true;
        pendingPhotoDataUrl = null;
        if (settingsStatus) settingsStatus.textContent = "";

        const currentName = document.getElementById("userName")?.innerText || "";
        if (settingsNameInput) settingsNameInput.value = currentName === "Loading..." ? "" : currentName;

        const avatarBg = document.getElementById("userAvatar")?.style.backgroundImage;
        if (settingsAvatarPreview) {
            settingsAvatarPreview.style.backgroundImage = avatarBg || "none";
            settingsAvatarPreview.style.backgroundSize = "cover";
            settingsAvatarPreview.style.backgroundPosition = "center";
        }

        if (settingsOverlay) settingsOverlay.hidden = false;
    }

    document.getElementById("openSettingsBtn")?.addEventListener("click", openSettingsModal);

    // The sidebar gear icon used to be a dead "#" link — now opens the
    // same settings modal as the profile dropdown's Settings option.
    document.getElementById("sidebarSettingsBtn")?.addEventListener("click", (event) => {
        event.preventDefault();
        openSettingsModal();
    });

    document.getElementById("settingsCloseBtn")?.addEventListener("click", closeSettingsModal);
    document.getElementById("settingsCancelBtn")?.addEventListener("click", closeSettingsModal);

    settingsOverlay?.addEventListener("click", (event) => {
        if (event.target === settingsOverlay) closeSettingsModal();
    });

    document.getElementById("settingsChoosePhotoBtn")?.addEventListener("click", () => {
        settingsPhotoInput?.click();
    });

    settingsPhotoInput?.addEventListener("change", async (event) => {
        const file = event.target.files?.[0];
        if (!file) return;

        try {
            pendingPhotoDataUrl = await resizeImageFile(file);
            if (settingsAvatarPreview) {
                settingsAvatarPreview.style.backgroundImage = `url('${pendingPhotoDataUrl}')`;
                settingsAvatarPreview.style.backgroundSize = "cover";
                settingsAvatarPreview.style.backgroundPosition = "center";
            }
        } catch (error) {
            console.error("Photo resize error:", error);
            if (settingsStatus) settingsStatus.textContent = "Couldn't read that image — try another file.";
        }
    });

    document.getElementById("settingsSaveBtn")?.addEventListener("click", async () => {
        if (!currentUser) return;

        const newName = settingsNameInput?.value.trim();
        if (!newName) {
            if (settingsStatus) settingsStatus.textContent = "Please enter a name.";
            return;
        }

        if (settingsStatus) settingsStatus.textContent = "Saving...";

        try {
            const updates = { fullName: newName };
            if (pendingPhotoDataUrl) updates.profilePic = pendingPhotoDataUrl;

            await setDoc(doc(db, "users", currentUser.uid), updates, { merge: true });

            const nameElement = document.getElementById("userName");
            if (nameElement) nameElement.innerText = newName;

            if (pendingPhotoDataUrl) {
                const avatarElement = document.getElementById("userAvatar");
                if (avatarElement) {
                    avatarElement.style.backgroundImage = `url('${pendingPhotoDataUrl}')`;
                    avatarElement.style.backgroundSize = "cover";
                    avatarElement.style.backgroundPosition = "center";
                    avatarElement.style.backgroundColor = "transparent";
                }
            }

            pendingPhotoDataUrl = null;
            closeSettingsModal();
        } catch (error) {
            console.error("Error saving profile:", error);
            if (settingsStatus) settingsStatus.textContent = "Couldn't save changes — please try again.";
        }
    });

    document.getElementById('logoutBtn')?.addEventListener("click", () => {
        if (confirm("Are you sure you want to log out?")) {
            signOut(auth).then(() => {
                window.location.href = "Login.html";
            }).catch((error) => {
                console.error("Logout error:", error);
            });
        }
    });

    // Cards are rendered dynamically (one per device), so this is a
    // delegated listener on the grid rather than binding to a single
    // static button.
    document.getElementById('deviceGrid')?.addEventListener('click', (event) => {
        const btn = event.target.closest('.ping-btn');
        if (!btn) return;
        const card = btn.closest('.hardware-card[data-device-code]');
        if (!card) return;
        pingDevice(card.dataset.deviceCode, btn);
    });
});

// ===============================
// GLOBAL ALERTS LOGIC
// ===============================
/**
 * Rebuilds the topbar alert bell from every device's latest reading
 * (latestReadings, kept current by subscribeToSensorAlerts). Now that
 * there's a card per device instead of one selected device, an alert on
 * ANY of them should surface here — each line is prefixed with which
 * device it's from.
 */
function refreshAlertsList() {
    const dot = document.getElementById("notificationDot");
    const btn = document.getElementById("notificationBtn");
    const list = document.getElementById("notificationList");

    if (!dot || !btn || !list) return;

    const alerts = [];

    userDevices.forEach((dev) => {
        const data = latestReadings.get(dev.id);
        if (!data) return;

        if (data.rain) {
            alerts.push(`${dev.id}: Rain detected at the device location.`);
        }

        if (data.soil_ph !== undefined && data.soil_ph !== null && data.soil_ph < 6.0) {
            alerts.push(`${dev.id}: Soil pH is low (${data.soil_ph}) — too acidic.`);
        }
    });

    dot.style.display = alerts.length ? "block" : "none";
    btn.title = alerts.length ? `${alerts.length} active alert(s)` : "No active alerts";

    list.innerHTML = "";
    if (alerts.length) {
        alerts.forEach((message) => {
            const li = document.createElement("li");
            li.textContent = message;
            list.appendChild(li);
        });
    } else {
        const li = document.createElement("li");
        li.className = "notification-empty";
        li.textContent = "No active alerts.";
        list.appendChild(li);
    }
}