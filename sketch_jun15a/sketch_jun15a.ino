#include <WiFi.h>
#include <HTTPClient.h>

#define mySerial Serial2
#define RAIN_PIN 4    // D0 rain sensor connected to GPIO4

// ---- WiFi credentials ----
const char* ssid = "isss";
const char* password = "isslanii";

// ---- Node.js server endpoint (Make sure this matches your PC's current IPv4 address) ----
const char* serverUrl = "http://172.20.10.3:5000/api/sensors";

// ---- Device identity, used by the app to match this board to your account
// and to track live/offline status. Must match the deviceCode shown in
// the app's Device page. ----
const char* DEVICE_CODE = "ESP32-001";

void setup() {
  Serial.begin(9600);
  mySerial.begin(4800, SERIAL_8N1, 16, 17);

  pinMode(RAIN_PIN, INPUT);

  Serial.println("NPK + Rain Sensor + WiFi Upload");
  Serial.println("=====================");

  WiFi.begin(ssid, password);
  Serial.print("Connecting to WiFi");
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.println("\nConnected! IP: " + WiFi.localIP().toString());
}

void loop() {
  // ---- Ensure WiFi is active before proceeding (prevents dropouts during the 15-min interval) ----
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("WiFi connection lost. Reconnecting...");
    WiFi.begin(ssid, password);
    unsigned long startAttemptTime = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - startAttemptTime < 10000) {
      delay(500);
      Serial.print(".");
    }
    if (WiFi.status() == WL_CONNECTED) {
      Serial.println("\nReconnected! IP: " + WiFi.localIP().toString());
    }
  }

  // ---- RS485 sensor read ----
  byte queryData[] = {0x01, 0x03, 0x00, 0x00, 0x00, 0x07, 0x04, 0x08};
  byte receivedData[19];

  while (mySerial.available()) mySerial.read();

  mySerial.write(queryData, sizeof(queryData));
  delay(1000);

  bool gotSensorData = false;
  float moisture = 0, temp = 0, ph = 0;
  int ec = 0, n = 0, p = 0, k = 0;

  if (mySerial.available() >= 19) {
    mySerial.readBytes(receivedData, 19);

    moisture = ((receivedData[3] << 8) | receivedData[4]) / 10.0;
    temp     = ((receivedData[5] << 8) | receivedData[6]) / 10.0;
    ec       = (receivedData[7] << 8) | receivedData[8];
    ph       = ((receivedData[9] << 8) | receivedData[10]) / 10.0;
    n        = (receivedData[11] << 8) | receivedData[12];
    p        = (receivedData[13] << 8) | receivedData[14];
    k        = (receivedData[15] << 8) | receivedData[16];

    gotSensorData = true;

    Serial.print("Soil Moisture: "); Serial.print(moisture); Serial.println(" %");
    Serial.print("Soil Temp: "); Serial.print(temp); Serial.println(" °C");
    Serial.print("Soil Conductivity EC: "); Serial.print(ec); Serial.println(" uS/cm");
    Serial.print("Soil pH: "); Serial.print(ph); Serial.println(" pH");
    Serial.print("Nitrogen: "); Serial.print(n); Serial.println(" mg/kg");
    Serial.print("Phosphorus: "); Serial.print(p); Serial.println(" mg/kg");
    Serial.print("Potassium: "); Serial.print(k); Serial.println(" mg/kg");
  } else {
    Serial.println("No data from RS485 sensor");
  }

  // ---- Rain Sensor read ----
  int rainState = digitalRead(RAIN_PIN);
  bool isRaining = (rainState == LOW); // LOW = raining, based on your logic
  Serial.println(isRaining ? "Rain Sensor: Raining" : "Rain Sensor: No rain");

  Serial.println("-------------------");

  // ---- Send to Node.js server ----
  if (gotSensorData) {
    if (WiFi.status() == WL_CONNECTED) {
      HTTPClient http;
      http.begin(serverUrl);
      http.addHeader("Content-Type", "application/json");

      int rssi = WiFi.RSSI(); // WiFi signal strength in dBm, e.g. -60 (good) to -90 (weak)

      String payload = "{";
      payload += "\"device_code\":\"" + String(DEVICE_CODE) + "\",";
      payload += "\"wifi_rssi\":" + String(rssi) + ",";
      payload += "\"soil_ph\":" + String(ph, 2) + ",";
      payload += "\"moisture\":" + String(moisture, 2) + ",";
      payload += "\"soil_temp\":" + String(temp, 2) + ",";
      payload += "\"conductivity_ec\":" + String(ec) + ",";
      payload += "\"nitrogen\":" + String(n) + ",";
      payload += "\"phosphorus\":" + String(p) + ",";
      payload += "\"potassium\":" + String(k) + ",";
      payload += "\"rain\":" + String(isRaining ? 1 : 0);
      payload += "}";

      Serial.println("Sending: " + payload);

      int httpResponseCode = http.POST(payload);

      if (httpResponseCode > 0) {
        String response = http.getString();
        Serial.println("Server response (" + String(httpResponseCode) + "): " + response);
      } else {
        Serial.println("POST failed, error: " + String(httpResponseCode));
      }

      http.end();
    } else {
      Serial.println("WiFi disconnected, skipping upload");
    }
  } else {
    Serial.println("Skipping upload — no valid sensor reading this cycle");
  }

  // ---- Wait for 15 minutes before uploading again (900,000 milliseconds) ----
  delay(900000);
}
