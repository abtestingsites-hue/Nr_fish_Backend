import { pool } from '../configs/db.js';

const STOP_WORDS = new Set([
  'i', 'me', 'my', 'we', 'you', 'your', 'the', 'a', 'an', 'is', 'are', 'am',
  'was', 'to', 'for', 'of', 'in', 'on', 'at', 'with', 'do', 'does', 'did',
  'can', 'could', 'would', 'will', 'have', 'has', 'any', 'some', 'please',
  'want', 'need', 'looking', 'tell', 'show', 'give', 'what', 'which', 'how',
  'much', 'many', 'price', 'cost', 'today', 'plan', 'planning', 'cook',
  'cooking', 'make', 'making', 'eat', 'buy', 'order', 'get', 'suggest',
  'recommend', 'best', 'good', 'like', 'about', 'there', 'here', 'from'
]);

const SYNONYMS = {
  fish: ['seafood', 'fish', 'fry', 'motha', 'biddy', 'meen', 'cleaned', 'catch'],
  meen: ['seafood', 'fish', 'fry', 'motha', 'biddy'],
  seafood: ['seafood', 'fish', 'motha', 'biddy'],
  fry: ['fry', 'spicy', 'tawa', 'crisp', 'crispy', 'roast'],
  curry: ['curry', 'gravy', 'kulambu', 'masala', 'whole'],
  kulambu: ['curry', 'kulambu', 'whole', 'fish'],
  biryani: ['biryani', 'masala', 'seafood', 'whole'],
  grill: ['grill', 'fry', 'roast', 'bbq', 'whole'],
  prawn: ['prawn', 'prawns', 'shrimp'],
  crab: ['crab', 'crabs'],
  chicken: ['chicken', 'poultry'],
  mutton: ['mutton', 'goat', 'lamb'],
  cheap: ['offer', 'budget', 'affordable', 'under'],
  fresh: ['fresh', 'daily', 'catch', 'cleaned']
};

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
}

function parseDescription(desc) {
  if (Array.isArray(desc)) return desc.filter(Boolean).join(', ');
  if (typeof desc === 'string') return desc;
  return '';
}

function effectivePrice(p) {
  const offer = Number(p.offer_price);
  const base = Number(p.price);
  if (offer > 0 && (!base || offer <= base)) return offer;
  return base || 0;
}

function dedupeProductsByName(products) {
  const seen = new Set();
  const unique = [];
  for (const p of products) {
    const key = String(p.name || '').trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(p);
  }
  return unique;
}

function formatProductSummary(p) {
  const eff = effectivePrice(p);
  const mrp = Number(p.price);
  const priceText = mrp > eff ? `₹${eff} (MRP ₹${mrp})` : `₹${eff}`;
  const weightText = p.weight ? ` • ${p.weight}` : '';
  const desc = parseDescription(p.description);
  return `${p.name} (${p.category}${weightText}) at ${priceText}${desc ? ` — ${desc}` : ''}`;
}

