import { pool } from "../configs/db.js";
import bcrypt from 'bcryptjs';

let otpSchemaReady = false;
export async function ensureOtpTableColumns() {
    if (otpSchemaReady) return;
    await pool.query(`
        ALTER TABLE otps
        ALTER COLUMN mobile DROP NOT NULL,
        ALTER COLUMN mobile TYPE VARCHAR(160),
        ADD COLUMN IF NOT EXISTS email TEXT,
        ADD COLUMN IF NOT EXISTS channel VARCHAR(20) DEFAULT 'mobile';
    `);
    otpSchemaReady = true;
}

// Create generic OTP (supports mobile OR email login/delivery)
export async function createOTP({ mobile = null, email = null, channel = 'mobile', purpose, order_id = null }) {
    await ensureOtpTableColumns();
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const salt = await bcrypt.genSalt(10);
    const otp_hash = await bcrypt.hash(code, salt);
    const expires_at = new Date(Date.now() + 5 * 60 * 1000);

    const targetMobile = mobile || null;
    const targetEmail = email ? String(email).trim().toLowerCase() : null;

    if (purpose === 'LOGIN') {
        await pool.query(
            `UPDATE otps SET is_used = TRUE WHERE purpose = 'LOGIN' AND is_used = FALSE AND ((email IS NOT NULL AND LOWER(email) = LOWER($1)) OR (mobile IS NOT NULL AND mobile = $2))`,
            [targetEmail || '', targetMobile || '']
        );
    }

    const query = `
        INSERT INTO otps (mobile, email, channel, otp_hash, purpose, order_id, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING id;
    `;

    await pool.query(query, [targetMobile, targetEmail, channel, otp_hash, purpose, order_id, expires_at]);
    return code;
}

// Verify OTP
export async function verifyOTP({ mobile, email, purpose, order_id, code }) {
    await ensureOtpTableColumns();
    const identifier = email ? String(email).trim().toLowerCase() : String(mobile || '').trim();
    if (!identifier) return false;

    let query = `
        SELECT * FROM otps 
        WHERE (LOWER(email) = LOWER($1) OR mobile = $1)
          AND purpose = $2
          AND is_used = FALSE
          AND expires_at > NOW()
    `;
    const values = [identifier, purpose];

    if (order_id) {
        query += ` AND order_id = $3`;
        values.push(order_id);
    }

    query += ` ORDER BY created_at DESC LIMIT 1`;

    const result = await pool.query(query, values);
    if (result.rows.length === 0) return false;

    const otpRecord = result.rows[0];
    const isValid = await bcrypt.compare(String(code || '').trim(), otpRecord.otp_hash);

    if (isValid) {
        await pool.query(`UPDATE otps SET is_used = TRUE WHERE id = $1`, [otpRecord.id]);
        return true;
    }

    return false;
}
