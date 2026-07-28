import { auth, db } from "./Firebase.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { doc, onSnapshot, setDoc, collection, query, where, orderBy, limit } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

let phChart;
let flatpickrInstance;
let userPickedCustomRange = false; // becomes true once the user manually picks a range
let phHistoryUnsubscribe = null;   // lets us stop listening to the old date range when it changes
let currentUser = null;            // the signed-in user, needed when saving profile edits
let pendingPhotoDataUrl = null;    // holds a newly-picked photo until "Save changes" is clicked
let currentDeviceId = null;        // the device this account currently has claimed (authorized_devices doc id)
let deviceQueryUnsubscribe = null; // listener on authorized_devices (owner == uid)
let latestReadingUnsubscribe = null; // listener on the claimed device's sensor_data subcollection
let currentRangeStart = null;      // currently selected pH chart range, so we can reload it if the device changes
let currentRangeEnd = null;

const BACKEND_BASE_URL = "http://localhost:5000";
const DEFAULT_RANGE_DAYS = 30; // how many days back the default "current" range should span

onAuthStateChanged(auth, async (user) => {
    if (!user) {
        window.location.href = "Login.html";
        return;
    }

    currentUser = user;

    try {
        // Load user profile in real time — picks up settings changes
        // instantly, including edits made from another tab or device,
        // the same way the sensor readings stay live.
        onSnapshot(doc(db, "users", user.uid), (userDocSnap) => {
            if (!userDocSnap.exists()) return;

            const userData = userDocSnap.data();

            const nameElement = document.getElementById("userName");
            if (nameElement) {
                nameElement.innerText = userData.fullName || userData.name || "User";
            }

            const avatarElement = document.getElementById("userAvatar");
            if (avatarElement && userData.profilePic) {
                avatarElement.style.backgroundImage = `url('${userData.profilePic}')`;
                avatarElement.style.backgroundSize = "cover";
                avatarElement.style.backgroundPosition = "center";
                avatarElement.style.backgroundColor = "transparent";
            }
        });

        // Initialize chart
        initCharts();

        // Start weather/location loading
        startWeatherTracking();

        // Default alert panel state until the first sensor reading arrives
        updateAlerts({});

        // Find the device this account has claimed (authorized_devices where
        // owner == uid), then listen live to that device's sensor_data
        // subcollection — matching the ownership model Device.js uses.
        const deviceQuery = query(
            collection(db, "authorized_devices"),
            where("owner", "==", user.uid)
        );

        deviceQueryUnsubscribe = onSnapshot(deviceQuery, (deviceSnapshot) => {
            if (deviceSnapshot.empty) {
                // Nothing claimed yet — clear the old listener/device and reset the UI
                currentDeviceId = null;
                if (latestReadingUnsubscribe) {
                    latestReadingUnsubscribe();
                    latestReadingUnsubscribe = null;
                }
                updateDashboardUI({});
                updatePhChart([]);
                return;
            }

            // Most accounts have exactly one claimed device; use the first one
            const deviceId = deviceSnapshot.docs[0].id;
            if (deviceId === currentDeviceId) return; // already watching this device

            currentDeviceId = deviceId;

            if (latestReadingUnsubscribe) {
                latestReadingUnsubscribe();
                latestReadingUnsubscribe = null;
            }

            const sensorQuery = query(
                collection(db, "authorized_devices", deviceId, "sensor_data"),
                orderBy("created_at", "desc"),
                limit(1)
            );

            latestReadingUnsubscribe = onSnapshot(sensorQuery, (snapshot) => {
                if (!snapshot.empty) {
                    const latestDoc = snapshot.docs[0];
                    updateDashboardUI(latestDoc.data());
                }
            }, (error) => {
                console.error("Latest reading query error:", error);
            });

            // Re-run the pH history query against the newly-resolved device,
            // using whatever range is currently selected
            if (currentRangeStart && currentRangeEnd) {
                loadPhHistoryForRange(currentRangeStart, currentRangeEnd);
            }
        }, (error) => {
            console.error("Device lookup query error:", error);
        });

    } catch (error) {
        console.error("Error loading dashboard:", error);
    }
});

