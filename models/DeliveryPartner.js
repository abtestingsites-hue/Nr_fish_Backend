import { pool } from "../configs/db.js";

let partnerColsReady = false;
export async function ensurePartnerEmailColumn() {
    if (partnerColsReady) return;
    await pool.query(`
        ALTER TABLE delivery_partners
        ADD COLUMN IF NOT EXISTS email TEXT,
        ADD COLUMN IF NOT EXISTS vehicle_type VARCHAR(40),
        ADD COLUMN IF NOT EXISTS profile_completed BOOLEAN DEFAULT FALSE;
    `);
    partnerColsReady = true;
}

export function isPartnerProfileComplete(partner) {
    if (!partner) return false;
    return Boolean(
        String(partner.mobile || '').trim() &&
        String(partner.vehicle_no || '').trim() &&
        String(partner.license_no || '').trim() &&
        String(partner.photo_url || '').trim() &&
        String(partner.proof_doc_url || '').trim()
    );
}

// Create a new delivery partner
export async function createPartner({
    name,
    email = null,
    mobile,
    password_hash,
    vehicle_no,
    vehicle_type = 'Bike / Scooter',
    license_no,
    proof_doc_url,
    photo_url,
    is_active = true,
    is_verified = false,
    profile_completed = false
}) {
    await ensurePartnerEmailColumn();
    const query = `
        INSERT INTO delivery_partners (
            name, email, mobile, password_hash, vehicle_no, vehicle_type,
            license_no, proof_doc_url, photo_url, is_active, is_verified, profile_completed
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        RETURNING *;
    `;
    const values = [
        name,
        email ? String(email).trim().toLowerCase() : null,
        mobile,
        password_hash,
        vehicle_no,
        vehicle_type || 'Bike / Scooter',
        license_no,
        proof_doc_url,
        photo_url,
        is_active,
        is_verified,
        Boolean(profile_completed)
    ];
    const result = await pool.query(query, values);
    return result.rows[0];
}

// Get partner by email
export async function getPartnerByEmail(email) {
    await ensurePartnerEmailColumn();
    const query = `SELECT * FROM delivery_partners WHERE LOWER(email) = LOWER($1) LIMIT 1`;
    const result = await pool.query(query, [email]);
    return result.rows[0];
}

// Get partner by mobile
export async function getPartnerByMobile(mobile) {
    const query = `SELECT * FROM delivery_partners WHERE mobile = $1`;
    const result = await pool.query(query, [mobile]);
    return result.rows[0];
}

// Get partner by ID
export async function getPartnerById(id) {
    const query = `SELECT * FROM delivery_partners WHERE id = $1`;
    const result = await pool.query(query, [id]);
    return result.rows[0];
}

// Get all partners (Admin)
export async function getAllPartners() {
    const query = `SELECT * FROM delivery_partners ORDER BY created_at DESC`;
    const result = await pool.query(query);
    return result.rows;
}

// Update partner status (Active/Inactive, Verified)
export async function updatePartnerStatus(id, { is_active, is_verified }) {
    // Build dynamic query
    let query = `UPDATE delivery_partners SET updated_at = NOW()`;
    const values = [id];
    let paramIndex = 2;

    if (is_active !== undefined) {
        query += `, is_active = $${paramIndex++}`;
        values.push(is_active);
    }
    if (is_verified !== undefined) {
        query += `, is_verified = $${paramIndex++}`;
        values.push(is_verified);
    }

    query += ` WHERE id = $1 RETURNING *`;

    const result = await pool.query(query, values);
    return result.rows[0];
}

// Update partner stats
export async function updatePartnerStats(id, { order_assigned, order_delivered }) {
    let query = `UPDATE delivery_partners SET updated_at = NOW()`;
    if (order_assigned) query += `, total_orders_assigned = total_orders_assigned + 1`;
    if (order_delivered) query += `, total_orders_delivered = total_orders_delivered + 1`;

    query += ` WHERE id = $1 RETURNING *`;
    const result = await pool.query(query, [id]);
    return result.rows[0];
}

// Update location
export async function updatePartnerLocation(id, latitude, longitude) {
    const query = `
        UPDATE delivery_partners 
        SET current_latitude = $2, current_longitude = $3, updated_at = NOW()
        WHERE id = $1 
        RETURNING *
    `;
    const result = await pool.query(query, [id, latitude, longitude]);
    return result.rows[0];
}

// Delete Partner
export async function deletePartner(id) {
    const query = `DELETE FROM delivery_partners WHERE id = $1 RETURNING *`;
    const result = await pool.query(query, [id]);
    return result.rows[0];
}

// Update Partner Details
export async function updatePartner(id, { name, email, mobile, vehicle_no, vehicle_type, license_no, photo_url, proof_doc_url, password_hash, profile_completed }) {
    await ensurePartnerEmailColumn();
    let query = `UPDATE delivery_partners SET updated_at = NOW()`;
    const values = [id];
    let paramIndex = 2;

    if (name) { query += `, name = $${paramIndex++}`; values.push(name); }
    if (email !== undefined) { query += `, email = $${paramIndex++}`; values.push(email ? String(email).trim().toLowerCase() : null); }
    if (mobile) { query += `, mobile = $${paramIndex++}`; values.push(mobile); }
    if (vehicle_no) { query += `, vehicle_no = $${paramIndex++}`; values.push(vehicle_no); }
    if (vehicle_type) { query += `, vehicle_type = $${paramIndex++}`; values.push(vehicle_type); }
    if (license_no) { query += `, license_no = $${paramIndex++}`; values.push(license_no); }
    if (photo_url) { query += `, photo_url = $${paramIndex++}`; values.push(photo_url); }
    if (proof_doc_url) { query += `, proof_doc_url = $${paramIndex++}`; values.push(proof_doc_url); }
    if (password_hash) { query += `, password_hash = $${paramIndex++}`; values.push(password_hash); }
    if (profile_completed !== undefined) { query += `, profile_completed = $${paramIndex++}`; values.push(Boolean(profile_completed)); }

    query += ` WHERE id = $1 RETURNING *`;

    const result = await pool.query(query, values);
    return result.rows[0];
}
