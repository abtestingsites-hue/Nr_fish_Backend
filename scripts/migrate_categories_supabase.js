import { pool } from '../configs/db.js';
import { supabase } from '../configs/supabaseStorage.js';
import fs from 'fs';
import path from 'path';

const categoryImages = [
  { name: 'Fish & Seafood', file: 'sea-category.png' },
  { name: 'Poultry', file: 'poultry-category.png' },
  { name: 'Mutton', file: 'mutton-category.png' },
  { name: 'Fresh Cuts', file: 'freshcuts-category.png' },
  { name: 'Ready to Cook', file: 'rtc-category.png' },
  { name: 'Ready to Eat', file: 'rte-category.png' },
  { name: 'Combo', file: 'combo-category.png' }
];

const assetsDir = path.resolve('../client/src/assets');

async function migrateCategories() {
  console.log('🚀 Migrating category images to Supabase storage...');

  for (const item of categoryImages) {
    const filePath = path.join(assetsDir, item.file);
    if (!fs.existsSync(filePath)) {
      console.warn(`File not found: ${filePath}`);
      continue;
    }

    const fileBuffer = fs.readFileSync(filePath);
    const destinationPath = `categories/${item.file}`;

    console.log(`Uploading ${item.file} to Supabase...`);
    const { error: uploadError } = await supabase.storage
      .from('images')
      .upload(destinationPath, fileBuffer, {
        contentType: 'image/png',
        upsert: true
      });

    if (uploadError) {
      console.error(`Error uploading ${item.file}:`, uploadError);
      continue;
    }

    const { data: publicUrlData } = supabase.storage
      .from('images')
      .getPublicUrl(destinationPath);

    const publicUrl = publicUrlData.publicUrl;
    console.log(`✅ Uploaded ${item.name} -> ${publicUrl}`);

    // Update database
    const updateRes = await pool.query(
      `UPDATE categories SET image = $1 WHERE LOWER(name) = LOWER($2)`,
      [publicUrl, item.name]
    );
    console.log(`Updated ${updateRes.rowCount} category record for "${item.name}"`);
  }

  console.log('🎉 Category migration complete!');
  process.exit(0);
}

migrateCategories().catch(err => {
  console.error('Fatal error during migration:', err);
  process.exit(1);
});
