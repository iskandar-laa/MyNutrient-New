import { auth, db } from "./Firebase.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
// Updated import to include collection, query, orderBy, limit
// Added: where, getDocs, runTransaction, serverTimestamp — needed for the
// multi-device claim/list logic against the authorized_devices collection.
import {
    doc, onSnapshot, setDoc, collection, query, orderBy, limit,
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

let deviceStatusUnsubscribe = null; // detaches the previous device_status listener when the device code changes
let currentDeviceCode = null;       // tracks which device_status doc we're subscribed to
let lastSeenDate = null;            // JS Date of the most recent heartbeat, used by the staleness timer
let liveCheckInterval = null;       // periodic timer that re-evaluates staleness even with no new snapshot

// --- Multi-device support ---
// A user can now own more than one authorized_devices doc (owner == uid).
// userDevices holds that list; selectedDeviceCode is whichever one is
// currently shown on screen (picked via the dropdown next to the device code).
let userDevices = [];               // [{ id: "Test123", isUsed: true, owner: "...", addedAt: ... }, ...]
let selectedDeviceCode = null;      // device code currently displayed on the dashboard
let sensorAlertsUnsubscribe = null; // detaches the previous per-device sensor_data listener
let currentAlertsDeviceCode = null; // tracks which device_code we're subscribed to for alerts

onAuthStateChanged(auth, async (user) => {
    if (!user) {
        window.location.href = "Login.html";
        return;
    }

    currentUser = user;

    // Runs independently of any Firestore listener — this is what actually
    // notices "the ESP32 stopped sending," since a device going silent
    // produces no new snapshot event to react to.
    if (!liveCheckInterval) {
        liveCheckInterval = setInterval(refreshLiveStatus, 5000);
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

    // Device selection is now sourced from authorized_devices (owner == uid)
    // instead of a single users/{uid}.deviceCode field, so a user can have
    // more than one. Loaded once on login, then re-run after a successful
    // claim in the settings modal.
    //
    // The old sensor-reading alert listener used to live here as a single
    // global query with no device filter — meaning alerts could show a
    // reading from ANY user's ESP32, not just this user's own device. It's
    // now per-device and lives in subscribeToSensorAlerts(), called from
    // loadUserDevices() below whenever the selected device changes.
    loadUserDevices(user.uid);
});

/**
 * Queries authorized_devices for every doc owned by this user, then
 * (re)draws the dropdown switcher and picks which device to display.
 * Called once on login, and again after a successful device claim.
 */
async function loadUserDevices(uid) {
    const q = query(
        collection(db, "authorized_devices"),
        where("owner", "==", uid)
    );
    const snap = await getDocs(q);
    userDevices = snap.docs.map((d) => ({ id: d.id, ...d.data() }));

    renderDeviceSwitcher();
    renderSettingsDeviceList();

    // Keep the previous selection if it's still valid, otherwise remember
    // the user's last choice via localStorage, otherwise fall back to the
    // first device.
    const storageKey = `selectedDeviceCode_${uid}`;
    const remembered = localStorage.getItem(storageKey);
    const stillOwned = (code) => userDevices.some((dev) => dev.id === code);

    if (selectedDeviceCode && stillOwned(selectedDeviceCode)) {
        // keep current selection
    } else if (remembered && stillOwned(remembered)) {
        selectedDeviceCode = remembered;
    } else {
        selectedDeviceCode = userDevices[0]?.id || null;
    }

    if (selectedDeviceCode) {
        localStorage.setItem(storageKey, selectedDeviceCode);
    }

    const deviceCodeEl = document.getElementById('displayDeviceCode');
    if (deviceCodeEl) {
        deviceCodeEl.innerText = selectedDeviceCode || "Not Registered";
    }

    const switcher = document.getElementById('deviceSwitcher');
    if (switcher) switcher.value = selectedDeviceCode || "";

    // WiFi signal and voltage still come from the live device_status doc
    // (see subscribeToDeviceStatus), keyed to whichever device is selected.
    subscribeToDeviceStatus(selectedDeviceCode);

    // Alerts are now scoped to just this device's own readings, and only
    // from the point this user claimed it — see subscribeToSensorAlerts.
    const selectedDevice = userDevices.find((dev) => dev.id === selectedDeviceCode);
    subscribeToSensorAlerts(selectedDeviceCode, selectedDevice?.addedAt || null);
}

/**
 * Creates (once) a <select> next to the device code so the user can switch
 * which of their devices the dashboard is showing. Hidden entirely when
 * the user has 0 or 1 device, since there's nothing to switch between.
 */
function renderDeviceSwitcher() {
    const anchor = document.getElementById('displayDeviceCode');
    if (!anchor) return;

    let switcher = document.getElementById('deviceSwitcher');

    if (userDevices.length <= 1) {
        switcher?.remove();
        return;
    }

    if (!switcher) {
        switcher = document.createElement('select');
        switcher.id = 'deviceSwitcher';
        switcher.style.marginLeft = '8px';
        switcher.style.fontSize = '12px';
        switcher.style.padding = '2px 6px';
        switcher.style.borderRadius = '6px';
        anchor.insertAdjacentElement('afterend', switcher);

        switcher.addEventListener('change', (event) => {
            selectedDeviceCode = event.target.value;
            if (currentUser) {
                localStorage.setItem(`selectedDeviceCode_${currentUser.uid}`, selectedDeviceCode);
            }
            const deviceCodeEl = document.getElementById('displayDeviceCode');
            if (deviceCodeEl) deviceCodeEl.innerText = selectedDeviceCode;
            subscribeToDeviceStatus(selectedDeviceCode);

            const newlySelectedDevice = userDevices.find((dev) => dev.id === selectedDeviceCode);
            subscribeToSensorAlerts(selectedDeviceCode, newlySelectedDevice?.addedAt || null);
        });
    }

    switcher.innerHTML = userDevices
        .map((dev) => `<option value="${dev.id}">${dev.id}</option>`)
        .join('');
    switcher.value = selectedDeviceCode || userDevices[0].id;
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
 * heartbeat endpoint upserts every time the ESP32 checks in. Re-running
 * this (e.g. if the user's registered device code changes) detaches the
 * previous listener first, same pattern as the pH history listener in
 * dashboard.js.
 */
function subscribeToDeviceStatus(deviceCode) {
    if (deviceCode === currentDeviceCode) return; // already subscribed to the right doc
    currentDeviceCode = deviceCode;

    if (deviceStatusUnsubscribe) {
        deviceStatusUnsubscribe();
        deviceStatusUnsubscribe = null;
    }

    if (!deviceCode) {
        lastSeenDate = null;
        refreshLiveStatus();
        return;
    }

    deviceStatusUnsubscribe = onSnapshot(
        doc(db, "device_status", deviceCode),
        (snap) => {
            if (!snap.exists()) {
                lastSeenDate = null;
                refreshLiveStatus();
                return;
            }

            const status = snap.data();

            lastSeenDate = status.last_seen?.toDate ? status.last_seen.toDate() : null;

            if (status.wifi_rssi !== undefined && status.wifi_rssi !== null) {
                const rssi = status.wifi_rssi;
                const quality = rssi < 0 ? rssiToQuality(rssi) : rssi;
                updateMetricBar('signal', quality, rssi < 0 ? `${rssi} dBm` : null);
            }

            if (status.voltage !== undefined && status.voltage !== null) {
                updateVoltage(status.voltage);
            }

            refreshLiveStatus();
        },
        (error) => {
            console.error("device_status listener error:", error);
        }
    );
}

/**
 * Listens for the latest sensor_data reading for ONE specific device,
 * instead of the old global "most recent reading from any device"
 * query. Readings now live in authorized_devices/{deviceCode}/sensor_data
 * (a subcollection) rather than a flat top-level collection — matches
 * the security rules, which check read access via the parent device's
 * owner. Also takes `since` (the device's authorized_devices.addedAt) so
 * a newly-claimed device shows no alerts from before this user owned it —
 * the "looks new" reset. Re-running this (device switch, or after a
 * claim/unlink) detaches the previous listener first, same pattern as
 * subscribeToDeviceStatus above.
 */
function subscribeToSensorAlerts(deviceCode, since) {
    if (deviceCode === currentAlertsDeviceCode) return; // already subscribed to the right device
    currentAlertsDeviceCode = deviceCode;

    if (sensorAlertsUnsubscribe) {
        sensorAlertsUnsubscribe();
        sensorAlertsUnsubscribe = null;
    }

    if (!deviceCode) {
        updateAlerts({}); // no device selected — clear any stale alerts
        return;
    }

    const constraints = [
        collection(db, "authorized_devices", deviceCode, "sensor_data"),
    ];
    if (since) {
        constraints.push(where("created_at", ">=", since));
    }
    constraints.push(orderBy("created_at", "desc"), limit(1));

    const sensorQuery = query(...constraints);

    sensorAlertsUnsubscribe = onSnapshot(
        sensorQuery,
        (snapshot) => {
            if (!snapshot.empty) {
                updateAlerts(snapshot.docs[0].data());
            } else {
                updateAlerts({}); // no readings yet for this device since it was claimed
            }
        },
        (error) => {
            console.error("sensor_data alerts listener error:", error);
        }
    );
}

/**
 * Re-evaluates live/offline based on how long it's been since the last
 * heartbeat, and updates the badge + bars accordingly. Called both when a
 * new heartbeat arrives and on a 5s timer, since a device going silent
 * doesn't fire a new Firestore snapshot on its own.
 */
function refreshLiveStatus() {
    const isLive = !!lastSeenDate && (Date.now() - lastSeenDate.getTime()) < HEARTBEAT_STALE_MS;

    updateLiveBadge(isLive);

    const signalBar = document.querySelector('.bar-fill.signal');
    const batteryBar = document.querySelector('.bar-fill.battery');

    [signalBar, batteryBar].forEach((bar) => {
        if (!bar) return;
        bar.style.opacity = isLive ? "1" : "0.35";
    });

    const signalValueEl = signalBar?.closest('.metric-row')?.querySelector('.metric-value');
    const batteryValueEl = batteryBar?.closest('.metric-row')?.querySelector('.metric-value');

    if (!isLive) {
        if (signalValueEl && !signalValueEl.dataset.offlineTagged) {
            signalValueEl.dataset.offlineTagged = "1";
        }
        if (batteryValueEl && !batteryValueEl.dataset.offlineTagged) {
            batteryValueEl.dataset.offlineTagged = "1";
        }
    } else {
        if (signalValueEl) delete signalValueEl.dataset.offlineTagged;
        if (batteryValueEl) delete batteryValueEl.dataset.offlineTagged;
    }
}

/**
 * Creates (once) and updates a small "● Live" / "● Offline" badge next to
 * the device code. If your Device.html already has an element with id
 * "deviceLiveBadge", this reuses it instead of creating a new one.
 */
function updateLiveBadge(isLive) {
    let badge = document.getElementById('deviceLiveBadge');

    if (!badge) {
        // Anchor after the switcher when it exists (multi-device users),
        // otherwise after the plain device code label, so the badge always
        // ends up after whichever one is currently visible.
        const anchor = document.getElementById('deviceSwitcher') || document.getElementById('displayDeviceCode');
        if (!anchor) return;

        badge = document.createElement('span');
        badge.id = 'deviceLiveBadge';
        badge.style.marginLeft = '8px';
        badge.style.fontSize = '11px';
        badge.style.fontWeight = '600';
        badge.style.padding = '2px 8px';
        badge.style.borderRadius = '10px';
        anchor.insertAdjacentElement('afterend', badge);
    }

    if (isLive) {
        badge.innerText = '● Live';
        badge.style.color = '#1aae70';
        badge.style.backgroundColor = 'rgba(26, 174, 112, 0.12)';
    } else {
        badge.innerText = '● Offline';
        badge.style.color = '#ff5e5e';
        badge.style.backgroundColor = 'rgba(255, 94, 94, 0.12)';
    }

    updateOfflineNotice(isLive);
}

/**
 * Shows/hides a "Sensor not sending data" line under the device code when
 * the heartbeat has gone stale.
 */
function updateOfflineNotice(isLive) {
    const anchor = document.getElementById('displayDeviceCode');
    if (!anchor) return;

    let notice = document.getElementById('deviceOfflineNotice');

    if (!isLive) {
        if (!notice) {
            notice = document.createElement('div');
            notice.id = 'deviceOfflineNotice';
            notice.style.color = '#ff5e5e';
            notice.style.fontSize = '12px';
            notice.style.marginTop = '4px';
            notice.innerText = 'Sensor not sending data.';
            anchor.insertAdjacentElement('afterend', notice);
        }
    } else if (notice) {
        notice.remove();
    }
}

function rssiToQuality(rssi) {
    if (rssi <= -100) return 0;
    if (rssi >= -50) return 100;
    return 2 * (rssi + 100);
}

function updateMetricBar(type, value, rawLabel = null) {
    const bar = document.querySelector(`.bar-fill.${type}`);
    const textValue = bar?.closest('.metric-row').querySelector('.metric-value');

    if (bar && textValue) {
        bar.style.width = `${value}%`;

        if (type === 'battery') {
            textValue.innerText = `${value}%`;
        } else {
            let label;
            if (value > 80) label = "Excellent";
            else if (value > 50) label = "Good";
            else label = "Weak";

            textValue.innerText = rawLabel ? `${label} (${rawLabel})` : label;
        }
    }
}

function updateVoltage(voltage) {
    const bar = document.querySelector('.bar-fill.battery');
    const row = bar?.closest('.metric-row');
    const textValue = row?.querySelector('.metric-value');

    if (!bar || !textValue) return;

    const isLow = voltage < MIN_VOLTAGE;

    const percent = Math.min(Math.max(((voltage - 10) / 4) * 100, 0), 100);
    bar.style.width = `${percent}%`;

    textValue.innerText = `${voltage.toFixed(1)} V`;
    bar.style.backgroundColor = isLow ? "#ff5e5e" : "";

    if (row) {
        let warningEl = row.querySelector('.power-warning');
        if (isLow) {
            if (!warningEl) {
                warningEl = document.createElement('span');
                warningEl.className = 'power-warning';
                warningEl.style.color = '#ff5e5e';
                warningEl.style.fontSize = '11px';
                warningEl.style.marginLeft = '6px';
                row.appendChild(warningEl);
            }
            warningEl.innerText = `⚠ Below ${MIN_VOLTAGE}V minimum`;
        } else if (warningEl) {
            warningEl.remove();
        }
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

    document.querySelector(".action-btn")?.addEventListener("click", function() {
        this.innerText = "Pinging...";
        this.style.opacity = "0.7";
        setTimeout(() => {
            this.innerText = "Ping Hardware";
            this.style.opacity = "1";
            alert("Hardware is reachable!");
        }, 1500);
    });
});

// ===============================
// GLOBAL ALERTS LOGIC
// ===============================
function updateAlerts(data) {
    const dot = document.getElementById("notificationDot");
    const btn = document.getElementById("notificationBtn");
    const list = document.getElementById("notificationList");

    if (!dot || !btn || !list) return;

    const alerts = [];

    if (data.rain) {
        alerts.push("Rain detected at the device location.");
    }

    if (data.soil_ph !== undefined && data.soil_ph !== null && data.soil_ph < 6.0) {
        alerts.push(`Soil pH is low (${data.soil_ph}) — too acidic.`);
    }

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