export async function handleChatQuery(req, res) {
  try {
    const rawMessage = String(req.body?.message || '').trim();
    const history = Array.isArray(req.body?.history) ? req.body.history : [];

    // Fetch only real live store data from PostgreSQL
    const [prodRes, catRes, offerRes, couponRes, zoneRes] = await Promise.all([
      pool.query(
        `SELECT id, name, description, price, offer_price, image, category, in_stock, weight, tags, is_bestseller
         FROM products
         ORDER BY is_bestseller DESC NULLS LAST, created_at DESC`
      ),
      pool.query(`SELECT id, name FROM categories WHERE status = 'active' ORDER BY sort_order ASC, id ASC`),
      pool.query(`SELECT id, title, description, discount_type, discount_value FROM offers WHERE is_active = TRUE ORDER BY created_at DESC`),
      pool.query(`SELECT code, type, discount_percentage, min_order_value, valid_until FROM coupons WHERE valid_until >= NOW() ORDER BY discount_percentage DESC`),
      pool.query(`SELECT pincode FROM delivery_zones ORDER BY pincode ASC`)
    ]);

    const allProducts = prodRes.rows.filter((p) => p.in_stock !== false);
    const uniqueInStock = dedupeProductsByName(allProducts);
    const activeCategories = catRes.rows.map((c) => c.name);
    const activeOffers = offerRes.rows;
    const activeCoupons = couponRes.rows;
    const pincodes = zoneRes.rows.map((z) => String(z.pincode));

    const msg = rawMessage.toLowerCase();
    const lastUserTurns = history
      .filter((h) => h.role === 'user')
      .slice(-2)
      .map((h) => h.text)
      .join(' ');
    const tokens = tokenize(rawMessage);
    const contextTokens = tokenize(`${rawMessage} ${lastUserTurns}`);

    // Default helpful quick replies strictly reflecting live store capabilities
    const defaultQuickReplies = [
      'Planning a crispy fish fry',
      'What fish is in stock today?',
      'Any offers or coupon codes?',
      pincodes[0] ? `Do you deliver to ${pincodes[0]}?` : 'Where do you deliver?'
    ];

    // 1. Greeting or empty intro
    const isGreeting =
      !rawMessage ||
      /^(hi|hii+|hello|hey+|good\s*(morning|afternoon|evening)|namaste|vanakkam|help|start)\b/i.test(msg);

    if (isGreeting && tokens.length <= 2) {
      const topPicks = uniqueInStock.slice(0, 3);
      const stockPreview = topPicks.length
        ? topPicks.map((p) => `${p.name} (₹${effectivePrice(p)})`).join(' and ')
        : 'our upcoming fresh catch';
      return res.json({
        success: true,
        reply: `Vanakkam! Welcome to NR Fish Market. Today we have ${uniqueInStock.length} fresh in-stock selection${uniqueInStock.length === 1 ? '' : 's'} — including ${stockPreview}.\n\nWhat are you planning to cook today (spicy fry, curry, grill, or dinner prep)? Tell me your dish or budget and I'll recommend the best match from our live stock!`,
        recommendations: topPicks,
        quickReplies: defaultQuickReplies
      });
    }

    // 2. Delivery / Pincode Check Intent
    const pinMatch = msg.match(/\b(\d{6})\b/);
    const asksDelivery =
      Boolean(pinMatch) || /\b(deliver|delivery|pincode|pin|area|zone|location|shipping|reach)\b/.test(msg);

    if (asksDelivery && !/\b(cook|fry|curry|eat|price|buy)\b/.test(msg)) {
      if (pinMatch) {
        const pin = pinMatch[1];
        const served = pincodes.includes(pin);
        return res.json({
          success: true,
          reply: served
            ? `Yes! Pincode ${pin} is covered in our active delivery zones. You can pick either Immediate delivery or a Scheduled Date & Time slot at checkout.\n\nWhat dish are you planning to cook today so I can suggest a fresh catch to go with your order?`
            : `Right now pincode ${pin} isn't in our active delivery zones. We currently deliver to: ${pincodes.join(', ')}.\n\nIf you're near one of those areas, let me know what you're planning to cook and I'll help pick the freshest catch!`,
          recommendations: served ? uniqueInStock.slice(0, 2) : [],
          quickReplies: ['Planning a spicy fish fry', 'Show today\'s offers & coupons']
        });
      }

      return res.json({
        success: true,
        reply: pincodes.length
          ? `We currently deliver to these verified pincodes: ${pincodes.join(', ')}.\n\nShare your 6-digit pincode to confirm availability, or tell me what dish you're planning to cook today!`
          : `Delivery zones are currently being updated in the store. Feel free to ask about our in-stock catches or cooking ideas!`,
        recommendations: [],
        quickReplies: [pincodes[4] ? `Check ${pincodes[4]}` : 'Check 641005', 'What fish is fresh today?']
      });
    }

    // 3. Offers & Coupons Intent
    const asksOffers = /\b(offer|offers|coupon|coupons|discount|promo|deal|deals|code|save)\b/.test(msg);
    if (asksOffers) {
      const offerLines = activeOffers.map((o) => `• ${o.title}`).slice(0, 4);
      const couponLines = activeCoupons
        .map((c) => `• Code **${c.code}** — ${Number(c.discount_percentage)}% off${Number(c.min_order_value) > 0 ? ` (min ₹${Number(c.min_order_value)})` : ''}`)
        .slice(0, 3);

      const parts = [];
      if (offerLines.length) parts.push(`Active Store Offers:\n${offerLines.join('\n')}`);
      if (couponLines.length) parts.push(`Active Coupons:\n${couponLines.join('\n')}`);

      return res.json({
        success: true,
        reply: parts.length
          ? `Here's what we currently have running in our store:\n\n${parts.join('\n\n')}\n\nWhich fresh catch are you thinking of cooking today?`
          : `There aren't any special coupons active right now, though several products already have special offer pricing! What would you like to cook today?`,
        recommendations: uniqueInStock.slice(0, 2),
        quickReplies: ['Planning fish fry', 'Show all prices']
      });
    }

    // 4. Budget / Price Filter Parsing
    const underMatch = msg.match(/(?:under|below|less\s+than|within|upto|up\s+to|budget)\s*(?:rs\.?|₹|inr)?\s*(\d+)/i);
    const budgetMax = underMatch ? Number(underMatch[1]) : null;
    const asksCheap = /\b(cheap|cheapest|lowest|budget|affordable|low\s+price)\b/.test(msg);

    // Expand search tokens with natural culinary synonyms
    const expandedTokens = new Set(tokens);
    for (const t of tokens) {
      if (SYNONYMS[t]) {
        SYNONYMS[t].forEach((syn) => expandedTokens.add(syn));
      }
    }

    // Check if user is naming a specific meat/seafood item to test stock honestly
    const specificCravingWords = ['salmon', 'tuna', 'seer', 'vanjaram', 'neimeen', 'rohu', 'prawn', 'prawns', 'crab', 'lobster', 'squid', 'chicken', 'mutton', 'motha', 'biddy', 'silver'];
    const requestedSpecific = specificCravingWords.filter((w) => msg.includes(w));

    const scored = uniqueInStock
      .map((p) => {
        const eff = effectivePrice(p);
        if (budgetMax !== null && eff > budgetMax) return null;

        const haystack = [
          p.name,
          p.category,
          p.weight,
          parseDescription(p.description),
          Array.isArray(p.tags) ? p.tags.join(' ') : p.tags
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();

        let score = 0;
        for (const tok of expandedTokens) {
          if (p.name?.toLowerCase().includes(tok)) score += 6;
          else if (haystack.includes(tok)) score += 3;
        }
        if (p.is_bestseller) score += 1;

        // Specific exact name check
        const matchesRequestedItem =
          requestedSpecific.length === 0 ||
          requestedSpecific.some((w) => haystack.includes(w));

        return { product: p, score, eff, matchesRequestedItem };
      })
      .filter(Boolean);

    if (asksCheap || budgetMax !== null) {
      scored.sort((a, b) => a.eff - b.eff || b.score - a.score);
    } else {
      scored.sort((a, b) => b.score - a.score || a.eff - b.eff);
    }

    // 5. Handle out-of-stock / missing requested item honestly while staying in DB
    if (requestedSpecific.length > 0 && !scored.some((s) => s.matchesRequestedItem && s.score > 0)) {
      const availableList = uniqueInStock.map(formatProductSummary);
      return res.json({
        success: true,
        reply: uniqueInStock.length
          ? `Right now "${requestedSpecific.join(', ')}" isn't in our live in-stock inventory. Today's fresh catches available in the store are:\n\n• ${availableList.join('\n• ')}\n\nWould either of these work for what you're planning to cook? Both come cleaned and ready for spicy fry or masala!`
          : `Right now our live inventory is being refreshed and doesn't have "${requestedSpecific.join(', ')}" in stock. Feel free to check back shortly!`,
        recommendations: uniqueInStock.slice(0, 3),
        quickReplies: ['Tell me about Pulli Motha', 'Any offers today?']
      });
    }

    // 6. Cooking Style / Recipe Consultation Intent (only grounded in DB descriptions/items)
    const isCookingAsk =
      /\b(cook|cooking|fry|curry|kulambu|gravy|biryani|grill|roast|bbq|masala|dinner|lunch|dish|recipe|spicy|kids|suggest|recommend)\b/.test(msg);

    if (isCookingAsk) {
      const picks = (scored.length > 0 ? scored : uniqueInStock.map((product) => ({ product }))).slice(0, 3).map((x) => x.product);
      if (!picks.length) {
        return res.json({
          success: true,
          reply: `All items are temporarily sold out at the moment. Check back shortly and I'll help pick the freshest catch for your recipe!`,
          recommendations: [],
          quickReplies: defaultQuickReplies
        });
      }

      const dishWord = msg.match(/\b(fry|spicy fry|tawa fry|curry|kulambu|gravy|biryani|grill|roast|masala)\b/)?.[1];
      const matchesDesc = picks.filter((p) => {
        const d = parseDescription(p.description).toLowerCase();
        return dishWord && d.includes(dishWord.replace('spicy ', '').replace('tawa ', ''));
      });

      const intro = dishWord
        ? matchesDesc.length
          ? `Awesome choice! For a delicious **${dishWord}**, these fresh catches from our live store match best:`
          : `For **${dishWord}**, here is what we have fresh and cleaned in stock today (our listed cuts are noted as great for spicy fry, and work nicely cleaned as whole fish too):`
        : `Sounds delicious! Here's what we currently have fresh in stock that you can cook right away:`;

      const lines = picks.map((p) => `• ${formatProductSummary(p)}`);
      const couponTip = activeCoupons[0]
        ? `\n\nTip: Use code **${activeCoupons[0].code}** at checkout for ${Number(activeCoupons[0].discount_percentage)}% off!`
        : '';

      return res.json({
        success: true,
        reply: `${intro}\n\n${lines.join('\n')}${couponTip}\n\nHow many people are you cooking for, or would you like to add one straight to your bag?`,
        recommendations: picks,
        quickReplies: ['Check offers & coupons', pincodes[0] ? `Do you deliver to ${pincodes[0]}?` : 'Check delivery']
      });
    }

    // 7. Budget / Stock / Categories / General Product Search
    if (/\b(category|categories|menu|all|list|stock|available|everything|sell|have)\b/.test(msg)) {
      const lines = uniqueInStock.map((p) => `• ${formatProductSummary(p)}`);
      return res.json({
        success: true,
        reply: `Our active store categories are ${activeCategories.join(', ')}.\n\nCurrently fresh in stock (${uniqueInStock.length} unique ${uniqueInStock.length === 1 ? 'variety' : 'varieties'}):\n• ${lines.join('\n• ')}\n\nWhat dish are you planning to cook today? Tell me if you want a fry, curry, or budget suggestion!`,
        recommendations: uniqueInStock.slice(0, 4),
        quickReplies: ['Planning a spicy fish fry', 'Any active coupon codes?']
      });
    }

    // Match scored DB results or ask clarifying cooking question
    const topMatches = scored.filter((s) => s.score > 0 || budgetMax !== null || asksCheap).slice(0, 3).map((s) => s.product);
    if (topMatches.length > 0) {
      const lines = topMatches.map((p) => `• ${formatProductSummary(p)}`);
      const budgetNote = budgetMax !== null ? ` under ₹${budgetMax}` : '';
      return res.json({
        success: true,
        reply: `Here is what I found in our live store${budgetNote}:\n\n${lines.join('\n')}\n\nAre you planning a spicy fry, fish curry, or something quick for tonight? I can help narrow it down or check your pincode!`,
        recommendations: topMatches,
        quickReplies: ['Planning spicy fry', 'Any coupon codes?']
      });
    }

    // Conversational fallback strictly staying within store facts
    const fallbackPicks = uniqueInStock.slice(0, 2);
    const contextHint = contextTokens.length > 0 ? ' Based on our live catalog today,' : '';
    return res.json({
      success: true,
      reply: `I'd love to help!${contextHint} right now we have ${fallbackPicks.map(formatProductSummary).join(' and ')} ready in stock.\n\nWhat are you planning to cook today, or would you like me to check offers or delivery for your pincode?`,
      recommendations: fallbackPicks,
      quickReplies: ['What fish is best for fry?', 'Show active offers & coupons', 'Check delivery pincodes']
    });
  } catch (error) {
    console.error('Chat Controller Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Assistant is momentarily busy. Please try again in a second.'
    });
  }
}
