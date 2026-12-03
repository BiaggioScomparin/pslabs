const crypto = require('crypto');
const { Pool } = require('pg');

let pool;
let tableInitialized = false;

function getPool() {
  if (!pool) {
    const connectionString =
      process.env.DATABASE_URL ||
      'postgresql://postgres.your-tenant-id:dcad519bf34b193c9e81461b097fecf4@184.107.176.201:6543/postgres';
    pool = new Pool({
      connectionString,
      ssl: false,
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 12000
    });
  }
  return pool;
}

async function ensureTable(p) {
  if (tableInitialized) return;
  await p.query(`
    CREATE TABLE IF NOT EXISTS psl_tiktok_config (
      id TEXT PRIMARY KEY DEFAULT 'default',
      app_key TEXT DEFAULT '',
      app_secret TEXT DEFAULT '',
      service_id TEXT DEFAULT '',
      shop_cipher TEXT DEFAULT '',
      shop_id TEXT DEFAULT '',
      shop_name TEXT DEFAULT '',
      access_token TEXT DEFAULT '',
      refresh_token TEXT DEFAULT '',
      token_expires_at BIGINT DEFAULT 0,
      fee_percent NUMERIC(5,2) DEFAULT 6.00,
      last_sync_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  tableInitialized = true;
}

function generateSign(path, params, appSecret, rawBody = '') {
  const keys = Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'access_token' && params[k] !== undefined && params[k] !== '')
    .sort();
  let paramStr = '';
  for (const k of keys) {
    paramStr += `${k}${params[k]}`;
  }
  const baseStr = `${appSecret}${path}${paramStr}${rawBody}${appSecret}`;
  return crypto.createHmac('sha256', appSecret).update(baseStr).digest('hex');
}

async function tiktokRequest({ path, method = 'GET', query = {}, body = null, config }) {
  const timestamp = Math.floor(Date.now() / 1000);
  const allParams = {
    app_key: config.app_key,
    timestamp: String(timestamp),
    ...query
  };
  if (config.shop_cipher && !path.startsWith('/authorization/')) {
    allParams.shop_cipher = config.shop_cipher;
  }

  const rawBody = body ? JSON.stringify(body) : '';
  const sign = generateSign(path, allParams, config.app_secret, rawBody);
  allParams.sign = sign;

  const qs = new URLSearchParams(allParams).toString();
  const url = `https://open-api.tiktokglobalshop.com${path}?${qs}`;

  const headers = {
    'Content-Type': 'application/json'
  };
  if (config.access_token) {
    headers['x-tts-access-token'] = config.access_token;
  }

  const res = await fetch(url, {
    method,
    headers,
    body: method === 'POST' && rawBody ? rawBody : undefined
  });
  return res.json();
}

async function refreshAccessTokenIfNeeded(p, config) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (!config.refresh_token) return config;
  if (config.token_expires_at && Number(config.token_expires_at) - 300 > nowSec) {
    return config;
  }

  const url = `https://auth.tiktok-shops.com/api/v2/token/refresh?app_key=${encodeURIComponent(config.app_key)}&app_secret=${encodeURIComponent(config.app_secret)}&refresh_token=${encodeURIComponent(config.refresh_token)}&grant_type=refresh_token`;
  const res = await fetch(url);
  const data = await res.json();
  if (data && data.code === 0 && data.data && data.data.access_token) {
    const d = data.data;
    await p.query(
      `UPDATE psl_tiktok_config SET access_token = $1, refresh_token = $2, token_expires_at = $3, updated_at = NOW() WHERE id = 'default';`,
      [d.access_token, d.refresh_token || config.refresh_token, Number(d.access_token_expire_in || 0)]
    );
    return {
      ...config,
      access_token: d.access_token,
      refresh_token: d.refresh_token || config.refresh_token,
      token_expires_at: Number(d.access_token_expire_in || 0)
    };
  }
  return config;
}

