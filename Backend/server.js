// server.js
const express = require("express");
const cors = require("cors");
require("dotenv").config();

// Routes
const sensorRoutes = require("./routes/sensorRoutes");
const weatherRoutes = require("./routes/weatherRoutes");
const analysisRoutes = require("./routes/analysisRoutes");

const app = express();

app.use(cors());
app.use(express.json());

// Routes
app.use("/api/sensors", sensorRoutes);
app.use("/api/weather", weatherRoutes);
app.use("/api/analysis", analysisRoutes);

// Root endpoint
app.get("/", (req, res) => {
  res.json({
    message: "MyNutrient backend with Firebase and Gemini is running"
  });
});

// Catch-all 404
app.use((req, res) => {
  res.status(404).json({
    error: "Route not found"
  });
});

// Error handler
app.use((err, req, res, next) => {
  console.error("Server error:", err);
  res.status(500).json({
    error: "Internal server error"
  });
});

// Port
const PORT = process.env.PORT || 5000;


app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`You can POST ESP32 NPK + Rain data to http://172.20.10.3:${PORT}/api/sensors`);
});