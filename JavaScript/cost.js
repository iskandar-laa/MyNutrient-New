// ===============================
// FIREBASE IMPORTS & SETUP
// ===============================
import { auth, db } from "./Firebase.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { doc, onSnapshot, setDoc, deleteDoc, collection, query, where, orderBy, limit } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

let currentUser = null;
let pendingPhotoDataUrl = null;

let currentDeviceId = null;          // the device this account has claimed (authorized_devices doc id)
let deviceQueryUnsubscribe = null;   // listener on authorized_devices (owner == uid)
let latestReadingUnsubscribe = null; // listener on the claimed device's sensor_data subcollection (for alerts)

// Check authentication and load profile
onAuthStateChanged(auth, async (user) => {
    if (!user) {
        window.location.href = "Login.html";
        return;
    }
    currentUser = user;

    try {
        // Load User Profile
        onSnapshot(doc(db, "users", user.uid), (userDocSnap) => {
            if (!userDocSnap.exists()) return;

            const userData = userDocSnap.data();
            const nameElement = document.getElementById("userName");
            if (nameElement) nameElement.innerText = userData.fullName || userData.name || "User";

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
        // subcollection for alerts — matching the ownership model Device.js,
        // dashboard.js, and Analysis.js use, instead of a flat top-level
        // collection.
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
        }, (error) => {
            console.error("Device lookup query error:", error);
        });

        // Load the cost calendar for the month currently on screen
        loadMonthCosts(currentYear, currentMonth);

    } catch (error) {
        console.error("Error loading profile:", error);
    }
});

// Image resizer for settings modal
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

// ===============================
// MONTHLY COST CALENDAR LOGIC
// ===============================

// Expense data array — kept in sync with Firestore by loadMonthCosts()
const expenses = [];
let costsUnsubscribe = null;

/**
 * Subscribes to this user's cost entries for the given month and keeps
 * `expenses` + the calendar UI in sync in real time. Called whenever the
 * visible month changes (initial load, prev/next, or the topbar date picker).
 */
