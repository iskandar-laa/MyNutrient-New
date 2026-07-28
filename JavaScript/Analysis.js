import { auth, db } from "./Firebase.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
// Updated import to include collection, query, orderBy, limit
import { doc, onSnapshot, setDoc, collection, query, where, orderBy, limit, getDocs } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

const BACKEND_BASE_URL = "http://localhost:5000";

let analysisChart; 
let currentUser = null;         
let pendingPhotoDataUrl = null; 

// Track current selected dates for the refresh button
let currentStartDate = null;
let currentEndDate = null;

let currentDeviceId = null;          // the device this account has claimed (authorized_devices doc id)
let deviceQueryUnsubscribe = null;   // listener on authorized_devices (owner == uid)
let latestReadingUnsubscribe = null; // listener on the claimed device's sensor_data subcollection (for alerts)

// Helper to get a default date range (e.g., last 30 days)
function getDefaultDateRange(daysBack = 30) {
    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - daysBack);
    return [start, end];
}

onAuthStateChanged(auth, async (user) => {
    if (!user) {
        window.location.href = "Login.html";
        return;
    }

    currentUser = user;

    try {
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

        // Find the device this account has claimed (authorized_devices where
        // owner == uid), then listen live to that device's sensor_data
        // subcollection for alerts — matching the ownership model Device.js
        // and dashboard.js use, instead of a flat top-level collection.
        const deviceQuery = query(
            collection(db, "authorized_devices"),
            where("owner", "==", user.uid)
        );

        deviceQueryUnsubscribe = onSnapshot(deviceQuery, (deviceSnapshot) => {
            if (deviceSnapshot.empty) {
                currentDeviceId = null;
                if (latestReadingUnsubscribe) {
                    latestReadingUnsubscribe();
                    latestReadingUnsubscribe = null;
                }
                updateAlerts({});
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
                    updateAlerts(latestDoc.data());
                }
            }, (error) => {
                console.error("Latest reading query error:", error);
            });

          
            if (currentStartDate && currentEndDate) {
                loadAiRecommendation(currentStartDate, currentEndDate);
                loadChartData(currentStartDate, currentEndDate);
            }
        }, (error) => {
            console.error("Device lookup query error:", error);
        });

        // Initialize the chart empty
        initChart();

        // Load the initial AI recommendation + chart using the default dates
        if (currentStartDate && currentEndDate) {
            await loadAiRecommendation(currentStartDate, currentEndDate);
            await loadChartData(currentStartDate, currentEndDate);
        }

    } catch (error) {
        console.error("Error loading analysis page:", error);
    }
});