function mapOrderToVenda(order, feePercent) {
  const items = Array.isArray(order.line_items) ? order.line_items : [];
  const firstItem = items[0] || {};
  const totalQty = items.reduce((acc, it) => acc + (Number(it.quantity) || 1), 0) || 1;
  const totalAmount = Number(order.payment?.total_amount || order.payment?.sub_total || 0);
  const unitPrice = Number((totalAmount / totalQty).toFixed(2));

  const feeRate = Number(feePercent || 6) / 100;
  const feeCost = Number((totalAmount * feeRate).toFixed(2));
  const unitCost = Number((feeCost / totalQty).toFixed(2));
  const profit = Number((totalAmount - feeCost).toFixed(2));
  const margin = totalAmount > 0 ? Number(((profit / totalAmount) * 100).toFixed(1)) : 0;

  const createdTs = order.create_time ? Number(order.create_time) * 1000 : Date.now();
  const dateStr = new Date(createdTs).toISOString().split('T')[0];

  const clientName =
    order.recipient_address?.name ||
    order.buyer_email ||
    `Cliente TikTok #${String(order.id).slice(-5)}`;
  const clientPhone = order.recipient_address?.phone_number || '';

  const skuCode = firstItem.seller_sku || firstItem.sku_id || 'TTS-ITEM';
  const prodName = items.length > 1
    ? `${firstItem.product_name || 'Produto TikTok'} (+${items.length - 1})`
    : (firstItem.product_name || 'Produto TikTok Shop');
  const dosage = firstItem.sku_name || 'Unidade';

  const statusMap = {
    UNPAID: 'Aguardando Pagto',
    ON_HOLD: 'Em Análise',
    AWAITING_SHIPMENT: 'Pago (Enviar)',
    AWAITING_COLLECTION: 'Pago (Coleta)',
    IN_TRANSIT: 'Enviado',
    DELIVERED: 'Entregue',
    COMPLETED: 'Pago',
    CANCELLED: 'Cancelado'
  };

  return {
    id: `TTS-${order.id}`,
    date: dateStr,
    clientName,
    clientPhone,
    compoundId: 'tiktok-shop',
    code: String(skuCode).slice(0, 24),
    name: String(prodName).slice(0, 80),
    dosage: String(dosage).slice(0, 40),
    qty: totalQty,
    unitPrice,
    unitCost,
    totalSale: totalAmount,
    totalCost: feeCost,
    profit,
    margin,
    paymentMethod: 'TikTok Shop',
    channel: 'TikTok Shop',
    status: statusMap[order.status] || 'Pago',
    costsDetail: {
      vialCost: 0,
      totalPeptideCost: 0,
      extrasCost: feeCost,
      items: [`Taxa TikTok Shop (${Number(feePercent || 6).toFixed(1)}%: R$ ${feeCost.toFixed(2)})`]
    }
  };
}

