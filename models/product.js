import { pool } from "../configs/db.js";

let productColumnsReady = false;
export async function ensureProductCutColumns() {
  if (productColumnsReady) return;
  await pool.query(`
    ALTER TABLE products
    ADD COLUMN IF NOT EXISTS minimum_wastage VARCHAR(120) DEFAULT '',
    ADD COLUMN IF NOT EXISTS cut_types JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS pieces_per_kg VARCHAR(80) DEFAULT '',
    ADD COLUMN IF NOT EXISTS gross_weight VARCHAR(80) DEFAULT '',
    ADD COLUMN IF NOT EXISTS cut_images JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS fish_portion_config JSONB DEFAULT '{"type":"NONE","minCountPerKg":null,"maxCountPerKg":null,"avgWholeFishKg":null}'::jsonb;
  `);
  productColumnsReady = true;
}

export function normalizeCutTypes(raw) {
  if (Array.isArray(raw)) {
    return raw.map((c) => String(c || '').trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((c) => String(c || '').trim()).filter(Boolean);
      }
    } catch {
      return raw.split(',').map((c) => c.trim()).filter(Boolean);
    }
  }
  return [];
}

export function normalizeCutImages(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const cleaned = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k || '').trim();
    const val = String(v || '').trim();
    if (key && val) cleaned[key] = val;
  }
  return cleaned;
}

export function isFishCategoryName(category) {
  const cat = String(category || '').toLowerCase();
  return cat.includes('seafood') || cat.includes('fish');
}

export function normalizeFishPortionConfig(raw, category = '') {
  const empty = {
    type: 'NONE',
    minCountPerKg: null,
    maxCountPerKg: null,
    avgWholeFishKg: null
  };

  if (category && !isFishCategoryName(category)) {
    return empty;
  }

  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return empty;
    }
  }
  if (!parsed || typeof parsed !== 'object') return empty;

  const type = String(parsed.type || 'NONE').toUpperCase();
  if (type === 'SMALL_FISH') {
    const minVal = parsed.minCountPerKg !== null && parsed.minCountPerKg !== '' && parsed.minCountPerKg !== undefined
      ? Math.max(1, Number(parsed.minCountPerKg))
      : null;
    const maxVal = parsed.maxCountPerKg !== null && parsed.maxCountPerKg !== '' && parsed.maxCountPerKg !== undefined
      ? Math.max(minVal || 1, Number(parsed.maxCountPerKg))
      : minVal;
    return {
      type: 'SMALL_FISH',
      minCountPerKg: Number.isFinite(minVal) ? minVal : null,
      maxCountPerKg: Number.isFinite(maxVal) ? maxVal : null,
      avgWholeFishKg: null
    };
  }

  if (type === 'BIG_FISH') {
    const avgVal = parsed.avgWholeFishKg !== null && parsed.avgWholeFishKg !== '' && parsed.avgWholeFishKg !== undefined
      ? Math.max(0.1, Number(parsed.avgWholeFishKg))
      : null;
    return {
      type: 'BIG_FISH',
      minCountPerKg: null,
      maxCountPerKg: null,
      avgWholeFishKg: Number.isFinite(avgVal) ? avgVal : null
    };
  }

  return empty;
}

export function attachProductComputedFields(row) {
  if (!row) return row;
  return {
    ...row,
    cutImages: normalizeCutImages(row.cut_images),
    fishPortionConfig: normalizeFishPortionConfig(row.fish_portion_config, row.category)
  };
}

// Create a new product
export async function Product({
  name,
  description,
  price,
  offerPrice,
  image,
  category,
  inStock = true,
  weight,
  tags,
  minimumWastage = '',
  cutTypes = [],
  cutImages = {},
  cut_images,
  fishPortionConfig,
  fish_portion_config,
  piecesPerKg = '',
  pieces_per_kg,
  grossWeight = '',
  gross_weight
}) {
  await ensureProductCutColumns();

  const resolvedCutImages = normalizeCutImages(cutImages && Object.keys(cutImages).length ? cutImages : cut_images);
  const resolvedPortion = normalizeFishPortionConfig(fishPortionConfig || fish_portion_config, category);
  let resolvedPieces = String(piecesPerKg || pieces_per_kg || '').trim();
  if (!resolvedPieces) {
    if (resolvedPortion.type === 'SMALL_FISH' && resolvedPortion.minCountPerKg) {
      resolvedPieces = resolvedPortion.maxCountPerKg && resolvedPortion.maxCountPerKg !== resolvedPortion.minCountPerKg
        ? `${resolvedPortion.minCountPerKg}-${resolvedPortion.maxCountPerKg} pcs/kg`
        : `${resolvedPortion.minCountPerKg} pcs/kg`;
    } else if (resolvedPortion.type === 'BIG_FISH' && resolvedPortion.avgWholeFishKg) {
      resolvedPieces = `Avg ${resolvedPortion.avgWholeFishKg} kg/fish`;
    }
  }
  const resolvedGross = String(grossWeight || gross_weight || '').trim();

  const query = `
    INSERT INTO products (name, description, price, offer_price, image, category, in_stock, weight, tags, minimum_wastage, cut_types, pieces_per_kg, gross_weight, cut_images, fish_portion_config)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14::jsonb, $15::jsonb)
    RETURNING *;
  `;

  const values = [
    name,
    description, // array
    price,
    offerPrice,
    image,       // array
    category,
    inStock,
    weight,
    tags,         // array
    String(minimumWastage || '').trim(),
    JSON.stringify(normalizeCutTypes(cutTypes)),
    resolvedPieces,
    resolvedGross,
    JSON.stringify(resolvedCutImages),
    JSON.stringify(resolvedPortion)
  ];

  try {
    const result = await pool.query(query, values);
    return attachProductComputedFields(result.rows[0]);
  } catch (error) {
    console.error("Error creating product:", error.message);
    throw error;
  }
}
