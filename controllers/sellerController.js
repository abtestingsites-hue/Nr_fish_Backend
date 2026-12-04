import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { pool } from '../configs/db.js';
import { sendAdmin2FAOtpEmail } from '../utils/sendEmail.js';
import {
    isAuthorizedAdminEmail,
    isAuthorizedBillingEmail,
    verifyGoogleIdToken
} from '../utils/googleAuth.js';

let admin2FATableReady = false;
async function ensureAdmin2FATable() {
    if (admin2FATableReady) return;
    await pool.query(`
        CREATE TABLE IF NOT EXISTS admin_2fa_codes (
            id SERIAL PRIMARY KEY,
            email TEXT NOT NULL,
            otp_hash TEXT NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            is_used BOOLEAN DEFAULT FALSE,
            created_at TIMESTAMPTZ DEFAULT NOW()
        );
    `);
    admin2FATableReady = true;
}

async function issueAdmin2FAChallenge(email) {
    await ensureAdmin2FATable();
    const otp = String(Math.floor(100000 + Math.random() * 900000));
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

    await pool.query(`UPDATE admin_2fa_codes SET is_used = TRUE WHERE email = $1 AND is_used = FALSE`, [email]);
    await pool.query(
        `INSERT INTO admin_2fa_codes (email, otp_hash, expires_at) VALUES ($1, $2, $3)`,
        [email, otpHash, expiresAt]
    );

    const delivery = await sendAdmin2FAOtpEmail({ email, otp });
    const challengeToken = jwt.sign(
        { email, purpose: 'SELLER_2FA' },
        process.env.JWT_SECRET,
        { expiresIn: '5m' }
    );

    const isDevNoSmtp = process.env.NODE_ENV !== 'production' && delivery.sentVia !== 'smtp';
    return { challengeToken, delivery, ...(isDevNoSmtp ? { devOtp: otp } : {}) };
}

// Login seller Step 1 (Password + 2FA Challenge) : /api/seller/login
export async function sellerLogin(req, res) {
    try {
        const { email, password } = req.body;

        if (password === process.env.SELLER_PASSWORD && email === process.env.SELLER_EMAIL) {
            const challenge = await issueAdmin2FAChallenge(email);
            return res.json({
                success: true,
                requiresTwoStep: true,
                challengeToken: challenge.challengeToken,
                deliveryChannel: challenge.delivery.sentVia === 'smtp' ? 'email' : 'local-dev',
                ...(challenge.devOtp ? { devOtp: challenge.devOtp } : {}),
                message: 'Password verified. Enter the 6-digit 2-Step Verification code.'
            });
        }

        return res.json({ success: false, message: "Invalid Credentials" });
    } catch (error) {
        console.log(error.message);
        res.json({ success: false, message: error.message });
    }
}