function loadMonthCosts(year, month) {
    if (!currentUser) return;

    if (costsUnsubscribe) {
        costsUnsubscribe();
        costsUnsubscribe = null;
    }

    const lastDay = new Date(year, month + 1, 0).getDate();
    const startDate = `${year}-${String(month + 1).padStart(2, "0")}-01`;
    const endDate = `${year}-${String(month + 1).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;

    const costsQuery = query(
        collection(db, "costs"),
        where("uid", "==", currentUser.uid),
        where("date", ">=", startDate),
        where("date", "<=", endDate)
    );

    costsUnsubscribe = onSnapshot(
        costsQuery,
        (snapshot) => {
            expenses.length = 0;
            snapshot.forEach((docSnap) => {
                const data = docSnap.data();
                if (data.date && typeof data.amount === "number") {
                    expenses.push({ date: data.date, amount: data.amount });
                }
            });
            generateCalendar();
        },
        (error) => {
            console.error("Error loading monthly costs:", error);
        }
    );
}

const calendarGrid = document.getElementById("calendarGrid");
const calendarTitle = document.getElementById("calendarTitle");
const currentMonthDisplay = document.getElementById("currentMonthDisplay");
const monthlyTotal = document.getElementById("monthlyTotal");
const transactionCount = document.getElementById("transactionCount");

let today = new Date();
let currentMonth = today.getMonth();
let currentYear = today.getFullYear();

let totalMonth = 0; 
let totalTransactions = 0;

const months = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
];

document.getElementById("prevMonth").onclick = () => {
    currentMonth--;
    if (currentMonth < 0) {
        currentMonth = 11;
        currentYear--;
    }
    loadMonthCosts(currentYear, currentMonth);
};

document.getElementById("nextMonth").onclick = () => {
    currentMonth++;
    if (currentMonth > 11) {
        currentMonth = 0;
        currentYear++;
    }
    loadMonthCosts(currentYear, currentMonth);
};

function generateCalendar() {
    calendarGrid.innerHTML = "";
    
    // Sync the topbar pill label and the big calendar title
    const formattedTitle = `${months[currentMonth]} ${currentYear}`;
    calendarTitle.innerHTML = formattedTitle;
    if (currentMonthDisplay) {
        currentMonthDisplay.innerHTML = formattedTitle; 
    }

    const firstDay = new Date(currentYear, currentMonth, 1).getDay();
    const daysInMonth = new Date(currentYear, currentMonth + 1, 0).getDate();
    const previousMonthDays = new Date(currentYear, currentMonth, 0).getDate();

    // Drop up to 2 leading "previous month" filler cells — this trims most
    // 31-day months down to 5 grid rows instead of 6, which is what makes
    // the whole calendar fit on one screen without scrolling. Trade-off:
    // the very first row's dates land 1-2 columns left of their true
    // weekday, since the Sun-Sat header above isn't shifted to match.
    const leadingDays = Math.max(0, firstDay - 2);

    totalMonth = 0; 
    totalTransactions = 0;

    for (let i = leadingDays; i > 0; i--) {
        const div = document.createElement("div");
        div.className = "calendar-day other-month";
        div.innerHTML = `
            <div class="day-number">${previousMonthDays - i + 1}</div>
            <div class="day-cost">-</div>
            <div class="day-text">Previous Month</div>
        `;
        calendarGrid.appendChild(div);
    }

    for (let day = 1; day <= daysInMonth; day++) {
        const dateString = `${currentYear}-${String(currentMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const dayExpenses = expenses.filter(e => e.date === dateString);
        const dayTotal = dayExpenses.reduce((a, b) => a + b.amount, 0);

        totalMonth += dayTotal;
        totalTransactions += dayExpenses.length;

        const card = document.createElement("div");
        card.className = "calendar-day";
        card.dataset.date = dateString;

        if (dayTotal > 0 && dayTotal <= 50) card.classList.add("low");
        if (dayTotal > 50 && dayTotal <= 150) card.classList.add("medium");
        if (dayTotal > 150) card.classList.add("high");

        if (day === today.getDate() && currentMonth === today.getMonth() && currentYear === today.getFullYear()) {
            card.classList.add("today");
        }

        card.innerHTML = `
            <div class="day-number">${day}</div>
            <div class="day-cost">RM ${dayTotal.toFixed(2)}</div>
            <div class="day-text" data-transactions="${dayExpenses.length}">
                ${dayExpenses.length} Transaction${dayExpenses.length != 1 ? "s" : ""}
            </div>
        `;
        calendarGrid.appendChild(card);
    }

    // Fill out to the next full row (multiple of 7) instead of always
    // padding to a fixed 42 (6 rows) — since leading days are now trimmed,
    // most months only need 35 cells (5 rows) total.
    const targetCellCount = Math.ceil(calendarGrid.children.length / 7) * 7;
    while (calendarGrid.children.length < targetCellCount) {
        const div = document.createElement("div");
        div.className = "calendar-day other-month";
        div.innerHTML = `
            <div class="day-number"></div>
            <div class="day-cost"></div>
            <div class="day-text"></div>
        `;
        calendarGrid.appendChild(div);
    }

    monthlyTotal.innerHTML = "RM " + totalMonth.toFixed(2);
    transactionCount.innerHTML = totalTransactions + " Transactions";
}

generateCalendar();

// ===============================
// UI EVENT LISTENERS & MODALS
// ===============================

document.addEventListener('DOMContentLoaded', () => {
    
    // --- 1. Topbar Flatpickr Calendar Initialization ---
    const dateInput = document.getElementById("dateInput");
    const calendarTrigger = document.getElementById("calendarTrigger");

    if (dateInput && calendarTrigger) {
        const fp = flatpickr(dateInput, {
            positionElement: calendarTrigger,
            dateFormat: "F Y",
            onChange: function(selectedDates) {
                if (selectedDates.length > 0) {
                    // Jump to the picked date in the big calendar
                    currentMonth = selectedDates[0].getMonth();
                    currentYear = selectedDates[0].getFullYear();
                    loadMonthCosts(currentYear, currentMonth);
                }
            }
        });

        calendarTrigger.addEventListener("click", () => {
            fp.open();
        });
    }

    // --- 2. Dashboard Navigation Logic ---
    const profileTrigger = document.getElementById("profileTrigger");
    const profileMenu = document.getElementById("profileMenu");
    const notificationBtn = document.getElementById("notificationBtn");
    const notificationPanel = document.getElementById("notificationPanel");

    profileTrigger?.addEventListener("click", (event) => {
        event.stopPropagation();
        if (profileMenu) profileMenu.hidden = !profileMenu.hidden;
    });

    notificationBtn?.addEventListener("click", (event) => {
        event.stopPropagation();
        if (notificationPanel) notificationPanel.hidden = !notificationPanel.hidden;
    });

    document.addEventListener("click", (event) => {
        if (profileMenu && !profileMenu.hidden && !profileMenu.contains(event.target) && !profileTrigger?.contains(event.target)) {
            profileMenu.hidden = true;
        }
        if (notificationPanel && !notificationPanel.hidden && !notificationPanel.contains(event.target) && event.target !== notificationBtn) {
            notificationPanel.hidden = true;
        }
    });

    document.querySelector(".logout-btn")?.addEventListener("click", () => {
        if (confirm("Are you sure you want to log out?")) {
            signOut(auth).then(() => {
                window.location.href = "Login.html";
            }).catch((error) => console.error("Logout error:", error));
        }
    });

    // --- 3. Settings Modal Logic ---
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
            
            pendingPhotoDataUrl = null;
            closeSettingsModal();
        } catch (error) {
            console.error("Error saving profile:", error);
            if (settingsStatus) settingsStatus.textContent = "Couldn't save changes — please try again.";
        }
    });

    // --- 4. Add Cost Modal Logic ---
    const costModal = document.getElementById('costModal');
    const costModalCloseBtn = document.getElementById('costModalCloseBtn');
    const costModalCancelBtn = document.getElementById('costModalCancelBtn');
    const costModalSaveBtn = document.getElementById('costModalSaveBtn');
    const costInput = document.getElementById('costInput');
    const costModalTitle = document.getElementById('costModalTitle');

    let selectedDayElement = null;

    calendarGrid.addEventListener('click', (e) => {
        const dayCard = e.target.closest('.calendar-day');
        
        if (dayCard && !dayCard.classList.contains('other-month')) {
            selectedDayElement = dayCard;

            const dateString = dayCard.dataset.date;
            const dayNumber = dayCard.querySelector('.day-number').innerText;
            const currentMonthStr = calendarTitle.innerText;
            costModalTitle.innerText = `Edit Cost: ${dayNumber} ${currentMonthStr}`;

            const existing = expenses.find((e) => e.date === dateString);
            costInput.value = existing ? existing.amount : '';

            costModal.removeAttribute('hidden');
            costInput.focus();
        }
    });

    const closeCostModal = () => {
        costModal.setAttribute('hidden', 'true');
        selectedDayElement = null;
        costInput.value = '';
    };

    costModalCloseBtn.addEventListener('click', closeCostModal);
    costModalCancelBtn.addEventListener('click', closeCostModal);

    costModalSaveBtn.addEventListener('click', async () => {
        if (!selectedDayElement || !currentUser) {
            closeCostModal();
            return;
        }

        const amount = parseFloat(costInput.value) || 0;
        const dateString = selectedDayElement.dataset.date;
        const docId = `${currentUser.uid}_${dateString}`;

        costModalSaveBtn.disabled = true;
        try {
            if (amount > 0) {
                await setDoc(doc(db, "costs", docId), {
                    uid: currentUser.uid,
                    date: dateString,
                    amount,
                    updated_at: new Date().toISOString()
                });
            } else {
                // Zeroing a day out removes the entry rather than storing a $0 row
                await deleteDoc(doc(db, "costs", docId));
            }
            // The onSnapshot listener from loadMonthCosts picks this up and
            // re-renders the calendar + totals automatically.
            closeCostModal();
        } catch (error) {
            console.error("Error saving cost:", error);
            alert("Couldn't save that cost — please try again.");
        } finally {
            costModalSaveBtn.disabled = false;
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