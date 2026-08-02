// ===============================================================
// One-off script: seeds a claimable "demo" device with realistic
// dummy sensor readings, so a lecturer/reviewer can log in, claim
// it from Device.html, and immediately see populated data on the
// Dashboard, Analysis, and Cost pages — no real ESP32 needed.
//
// Run from wherever "../firebase" resolves in your backend
// (same relative import used in analysisController.js) — adjust
// the require path below if you drop this file somewhere else.
//
// Usage:
//   node seedDummyDevice.js
//   node seedDummyDevice.js DEMO001 30 3
//   (device code)   (days back)   (readings per day)
// ===============================================================

const db = require("../firebase");
const admin = require("firebase-admin");

const DEVICE_ID = process.argv[2] || "DEMO001";
const DAYS_BACK = parseInt(process.argv[3], 10) || 30;
const READINGS_PER_DAY = parseInt(process.argv[4], 10) || 3;

// Realistic-ish ranges for a soil nutrient sensor demo
const RANGES = {
  soil_ph: [5.5, 7.2],
  moisture: [35, 85],
  soil_temp: [22, 31],
  nitrogen: [400, 1600],
  phosphorus: [300, 1200],
  potassium: [300, 1400],
  conductivity_ec: [200, 1800]
};

function randomInRange([min, max]) {
  return Math.round((Math.random() * (max - min) + min) * 100) / 100;
}

async function seed() {
  console.log(
    `Seeding demo device "${DEVICE_ID}" with ${DAYS_BACK} days x ${READINGS_PER_DAY} readings/day...`
  );

  // 1. Create/reset the authorized_devices doc so it's claimable.
  // isUsed:false + owner:"" is exactly what Device.html checks for
  // before it'll let someone claim a code.
  const deviceRef = db.collection("authorized_devices").doc(DEVICE_ID);
  await deviceRef.set({
    isUsed: false,
    owner: ""
  });
  console.log(`Device doc "${DEVICE_ID}" created/reset — unclaimed and ready.`);

  // 2. Fill its sensor_data subcollection with dummy readings, spread
  // across the requested number of past days.
  const BATCH_LIMIT = 400; // Firestore batch write cap is 500 ops
  let batch = db.batch();
  let opsInBatch = 0;
  let totalWritten = 0;

  const now = new Date();

  for (let dayOffset = DAYS_BACK - 1; dayOffset >= 0; dayOffset--) {
    for (let r = 0; r < READINGS_PER_DAY; r++) {
      const readingDate = new Date(now);
      readingDate.setDate(now.getDate() - dayOffset);

      // Spread readings through the day (e.g. ~08:00, ~16:00 for 2/day)
      const hour = Math.floor((24 / READINGS_PER_DAY) * r) + 1;
      readingDate.setHours(hour, Math.floor(Math.random() * 60), 0, 0);

      const reading = {
        soil_ph: randomInRange(RANGES.soil_ph),
        moisture: randomInRange(RANGES.moisture),
        soil_temp: randomInRange(RANGES.soil_temp),
        nitrogen: randomInRange(RANGES.nitrogen),
        phosphorus: randomInRange(RANGES.phosphorus),
        potassium: randomInRange(RANGES.potassium),
        conductivity_ec: randomInRange(RANGES.conductivity_ec),
        rain: Math.random() < 0.15, // ~15% of readings show rain
        battery: Math.round(60 + Math.random() * 40), // 60-100%
        wifi_strength: Math.round(-70 + Math.random() * 30), // rough dBm range
        created_at: admin.firestore.Timestamp.fromDate(readingDate)
      };

      const readingRef = deviceRef.collection("sensor_data").doc();
      batch.set(readingRef, reading);
      opsInBatch++;
      totalWritten++;

      if (opsInBatch >= BATCH_LIMIT) {
        await batch.commit();
        batch = db.batch();
        opsInBatch = 0;
      }
    }
  }

  if (opsInBatch > 0) {
    await batch.commit();
  }

  console.log(
    `Done — wrote ${totalWritten} dummy readings to authorized_devices/${DEVICE_ID}/sensor_data`
  );
  console.log(
    `Next: have the lecturer open Device.html -> Settings -> My Devices, and claim device code: ${DEVICE_ID}`
  );
}

seed()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("Seeding failed:", error);
    process.exit(1);
  });