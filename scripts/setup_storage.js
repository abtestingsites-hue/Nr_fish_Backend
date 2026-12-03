import { pool } from '../configs/db.js';

async function setupStorage() {
  try {
    console.log('Setting up storage bucket...');
    await pool.query(`
      INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
      VALUES ('images', 'images', true, 10485760, NULL)
      ON CONFLICT (id) DO UPDATE SET public = true;
    `);
    console.log('✅ Bucket "images" created/updated.');

    await pool.query(`
      DROP POLICY IF EXISTS "Public Access" ON storage.objects;
      CREATE POLICY "Public Access" ON storage.objects FOR SELECT USING (bucket_id = 'images');

      DROP POLICY IF EXISTS "Public Insert" ON storage.objects;
      CREATE POLICY "Public Insert" ON storage.objects FOR INSERT WITH CHECK (bucket_id = 'images');

      DROP POLICY IF EXISTS "Public Update" ON storage.objects;
      CREATE POLICY "Public Update" ON storage.objects FOR UPDATE USING (bucket_id = 'images');

      DROP POLICY IF EXISTS "Public Delete" ON storage.objects;
      CREATE POLICY "Public Delete" ON storage.objects FOR DELETE USING (bucket_id = 'images');
    `);
    console.log('✅ Storage RLS policies configured for public read/write.');
    process.exit(0);
  } catch (err) {
    console.error('❌ Error setting up storage:', err);
    process.exit(1);
  }
}

setupStorage();
