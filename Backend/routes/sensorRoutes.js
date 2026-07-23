// routes/sensorRoutes.js
const express = require("express");
const router = express.Router();

// Import controller functions
const {
  addSensorData,
  getLatestSensorData,
  getSensorHistory
} = require("../controllers/sensorController");

// POST endpoint untuk hantar data sensor
router.post("/", addSensorData);

// GET endpoint untuk data sensor terbaru
router.get("/latest", getLatestSensorData);

// GET endpoint untuk sejarah data sensor
router.get("/history", getSensorHistory);

module.exports = router;