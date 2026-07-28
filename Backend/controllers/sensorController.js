const db = require("../firebase");
const admin = require("firebase-admin");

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