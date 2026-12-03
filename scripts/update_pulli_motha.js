import { pool } from '../configs/db.js';

const newImages = [
  'https://anwtvoochfellyodvmub.supabase.co/storage/v1/object/public/images/products/60a48451-13b2-48a4-b35d-d7726e20f2fb-0-1795708025120.png',
  'https://anwtvoochfellyodvmub.supabase.co/storage/v1/object/public/images/products/60a48451-13b2-48a4-b35d-d7726e20f2fb-1-1795708055856.png',
  'https://anwtvoochfellyodvmub.supabase.co/storage/v1/object/public/images/products/60a48451-13b2-48a4-b35d-d7726e20f2fb-2-1795708080418.png',
  'https://anwtvoochfellyodvmub.supabase.co/storage/v1/object/public/images/products/60a48451-13b2-48a4-b35d-d7726e20f2fb-3-1795708142551.png'
];

async function update() {
  try {
    const res = await pool.query('UPDATE products SET image = $1 WHERE id = $2', [newImages, '60a48451-13b2-48a4-b35d-d7726e20f2fb']);
    console.log('SUCCESS: Updated rows:', res.rowCount);
    process.exit(0);
  } catch (err) {
    console.error('ERROR:', err);
    process.exit(1);
  }
}

update();
