import { auth, db } from "./Firebase.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { doc, getDoc } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

const BACKEND_BASE_URL = "http://localhost:5000";

let donutChart;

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

        initDonutChart();
        await loadAiRecommendation();

    } catch (error) {
        console.error("Error loading analysis page:", error);
    }
});

function initDonutChart() {
    const ctx = document.getElementById("analysisDonutChart")?.getContext("2d");
    if (!ctx) return;

    // Placeholder split — no backend endpoint yet calculates real
    // nutrient/cost/weather weighting. Replace with real values
    // once that scoring logic exists.
    const nutrientPercent = 40;
    const costPercent = 32;
    const weatherPercent = 28;

    donutChart = new Chart(ctx, {
        type: "doughnut",
        data: {
            labels: ["Nutrient", "Cost", "Weather"],
            datasets: [{
                data: [nutrientPercent, costPercent, weatherPercent],
                backgroundColor: ["#00b359", "#f1c40f", "#3498db"],
                borderWidth: 0
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            cutout: "70%",
            plugins: {
                legend: { display: false }
            }
        }
    });

    setLegendValues(nutrientPercent, costPercent, weatherPercent);
}

function setLegendValues(nutrientPercent, costPercent, weatherPercent) {
    const nutrientEl = document.getElementById("legendNutrient");
    const costEl = document.getElementById("legendCost");
    const weatherEl = document.getElementById("legendWeather");

    if (nutrientEl) nutrientEl.innerText = `${nutrientPercent}%`;
    if (costEl) costEl.innerText = `${costPercent}%`;
    if (weatherEl) weatherEl.innerText = `${weatherPercent}%`;
}

async function loadAiRecommendation() {
    const statusEl = document.getElementById("aiStatus");
    if (statusEl) statusEl.innerText = "Loading AI recommendation...";

    try {
        const response = await fetch(`${BACKEND_BASE_URL}/api/analysis/recommendation`);
        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || "Failed to fetch AI recommendation");
        }

        renderAiRecommendation(data);

        if (statusEl) {
            statusEl.innerText = `Based on ${data.source_days} day(s) of sensor data`;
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

// Calendar + Logout + Refresh button
document.addEventListener("DOMContentLoaded", () => {
    const fp = flatpickr("#dateInput", {
        mode: "range",
        dateFormat: "d M Y",
        positionElement: document.getElementById("calendarTrigger"),
        onChange: function(selectedDates, dateStr) {
            if (selectedDates.length === 2) {
                const rangeText = dateStr.replace(" to ", " - ");
                const dateDisplay = document.getElementById("dateDisplay");
                if (dateDisplay) {
                    dateDisplay.innerHTML = rangeText;
                }
            }
        }
    });

    document.getElementById("calendarTrigger")?.addEventListener("click", () => fp.open());

    document.getElementById("refreshAiBtn")?.addEventListener("click", () => {
        loadAiRecommendation();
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