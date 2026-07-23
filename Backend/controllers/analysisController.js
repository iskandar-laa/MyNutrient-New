const db = require("../firebase");

function formatDateValue(value) {
  if (!value) return null;

  if (typeof value.toDate === "function") {
    return value.toDate().toISOString();
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  return value;
}

function safeNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isNaN(num) ? fallback : num;
}

function buildTrend(values) {
  if (!values.length) return "No trend data";
  const first = safeNumber(values[0]);
  const last = safeNumber(values[values.length - 1]);

  if (last > first) return "Increasing";
  if (last < first) return "Decreasing";
  return "Stable";
}

const getGeminiRecommendation = async (req, res) => {
  try {
    const snapshot = await db
      .collection("sensor_data")
      .orderBy("created_at", "desc")
      .limit(7)
      .get();

    if (snapshot.empty) {
      return res.status(404).json({
        error: "No sensor data found for analysis"
      });
    }

    const history = snapshot.docs
      .map((doc) => {
        const data = doc.data();
        return {
          id: doc.id,
          soil_ph: safeNumber(data.soil_ph),
          moisture: safeNumber(data.moisture),
          soil_temp: safeNumber(data.soil_temp),
          nitrogen: safeNumber(data.nitrogen),
          phosphorus: safeNumber(data.phosphorus),
          latitude: data.latitude ?? null,
          longitude: data.longitude ?? null,
          created_at: formatDateValue(data.created_at)
        };
      })
      .reverse();

    const latest = history[history.length - 1];

    const summary = {
      daysCollected: history.length,
      latest,
      trends: {
        soil_ph: buildTrend(history.map((item) => item.soil_ph)),
        moisture: buildTrend(history.map((item) => item.moisture)),
        soil_temp: buildTrend(history.map((item) => item.soil_temp)),
        nitrogen: buildTrend(history.map((item) => item.nitrogen)),
        phosphorus: buildTrend(history.map((item) => item.phosphorus))
      }
    };

    const prompt = `
You are an agriculture decision-support assistant for a student final year project.

Use the provided last 7 daily sensor readings to produce a SAFE, practical fertilizer recommendation.
Do not claim certainty. Use cautious language like "recommended", "suggested", or "consider".
Focus on fertilizer guidance based on:
- soil pH
- moisture
- soil temperature
- nitrogen
- phosphorus
- day-by-day trend

Return ONLY valid JSON with this exact structure:
{
  "overall_summary": "string",
  "fertilizer_recommendation": {
    "recommended_type": "string",
    "recommended_quantity": "string",
    "application_timing": "string",
    "reasoning": "string"
  },
  "cost_advice": "string",
  "risk_alert": "string",
  "daily_insight": [
    {
      "date": "string",
      "insight": "string"
    }
  ]
}

Important:
- Keep the output short and practical.
- Do not mention being an AI.
- If data suggests imbalance, recommend balanced fertilizer or specific nutrient focus.
- If the data is too limited, say monitoring should continue.

Sensor summary:
${JSON.stringify(summary, null, 2)}

Daily sensor history:
${JSON.stringify(history, null, 2)}
`.trim();

    const geminiResponse = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent?key=" +
        process.env.GEMINI_API_KEY,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [{ text: prompt }]
            }
          ],
          generationConfig: {
            response_mime_type: "application/json"
          }
        })
      }
    );

    const geminiData = await geminiResponse.json();

    if (!geminiResponse.ok) {
      console.error("Gemini API error:", geminiData);
      return res.status(500).json({
        error: "Failed to get Gemini recommendation"
      });
    }

    const rawText =
      geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "";

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (parseError) {
      console.error("Gemini JSON parse error:", parseError, rawText);
      return res.status(500).json({
        error: "Gemini returned invalid JSON"
      });
    }

    res.json({
      source_days: history.length,
      latest_data: latest,
      trend_summary: summary.trends,
      ai_recommendation: parsed
    });
  } catch (error) {
    console.error("Analysis recommendation error:", error);
    res.status(500).json({
      error: "Failed to generate fertilizer recommendation"
    });
  }
};

module.exports = {
  getGeminiRecommendation
};