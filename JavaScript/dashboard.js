import { auth, db } from "./Firebase.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { doc, onSnapshot, getDoc, collection, query, where, orderBy, limit } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

let phChart;
let flatpickrInstance;
let userPickedCustomRange = false; // becomes true once the user manually picks a range
let phHistoryUnsubscribe = null;   // lets us stop listening to the old date range when it changes

const BACKEND_BASE_URL = "http://localhost:5000";
const DEFAULT_RANGE_DAYS = 30; // how many days back the default "current" range should span

onAuthStateChanged(auth, async (user) => {
    if (!user) {
        window.location.href = "Login.html";
        return;
    }

    try {
        // Load user profile
        const userDoc = await getDoc(doc(db, "users", user.uid));
        if (userDoc.exists()) {
            const userData = userDoc.data();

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
        }

        // Initialize chart
        initCharts();

        // Start weather/location loading
        startWeatherTracking();

        // Listen to latest ESP32 sensor reading in real-time
        const sensorQuery = query(
            collection(db, "sensor_data"),
            orderBy("created_at", "desc"),
            limit(1)
        );

        onSnapshot(sensorQuery, (snapshot) => {
            if (!snapshot.empty) {
                const latestDoc = snapshot.docs[0];
                updateDashboardUI(latestDoc.data());
            }
        });

    } catch (error) {
        console.error("Error loading dashboard:", error);
    }
});

function initCharts() {
    const ctxPh = document.getElementById("phBarChart")?.getContext("2d");

    if (!ctxPh) return;

    phChart = new Chart(ctxPh, {
        type: "bar",
        data: {
            labels: ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"],
            datasets: [{
                data: [0, 0, 0, 0, 0, 0, 0],
                backgroundColor: "#e0e0e0",
                borderRadius: 5,
                barThickness: 10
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
                    max: 14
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
    updateCircularProgress("moistureRing", data.moisture || 0, data.moisture || 0, "#ff5e5e", "%");

    // NPK values are mg/kg, not %. Scale ring fill to a 0-2000 mg/kg range, but show raw mg/kg as label
    const maxNutrient = 2000; // adjust based on your sensor's realistic max range
    const phosphorusPercent = ((data.phosphorus || 0) / maxNutrient) * 100;
    const nitrogenPercent = ((data.nitrogen || 0) / maxNutrient) * 100;

    updateCircularProgress("phosphorusRing", data.phosphorus || 0, phosphorusPercent, "#00b359", " mg");
    updateCircularProgress("nitrogenRing", data.nitrogen || 0, nitrogenPercent, "#3498db", " mg");

    // Optional extra fields — only runs if these elements exist in your HTML
    const phEl = document.getElementById("kpiPh");
    if (phEl) phEl.innerText = data.soil_ph ?? 0;

    const ecEl = document.getElementById("kpiEC");
    if (ecEl) ecEl.innerText = `${data.conductivity_ec ?? 0} uS/cm`;

    const potassiumEl = document.getElementById("kpiPotassium");
    if (potassiumEl) potassiumEl.innerText = `${data.potassium ?? 0} mg/kg`;

    const rainEl = document.getElementById("kpiRain");
    if (rainEl) rainEl.innerText = data.rain ? "Raining" : "No rain";
}

function updateCircularProgress(elementId, displayValue, ringPercent, color, unit = "%") {
    const el = document.getElementById(elementId);
    if (!el) return;

    const cappedPercent = Math.min(Math.max(ringPercent, 0), 100);

    el.style.background = `radial-gradient(closest-side, white 79%, transparent 80% 100%),
                           conic-gradient(${color} ${cappedPercent}%, #f2f2f2 0)`;
    el.innerText = `${displayValue}${unit}`;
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
    } catch (error) {
        console.error("Backend weather error:", error);

        const weatherMessage = document.getElementById("weatherMessage");
        if (weatherMessage) {
            weatherMessage.textContent = "Failed to load weather from backend.";
        }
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

    navigator.geolocation.getCurrentPosition(
        updateLocation,
        handleLocationError,
        {
            enableHighAccuracy: true,
            timeout: 10000,
            maximumAge: 0
        }
    );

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
        phChart.data.datasets[0].backgroundColor = "#e0e0e0";
        phChart.update();
        return;
    }

    const dayLabels = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

    const labels = readings.map((r) => {
        const date = r.created_at?.toDate ? r.created_at.toDate() : new Date(r.created_at);
        return dayLabels[date.getDay()];
    });

    const values = readings.map((r) => r.soil_ph ?? 0);
    const colors = values.map(getPhColor);

    phChart.data.labels = labels;
    phChart.data.datasets[0].data = values;
    phChart.data.datasets[0].backgroundColor = colors;
    phChart.update();
}

/**
 * Listens live to sensor_data within [startDate, endDate] and keeps the
 * pH chart updated in real time as new readings come in. Re-running this
 * (e.g. when the date filter changes) detaches the previous listener first.
 */
function loadPhHistoryForRange(startDate, endDate) {
    if (phHistoryUnsubscribe) {
        phHistoryUnsubscribe();
        phHistoryUnsubscribe = null;
    }

    const rangeQuery = query(
        collection(db, "sensor_data"),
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