function initCharts() {
    const ctxPh = document.getElementById("phBarChart")?.getContext("2d");

    if (!ctxPh) return;

    // Soft teal gradient fill under the line, matching the dashboard's card style
    const fillGradient = ctxPh.createLinearGradient(0, 0, 0, 210);
    fillGradient.addColorStop(0, "rgba(26, 174, 112, 0.28)");
    fillGradient.addColorStop(1, "rgba(26, 174, 112, 0)");

    phChart = new Chart(ctxPh, {
        type: "line",
        data: {
            labels: ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"],
            datasets: [{
                data: [0, 0, 0, 0, 0, 0, 0],
                borderColor: "#1aae70",
                backgroundColor: fillGradient,
                pointBackgroundColor: "#ffffff",
                pointBorderColor: "#1aae70",
                pointBorderWidth: 2,
                pointRadius: 4,
                pointHoverRadius: 6,
                borderWidth: 3,
                tension: 0.4,
                fill: true
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false }
            },
            scales: {
                y: {
                    beginAtZero: true,
                    max: 14,
                    grid: { color: "#eef2f0" },
                    ticks: { color: "#7c8b86", font: { size: 11 } }
                },
                x: {
                    grid: { display: false },
                    ticks: { color: "#7c8b86", font: { size: 11 } }
                }
            }
        }
    });
}

function updateDashboardUI(data) {
    const moistureEl = document.getElementById("kpiMoisture");
    const tempEl = document.getElementById("kpiTemp");

    if (moistureEl) {
        moistureEl.innerText = `${data.moisture ?? 0}%`;
    }

    if (tempEl) {
        tempEl.innerText = `${data.soil_temp ?? 0}°C`;
    }

    // Moisture is already a real percentage (0-100)
    updateCircularProgress("moistureRing", data.moisture || 0, data.moisture || 0, "#1aae70", "%");

    // NPK values are mg/kg, not %. Scale ring fill to a 0-2000 mg/kg range, but show raw mg/kg as label
    const maxNutrient = 2000; // adjust based on your sensor's realistic max range
    const phosphorusPercent = ((data.phosphorus || 0) / maxNutrient) * 100;
    const nitrogenPercent = ((data.nitrogen || 0) / maxNutrient) * 100;
    const potassiumPercent = ((data.potassium || 0) / maxNutrient) * 100;

    updateCircularProgress("phosphorusRing", data.phosphorus || 0, phosphorusPercent, "#ff9f43", " mg");
    updateCircularProgress("nitrogenRing", data.nitrogen || 0, nitrogenPercent, "#4c6fff", " mg");
    updateCircularProgress("potassiumRing", data.potassium || 0, potassiumPercent, "#9b59f5", " mg");

    const phosphorusLabelEl = document.getElementById("kpiPhosphorus");
    if (phosphorusLabelEl) phosphorusLabelEl.innerText = `${data.phosphorus ?? 0} mg`;

    const nitrogenLabelEl = document.getElementById("kpiNitrogen");
    if (nitrogenLabelEl) nitrogenLabelEl.innerText = `${data.nitrogen ?? 0} mg`;

    const potassiumLabelEl = document.getElementById("kpiPotassium");
    if (potassiumLabelEl) potassiumLabelEl.innerText = `${data.potassium ?? 0} mg`;

    // Optional extra fields — only runs if these elements exist in your HTML
    const phEl = document.getElementById("kpiPh");
    if (phEl) phEl.innerText = data.soil_ph ?? 0;

    const ecEl = document.getElementById("kpiEC");
    if (ecEl) ecEl.innerText = `${data.conductivity_ec ?? 0} uS/cm`;

    const rainEl = document.getElementById("kpiRain");
    if (rainEl) rainEl.innerText = data.rain ? "Raining" : "No rain";

    updateAlerts(data);
}