async function upsertVenda(p, v) {
  await p.query(
    `
    INSERT INTO psl_vendas (id, date, client_name, client_phone, compound_id, code, name, dosage, qty, unit_price, unit_cost, total_sale, total_cost, profit, margin, payment_method, channel, status, costs_detail, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, NOW())
    ON CONFLICT (id) DO UPDATE SET
      status = EXCLUDED.status,
      total_sale = EXCLUDED.total_sale,
      total_cost = EXCLUDED.total_cost,
      profit = EXCLUDED.profit,
      margin = EXCLUDED.margin,
      costs_detail = EXCLUDED.costs_detail,
      updated_at = NOW();
    `,
    [
      v.id,
      v.date,
      v.clientName,
      v.clientPhone,
      v.compoundId,
      v.code,
      v.name,
      v.dosage,
      v.qty,
      v.unitPrice,
      v.unitCost,
      v.totalSale,
      v.totalCost,
      v.profit,
      v.margin,
      v.paymentMethod,
      v.channel,
      v.status,
      JSON.stringify(v.costsDetail)
    ]
  );
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const p = getPool();

  try {
    await ensureTable(p);

    // 1. OAuth Callback from TikTok Shop Partner Center
    if (req.method === 'GET' && req.query && req.query.code) {
      const authCode = req.query.code;
      const cfgRes = await p.query("SELECT * FROM psl_tiktok_config WHERE id = 'default';");
      const config = cfgRes.rows[0];
      if (!config || !config.app_key || !config.app_secret) {
        return res.status(400).send('Configure App Key e App Secret no painel /admin antes de autorizar.');
      }

      const tokenUrl = `https://auth.tiktok-shops.com/api/v2/token/get?app_key=${encodeURIComponent(config.app_key)}&app_secret=${encodeURIComponent(config.app_secret)}&auth_code=${encodeURIComponent(authCode)}&grant_type=authorized_code`;
      const tokenRes = await fetch(tokenUrl);
      const tokenData = await tokenRes.json();

      if (tokenData.code !== 0 || !tokenData.data?.access_token) {
        return res.status(400).send(`Erro ao autenticar TikTok Shop: ${tokenData.message || JSON.stringify(tokenData)}`);
      }

      const accessToken = tokenData.data.access_token;
      const refreshToken = tokenData.data.refresh_token || '';
      const expiresIn = Number(tokenData.data.access_token_expire_in || 0);

      // Fetch authorized shop_cipher
      const shopData = await tiktokRequest({
        path: '/authorization/202309/shops',
        method: 'GET',
        config: { ...config, access_token: accessToken }
      });

      const firstShop = shopData?.data?.shops?.[0] || {};
      await p.query(
        `
        UPDATE psl_tiktok_config
        SET access_token = $1,
            refresh_token = $2,
            token_expires_at = $3,
            shop_cipher = $4,
            shop_id = $5,
            shop_name = $6,
            updated_at = NOW()
        WHERE id = 'default';
        `,
        [
          accessToken,
          refreshToken,
          expiresIn,
          firstShop.cipher || '',
          firstShop.id || '',
          firstShop.name || 'Loja TikTok Shop'
        ]
      );

      res.writeHead(302, { Location: '/admin?tiktok=connected' });
      return res.end();
    }

    // 2. GET Status
    if (req.method === 'GET') {
      const cfgRes = await p.query("SELECT * FROM psl_tiktok_config WHERE id = 'default';");
      const c = cfgRes.rows[0] || {};
      return res.status(200).json({
        ok: true,
        configured: Boolean(c.app_key && c.app_secret),
        connected: Boolean(c.access_token && c.shop_cipher),
        app_key: c.app_key || '',
        has_secret: Boolean(c.app_secret),
        service_id: c.service_id || '',
        shop_name: c.shop_name || '',
        shop_id: c.shop_id || '',
        fee_percent: c.fee_percent !== undefined ? Number(c.fee_percent) : 6,
        last_sync_at: c.last_sync_at || null
      });
    }

    // 3. POST Actions or Webhook
    if (req.method === 'POST') {
      const body = req.body || {};

      // A. TikTok Shop Webhook (Order status update)
      if (body.type !== undefined && body.data && body.data.order_id) {
        const cfgRes = await p.query("SELECT * FROM psl_tiktok_config WHERE id = 'default';");
        let config = cfgRes.rows[0];
        if (!config || !config.access_token) {
          return res.status(200).json({ ok: true, ignored: 'not_connected' });
        }
        config = await refreshAccessTokenIfNeeded(p, config);

        const orderRes = await tiktokRequest({
          path: '/order/202309/orders',
          method: 'GET',
          query: { ids: String(body.data.order_id) },
          config
        });
        const orders = orderRes?.data?.orders || [];
        for (const ord of orders) {
          if (ord.status !== 'CANCELLED') {
            await upsertVenda(p, mapOrderToVenda(ord, config.fee_percent));
          }
        }
        return res.status(200).json({ ok: true, processed: orders.length });
      }

      const { action, payload } = body;

      if (action === 'save_config') {
        const cfgRes = await p.query("SELECT * FROM psl_tiktok_config WHERE id = 'default';");
        const existing = cfgRes.rows[0] || {};
        const appKey = (payload?.app_key ?? existing.app_key ?? '').trim();
        const appSecret = payload?.app_secret ? payload.app_secret.trim() : (existing.app_secret || '');
        const serviceId = (payload?.service_id ?? existing.service_id ?? '').trim();
        const feePercent = payload?.fee_percent !== undefined ? Number(payload.fee_percent) : Number(existing.fee_percent || 6);

        await p.query(
          `
          INSERT INTO psl_tiktok_config (id, app_key, app_secret, service_id, fee_percent, updated_at)
          VALUES ('default', $1, $2, $3, $4, NOW())
          ON CONFLICT (id) DO UPDATE SET
            app_key = EXCLUDED.app_key,
            app_secret = EXCLUDED.app_secret,
            service_id = EXCLUDED.service_id,
            fee_percent = EXCLUDED.fee_percent,
            updated_at = NOW();
          `,
          [appKey, appSecret, serviceId, feePercent]
        );
        return res.status(200).json({ ok: true });
      }

      if (action === 'get_auth_url') {
        const cfgRes = await p.query("SELECT * FROM psl_tiktok_config WHERE id = 'default';");
        const c = cfgRes.rows[0];
        if (!c || !c.app_key) {
          return res.status(400).json({ ok: false, error: 'Salve o App Key e App Secret primeiro.' });
        }
        const url = c.service_id
          ? `https://services.tiktokshop.com/open/authorize?service_id=${encodeURIComponent(c.service_id)}`
          : `https://auth.tiktok-shops.com/oauth/authorize?app_key=${encodeURIComponent(c.app_key)}&state=psllabs`;
        return res.status(200).json({ ok: true, url });
      }

      if (action === 'sync_orders') {
        const cfgRes = await p.query("SELECT * FROM psl_tiktok_config WHERE id = 'default';");
        let config = cfgRes.rows[0];
        if (!config || !config.access_token || !config.shop_cipher) {
          return res.status(400).json({ ok: false, error: 'Loja TikTok Shop ainda não autorizada via OAuth.' });
        }

        config = await refreshAccessTokenIfNeeded(p, config);

        const thirtyDaysAgo = Math.floor(Date.now() / 1000) - 30 * 86400;
        const ordersData = await tiktokRequest({
          path: '/order/202309/orders/search',
          method: 'POST',
          query: { page_size: '50', sort_order: 'DESC', sort_field: 'create_time' },
          body: { create_time_ge: thirtyDaysAgo },
          config
        });

        if (ordersData.code !== 0) {
          return res.status(400).json({
            ok: false,
            error: ordersData.message || 'Erro ao buscar pedidos na TikTok Shop API'
          });
        }

        const orders = ordersData?.data?.orders || [];
        let imported = 0;
        for (const ord of orders) {
          if (ord.status !== 'CANCELLED') {
            await upsertVenda(p, mapOrderToVenda(ord, config.fee_percent));
            imported++;
          }
        }

        await p.query("UPDATE psl_tiktok_config SET last_sync_at = NOW(), updated_at = NOW() WHERE id = 'default';");
        return res.status(200).json({ ok: true, imported, totalFound: orders.length });
      }

      return res.status(400).json({ ok: false, error: 'Ação desconhecida' });
    }

    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  } catch (err) {
    console.error('TikTok API error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
};