// Login seller Step 2 (Verify 6-digit OTP & Issue Cookie) : /api/seller/verify-2fa
export async function verifySeller2FA(req, res) {
    try {
        await ensureAdmin2FATable();
        const { challengeToken, otp } = req.body;
        if (!challengeToken || !otp) {
            return res.status(400).json({ success: false, message: 'Verification code and challenge token are required.' });
        }

        let decoded;
        try {
            decoded = jwt.verify(challengeToken, process.env.JWT_SECRET);
        } catch {
            return res.status(401).json({ success: false, message: '2FA session expired. Please sign in again.' });
        }

        if (decoded.purpose !== 'SELLER_2FA' || !isAuthorizedAdminEmail(decoded.email)) {
            return res.status(403).json({ success: false, message: 'Invalid 2FA challenge.' });
        }

        const codeRes = await pool.query(
            `SELECT id, otp_hash
             FROM admin_2fa_codes
             WHERE email = $1 AND is_used = FALSE AND expires_at > NOW()
             ORDER BY created_at DESC
             LIMIT 1`,
            [decoded.email]
        );

        if (codeRes.rows.length === 0) {
            return res.status(400).json({ success: false, message: 'Verification code expired. Please resend a new code.' });
        }

        const record = codeRes.rows[0];
        const isMatch = await bcrypt.compare(String(otp).trim(), record.otp_hash);
        if (!isMatch) {
            return res.status(400).json({ success: false, message: 'Incorrect 6-digit verification code.' });
        }

        await pool.query(`UPDATE admin_2fa_codes SET is_used = TRUE WHERE id = $1`, [record.id]);

        const token = jwt.sign({ email: decoded.email }, process.env.JWT_SECRET, { expiresIn: '7d' });
        res.cookie('sellerToken', token, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'strict',
            maxAge: 7 * 24 * 60 * 60 * 1000,
        });

        return res.json({ success: true, message: '2-Step Verification passed. Logged In!' });
    } catch (error) {
        console.log(error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
}

// Resend Admin 2FA Code : /api/seller/resend-2fa
export async function resendSeller2FA(req, res) {
    try {
        const { challengeToken } = req.body;
        if (!challengeToken) {
            return res.status(400).json({ success: false, message: 'Missing challenge session.' });
        }
        let decoded;
        try {
            decoded = jwt.verify(challengeToken, process.env.JWT_SECRET);
        } catch {
            return res.status(401).json({ success: false, message: 'Session expired. Please enter credentials again.' });
        }

        if (decoded.purpose !== 'SELLER_2FA' || !isAuthorizedAdminEmail(decoded.email)) {
            return res.status(403).json({ success: false, message: 'Invalid session.' });
        }

        const challenge = await issueAdmin2FAChallenge(decoded.email);
        return res.json({
            success: true,
            challengeToken: challenge.challengeToken,
            ...(challenge.devOtp ? { devOtp: challenge.devOtp } : {}),
            message: 'New 6-digit verification code generated.'
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
}

// Admin Google OAuth Login (Step 1 verified by Google -> Triggers Step 2 2FA) : /api/seller/google-login
export async function googleSellerLogin(req, res) {
    try {
        const { credential } = req.body;
        const googleUser = await verifyGoogleIdToken(credential);

        if (!isAuthorizedAdminEmail(googleUser.email)) {
            return res.status(403).json({
                success: false,
                message: `Google email (${googleUser.email}) is not authorized for Admin access.`
            });
        }

        const challenge = await issueAdmin2FAChallenge(googleUser.email);
        return res.json({
            success: true,
            requiresTwoStep: true,
            email: googleUser.email,
            challengeToken: challenge.challengeToken,
            deliveryChannel: challenge.delivery.sentVia === 'smtp' ? 'email' : 'local-dev',
            ...(challenge.devOtp ? { devOtp: challenge.devOtp } : {}),
            message: 'Google identity verified. Enter the 6-digit 2-Step Verification code.'
        });
    } catch (error) {
        console.error('Admin Google Login Error:', error.message);
        return res.status(401).json({ success: false, message: error.message || 'Google login failed' });
    }
}

// Billing Google OAuth Login : /api/seller/billing-google-login
export async function googleBillingLogin(req, res) {
    try {
        const { credential } = req.body;
        const googleUser = await verifyGoogleIdToken(credential);

        if (!isAuthorizedBillingEmail(googleUser.email)) {
            return res.status(403).json({
                success: false,
                message: `Google email (${googleUser.email}) is not authorized for Billing Staff access.`
            });
        }

        const token = jwt.sign({ email: googleUser.email, role: 'BILLING' }, process.env.JWT_SECRET, { expiresIn: '7d' });
        res.cookie('billingToken', token, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'strict',
            maxAge: 7 * 24 * 60 * 60 * 1000,
        });

        return res.json({ success: true, message: 'Billing Portal Logged In via Google' });
    } catch (error) {
        console.error('Billing Google Login Error:', error.message);
        return res.status(401).json({ success: false, message: error.message || 'Google login failed' });
    }
}

// Seller is auth : /api/seller/is-auth

export async function isSellerAuth(req, res) {
    try {
     return res.json({success: true})
    } catch (error) {
      console.log(error.message);
      return res.json({ success: false, message: error.message });
    }
  }

// Logout seller : /api/seller/logout

export async function sellerLogout(req, res) {
    try {
        res.clearCookie('sellerToken', {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'strict',
        });
    
        return res.json({ success: true, message: 'Seller Logged Out' });
      } catch (error) {
        console.log(error.message);
        return res.json({ success: false, message: error.message });
      }
}

// Billing Staff Login : /api/seller/billing-login
export async function billingLogin(req, res) {
    try {
        const { email, password } = req.body;
        const billingEmail = process.env.BILLING_EMAIL || 'billing@nrseafood.com';
        const billingPassword = process.env.BILLING_PASSWORD || 'billing123';

        const isValidBilling = email === billingEmail && password === billingPassword;
        const isValidAdmin = email === process.env.SELLER_EMAIL && password === process.env.SELLER_PASSWORD;

        if (isValidBilling || isValidAdmin) {
            const token = jwt.sign({ email, role: 'BILLING' }, process.env.JWT_SECRET, { expiresIn: '7d' });

            res.cookie('billingToken', token, {
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'strict',
                maxAge: 7 * 24 * 60 * 60 * 1000,
            });

            return res.json({ success: true, message: 'Billing Portal Logged In' });
        }

        return res.json({ success: false, message: 'Invalid Billing Credentials' });
    } catch (error) {
        console.log(error.message);
        return res.json({ success: false, message: error.message });
    }
}

// Billing is auth : /api/seller/billing-is-auth
export async function isBillingAuth(req, res) {
    try {
        return res.json({ success: true });
    } catch (error) {
        return res.json({ success: false, message: error.message });
    }
}

// Logout Billing : /api/seller/billing-logout
export async function billingLogout(req, res) {
    try {
        res.clearCookie('billingToken', {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'strict',
        });
        return res.json({ success: true, message: 'Billing Logged Out' });
    } catch (error) {
        return res.json({ success: false, message: error.message });
    }
}