/**
 * Surfaces conditions that need attention (rain detected, soil pH drifting
 * acidic) in the bell icon: shows the dot only when something's active,
 * and lists the specific alert(s) in the dropdown.
 */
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

function updateCircularProgress(elementId, displayValue, ringPercent, color, unit = "%") {
    const el = document.getElementById(elementId);
    if (!el) return;

    const cappedPercent = Math.min(Math.max(ringPercent, 0), 100);

    el.style.background = `radial-gradient(closest-side, white 79%, transparent 80% 100%),
                           conic-gradient(${color} ${cappedPercent}%, #eef2f0 0)`;
    el.innerText = `${displayValue}${unit}`;
}

/**
 * Shrinks a picked photo down to a small square-ish thumbnail and returns it
 * as a JPEG data URL. Profile photos are stored directly on the user's
 * Firestore document (no Storage bucket wired up), so keeping the file
 * small matters — this caps the longest side at maxSize.
 */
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

async function getPlaceName(latitude, longitude) {
    try {
        const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${latitude}&lon=${longitude}`;
        const response = await fetch(url);
        const data = await response.json();

        const locationEl = document.getElementById("deviceLocation");

        if (!locationEl) return;

        if (data.address) {
            const city =
                data.address.city ||
                data.address.town ||
                data.address.village ||
                data.address.county ||
                "Unknown Area";

            const country = data.address.country || "";
            locationEl.textContent = `${city}, ${country}`;
        } else {
            locationEl.textContent = "Location found";
        }
    } catch (error) {
        console.error("Reverse geocoding error:", error);
        const locationEl = document.getElementById("deviceLocation");
        if (locationEl) {
            locationEl.textContent = "Unable to detect place name";
        }
    }
}

async function loadWeatherFromBackend(latitude, longitude) {
    try {
        const response = await fetch(
            `${BACKEND_BASE_URL}/api/weather?lat=${latitude}&lon=${longitude}`
        );

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || "Failed to fetch weather");
        }

        const weatherTemp = document.getElementById("weatherTemp");
        const weatherWind = document.getElementById("weatherWind");
        const weatherStatus = document.getElementById("weatherStatus");
        const weatherUpdated = document.getElementById("weatherUpdated");
        const weatherMessage = document.getElementById("weatherMessage");

        if (weatherTemp) weatherTemp.textContent = `${data.temperature ?? "--"} °C`;
        if (weatherWind) weatherWind.textContent = `${data.wind_speed ?? "--"} km/h`;
        if (weatherStatus) weatherStatus.textContent = data.weather_description || "Unknown";
        if (weatherUpdated) weatherUpdated.textContent = data.time || new Date().toLocaleString();
        if (weatherMessage) weatherMessage.textContent = "Live weather loaded successfully.";

        storeWeatherReading(latitude, longitude, data);
    } catch (error) {
        console.error("Backend weather error:", error);

        const weatherMessage = document.getElementById("weatherMessage");
        if (weatherMessage) {
            weatherMessage.textContent = "Failed to load weather from backend.";
        }
    }
}

/**
 * Saves each weather reading to Firestore for later analysis (e.g. the
 * fertilizer recommendation endpoint, same way it already reads `costs`).
 *
 * Location updates fire often (getCurrentPosition + watchPosition), so
 * rather than writing a new document every time, this upserts ONE document
 * per user per calendar day (doc ID `${uid}_${date}`) — each call just
 * overwrites that day's snapshot with the latest reading, keeping the
 * collection small and the write volume cheap.
 */
async function storeWeatherReading(latitude, longitude, data) {
    if (!currentUser) return;

    try {
        const dateString = new Date().toISOString().split("T")[0]; // YYYY-MM-DD
        const docId = `${currentUser.uid}_${dateString}`;
        const description = (data.weather_description || "").toLowerCase();

        await setDoc(
            doc(db, "weather_data", docId),
            {
                uid: currentUser.uid,
                date: dateString,
                temperature: data.temperature ?? null,
                wind_speed: data.wind_speed ?? null,
                weather_description: data.weather_description || null,
                rain: description.includes("rain") || description.includes("drizzle") || description.includes("shower"),
                latitude: Number(latitude),
                longitude: Number(longitude),
                updated_at: new Date().toISOString()
            },
            { merge: true }
        );
    } catch (error) {
        console.error("Error storing weather reading:", error);
    }
}

function updateLocation(position) {
    const latitude = position.coords.latitude.toFixed(6);
    const longitude = position.coords.longitude.toFixed(6);
    const accuracyMeters = Math.round(position.coords.accuracy || 0);

    const latEl = document.getElementById("deviceLat");
    const lonEl = document.getElementById("deviceLon");

    if (latEl) latEl.textContent = latitude;
    if (lonEl) lonEl.textContent = longitude;

    // Laptops usually lack GPS, so this can be a large radius (Wi-Fi/IP based).
    // Surfacing it makes it clear when a reading is a rough estimate.
    const weatherMessage = document.getElementById("weatherMessage");
    if (weatherMessage && accuracyMeters) {
        const accuracyLabel = accuracyMeters >= 1000
            ? `~${(accuracyMeters / 1000).toFixed(1)} km accuracy`
            : `~${accuracyMeters} m accuracy`;
        weatherMessage.textContent = `Location detected (${accuracyLabel}).`;
    }

    getPlaceName(latitude, longitude);
    loadWeatherFromBackend(latitude, longitude);
}

/**
 * Lets you override an inaccurate auto-detected location by typing
 * coordinates directly (e.g. from Google Maps: right-click a spot -> copy
 * the lat,lng shown at the top of the menu).
 */
function setManualLocation(latitude, longitude) {
    const latEl = document.getElementById("deviceLat");
    const lonEl = document.getElementById("deviceLon");

    if (latEl) latEl.textContent = latitude;
    if (lonEl) lonEl.textContent = longitude;

    const weatherMessage = document.getElementById("weatherMessage");
    if (weatherMessage) weatherMessage.textContent = "Using manually set location.";

    getPlaceName(latitude, longitude);
    loadWeatherFromBackend(latitude, longitude);
}

function handleLocationError(error) {
    let message = "Unable to get location.";

    switch (error.code) {
        case error.PERMISSION_DENIED:
            message = "Location permission denied by user.";
            break;
        case error.POSITION_UNAVAILABLE:
            message = "Location information unavailable.";
            break;
        case error.TIMEOUT:
            message = "Location request timed out.";
            break;
        default:
            message = "Unknown location error.";
    }

    const weatherMessage = document.getElementById("weatherMessage");
    const locationEl = document.getElementById("deviceLocation");

    if (weatherMessage) weatherMessage.textContent = message;
    if (locationEl) locationEl.textContent = "Location unavailable";

    console.error("Geolocation error:", error);
}

function startWeatherTracking() {
    if (!navigator.geolocation) {
        const weatherMessage = document.getElementById("weatherMessage");
        if (weatherMessage) {
            weatherMessage.textContent = "Geolocation is not supported by this browser.";
        }
        return;
    }

    // watchPosition fires immediately with the current position (same as
    // getCurrentPosition would), then keeps updating — calling both back to
    // back was redundant and could trigger the permission prompt twice.
    navigator.geolocation.watchPosition(
        updateLocation,
        handleLocationError,
        {
            enableHighAccuracy: true,
            timeout: 10000,
            maximumAge: 0
        }
    );
}

// --- Soil pH history (real-time, tied to the selected date range) ---

/**
 * Color-codes each bar by what the pH value actually means, instead of
 * an arbitrary alternating pattern:
 *  - below 6.0  -> too acidic
 *  - 6.0 - 7.5  -> healthy range
 *  - above 7.5  -> too alkaline
 */
function getPhColor(ph) {
    if (ph < 6.0) return "#ff5e5e";
    if (ph > 7.5) return "#3498db";
    return "#00b359";
}

function updatePhChart(readings) {
    if (!phChart) return;

    if (!readings.length) {
        phChart.data.labels = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
        phChart.data.datasets[0].data = [0, 0, 0, 0, 0, 0, 0];
        phChart.data.datasets[0].borderColor = "#c9d2ce";
        phChart.data.datasets[0].pointBorderColor = "#c9d2ce";
        phChart.update();
        return;
    }

    const dayLabels = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

    // Only one reading so far (e.g. brand new device, or the selected range
    // only covers a single day). A single point renders as a dot, not a
    // line, so instead draw a flat line at that value across the week and
    // only show the point on the day it actually belongs to.
    if (readings.length === 1) {
        const reading = readings[0];
        const date = reading.created_at?.toDate ? reading.created_at.toDate() : new Date(reading.created_at);
        const dayIndex = date.getDay();
        const value = reading.soil_ph ?? 0;
        const color = getPhColor(value);

        phChart.data.labels = dayLabels;
        phChart.data.datasets[0].data = dayLabels.map(() => value);
        phChart.data.datasets[0].borderColor = color;
        phChart.data.datasets[0].pointBorderColor = color;
        phChart.data.datasets[0].pointRadius = dayLabels.map((_, i) => (i === dayIndex ? 5 : 0));
        phChart.data.datasets[0].pointHoverRadius = dayLabels.map((_, i) => (i === dayIndex ? 6 : 0));
        phChart.update();
        return;
    }

    // Multiple readings: reset point sizes back to normal (in case a
    // previous single-day render left them customized) before mapping data.
    phChart.data.datasets[0].pointRadius = 4;
    phChart.data.datasets[0].pointHoverRadius = 6;

    const labels = readings.map((r) => {
        const date = r.created_at?.toDate ? r.created_at.toDate() : new Date(r.created_at);
        return dayLabels[date.getDay()];
    });

    const values = readings.map((r) => r.soil_ph ?? 0);

    // Color the line/fill by the most recent reading's health status
    const latestColor = getPhColor(values[values.length - 1]);

    phChart.data.labels = labels;
    phChart.data.datasets[0].data = values;
    phChart.data.datasets[0].borderColor = latestColor;
    phChart.data.datasets[0].pointBorderColor = latestColor;
    phChart.update();
}

/**
 * Listens live to sensor_data within [startDate, endDate] and keeps the
 * pH chart updated in real time as new readings come in. Re-running this
 * (e.g. when the date filter changes) detaches the previous listener first.
 */
function loadPhHistoryForRange(startDate, endDate) {
    // Remember the selected range so it can be re-applied automatically if
    // the claimed device resolves (or changes) after this was called.
    currentRangeStart = startDate;
    currentRangeEnd = endDate;

    if (phHistoryUnsubscribe) {
        phHistoryUnsubscribe();
        phHistoryUnsubscribe = null;
    }

    if (!currentDeviceId) {
        // No claimed device yet — nothing to query. The device listener will
        // call this again once a device is resolved.
        updatePhChart([]);
        return;
    }

    const rangeQuery = query(
        collection(db, "authorized_devices", currentDeviceId, "sensor_data"),
        where("created_at", ">=", startDate),
        where("created_at", "<=", endDate),
        orderBy("created_at", "asc"),
        limit(50) // cap so a wide range doesn't try to chart hundreds of bars
    );

    phHistoryUnsubscribe = onSnapshot(
        rangeQuery,
        (snapshot) => {
            const readings = snapshot.docs.map((d) => d.data());
            updatePhChart(readings);
        },
        (error) => {
            console.error("pH history query error:", error);
        }
    );
}



/**
 * Returns [startDate, endDate] as real Date objects, ending on "today".
 * Always computed fresh from the system clock, so a page opened on any
 * day automatically gets that day's range instead of a stale hardcoded one.
 */
function getDefaultDateRange(daysBack = DEFAULT_RANGE_DAYS) {
    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - daysBack);
    return [start, end];
}

function applyDateRange(startDate, endDate) {
    const formattedStart = flatpickr.formatDate(startDate, "d M Y");
    const formattedEnd = flatpickr.formatDate(endDate, "d M Y");

    const dateDisplay = document.getElementById("dateDisplay");
    if (dateDisplay) {
        dateDisplay.innerHTML = `${formattedStart} - ${formattedEnd}`;
    }

    if (flatpickrInstance) {
        // `false` as 2nd arg = don't fire onChange again, we already updated the UI above
        flatpickrInstance.setDate([startDate, endDate], false);
    }

    loadPhHistoryForRange(startDate, endDate);
}

// Calendar + Logout
document.addEventListener("DOMContentLoaded", () => {
    const [defaultStart, defaultEnd] = getDefaultDateRange();

    flatpickrInstance = flatpickr("#dateInput", {
        mode: "range",
        dateFormat: "d M Y",
        defaultDate: [defaultStart, defaultEnd],
        positionElement: document.getElementById("calendarTrigger"),
        onChange: function(selectedDates, dateStr) {
            if (selectedDates.length === 2) {
                const rangeText = dateStr.replace(" to ", " - ");
                const dateDisplay = document.getElementById("dateDisplay");
                if (dateDisplay) {
                    dateDisplay.innerHTML = rangeText;
                }

                loadPhHistoryForRange(selectedDates[0], selectedDates[1]);
            }
        },
        onClose: function() {
            // Picker only closes after a real user interaction, so this is a
            // reliable signal that they've taken manual control of the range.
            userPickedCustomRange = true;
        }
    });

    // Set the visible text and load real pH data immediately on page load
    applyDateRange(defaultStart, defaultEnd);

    document.getElementById("calendarTrigger")?.addEventListener("click", () => flatpickrInstance.open());

    // Alert bell: toggle the dropdown, close it on an outside click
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

    // Click the weather note to correct the location if auto-detect is off.
    // Get real coordinates by right-clicking your spot on Google Maps and
    // copying the "lat, lng" shown at the top of the context menu.
    document.getElementById("weatherMessage")?.addEventListener("click", () => {
        const input = prompt("Enter your correct location as: latitude, longitude");
        if (!input) return;

        const parts = input.split(",").map(p => parseFloat(p.trim()));
        if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
            setManualLocation(parts[0].toFixed(6), parts[1].toFixed(6));
        } else {
            alert("Please enter coordinates like: 1.5535, 110.3593");
        }
    });

    // Profile dropdown: toggle open on click, close on outside click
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

    // Settings modal: edit display name and profile photo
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

    document.querySelector(".logout-btn")?.addEventListener("click", () => {
        if (confirm("Are you sure you want to log out?")) {
            signOut(auth)
                .then(() => {
                    window.location.href = "Login.html";
                })
                .catch((error) => {
                    console.error("Logout error:", error);
                });
        }
    });

    // Keep the range "live": if the tab is left open across midnight and the
    // user hasn't manually picked a custom range, roll it forward automatically.
    let lastCheckedDay = new Date().getDate();
    setInterval(() => {
        const now = new Date();
        if (now.getDate() !== lastCheckedDay) {
            lastCheckedDay = now.getDate();
            if (!userPickedCustomRange) {
                const [newStart, newEnd] = getDefaultDateRange();
                applyDateRange(newStart, newEnd);
            }
        }
    }, 60 * 1000); // check once a minute — cheap, and only acts on an actual day change
});