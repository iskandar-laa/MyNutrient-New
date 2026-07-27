const getWeatherDescription = (code) => {
  const weatherCodes = {
    0: "Clear",
    1: "Mainly Clear",
    2: "Partly Cloudy",
    3: "Cloudy",
    45: "Fog",
    48: "Depositing Rime Fog",
    51: "Light Drizzle",
    53: "Moderate Drizzle",
    55: "Dense Drizzle",
    61: "Slight Rain",
    63: "Moderate Rain",
    65: "Heavy Rain",
    71: "Slight Snow",
    73: "Moderate Snow",
    75: "Heavy Snow",
    80: "Rain Showers",
    81: "Moderate Showers",
    82: "Violent Showers",
    95: "Thunderstorm"
  };

  return weatherCodes[code] || "Unknown";
};

const getWeatherByLocation = async (req, res) => {
  try {
    const { lat, lon } = req.query;

    if (!lat || !lon) {
      return res.status(400).json({
        error: "Latitude and longitude are required"
      });
    }

    const latitude = Number(lat);
    const longitude = Number(lon);

    if (Number.isNaN(latitude) || Number.isNaN(longitude)) {
      return res.status(400).json({
        error: "Latitude and longitude must be valid numbers"
      });
    }

    const url = `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current=temperature_2m,weather_code,wind_speed_10m&timezone=auto`;

    const response = await fetch(url);
    const data = await response.json();

    if (!response.ok || !data.current) {
      return res.status(500).json({
        error: "Weather data not available"
      });
    }

    res.json({
      latitude,
      longitude,
      temperature: data.current.temperature_2m,
      wind_speed: data.current.wind_speed_10m,
      weather_code: data.current.weather_code,
      weather_description: getWeatherDescription(data.current.weather_code),
      time: data.current.time
    });
  } catch (error) {
    console.error("Weather fetch error:", error.message);
    console.error("Error cause:", error.cause);
    console.error("Full error object:", error);
    res.status(500).json({
      error: "Failed to fetch weather data"
    });
  }
};

module.exports = { getWeatherByLocation };