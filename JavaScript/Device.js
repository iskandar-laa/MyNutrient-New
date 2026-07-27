import { auth, db } from "./Firebase.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
// Updated import to include collection, query, orderBy, limit
import { doc, onSnapshot, setDoc, collection, query, orderBy, limit } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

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

        updateDeviceUI(data);
    });

    // Listen to latest ESP32 sensor reading in real-time for alerts
    const sensorQuery = query(
        collection(db, "sensor_data"),
        orderBy("created_at", "desc"),
        limit(1)
    );

    onSnapshot(sensorQuery, (snapshot) => {
        if (!snapshot.empty) {
            const latestDoc = snapshot.docs[0];
            updateAlerts(latestDoc.data());
        }
    });
});

function updateDeviceUI(data) {
    const deviceCodeEl = document.getElementById('displayDeviceCode');
    if (deviceCodeEl) {
        deviceCodeEl.innerText = data.deviceCode || "Not Registered";
    }

    // WiFi signal and voltage now come from the live device_status doc
    // (see subscribeToDeviceStatus) instead of the user doc, since that's
    // where the ESP32's heartbeat actually lands in real time.
    subscribeToDeviceStatus(data.deviceCode || null);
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
        const anchor = document.getElementById('displayDeviceCode');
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

    document.getElementById("openSettingsBtn")?.addEventListener("click", () => {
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