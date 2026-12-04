import { uploadToSupabase } from "../configs/supabaseStorage.js";
import { pool } from "../configs/db.js";
import {
  Product,
  attachProductComputedFields,
  ensureProductCutColumns,
  normalizeCutImages,
  normalizeCutTypes,
  normalizeFishPortionConfig
} from "../models/product.js";

// Add product : /api/product/add
export async function addProduct(req, res) {
  try {
    await ensureProductCutColumns();
    let productData = JSON.parse(req.body.productData)

    const images = req.files || [];

    let imagesUrl = await Promise.all(
      images.map(async (item) => {
        return await uploadToSupabase(item.path, 'products');
      })
    )

    const newProduct = await Product({
      ...productData,
      image: imagesUrl, // array of image URLs
    });
    res.json({ success: true, message: "Product Added", product: newProduct })
  } catch (error) {
    console.log(error.message);
    res.json({ success: false, message: error.message })

  }
}

// Update product : PUT /api/product/update/:id
export async function updateProduct(req, res) {
  try {
    await ensureProductCutColumns();
    const { id } = req.params;
    const existingRes = await pool.query(`SELECT * FROM products WHERE id = $1`, [id]);
    if (existingRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    const existing = existingRes.rows[0];

    const productData = typeof req.body.productData === 'string'
      ? JSON.parse(req.body.productData)
      : (req.body.productData || req.body);

    const files = req.files || [];
    let uploadedUrls = [];
    if (files.length > 0) {
      uploadedUrls = await Promise.all(
        files.map(async (item) => await uploadToSupabase(item.path, 'products'))
      );
    }

    const keptImages = Array.isArray(productData.existingImages)
      ? productData.existingImages.filter(Boolean)
      : (Array.isArray(existing.image) ? existing.image : []);

    const finalImages = uploadedUrls.length > 0
      ? [...keptImages.filter((u) => !uploadedUrls.includes(u)), ...uploadedUrls]
      : keptImages;

    const nextName = productData.name ?? existing.name;
    const nextDesc = Array.isArray(productData.description) ? productData.description : existing.description;
    const nextCategory = productData.category ?? existing.category;
    const nextPrice = productData.price !== undefined && productData.price !== '' ? Number(productData.price) : existing.price;
    const nextOfferPrice = productData.offerPrice !== undefined && productData.offerPrice !== ''
      ? Number(productData.offerPrice)
      : (productData.offer_price !== undefined ? Number(productData.offer_price) : existing.offer_price);
    const nextWeight = productData.weight !== undefined ? productData.weight : existing.weight;
    const nextWastage = productData.minimumWastage !== undefined
      ? String(productData.minimumWastage).trim()
      : (productData.minimum_wastage !== undefined ? String(productData.minimum_wastage).trim() : (existing.minimum_wastage || ''));
    const nextCuts = productData.cutTypes !== undefined
      ? normalizeCutTypes(productData.cutTypes)
      : (productData.cut_types !== undefined ? normalizeCutTypes(productData.cut_types) : (existing.cut_types || []));
    const nextCutImages = productData.cutImages !== undefined
      ? normalizeCutImages(productData.cutImages)
      : (productData.cut_images !== undefined ? normalizeCutImages(productData.cut_images) : normalizeCutImages(existing.cut_images));
    const nextPortionConfig = (productData.fishPortionConfig !== undefined || productData.fish_portion_config !== undefined)
      ? normalizeFishPortionConfig(productData.fishPortionConfig ?? productData.fish_portion_config, nextCategory)
      : normalizeFishPortionConfig(existing.fish_portion_config, nextCategory);

    let nextPiecesPerKg = productData.piecesPerKg !== undefined
      ? String(productData.piecesPerKg).trim()
      : (productData.pieces_per_kg !== undefined ? String(productData.pieces_per_kg).trim() : (existing.pieces_per_kg || ''));

    // Auto-sync summary text from structured fishPortionConfig if custom pieces text is empty or derived
    if (nextPortionConfig.type === 'SMALL_FISH' && nextPortionConfig.minCountPerKg) {
      nextPiecesPerKg = nextPortionConfig.maxCountPerKg && nextPortionConfig.maxCountPerKg !== nextPortionConfig.minCountPerKg
        ? `${nextPortionConfig.minCountPerKg}-${nextPortionConfig.maxCountPerKg} pcs/kg`
        : `${nextPortionConfig.minCountPerKg} pcs/kg`;
    } else if (nextPortionConfig.type === 'BIG_FISH' && nextPortionConfig.avgWholeFishKg) {
      nextPiecesPerKg = `Avg ${nextPortionConfig.avgWholeFishKg} kg/fish`;
    }

    const nextGrossWeight = productData.grossWeight !== undefined
      ? String(productData.grossWeight).trim()
      : (productData.gross_weight !== undefined ? String(productData.gross_weight).trim() : (existing.gross_weight || ''));

    const result = await pool.query(
      `UPDATE products
       SET name = $1,
           description = $2,
           category = $3,
           price = $4,
           offer_price = $5,
           weight = $6,
           image = $7,
           minimum_wastage = $8,
           cut_types = $9::jsonb,
           pieces_per_kg = $10,
           gross_weight = $11,
           cut_images = $12::jsonb,
           fish_portion_config = $13::jsonb
       WHERE id = $14
       RETURNING *;`,
      [
        nextName,
        nextDesc,
        nextCategory,
        nextPrice,
        nextOfferPrice,
        nextWeight,
        finalImages.length > 0 ? finalImages : existing.image,
        nextWastage,
        JSON.stringify(nextCuts),
        nextPiecesPerKg,
        nextGrossWeight,
        JSON.stringify(nextCutImages),
        JSON.stringify(nextPortionConfig),
        id
      ]
    );

    res.json({
      success: true,
      message: "Product updated successfully",
      product: attachProductComputedFields(result.rows[0])
    });
  } catch (error) {
    console.error("Error updating product:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
}


// Get product : /api/product/list
export async function productList(req, res) {
  try {
    await ensureProductCutColumns();
    console.log("Fetching all products...");
    const query = `SELECT * FROM products ORDER BY created_at DESC;`; // Optional: order by latest
    const result = await pool.query(query);

    console.log(`Fetched ${result.rows.length} products.`);
    res.json({ success: true, products: result.rows.map(attachProductComputedFields) });
  } catch (error) {
    console.error("Error fetching products:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
}

// Get products by category : /api/product/category/:category
export async function getProductsByCategory(req, res) {
  try {
    await ensureProductCutColumns();
    const { category } = req.params;
    console.log(`Fetching products for category: ${category}`);

    // Case-insensitive matching
    const query = `SELECT * FROM products WHERE LOWER(category) = LOWER($1) ORDER BY created_at DESC;`;
    const result = await pool.query(query, [category]);

    console.log(`Found ${result.rows.length} products for category ${category}`);
    res.json({ success: true, products: result.rows.map(attachProductComputedFields) });
  } catch (error) {
    console.error(`Error fetching products for category ${req.params.category}:`, error.message);
    res.status(500).json({ success: false, message: error.message });
  }
}

// Get single product : /api/product/id
export async function productById(req, res) {
  try {
    await ensureProductCutColumns();
    const { id } = req.params;

    const query = `SELECT * FROM products WHERE id = $1;`;
    const result = await pool.query(query, [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    res.json({ success: true, product: attachProductComputedFields(result.rows[0]) });
  } catch (error) {
    console.error("Error fetching product:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
}

// Change product imnStock : /api/product/stock
export async function changeStock(req, res) {
  try {
    const { id, inStock } = req.body;
    const query = `UPDATE products SET in_stock = $1 WHERE id = $2;`;
    const values = [inStock, id];

    await pool.query(query, values);

    res.json({ success: true, message: "Stock Updated" });
  } catch (error) {
    console.error("Error updating stock:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
}

// DELETE /api/product/:id
export async function deleteProduct(req, res) {
  try {
    const { id } = req.params;

    const result = await pool.query(`DELETE FROM products WHERE id = $1 RETURNING *`, [id]);

    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    res.json({ success: true, message: "Product deleted successfully" });
  } catch (error) {
    console.error("Error deleting product:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
}

// PATCH /api/product/:id/pricing
export async function updatePricing(req, res) {
  try {
    const { id } = req.params;
    const { price, offer_price } = req.body;

    if (isNaN(price) || price <= 0 || isNaN(offer_price) || offer_price <= 0) {
      return res.status(400).json({ success: false, message: "Invalid price values" });
    }

    const result = await pool.query(
      `UPDATE products SET price = $1, offer_price = $2 WHERE id = $3 RETURNING *`,
      [price, offer_price, id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    res.json({ success: true, message: "Prices updated successfully" });
  } catch (error) {
    console.error("Error updating pricing:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
}
