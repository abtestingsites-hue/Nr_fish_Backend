import { pool } from '../configs/db.js';

async function extendOffers() {
  try {
    const nextMonth = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const res = await pool.query('UPDATE offers SET end_date = $1, is_active = true', [nextMonth]);
    console.log('SUCCESS: Updated offers count:', res.rowCount);
    process.exit(0);
  } catch (err) {
    console.error('ERROR:', err);
    process.exit(1);
  }
}

extendOffers();
