import { auth, db } from "./Firebase.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { doc, onSnapshot, getDoc } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

const MIN_VOLTAGE = 12.0; // your device's minimum safe supply voltage

onAuthStateChanged(auth, async (user) => {
    if (!user) {
        window.location.href = "Login.html";
        return;
    }

    // 1. Handle User Profile UI (Name & Photo) - Matches your Dashboard logic
    const userDoc = await getDoc(doc(db, "users", user.uid));
    if (userDoc.exists()) {
        const userData = userDoc.data();

        // Update Name
        const nameElement = document.getElementById("userName");
        if (nameElement) {
            nameElement.innerText = userData.fullName || userData.name || "User";
        }

        // Update Avatar
        const avatarElement = document.getElementById("userAvatar");
        if (avatarElement && userData.profilePic) {
            avatarElement.style.backgroundImage = `url('${userData.profilePic}')`;
            avatarElement.style.backgroundSize = "cover";
            avatarElement.style.backgroundPosition = "center";
            avatarElement.style.backgroundColor = "transparent";
        }
    }

    // 2. Real-time Device Data Listener
    // This updates the battery/power and signal bars automatically when the
    // ESP32 writes new data into Firestore
    onSnapshot(doc(db, "users", user.uid), (snap) => {
        if (snap.exists()) {
            const data = snap.data();
            updateDeviceUI(data);
        }
    });
});

function updateDeviceUI(data) {
    // Update Device Code
    const deviceCodeEl = document.getElementById('displayDeviceCode');
    if (deviceCodeEl) {
        deviceCodeEl.innerText = data.deviceCode || "Not Registered";
    }

    // --- WiFi signal ---
    // Supports either a raw RSSI reading in dBm (typically -30 to -90 from
    // WiFi.RSSI() on the ESP32) or an already-converted 0-100 quality value,
    // so this keeps working regardless of which one your firmware sends.
    if (data.wifiSignal !== undefined || data.signal !== undefined) {
        const rawSignal = data.wifiSignal ?? data.signal;
        const quality = rawSignal < 0 ? rssiToQuality(rawSignal) : rawSignal;
        updateMetricBar('signal', quality, rawSignal < 0 ? `${rawSignal} dBm` : null);
    }

    // --- Power / voltage ---
    // Field name assumed to be `voltage` (in volts) from your ESP32's supply
    // reading. Falls back to the old `battery` percentage field if present,
    // so nothing breaks if you haven't updated the firmware yet.
    if (data.voltage !== undefined) {
        updateVoltage(data.voltage);
    } else if (data.battery !== undefined) {
        updateMetricBar('battery', data.battery);
    }
}

/**
 * Converts a WiFi RSSI reading (dBm, typically -100 to -50) into a
 * 0-100 "quality" percentage for the signal bar.
 */
function rssiToQuality(rssi) {
    if (rssi <= -100) return 0;
    if (rssi >= -50) return 100;
    return 2 * (rssi + 100);
}

// Helper function to animate bars and update text
function updateMetricBar(type, value, rawLabel = null) {
    const bar = document.querySelector(`.bar-fill.${type}`);
    const textValue = bar?.closest('.metric-row').querySelector('.metric-value');

    if (bar && textValue) {
        bar.style.width = `${value}%`;

        if (type === 'battery') {
            textValue.innerText = `${value}%`;
        } else {
            // Convert signal percentage to text labels, but show the raw
            // dBm reading too when we have one — more useful for debugging
            // a weak connection than "Weak" alone.
            let label;
            if (value > 80) label = "Excellent";
            else if (value > 50) label = "Good";
            else label = "Weak";

            textValue.innerText = rawLabel ? `${label} (${rawLabel})` : label;
        }
    }
}

/**
 * Displays the device's real supply voltage and flags it clearly when it
 * drops below the required 12V minimum, instead of just showing a number.
 */
function updateVoltage(voltage) {
    const bar = document.querySelector('.bar-fill.battery');
    const row = bar?.closest('.metric-row');
    const textValue = row?.querySelector('.metric-value');

    if (!bar || !textValue) return;

    const isLow = voltage < MIN_VOLTAGE;

    // Scale the bar across a 10V-14V range so movement is visible
    // even though 12V+ is "full". Adjust this range to match your supply.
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

// 3. Logout Logic
document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('logoutBtn')?.addEventListener("click", () => {
        if(confirm("Are you sure you want to log out?")) {
            signOut(auth).then(() => {
                window.location.href = "Login.html";
            }).catch((error) => {
                console.error("Logout error:", error);
            });
        }
    });

    // Optional: Ping button animation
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