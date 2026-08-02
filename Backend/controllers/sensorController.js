const db = require("../firebase");
const admin = require("firebase-admin");
const { sendAlertEmail } = require("../mailer");

const toNumberOrNull = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isNaN(num) ? null : num;
};

const formatSensorDoc = (doc) => {
  const data = doc.data();

  return {
    id: doc.id,
    device_code: data.device_code ?? null,
    soil_ph: data.soil_ph ?? 0,
    moisture: data.moisture ?? 0,
    soil_temp: data.soil_temp ?? 0,
    soilTemp: data.soil_temp ?? 0, // frontend compatibility
    conductivity_ec: data.conductivity_ec ?? 0,
    nitrogen: data.nitrogen ?? 0,
    phosphorus: data.phosphorus ?? 0,
    potassium: data.potassium ?? 0,
    rain: data.rain ?? 0,
    latitude: data.latitude ?? null,
    longitude: data.longitude ?? null,
    created_at: data.created_at ?? null
  };
};

// Don't re-send the same alert more than once every 30 minutes, even if
// every incoming reading still meets the condition (e.g. it keeps raining).
const ALERT_EMAIL_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * Checks a saved reading against the same alert conditions the frontend's
 * notification bell uses (rain, low pH). If any are active and we haven't
 * already emailed this device recently, looks up the claiming user's email
 * (stored on their users/{uid} doc at registration) and sends an alert.
 *
 * Runs fire-and-forget after the reading is saved — a failure here should
 * never fail the sensor-data request itself.
 */
async function checkAndSendAlertEmail(deviceCode, reading) {
  const alerts = [];

  if (reading.rain) {
    alerts.push("Rain has been detected at your device's location.");
  }
  if (reading.soil_ph !== null && reading.soil_ph !== undefined && reading.soil_ph < 6.0) {
    alerts.push(`Soil pH is low (${reading.soil_ph}) — too acidic.`);
  }

  const alertStateRef = db.collection("alert_state").doc(deviceCode);

  if (alerts.length === 0) {
    // Conditions cleared — reset the cooldown so the *next* time an alert
    // triggers, it emails right away instead of waiting out the old window.
    await alertStateRef.delete().catch(() => {});
    return;
  }

  const stateSnap = await alertStateRef.get();
  const lastEmailAt = stateSnap.exists ? stateSnap.data().lastEmailAt?.toMillis?.() : null;

  if (lastEmailAt && Date.now() - lastEmailAt < ALERT_EMAIL_COOLDOWN_MS) {
    return; // already alerted recently for this device — skip
  }

  // Find who owns this device, and their email
  const deviceSnap = await db.collection("authorized_devices").doc(deviceCode).get();
  const ownerUid = deviceSnap.exists ? deviceSnap.data().owner : null;
  if (!ownerUid) {
    console.warn(`Alert email skipped: device ${deviceCode} has no owner`);
    return;
  }

  const userSnap = await db.collection("users").doc(ownerUid).get();
  const ownerEmail = userSnap.exists ? userSnap.data().email : null;
  if (!ownerEmail) {
    console.warn(`Alert email skipped: no email on file for user ${ownerUid}`);
    return;
  }

  const subject = `MyNutrient Alert — ${deviceCode}`;
  const message =
    `Your device ${deviceCode} triggered the following alert(s):\n\n` +
    alerts.map((a) => `- ${a}`).join("\n") +
    `\n\nCheck your dashboard for full details.`;

  await sendAlertEmail(ownerEmail, subject, message);

  // Record that we just emailed, so the cooldown above applies going forward
  await alertStateRef.set({ lastEmailAt: admin.firestore.FieldValue.serverTimestamp() });
}

