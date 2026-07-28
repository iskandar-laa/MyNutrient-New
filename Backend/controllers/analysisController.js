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

function toDateKey(isoString) {
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().split("T")[0]; // YYYY-MM-DD
}

/**
 * Collapses raw sensor readings (which can be many per day) into one
 * averaged row per calendar day. This keeps the history sized sanely for a
 * month-long range (~30 rows instead of hundreds) and gives Gemini exactly
 * one row per day to write a daily_insight entry for.
 */
function aggregateByDay(readings) {
  const byDay = new Map();

  readings.forEach((r) => {
    const dateKey = toDateKey(r.created_at);
    if (!dateKey) return;

    if (!byDay.has(dateKey)) {
      byDay.set(dateKey, {
        date: dateKey,
        count: 0,
        soil_ph: 0,
        moisture: 0,
        soil_temp: 0,
        nitrogen: 0,
        phosphorus: 0,
        latitude: r.latitude,
        longitude: r.longitude
      });
    }

    const day = byDay.get(dateKey);
    day.count += 1;
    day.soil_ph += r.soil_ph;
    day.moisture += r.moisture;
    day.soil_temp += r.soil_temp;
    day.nitrogen += r.nitrogen;
    day.phosphorus += r.phosphorus;
    // Keep the most recent reading's location for the day (readings arrive
    // in ascending order, so the last one processed is the latest)
    day.latitude = r.latitude;
    day.longitude = r.longitude;
  });

  return Array.from(byDay.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((day) => ({
      date: day.date,
      readings_count: day.count,
      soil_ph: Number((day.soil_ph / day.count).toFixed(2)),
      moisture: Number((day.moisture / day.count).toFixed(2)),
      soil_temp: Number((day.soil_temp / day.count).toFixed(2)),
      nitrogen: Number((day.nitrogen / day.count).toFixed(2)),
      phosphorus: Number((day.phosphorus / day.count).toFixed(2)),
      latitude: day.latitude,
      longitude: day.longitude
    }));
}

const getGeminiRecommendation = async (req, res) => {
  try {
    const { start, end } = req.query;

    // Default to the last 30 days if the frontend didn't pass a range
    const endDate = end ? new Date(end) : new Date();
    const startDate = start
      ? new Date(start)
      : new Date(endDate.getTime() - 30 * 24 * 60 * 60 * 1000);

    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      return res.status(400).json({ error: "Invalid start/end date" });
    }

    const snapshot = await db
      .collection("sensor_data")
      .where("created_at", ">=", startDate)
      .where("created_at", "<=", endDate)
      .orderBy("created_at", "asc")
      .limit(1000) // safety cap so an unusually wide range can't blow up the prompt
      .get();

    if (snapshot.empty) {
      return res.status(404).json({
        error: "No sensor data found for analysis"
      });
    }

    const rawReadings = snapshot.docs.map((doc) => {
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
    });

    // One averaged row per calendar day (instead of one row per raw
    // reading) — this is what lets daily_insight scale to a whole month
    // instead of being capped at a handful of entries.
    const history = aggregateByDay(rawReadings);

    const latest = history[history.length - 1];

    const summary = {
      daysCollected: history.length,
      readingsCollected: rawReadings.length,
      rangeStart: startDate.toISOString(),
      rangeEnd: endDate.toISOString(),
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

Use the provided daily sensor readings (${history.length} day(s), from ${summary.rangeStart} to ${summary.rangeEnd}) to produce a SAFE, practical fertilizer recommendation.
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
- Provide one daily_insight entry for EACH day present in the daily sensor history below (not just a sample) — with ${history.length} day(s) of data, return ${history.length} daily_insight entries.
- Keep each insight short and practical.
- Do not mention being an AI.
- If data suggests imbalance, recommend balanced fertilizer or specific nutrient focus.
- If the data is too limited, say monitoring should continue.

Sensor summary:
${JSON.stringify(summary, null, 2)}

Daily sensor history (one averaged row per day):
${JSON.stringify(history, null, 2)}
`.trim();

   const geminiResponse = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent?key=" +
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
      source_readings: rawReadings.length,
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