function initChart() {
    const ctx = document.getElementById("analysisDonutChart")?.getContext("2d");
    if (!ctx) return;

    analysisChart = new Chart(ctx, {
        type: "bar", 
        data: {
            labels: ["Nutrient", "Cost", "Weather"],
            datasets: [{
                label: "Weight (%)",
                data: [0, 0, 0], 
                backgroundColor: ["#00b359", "#f1c40f", "#3498db"],
                borderRadius: 6, 
                borderWidth: 0
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        // Each bar means something different, so label it accordingly
                        // instead of the generic dataset name "Weight (%)".
                        label: (context) => {
                            const barLabel = context.label; // "Nutrient" / "Cost" / "Weather"
                            const value = context.parsed.y;

                            if (barLabel === "Weather") {
                                return `Raining: ${value}%`;
                            }
                            return `${barLabel}: ${value}%`;
                        }
                    }
                }
            },
            scales: {
                y: {
                    beginAtZero: true,
                    max: 100, 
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

    setLegendValues(0, 0, 0);
}

function updateChart(nutrient, cost, weather) {
    if (!analysisChart) return;
    
    analysisChart.data.datasets[0].data = [nutrient, cost, weather];
    analysisChart.update();
    
    setLegendValues(nutrient, cost, weather);
}

function setLegendValues(nutrientPercent, costPercent, weatherPercent) {
    const nutrientEl = document.getElementById("legendNutrient");
    const costEl = document.getElementById("legendCost");
    const weatherEl = document.getElementById("legendWeather");

    if (nutrientEl) nutrientEl.innerText = `${nutrientPercent}%`;
    if (costEl) costEl.innerText = `${costPercent}%`;
    if (weatherEl) weatherEl.innerText = `${weatherPercent}%`;
}

// Formats a Date as YYYY-MM-DD, matching how dates are stored in the
// "costs" and "weather_data" collections (see cost.js / dashboard.js).
function toDateKey(date) {
    return date.toISOString().split("T")[0];
}

/**
 * Nutrient bar: average of N, P, K sensor readings, each scaled against the
 * same 0-2000 mg/kg range used on the dashboard's NPK rings, then averaged
 * together. Returns 0 (and logs) if the query fails, instead of throwing.
 */
async function loadNutrientPercent(startDate, endDate) {
    if (!currentDeviceId) return 0; // no claimed device resolved yet

    try {
        const sensorQuery = query(
            collection(db, "authorized_devices", currentDeviceId, "sensor_data"),
            where("created_at", ">=", startDate),
            where("created_at", "<=", endDate),
            orderBy("created_at", "asc"),
            limit(500)
        );
        const sensorSnap = await getDocs(sensorQuery);

        if (sensorSnap.empty) return 0;

        const maxNutrient = 2000; // same scale as the dashboard's NPK rings
        let sumPercent = 0;
        let count = 0;
        sensorSnap.forEach((docSnap) => {
            const d = docSnap.data();
            const nPct = ((d.nitrogen || 0) / maxNutrient) * 100;
            const pPct = ((d.phosphorus || 0) / maxNutrient) * 100;
            const kPct = ((d.potassium || 0) / maxNutrient) * 100;
            sumPercent += (nPct + pPct + kPct) / 3;
            count++;
        });
        return count ? sumPercent / count : 0;
    } catch (error) {
        console.error("Nutrient chart data error (sensor_data query):", error);
        return 0;
    }
}


async function loadCostPercent(startKey, endKey) {
    try {
        const costsQuery = query(
            collection(db, "costs"),
            where("uid", "==", currentUser.uid),
            where("date", ">=", startKey),
            where("date", "<=", endKey)
        );
        const costsSnap = await getDocs(costsQuery);

        let totalSpending = 0;
        costsSnap.forEach((docSnap) => {
            const amount = docSnap.data().amount;
            if (typeof amount === "number") totalSpending += amount;
        });

        const costCap = 1000; // RM1000 -> 100%
        return Math.min((totalSpending / costCap) * 100, 100);
    } catch (error) {
        console.error("Cost chart data error (costs query):", error);
        return 0;
    }
}


async function loadWeatherPercent(startKey, endKey) {
    try {
        const weatherQuery = query(
            collection(db, "weather_data"),
            where("uid", "==", currentUser.uid),
            where("date", ">=", startKey),
            where("date", "<=", endKey)
        );
        const weatherSnap = await getDocs(weatherQuery);

        if (weatherSnap.empty) return 0;

        let noRainDays = 0;
        let totalDays = 0;
        weatherSnap.forEach((docSnap) => {
            totalDays++;
            if (!docSnap.data().rain) noRainDays++;
        });
        return totalDays ? (noRainDays / totalDays) * 100 : 0;
    } catch (error) {
        console.error("Weather chart data error (weather_data query):", error);
        return 0;
    }
}


async function loadChartData(startDate, endDate) {
    if (!currentUser || !startDate || !endDate) return;

    const startKey = toDateKey(startDate);
    const endKey = toDateKey(endDate);

    const [nutrientPercent, costPercent, weatherPercent] = await Promise.all([
        loadNutrientPercent(startDate, endDate),
        loadCostPercent(startKey, endKey),
        loadWeatherPercent(startKey, endKey)
    ]);

    updateChart(
        Math.round(nutrientPercent),
        Math.round(costPercent),
        Math.round(weatherPercent)
    );
}

async function loadAiRecommendation(startDate, endDate) {
    const statusEl = document.getElementById("aiStatus");
    if (statusEl) statusEl.innerText = "Loading AI recommendation...";

    try {
        let url = `${BACKEND_BASE_URL}/api/analysis/recommendation`;
        
        if (startDate && endDate) {
            const startStr = startDate.toISOString();
            const endStr = endDate.toISOString();
            url += `?start=${startStr}&end=${endStr}`;
        }

        const response = await fetch(url);
        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || "Failed to fetch AI recommendation");
        }

        renderAiRecommendation(data);

        if (statusEl) {
            statusEl.innerText = `Based on ${data.source_days || 'selected'} day(s) of sensor data`;
        }

    } catch (error) {
        console.error("AI recommendation error:", error);
        if (statusEl) {
            statusEl.innerText = "Failed to load AI recommendation. Try refreshing.";
        }
    }
}

function renderAiRecommendation(data) {
    const ai = data.ai_recommendation;
    if (!ai) return;

    const overallSummaryEl = document.getElementById("aiOverallSummary");
    if (overallSummaryEl) overallSummaryEl.innerText = ai.overall_summary || "--";

    const recommendedTypeEl = document.getElementById("aiRecommendedType");
    if (recommendedTypeEl) recommendedTypeEl.innerText = ai.fertilizer_recommendation?.recommended_type || "--";

    const recommendedQuantityEl = document.getElementById("aiRecommendedQuantity");
    if (recommendedQuantityEl) recommendedQuantityEl.innerText = ai.fertilizer_recommendation?.recommended_quantity || "--";

    const applicationTimingEl = document.getElementById("aiApplicationTiming");
    if (applicationTimingEl) applicationTimingEl.innerText = ai.fertilizer_recommendation?.application_timing || "--";

    const riskAlertEl = document.getElementById("aiRiskAlert");
    if (riskAlertEl) riskAlertEl.innerText = ai.risk_alert || "--";

    const reasoningEl = document.getElementById("aiReasoning");
    if (reasoningEl) reasoningEl.innerText = ai.fertilizer_recommendation?.reasoning || "--";

    const costAdviceEl = document.getElementById("aiCostAdvice");
    if (costAdviceEl) costAdviceEl.innerText = ai.cost_advice || "--";

    const dailyInsightEl = document.getElementById("aiDailyInsight");
    if (dailyInsightEl) {
        dailyInsightEl.innerHTML = "";

        if (Array.isArray(ai.daily_insight) && ai.daily_insight.length > 0) {
            ai.daily_insight.forEach((entry) => {
                const li = document.createElement("li");
                li.innerText = `${entry.date}: ${entry.insight}`;
                dailyInsightEl.appendChild(li);
            });
        } else {
            const li = document.createElement("li");
            li.innerText = "No daily insight available.";
            dailyInsightEl.appendChild(li);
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

// UI Event Listeners
document.addEventListener("DOMContentLoaded", () => {
    
    const [defaultStart, defaultEnd] = getDefaultDateRange();
    currentStartDate = defaultStart;
    currentEndDate = defaultEnd;

    const dateDisplay = document.getElementById("dateDisplay");
    if (dateDisplay) {
        dateDisplay.innerHTML = `${flatpickr.formatDate(defaultStart, "d M Y")} - ${flatpickr.formatDate(defaultEnd, "d M Y")}`;
    }

    // Populate the chart for the default range as soon as the page loads
    loadChartData(defaultStart, defaultEnd);

    const fp = flatpickr("#dateInput", {
        mode: "range",
        dateFormat: "d M Y",
        defaultDate: [defaultStart, defaultEnd],
        positionElement: document.getElementById("calendarTrigger"),
        onChange: function(selectedDates, dateStr) {
            if (selectedDates.length === 2) {
                const rangeText = dateStr.replace(" to ", " - ");
                if (dateDisplay) {
                    dateDisplay.innerHTML = rangeText;
                }
                
                currentStartDate = selectedDates[0];
                currentEndDate = selectedDates[1];
                loadAiRecommendation(currentStartDate, currentEndDate);
                loadChartData(currentStartDate, currentEndDate);
            }
        }
    });

    document.getElementById("calendarTrigger")?.addEventListener("click", () => fp.open());

    document.getElementById("refreshAiBtn")?.addEventListener("click", () => {
        if (currentStartDate && currentEndDate) {
            loadAiRecommendation(currentStartDate, currentEndDate);
            loadChartData(currentStartDate, currentEndDate);
        }
    });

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

    document.getElementById("logoutBtn")?.addEventListener("click", () => {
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