const addSensorData = async (req, res) => {
  try {
    const {
      soil_ph,
      moisture,
      soil_temp,
      conductivity_ec,
      nitrogen,
      phosphorus,
      potassium,
      rain,
      latitude,
      longitude,
      device_code,
      wifi_rssi
    } = req.body;

    const parsedSoilPh = toNumberOrNull(soil_ph);
    const parsedMoisture = toNumberOrNull(moisture);
    const parsedSoilTemp = toNumberOrNull(soil_temp);
    const parsedEC = toNumberOrNull(conductivity_ec);
    const parsedNitrogen = toNumberOrNull(nitrogen);
    const parsedPhosphorus = toNumberOrNull(phosphorus);
    const parsedPotassium = toNumberOrNull(potassium);
    const parsedRain = toNumberOrNull(rain); // 0 = not raining, 1 = raining
    const parsedLatitude = toNumberOrNull(latitude);
    const parsedLongitude = toNumberOrNull(longitude);

    if (parsedSoilPh === null || parsedMoisture === null || parsedSoilTemp === null) {
      return res.status(400).json({
        error: "soil_ph, moisture, and soil_temp are required and must be valid numbers"
      });
    }

    if (!device_code) {
      return res.status(400).json({
        error: "device_code is required — every reading must be tied to a device"
      });
    }

    const newData = {
      device_code,
      soil_ph: parsedSoilPh,
      moisture: parsedMoisture,
      soil_temp: parsedSoilTemp,
      conductivity_ec: parsedEC ?? 0,
      nitrogen: parsedNitrogen ?? 0,
      phosphorus: parsedPhosphorus ?? 0,
      potassium: parsedPotassium ?? 0,
      rain: parsedRain ?? 0,
      latitude: parsedLatitude,
      longitude: parsedLongitude,
      created_at: new Date()
    };

    const docRef = await db
      .collection("authorized_devices")
      .doc(device_code)
      .collection("sensor_data")
      .add(newData);

    // Keep device_status live for the Device page — same device_code the
    // ESP32 sends, matched against the deviceCode registered in the app.
    // A failure here shouldn't fail the whole request; the sensor reading
    // itself already saved successfully above.
    if (device_code) {
      try {
        await db.collection("device_status").doc(device_code).set(
          {
            device_code,
            wifi_rssi: toNumberOrNull(wifi_rssi),
            last_seen: admin.firestore.FieldValue.serverTimestamp()
          },
          { merge: true }
        );
      } catch (statusError) {
        console.error("Error updating device_status:", statusError);
      }
    }

    // Fire off an alert email if this reading warrants one (rain / low pH).
    // Not awaited on purpose — email delivery shouldn't delay or fail the
    // response back to the ESP32, which already got its data saved above.
    checkAndSendAlertEmail(device_code, newData).catch((error) => {
      console.error("Error checking/sending alert email:", error);
    });

    res.status(201).json({
      message: "Sensor data saved successfully",
      id: docRef.id,
      data: newData
    });
  } catch (error) {
    console.error("Error adding sensor data:", error);
    res.status(500).json({
      error: "Failed to save sensor data"
    });
  }
};

const getLatestSensorData = async (req, res) => {
  try {
    const { device_code } = req.query;

    if (!device_code) {
      return res.status(400).json({
        error: "device_code query param is required"
      });
    }

    const snapshot = await db
      .collection("authorized_devices")
      .doc(device_code)
      .collection("sensor_data")
      .orderBy("created_at", "desc")
      .limit(1)
      .get();

    if (snapshot.empty) {
      return res.status(404).json({
        error: "No sensor data found"
      });
    }

    const latestDoc = snapshot.docs[0];
    res.json(formatSensorDoc(latestDoc));
  } catch (error) {
    console.error("Error fetching latest sensor data:", error);
    res.status(500).json({
      error: "Failed to fetch latest sensor data"
    });
  }
};

const getSensorHistory = async (req, res) => {
  try {
    const limit = Number(req.query.limit) || 20;
    const { device_code } = req.query;

    if (!device_code) {
      return res.status(400).json({
        error: "device_code query param is required"
      });
    }

    const snapshot = await db
      .collection("authorized_devices")
      .doc(device_code)
      .collection("sensor_data")
      .orderBy("created_at", "desc")
      .limit(limit)
      .get();

    const history = snapshot.docs.map(formatSensorDoc).reverse();

    res.json(history);
  } catch (error) {
    console.error("Error fetching sensor history:", error);
    res.status(500).json({
      error: "Failed to fetch sensor history"
    });
  }
};

module.exports = {
  addSensorData,
  getLatestSensorData,
  getSensorHistory
};