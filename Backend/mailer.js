// mailer.js
const nodemailer = require("nodemailer");

const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_APP_PASSWORD
  }
});

async function sendAlertEmail(toEmail, subject, message) {
  await transporter.sendMail({
    from: `"MyNutrient Alerts" <${process.env.EMAIL_USER}>`,
    to: toEmail,
    subject,
    text: message
  });
}

module.exports = { sendAlertEmail };