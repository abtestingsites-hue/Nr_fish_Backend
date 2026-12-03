import { pool } from '../configs/db.js';
import { supabase } from '../configs/supabaseStorage.js';

async function migrateCloudinaryProducts() {
  console.log('🔍 Checking for products with Cloudinary URLs...');
  const res = await pool.query('SELECT id, name, image FROM products');

  for (const product of res.rows) {
    if (!Array.isArray(product.image)) continue;

    let hasCloudinary = product.image.some(img => typeof img === 'string' && img.includes('cloudinary.com'));
    if (!hasCloudinary) continue;

    console.log(`Processing product: "${product.name}" (${product.id})`);
    const newImages = [];

    for (let i = 0; i < product.image.length; i++) {
      const url = product.image[i];
      if (typeof url === 'string' && url.includes('cloudinary.com')) {
        try {
          console.log(`Downloading ${url}...`);
          const resp = await fetch(url);
          if (!resp.ok) {
            console.warn(`Failed to fetch ${url} (status: ${resp.status})`);
            newImages.push(url);
            continue;
          }
          const arrayBuffer = await resp.arrayBuffer();
          const buffer = Buffer.from(arrayBuffer);
          const ext = url.split('.').pop()?.split('?')[0] || 'png';
          const destinationPath = `products/${product.id}-${i}-${Date.now()}.${ext}`;

          console.log(`Uploading to Supabase: ${destinationPath}...`);
          const { error: uploadError } = await supabase.storage
            .from('images')
            .upload(destinationPath, buffer, {
              contentType: `image/${ext === 'jpg' ? 'jpeg' : ext}`,
              upsert: true
            });

          if (uploadError) {
            console.error('Supabase upload error:', uploadError);
            newImages.push(url);
          } else {
            const { data: publicUrlData } = supabase.storage
              .from('images')
              .getPublicUrl(destinationPath);
            console.log(`✅ Uploaded to Supabase: ${publicUrlData.publicUrl}`);
            newImages.push(publicUrlData.publicUrl);
          }
        } catch (err) {
          console.error(`Error processing image ${url}:`, err.message);
          newImages.push(url);
        }
      } else {
        newImages.push(url);
      }
    }

    // Update product record
    await pool.query('UPDATE products SET image = $1 WHERE id = $2', [JSON.stringify(newImages), product.id]);
    console.log(`✅ Updated product "${product.name}" with Supabase image URLs.`);
  }

  console.log('🎉 Product image migration complete!');
  process.exit(0);
}

migrateCloudinaryProducts().catch(err => {
  console.error('Migration failed:', err);
  process.exit(1);
});
