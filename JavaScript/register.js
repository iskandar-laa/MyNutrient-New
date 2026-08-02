import { auth, db } from "./Firebase.js";
import { 
    createUserWithEmailAndPassword, 
    GoogleAuthProvider, 
    signInWithPopup,
    signOut,
    deleteUser,
    getAdditionalUserInfo
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { 
    doc, 
    getDoc, 
    updateDoc, 
    setDoc,
    serverTimestamp 
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

const deviceModal = document.getElementById('deviceModal');
const modalConfirmBtn = document.getElementById('modalConfirmBtn');
const closeModal = document.getElementById('closeModal');
let currentProvider = null;

// --- 1. SOCIAL SIGN-UP INITIALIZATION ---
document.getElementById('googleSignUpBtn')?.addEventListener('click', () => {
    currentProvider = new GoogleAuthProvider();
    deviceModal.style.display = "flex"; // Use flex to center if your CSS supports it
});

if(closeModal) closeModal.onclick = () => { deviceModal.style.display = "none"; };

// This handles the ACTUAL login after the user provides a device code in the modal
modalConfirmBtn?.addEventListener('click', async () => {
    const code = document.getElementById('modalDeviceInput').value;
    if (!code) return alert("Please enter your Device Code.");

    try {
        // Sign in FIRST — the device-code read below needs to run as an
        // authenticated request (Firestore rules require auth to read
        // authorized_devices), so checking it before sign-in always fails
        // with "Missing or insufficient permissions".
        const result = await signInWithPopup(auth, currentProvider);
        const user = result.user;
        const { isNewUser } = getAdditionalUserInfo(result) || {};

        // Check if device exists in Firestore
        const deviceRef = doc(db, "authorized_devices", code);
        const deviceSnap = await getDoc(deviceRef);

        if (!deviceSnap.exists() || deviceSnap.data().isUsed) {
            if (isNewUser) {
                // Safe to delete — this account didn't exist before this click
                await deleteUser(user).catch((e) => console.error("Rollback failed:", e));
            } else {
                // This Google account already existed — don't touch it, just sign out
                await signOut(auth).catch(() => {});
            }
            return alert(
                !deviceSnap.exists()
                    ? "Device Code not found!"
                    : "This Device Code is already linked to another account."
            );
        }

        // Mark device as used
        await updateDoc(deviceRef, { isUsed: true, owner: user.uid });

        // Only (re)write the profile doc for brand-new sign-ups — an
        // existing account clicking this by mistake shouldn't have their
        // profile overwritten
        if (isNewUser) {
            await setDoc(doc(db, "users", user.uid), {
                fullName: user.displayName || "New Farmer",
                email: user.email,
                profilePic: user.photoURL || "",
                deviceCode: code,
                soilPh: 7.0,
                soilType: "Loamy",
                createdAt: serverTimestamp()
            });
        }

        window.location.href = "Dashboard.html";
    } catch (error) {
        console.error(error);
        alert("Error: " + error.message);
    }
});

// --- 2. EMAIL REGISTRATION ---
document.getElementById('registerBtn')?.addEventListener('click', async () => {
    const fullName = document.getElementById('regFullName')?.value; // Fixed ID
    const email = document.getElementById('regEmail').value;
    const password = document.getElementById('regPassword').value;
    const confirmPassword = document.getElementById('confirmPassword').value;
    const code = document.getElementById('deviceCode').value;

    if (password !== confirmPassword) return alert("Passwords do not match!");
    if (!fullName || !code) return alert("Please fill in all fields.");

    let user = null;
    try {
        // Create the account FIRST — the device-code read below needs to run
        // as an authenticated request (Firestore rules require auth to read
        // authorized_devices), so checking it before sign-up always fails
        // with "Missing or insufficient permissions".
        const userCredential = await createUserWithEmailAndPassword(auth, email, password);
        user = userCredential.user;

        const deviceRef = doc(db, "authorized_devices", code);
        const deviceSnap = await getDoc(deviceRef);

        if (!deviceSnap.exists() || deviceSnap.data().isUsed) {
            // createUserWithEmailAndPassword always creates a brand-new
            // account (it fails if the email is already taken), so it's
            // always safe to roll this one back on an invalid code —
            // otherwise a bad code would leave an orphaned, device-less account.
            await deleteUser(user).catch((e) => console.error("Rollback failed:", e));
            return alert("Invalid or already used Device Code.");
        }

        await updateDoc(deviceRef, { isUsed: true, owner: user.uid });
        
        await setDoc(doc(db, "users", user.uid), {
            fullName: fullName,
            email: user.email,
            deviceCode: code,
            soilPh: 6.8, 
            createdAt: serverTimestamp()
        });

        window.location.href = "Dashboard.html";
    } catch (error) {
        if (user) await deleteUser(user).catch(() => {});
        alert("Error: " + error.message);
    }
});