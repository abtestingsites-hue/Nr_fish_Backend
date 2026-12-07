import nodemailer from 'nodemailer';

function createTransporter() {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    return null;
  }
  return nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS
    }
  });
}

export const sendVerificationEmail = async (email, token) => {
  const url = `${process.env.CLIENT_URL}/verify-email?token=${token}`;
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`📧 [DEV EMAIL] Verification link for ${email}: ${url}`);
    return { sentVia: 'console-dev' };
  }

  await transporter.sendMail({
    to: email,
    subject: 'Verify your email address',
    html: `<p>Click <a href="${url}">here</a> to verify your email.</p>`
  });
  return { sentVia: 'smtp' };
};

export const sendAdmin2FAOtpEmail = async ({ email, otp }) => {
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`🔐 [ADMIN 2FA] 6-digit OTP for ${email}: ${otp}`);
    return { sentVia: 'console-dev' };
  }

  await transporter.sendMail({
    from: process.env.EMAIL_USER,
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
    `
  });
  return { sentVia: 'smtp' };
};

export const sendCustomerLoginOtpEmail = async ({ email, name = 'Customer', otp }) => {
  const transporter = createTransporter();
  if (!transporter) {
    console.log(`📧 [CUSTOMER LOGIN OTP -> EMAIL] To: ${email} | OTP: ${otp}`);
    return { sentVia: 'console-dev' };
  }

  await transporter.sendMail({
    from: process.env.EMAIL_USER,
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
    `
  });
  return { sentVia: 'smtp' };
};
