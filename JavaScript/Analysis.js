import { auth, db } from "./Firebase.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
// Updated import to include collection, query, orderBy, limit
import { doc, onSnapshot, setDoc, collection, query, where, orderBy, limit, getDocs } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

const BACKEND_BASE_URL = "http://localhost:5000";

let currentUser = null;         
let statsTrendChart;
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
    initStatsTrendChart();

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

        // Load the initial AI recommendation + stat cards using the default dates
        if (currentStartDate && currentEndDate) {
            await loadAiRecommendation(currentStartDate, currentEndDate);
            await loadChartData(currentStartDate, currentEndDate);
        }

    } catch (error) {
        console.error("Error loading analysis page:", error);
    }
});

function initStatsTrendChart() {
    const ctx = document.getElementById("statsTrendChart")?.getContext("2d");
    if (!ctx) return;

    // One-time check at chart creation — on a narrow screen, "align: end"
    // crowds all 3 legend dots together near the right edge instead of
    // spreading them out, and the default tooltip padding/font eats a lot
    // of the chart's limited width.
    const isNarrow = window.matchMedia("(max-width: 700px)").matches;

    statsTrendChart = new Chart(ctx, {
        type: "line",
        data: {
            labels: [],
            datasets: [
                {
                    label: "Nutrient",
                    data: [],
                    borderColor: "#00b359",
                    backgroundColor: "transparent",
                    pointRadius: 3,
                    pointHoverRadius: 5,
                    borderWidth: 2.5,
                    tension: 0.3,
                    spanGaps: true
                },
                {
                    label: "Cost",
                    data: [],
                    borderColor: "#f1c40f",
                    backgroundColor: "transparent",
                    pointRadius: 3,
                    pointHoverRadius: 5,
                    borderWidth: 2.5,
                    tension: 0.3,
                    spanGaps: true
                },
                {
                    label: "Weather",
                    data: [],
                    borderColor: "#3498db",
                    backgroundColor: "transparent",
                    pointRadius: 3,
                    pointHoverRadius: 5,
                    borderWidth: 2.5,
                    tension: 0.3,
                    spanGaps: true
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: "index", intersect: false },
            plugins: {
                legend: {
                    display: true,
                    position: "top",
                    align: isNarrow ? "center" : "end",
                    labels: {
                        boxWidth: isNarrow ? 6 : 8,
                        boxHeight: isNarrow ? 6 : 8,
                        usePointStyle: true,
                        color: "#7c8b86",
                        font: { size: isNarrow ? 10 : 11 }
                    }
                },
                tooltip: {
                    padding: isNarrow ? 6 : 8,
                    titleFont: { size: isNarrow ? 11 : 13 },
                    bodyFont: { size: isNarrow ? 10 : 12 },
                    callbacks: {
                        label: (context) => {
                            const value = context.parsed.y;
                            return value === null ? `${context.dataset.label}: no data` : `${context.dataset.label}: ${Math.round(value)}%`;
                        }
                    }
                }
            },
            scales: {
                y: {
                    beginAtZero: true,
                    max: 100,
                    grid: { color: "#eef2f0" },
                    ticks: { color: "#7c8b86", font: { size: isNarrow ? 10 : 11 } }
                },
                x: {
                    grid: { display: false },
                    ticks: {
                        color: "#7c8b86",
                        font: { size: isNarrow ? 9 : 11 },
                        maxRotation: 0,
                        autoSkip: true,
                        maxTicksLimit: isNarrow ? 5 : 8
                    }
                }
            }
        }
    });
}

/**
 * Renders the Nutrient / Cost / Weather stat cards. Each shows the percent
 * alongside a plain-language detail line with the real underlying numbers.
 */
function updateStatCards(nutrient, cost, weather) {
    const cards = [
        { id: "statNutrient", ...nutrient },
        { id: "statCost", ...cost },
        { id: "statWeather", ...weather }
    ];

    cards.forEach(({ id, percent, detail }) => {
        const valueEl = document.getElementById(`${id}Value`);
        const detailEl = document.getElementById(`${id}Detail`);
        const barEl = document.getElementById(`${id}Bar`);

        const rounded = Math.round(percent);
        if (valueEl) valueEl.innerText = `${rounded}%`;
        if (detailEl) detailEl.innerText = detail;
        if (barEl) barEl.style.width = `${Math.min(Math.max(rounded, 0), 100)}%`;
    });
}

/**
 * Plots one point per calendar day across [startDate, endDate] for each of
 * the three stat cards, using the per-day breakdowns computed alongside
 * their overall percentages. A day with no data for a given metric is left
 * as a gap (spanGaps handles the visual continuity) rather than shown as 0,
 * so "no reading that day" isn't confused with "0%".
 */
function updateStatsTrendChart(startDate, endDate, nutrientDaily, costDaily, weatherDaily) {
    if (!statsTrendChart) return;

    const labels = [];
    const nutrientData = [];
    const costData = [];
    const weatherData = [];

    const cursor = new Date(startDate);
    cursor.setHours(0, 0, 0, 0);
    const end = new Date(endDate);
    end.setHours(0, 0, 0, 0);

    let safetyCounter = 0;
    while (cursor <= end && safetyCounter < 366) {
        const key = toDateKey(cursor);
        labels.push(`${String(cursor.getDate()).padStart(2, "0")}/${String(cursor.getMonth() + 1).padStart(2, "0")}`);
        nutrientData.push(key in nutrientDaily ? Math.round(nutrientDaily[key]) : null);
        costData.push(key in costDaily ? Math.round(costDaily[key]) : null);
        weatherData.push(key in weatherDaily ? weatherDaily[key] : null);
        cursor.setDate(cursor.getDate() + 1);
        safetyCounter++;
    }

    statsTrendChart.data.labels = labels;
    statsTrendChart.data.datasets[0].data = nutrientData;
    statsTrendChart.data.datasets[1].data = costData;
    statsTrendChart.data.datasets[2].data = weatherData;
    statsTrendChart.update();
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
    if (!currentDeviceId) return { percent: 0, detail: "No device claimed yet", daily: {} };

    try {
        const sensorQuery = query(
            collection(db, "authorized_devices", currentDeviceId, "sensor_data"),
            where("created_at", ">=", startDate),
            where("created_at", "<=", endDate),
            orderBy("created_at", "asc"),
            limit(500)
        );
        const sensorSnap = await getDocs(sensorQuery);

        if (sensorSnap.empty) return { percent: 0, detail: "No sensor readings in this range", daily: {} };

        const maxNutrient = 2000; // same scale as the dashboard's NPK rings
        let sumPercent = 0;
        let count = 0;
        // Track per-day running totals so the trend chart can show one
        // averaged point per day, not one point per raw reading.
        const dayTotals = {}; // { "YYYY-MM-DD": { sum, count } }

        sensorSnap.forEach((docSnap) => {
            const d = docSnap.data();
            const nPct = ((d.nitrogen || 0) / maxNutrient) * 100;
            const pPct = ((d.phosphorus || 0) / maxNutrient) * 100;
            const kPct = ((d.potassium || 0) / maxNutrient) * 100;
            const readingPercent = (nPct + pPct + kPct) / 3;
            sumPercent += readingPercent;
            count++;

            const dateKey = d.created_at?.toDate ? toDateKey(d.created_at.toDate()) : null;
            if (dateKey) {
                if (!dayTotals[dateKey]) dayTotals[dateKey] = { sum: 0, count: 0 };
                dayTotals[dateKey].sum += readingPercent;
                dayTotals[dateKey].count++;
            }
        });

        const daily = {};
        Object.entries(dayTotals).forEach(([dateKey, { sum, count: c }]) => {
            daily[dateKey] = sum / c;
        });

        const percent = count ? sumPercent / count : 0;
        return { percent, detail: `Avg N-P-K across ${count} reading${count !== 1 ? "s" : ""}`, daily };
    } catch (error) {
        console.error("Nutrient chart data error (sensor_data query):", error);
        return { percent: 0, detail: "Couldn't load sensor data", daily: {} };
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

        const costCap = 1000; // RM1000 -> 100%
        let totalSpending = 0;
        const daily = {}; // { "YYYY-MM-DD": percentOfCapSpentThatDay }

        costsSnap.forEach((docSnap) => {
            const data = docSnap.data();
            const amount = data.amount;
            if (typeof amount !== "number") return;

            totalSpending += amount;
            if (data.date) {
                daily[data.date] = Math.min((amount / costCap) * 100, 100);
            }
        });

        const percent = Math.min((totalSpending / costCap) * 100, 100);
        return { percent, detail: `RM ${totalSpending.toFixed(2)} of RM${costCap} cap`, daily };
    } catch (error) {
        console.error("Cost chart data error (costs query):", error);
        return { percent: 0, detail: "Couldn't load cost data", daily: {} };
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

        if (weatherSnap.empty) return { percent: 0, detail: "No weather data in this range", daily: {} };

        let noRainDays = 0;
        let totalDays = 0;
        const daily = {}; // { "YYYY-MM-DD": 100 (no rain) | 0 (rain) }

        weatherSnap.forEach((docSnap) => {
            const data = docSnap.data();
            totalDays++;
            const noRain = !data.rain;
            if (noRain) noRainDays++;
            if (data.date) daily[data.date] = noRain ? 100 : 0;
        });

        const percent = totalDays ? (noRainDays / totalDays) * 100 : 0;
        return { percent, detail: `${noRainDays} of ${totalDays} day(s) with no rain`, daily };
    } catch (error) {
        console.error("Weather chart data error (weather_data query):", error);
        return { percent: 0, detail: "Couldn't load weather data", daily: {} };
    }
}


async function loadChartData(startDate, endDate) {
    if (!currentUser || !startDate || !endDate) return;

    const startKey = toDateKey(startDate);
    const endKey = toDateKey(endDate);

    const [nutrient, cost, weather] = await Promise.all([
        loadNutrientPercent(startDate, endDate),
        loadCostPercent(startKey, endKey),
        loadWeatherPercent(startKey, endKey)
    ]);

    updateStatCards(nutrient, cost, weather);
    updateStatsTrendChart(startDate, endDate, nutrient.daily, cost.daily, weather.daily);
}

async function loadAiRecommendation(startDate, endDate) {
    const statusEl = document.getElementById("aiStatus");

    if (!currentDeviceId) {
        if (statusEl) statusEl.innerText = "No device claimed yet — link a device to get an AI recommendation.";
        return;
    }

    if (statusEl) statusEl.innerText = "Loading AI recommendation...";

    try {
        let url = `${BACKEND_BASE_URL}/api/analysis/recommendation`;
        const params = new URLSearchParams();

        if (startDate && endDate) {
            params.set("start", startDate.toISOString());
            params.set("end", endDate.toISOString());
        }
        // The backend has no other way to know which device belongs to
        // this user — without this it was falling back to an old flat
        // "sensor_data" collection nothing writes to anymore.
        if (currentDeviceId) {
            params.set("device_code", currentDeviceId);
        }

        const query = params.toString();
        if (query) url += `?${query}`;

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
    const riskCardEl = riskAlertEl?.closest(".ai-mini-card");
    const riskText = ai.risk_alert || "--";
    if (riskAlertEl) riskAlertEl.innerText = riskText;

    if (riskCardEl) {
        // Heuristic: only flag it visually if the AI isn't already saying
        // there's nothing to worry about — avoids a permanently-red card
        // when risk is low/none.
        const lowered = riskText.trim().toLowerCase();
        const soundsLow =
            lowered === "--" ||
            lowered.startsWith("no ") ||
            lowered.startsWith("none") ||
            lowered.startsWith("low ") ||
            lowered.startsWith("minimal");
        riskCardEl.classList.toggle("ai-mini-card-warning", !soundsLow);
    }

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
                // flatpickr gives midnight (00:00:00) of the picked end
                // day — used as-is, that excludes almost the entire end
                // day from any ">=/<=" range query. Push it to the last
                // instant of that day so "end date = today" actually means
                // all of today, not just its very first second.
                currentEndDate = new Date(selectedDates[1]);
                currentEndDate.setHours(23, 59, 59, 999);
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