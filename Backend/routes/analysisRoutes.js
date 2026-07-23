const express = require("express");
const router = express.Router();
const { getGeminiRecommendation } = require("../controllers/analysisController");

router.get("/recommendation", getGeminiRecommendation);

module.exports = router;
