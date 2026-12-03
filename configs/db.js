// MUST be first — prefers IPv4 when available (Render does not support outbound IPv6)
import dns from 'dns';
import net from 'net';
dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
  net.setDefaultAutoSelectFamily(false);
}

import 'dotenv/config';
import { Pool } from 'pg';

const connectionString = process.env.DATABASE_URL;

console.log(`🔌 Connecting to DB... ${connectionString ? 'URL Found' : 'URL Missing'}`);

if (!connectionString) {
  console.error('❌ DATABASE_URL is not defined');
  process.exit(1);
}

// Remove sslmode=require and cleanly parse URL query parameters
let cleanConnectionString = connectionString;
try {
  const parsedUrl = new URL(connectionString);
  parsedUrl.searchParams.delete('sslmode');
  cleanConnectionString = parsedUrl.toString();
} catch {
  cleanConnectionString = connectionString.replace(/[?&]sslmode=[^&]+/g, '');
}

const pool = new Pool({
  connectionString: cleanConnectionString,
  ssl: {
    rejectUnauthorized: false
  }
});

pool.on('connect', () => {
  console.log('✅ Database Connected');
});

pool.on('error', (err) => {
  console.warn('⚠️ PG idle client recycled:', err.message);
});

const connectDB = async () => {
  try {
    const res = await pool.query('SELECT NOW()');
    console.log('✅ Database query test successful:', res.rows[0].now);
  } catch (error) {
    console.error('❌ Database Connection Error:', error);
    process.exit(1);
  }
};

export { connectDB, pool };
