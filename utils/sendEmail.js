import nodemailer from 'nodemailer';

function createTransporter() {
  const user = String(process.env.EMAIL_USER || process.env.SMTP_USER || '').trim();
  const rawPass = String(process.env.EMAIL_PASS || process.env.SMTP_PASS || '');
  const pass = rawPass.replace(/\s+/g, '').trim();

  if (!user || !pass) {
    return null;
  }

  if (process.env.SMTP_HOST) {
    const port = Number(process.env.SMTP_PORT || 587);
    return nodemailer.createTransport({
      host: process.env.SMTP_HOST.trim(),
      port,
      secure: port === 465,
      auth: { user, pass },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
  }

  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });
}

async function dispatchEmail({ to, subject, html, devLog }) {
  // 1. Resend HTTPS API (recommended on cloud hosts like Render if SMTP ports are restricted)
  const resendKey = String(process.env.RESEND_API_KEY || '').trim();
  if (resendKey) {
    const from =
      String(process.env.EMAIL_FROM || process.env.EMAIL_USER || '').trim() ||
      'NR Fish Market <onboarding@resend.dev>';
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from, to: [to], subject, html }),
    });
    const result = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(result?.message || `Email API failed (${resp.status})`);
    }
    return { sentVia: 'resend', id: result?.id };
  }

  // 2. Nodemailer SMTP (Gmail App Password or custom SMTP)
  const transporter = createTransporter();
  if (!transporter) {
    if (devLog) console.log(devLog);
    return { sentVia: 'console-dev' };
  }

  const from = String(process.env.EMAIL_FROM || process.env.EMAIL_USER || process.env.SMTP_USER).trim();
  await transporter.sendMail({ from, to, subject, html });
  return { sentVia: 'smtp' };
}

export const sendVerificationEmail = async (email, token) => {
  const url = `${process.env.CLIENT_URL}/verify-email?token=${token}`;
  return dispatchEmail({
    to: email,
    subject: 'Verify your email address',
    html: `<p>Click <a href="${url}">here</a> to verify your email.</p>`,
    devLog: `📧 [DEV EMAIL] Verification link for ${email}: ${url}`,
  });
};

export const sendAdmin2FAOtpEmail = async ({ email, otp }) => {
  return dispatchEmail({
    to: email,
    subject: 'NR Fish Market Admin — 2-Step Verification Code',
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 14px;">
        <h2 style="color: #0f3d2e; margin-top: 0;">Admin Two-Step Verification</h2>
        <p style="color: #475569; font-size: 14px;">Use the verification code below to complete your sign-in to the NR Fish Market Admin Portal:</p>
        <div style="background: #f0fdf4; border: 1px solid #86efac; border-radius: 10px; padding: 16px; text-align: center; font-size: 28px; font-weight: bold; letter-spacing: 6px; color: #0f3d2e; margin: 18px 0;">
          ${otp}
        </div>
        <p style="color: #64748b; font-size: 12px;">This code expires in 5 minutes. If you did not attempt to log in, please update your admin password immediately.</p>
      </div>
    `,
    devLog: `🔐 [ADMIN 2FA] 6-digit OTP for ${email}: ${otp}`,
  });
};

export const sendCustomerLoginOtpEmail = async ({ email, name = 'Customer', otp }) => {
  return dispatchEmail({
    to: email,
    subject: 'NR Fish Market — Your Login Verification OTP',
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 14px;">
        <h2 style="color: #0f3d2e; margin-top: 0;">NR Fish Market Sign-In OTP</h2>
        <p style="color: #475569; font-size: 14px;">Hi ${name}, enter this 6-digit verification code to complete your login:</p>
        <div style="background: #f0f9ff; border: 1px solid #7dd3fc; border-radius: 10px; padding: 16px; text-align: center; font-size: 28px; font-weight: bold; letter-spacing: 6px; color: #0c4a6e; margin: 18px 0;">
          ${otp}
        </div>
        <p style="color: #64748b; font-size: 12px;">This OTP expires in 5 minutes.</p>
      </div>
    `,
    devLog: `📧 [CUSTOMER LOGIN OTP -> EMAIL] To: ${email} | OTP: ${otp}`,
  });
};
