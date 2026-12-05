require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const axios = require('axios');
const { Op } = require('sequelize');
const {
  sequelize,
  Signal,
  License,
  Product,
  Referral,
  Plan,
  Payment,
  User,
} = require('./src/models');

const app = express();
const port = process.env.PORT || 3000;

// ============ ЖЕСТКАЯ НАСТРОЙКА CORS ДЛЯ CHROMIUM ============
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization, x-admin-secret");
  
  // Если браузер (Chromium) присылает OPTIONS (проверку), сразу отвечаем 200 ОК
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  console.log(`📡 Входящий запрос: ${req.method} ${req.originalUrl}`);
  if (Object.keys(req.body).length > 0) {
    console.log(`   Данные:`, JSON.stringify(req.body));
  }
  next();
});
app.use(express.urlencoded({ extended: true }));

// ============ УТИЛИТЫ ============

function generateKey() {
  const part = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `SOVA-${part()}-${part()}-${part()}-${part()}`;
}

function checkAdmin(req, res, next) {
  const secret = req.headers['x-admin-secret'] || req.query.admin_secret;
  if (secret !== process.env.ADMIN_SECRET) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  next();
}

// ============ СИГНАЛЫ ============

app.post('/api/receive_signal', async (req, res) => {
  try {
    const { asset, signal, price, product_code } = req.body;
    if (!asset || !signal) {
      return res.status(400).json({ error: 'Missing asset or signal' });
    }

    let product_id = null;
    if (product_code) {
      const p = await Product.findOne({ where: { code: product_code } });
      if (p) product_id = p.id;
    }

    const newSignal = await Signal.create({
      asset, signal, price, product_id, source: 'MT4 Advisor',
    });

    console.log('📨 Signal saved:', newSignal.id, asset, signal);
    res.status(200).json({ message: 'Signal received', signal: newSignal });
  } catch (error) {
    console.error('Error processing signal:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/get_signals', async (req, res) => {
  try {
    const signals = await Signal.findAll({
      order: [['createdAt', 'DESC']],
      limit: 200,
    });
    res.json({ total: signals.length, signals });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/stats', async (req, res) => {
  try {
    const total = await Signal.count();
    const buy = await Signal.count({ where: { signal: 'buy' } });
    const sell = await Signal.count({ where: { signal: 'sell' } });
    const last = await Signal.findAll({ order: [['createdAt', 'DESC']], limit: 10 });
    res.json({ total_signals: total, buy_signals: buy, sell_signals: sell, last_signals: last });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ ЛИЦЕНЗИИ: ПРОВЕРКА ============

app.post('/api/license/check', async (req, res) => {
  try {
    const { key, device_id, account_number, product_code } = req.body;
    if (!key || !product_code) {
      return res.status(400).json({ error: 'Missing key or product_code' });
    }

    const product = await Product.findOne({ where: { code: product_code } });
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const license = await License.findOne({
      where: { key, product_id: product.id, is_active: true },
    });

    if (!license) {
      return res.json({ status: 'invalid', message: 'Лицензия не найдена' });
    }

    if (license.expires_at && new Date(license.expires_at) < new Date()) {
      await license.update({ is_active: false });
      return res.json({ status: 'expired', message: 'Лицензия истекла' });
    }

    if (!license.device_id) {
      // Первая активация — жёстко привязываем к железу и счёту
      const updates = {};
      if (device_id) updates.device_id = device_id;
      if (account_number) updates.account_number = account_number;
      if (Object.keys(updates).length) await license.update(updates);
      console.log(`🔒 License ${license.key} bound to device: ${device_id}`);
    } else {
      // Последующие запуски — проверяем совпадение
      if (device_id && license.device_id !== device_id) {
        console.warn(`❌ License ${license.key} blocked: device mismatch (${license.device_id} ≠ ${device_id})`);
        return res.json({ status: 'blocked', message: 'Лицензия привязана к другому устройству' });
      }
      if (account_number && license.account_number && license.account_number !== account_number) {
        console.warn(`❌ License ${license.key} blocked: account mismatch`);
        return res.json({ status: 'blocked', message: 'Лицензия привязана к другому счёту' });
      }
    }

    await license.update({ last_check_at: new Date() });

    res.json({
      status: 'ok',
      plan: license.plan_code,
      expires_at: license.expires_at,
      referral_url: product.referral_url,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ ЛИЦЕНЗИИ: АДМИН ============

app.post('/api/license/create', checkAdmin, async (req, res) => {
  try {
    const {
      product_code, plan_code = 'demo', email, telegram_id,
      duration_days, device_id, account_number, expires_at,
    } = req.body;
    if (!product_code) {
      return res.status(400).json({ error: 'Missing product_code' });
    }

    const product = await Product.findOne({ where: { code: product_code } });
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const plan = await Plan.findOne({ where: { code: plan_code } });
    if (!plan) return res.status(404).json({ error: 'Plan not found' });

    let user = null;
    if (email || telegram_id) {
      [user] = await User.findOrCreate({
        where: email ? { email } : { telegram_id },
        defaults: { email, telegram_id, name: email || telegram_id },
      });
    }

    let expiresAt;
    if (expires_at) {
      expiresAt = new Date(expires_at);
    } else {
      const days = duration_days || plan.duration_days;
      expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + days);
    }

    const key = generateKey();
    const license = await License.create({
      key,
      user_id: user ? user.id : null,
      product_id: product.id,
      plan_code: plan.code,
      expires_at: expiresAt,
      device_id: device_id || null,
      account_number: account_number || null,
      is_active: true,
    });

    res.json({ status: 'ok', license });
  } catch (error) {
    console.error('License create error:', error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

app.get('/api/license/list', checkAdmin, async (req, res) => {
  try {
    const { product_code, limit = 200 } = req.query;
    const where = {};
    if (product_code) {
      const product = await Product.findOne({ where: { code: product_code } });
      if (product) where.product_id = product.id;
    }

    const licenses = await License.findAll({
      where,
      order: [['createdAt', 'DESC']],
      limit: parseInt(limit),
      include: [{ model: Product, attributes: ['code', 'name'] }],
    });

    res.json({ total: licenses.length, licenses });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/license/activate', checkAdmin, async (req, res) => {
  try {
    const { key } = req.body;
    if (!key) return res.status(400).json({ error: 'Missing key' });

    const license = await License.findOne({ where: { key } });
    if (!license) return res.status(404).json({ error: 'License not found' });

    await license.update({ is_active: true });
    res.json({ status: 'ok', message: 'Лицензия активирована' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/license/deactivate', checkAdmin, async (req, res) => {
  try {
    const { key } = req.body;
    if (!key) return res.status(400).json({ error: 'Missing key' });

    const license = await License.findOne({ where: { key } });
    if (!license) return res.status(404).json({ error: 'License not found' });

    await license.update({ is_active: false });
    res.json({ status: 'ok', message: 'Лицензия деактивирована' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/license/update', checkAdmin, async (req, res) => {
  try {
    const { key, expires_at, device_id, account_number, plan_code, is_active } = req.body;
    if (!key) return res.status(400).json({ error: 'Missing key' });

    const license = await License.findOne({ where: { key } });
    if (!license) return res.status(404).json({ error: 'License not found' });

    const updates = {};
    if (expires_at) updates.expires_at = new Date(expires_at);
    if (plan_code) updates.plan_code = plan_code;
    if (is_active !== undefined) updates.is_active = is_active;
    if (device_id !== undefined) updates.device_id = device_id || null;
    if (account_number !== undefined) updates.account_number = account_number || null;

    await license.update(updates);
    res.json({ status: 'ok', license });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/license/unbind', checkAdmin, async (req, res) => {
  try {
    const { key } = req.body;
    if (!key) return res.status(400).json({ error: 'Missing key' });

    const license = await License.findOne({ where: { key } });
    if (!license) return res.status(404).json({ error: 'License not found' });

    await license.update({ device_id: null, account_number: null });
    res.json({ status: 'ok', message: 'Привязки сняты' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ ПРОДУКТЫ: ПУБЛИЧНЫЙ API (для сайта) ============

app.get('/api/products', async (req, res) => {
  try {
    const { cat } = req.query;
    const where = { is_active: true };
    if (cat) where.cat = cat;

    const products = await Product.findAll({
      where,
      order: [['id', 'ASC']],
      attributes: { exclude: ['createdAt', 'updatedAt'] },
    });

    res.json({ total: products.length, products });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/products/:code', async (req, res) => {
  try {
    const product = await Product.findOne({
      where: { code: req.params.code, is_active: true },
      attributes: { exclude: ['createdAt', 'updatedAt'] },
    });
    if (!product) return res.status(404).json({ error: 'Product not found' });

    res.json({ product });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ BOT CONFIG (публичный API для бота) ============

app.get('/api/bot/config/:product_code', async (req, res) => {
  try {
    const product = await Product.findOne({
      where: { code: req.params.product_code, is_active: true },
    });
    if (!product) return res.status(404).json({ error: 'Product not found' });

    res.json({
      broker_url: product.referral_url || '',
      referral_url: product.referral_url || '',
      product_name: product.name,
      product_version: product.version,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ ОДНОРАЗОВОЕ ДЕМО ============

app.post('/api/license/demo', async (req, res) => {
  try {
    const { device_id, product_code } = req.body;

    if (!device_id || !product_code) {
      return res.status(400).json({
        status: 'error',
        message: 'Missing device_id or product_code',
      });
    }

    const product = await Product.findOne({ where: { code: product_code } });
    if (!product) {
      return res.status(404).json({ status: 'error', message: 'Product not found' });
    }

    const existingDemo = await License.findOne({
      where: {
        product_id: product.id,
        device_id: device_id,
        plan_code: 'demo',
      },
    });

    if (existingDemo) {
      console.log('⚠️ Demo already used for device:', device_id);
      return res.json({
        status: 'used',
        message: 'Демо уже использовалось на этом устройстве. Купите лицензию.',
        referral_url: product.referral_url || '',
      });
    }

    const plan = await Plan.findOne({ where: { code: 'demo' } });
    const days = plan ? plan.duration_days : 7;

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + days);

    const key = generateKey();
    const license = await License.create({
      key,
      product_id: product.id,
      plan_code: 'demo',
      device_id: device_id,
      expires_at: expiresAt,
      is_active: true,
    });

    console.log('✅ Demo license created:', key, '| device:', device_id);

    res.json({
      status: 'ok',
      key: license.key,
      plan: 'demo',
      expires_at: license.expires_at,
      referral_url: product.referral_url || '',
    });
  } catch (error) {
    console.error('Demo activation error:', error);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

// ============ ПРОДУКТЫ (для админки) ============

app.get('/api/admin/products', checkAdmin, async (req, res) => {
  try {
    const products = await Product.findAll({ order: [['id', 'ASC']] });
    res.json({ total: products.length, products });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/admin/product/update', checkAdmin, async (req, res) => {
  try {
    const { code } = req.body;
    if (!code) return res.status(400).json({ error: 'Missing code' });

    const product = await Product.findOne({ where: { code } });
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const allowed = [
      'name', 'version', 'tag', 'cat', 'icon', 'platform', 'product_type',
      'short_description', 'description',
      'video_url', 'poster_url', 'duration',
      'private_desc', 'private_features', 'private_price_usd',
      'private_prefix', 'private_suffix', 'private_note',
      'business_desc', 'business_features', 'business_price_usd',
      'business_prefix', 'business_suffix', 'business_note',
      'service_desc', 'packages',
      'price_usd', 'referral_url', 'social_url', 'download_url', 'faq_url',
      'video_preview_url', 'video_payment_url', 'video_install_url', 'video_usage_url',
      'install_text', 'usage_text', 'payment_text',
      'payment_crypto', 'payment_yoomoney', 'payment_sber',
      'is_active',
    ];
    const updates = {};
    for (const field of allowed) {
      if (req.body[field] !== undefined) {
        updates[field] = (req.body[field] === '') ? null : req.body[field];
      }
    }

    await product.update(updates);
    res.json({ status: 'ok', product });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/admin/product/create', checkAdmin, async (req, res) => {
  try {
    const { code, name } = req.body;
    if (!code || !name) {
      return res.status(400).json({ error: 'Missing code or name' });
    }

    const exists = await Product.findOne({ where: { code } });
    if (exists) return res.status(409).json({ error: 'Product with this code already exists' });

    const product = await Product.create(req.body);
    res.json({ status: 'ok', product });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error', message: error.message });
  }
});

app.post('/api/admin/product/delete', checkAdmin, async (req, res) => {
  try {
    const { code } = req.body;
    if (!code) return res.status(400).json({ error: 'Missing code' });

    const product = await Product.findOne({ where: { code } });
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const licensesCount = await License.count({ where: { product_id: product.id } });
    if (licensesCount > 0) {
      await product.update({ is_active: false });
      return res.json({ status: 'ok', message: `Продукт выключен (у него ${licensesCount} лицензий)` });
    }

    await product.destroy();
    res.json({ status: 'ok', message: 'Продукт удалён' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ TELEGRAM NOTIFICATIONS ============

async function sendTelegram(message) {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
    console.log('⚠️ Telegram not configured, skip');
    return;
  }
  try {
    await axios.post(
      `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        chat_id: process.env.TELEGRAM_CHAT_ID,
        text: message,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }
    );
    console.log('📱 Telegram sent');
  } catch (err) {
    console.error('❌ Telegram error:', err.message);
  }
}

// ============ LUCKY JET: ПРИЕМ ID ОТ БОТА (WEBHOOK) ============

app.post('/api/telegram/luckyjet/webhook', async (req, res) => {
  try {
    const message = req.body.message;
    
    if (message && message.text) {
      const text = message.text;
      // Ищем ID (цифры в начале строки)
      const match = text.match(/^(\d+)/);
      
      if (match && match[1]) {
        const userId = match[1];
        
        // Сохраняем в базу (ON CONFLICT DO NOTHING - чтобы не было ошибки, если ID уже есть)
        await sequelize.query(
          `INSERT INTO luckyjet_ids (user_id) VALUES (:userId) ON CONFLICT (user_id) DO NOTHING;`,
          { replacements: { userId } }
        );
        
        console.log(`🎰 Зафиксирована регистрация Lucky Jet: ${userId}`);
      }
    }
    
    res.sendStatus(200); // Telegram требует ответ 200
  } catch (error) {
    console.error('LJ Webhook error:', error);
    res.sendStatus(500);
  }
});

// ============ LUCKY JET: ПРОВЕРКА ID ДЛЯ ПРОГРАММЫ ============

app.post('/api/luckyjet/check_id', async (req, res) => {
  try {
    const { id } = req.body;
    
    if (!id) return res.status(400).json({ error: 'ID не передан' });

    // Ищем ID в базе
    const [results] = await sequelize.query(
      `SELECT * FROM luckyjet_ids WHERE user_id = :id LIMIT 1;`,
      { replacements: { id } }
    );
    
    if (results.length > 0) {
      res.json({ status: 'ok', message: 'ID найден' });
    } else {
      res.json({ status: 'not_found', message: 'Регистрация не найдена' });
    }
  } catch (error) {
    console.error('Check ID error:', error);
    res.status(500).json({ error: 'DB error' });
  }
});

// ============ 1WIN: ГЛОБАЛЬНЫЙ POSTBACK ============

app.get('/api/1win/postback', async (req, res) => {
  try {
    // 1win передает данные через query parameters (GET-запрос)
    const { event, user_id, amount, country } = req.query;

    console.log(`📨 Postback от 1win: event=${event}, user_id=${user_id}, amount=${amount || '—'}`);

    // Обрабатываем только события с ID игрока
    if (user_id) {
      
      // --- 1. РЕГИСТРАЦИЯ ---
      if (event === 'registration') {
        // Записываем ID в базу (чтобы ваша программа могла его проверить)
        const [result] = await sequelize.query(
          `INSERT INTO luckyjet_ids (user_id) VALUES (:userId) ON CONFLICT (user_id) DO NOTHING RETURNING id;`,
          { replacements: { userId: user_id } }
        );
        
        // Если result есть, значит запись действительно была добавлена (не дубль)
        if (result && result.length > 0) {
            console.log(`🎰 Зафиксирована регистрация 1win: ${user_id}`);
            
            // Отправляем уведомление вам в Telegram
            const countryStr = country ? `\n🌍 Страна: ${country}` : '';
            await sendTelegram(
              `🆕 <b>Новая регистрация в 1win!</b>\n\n` +
              `🆔 ID игрока: <code>${user_id}</code>${countryStr}\n` +
              `📅 Время: ${new Date().toLocaleString('ru-RU')}`
            );
        } else {
            console.log(`ℹ️ Игрок ${user_id} уже есть в базе (пропускаем уведомление)`);
        }
      }
      
      // --- 2. ДЕПОЗИТ (Опционально) ---
      else if (event === 'deposit' || event === 'first_deposit') {
        // Если хотите получать уведомления о депозитах
        console.log(`💰 Депозит от 1win: ${user_id}, сумма: ${amount}`);
        
        await sendTelegram(
          `💰 <b>Депозит в 1win!</b>\n\n` +
          `🆔 ID игрока: <code>${user_id}</code>\n` +
          `💵 Сумма: <b>${amount || '—'}</b>\n` +
          `📅 Время: ${new Date().toLocaleString('ru-RU')}`
        );
      }
    }

    // Обязательно отвечаем 1win статусом 200 OK, чтобы они считали постбэк доставленным
    res.status(200).send('OK');
    
  } catch (error) {
    console.error('❌ 1win Postback error:', error);
    res.status(500).send('Error');
  }
});

// ============ ОБРАБОТКА ЗАЯВОК С САЙТА ============

app.post('/api/contact', async (req, res) => {
  try {
    const data = req.body;
    let message = `📩 <b>Новая заявка с сайта!</b>\n\n`;

    if (data.formType === 'b2b') {
      message += `🏢 <b>B2B Запрос счёта</b>\n\n`;
      message += `<b>Компания:</b> ${data.company || '—'}\n`;
      message += `<b>УНП:</b> ${data.unp || '—'}\n`;
      message += `<b>Адрес:</b> ${data.address || '—'}\n`;
      message += `<b>Контактное лицо:</b> ${data.contactName || '—'} (${data.position || 'должность не указана'})\n`;
      message += `<b>Email:</b> ${data.email || '—'}\n`;
      message += `<b>Телефон:</b> ${data.phone || '—'}\n`;
      message += `<b>Комментарий:</b> ${data.comment || '—'}\n`;
    } else {
      message += `💼 <b>Заявка на услугу / лидогенерацию</b>\n\n`;
      message += `<b>Имя:</b> ${data.name || '—'}\n`;
      message += `<b>Компания:</b> ${data.company || '—'}\n`;
      message += `<b>Email:</b> ${data.email || '—'}\n`;
      message += `<b>Телефон:</b> ${data.phone || '—'}\n`;
      message += `<b>Отрасль:</b> ${data.industry || '—'}\n`;
      message += `<b>Регион:</b> ${data.region || '—'}\n`;
      message += `<b>Пакет:</b> ${data.package || '—'}\n`;
      message += `<b>Бюджет:</b> ${data.budget || '—'}\n`;
      message += `<b>Комментарий:</b> ${data.comment || '—'}\n`;
    }

    await sendTelegram(message);
    res.json({ status: 'ok', message: 'Заявка отправлена' });
  } catch (error) {
    console.error('Contact form error:', error);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// ============ ПЛАТЕЖИ (BePaid) ============

app.post('/api/payment/create', async (req, res) => {
  try {
    const { product_code, plan_code, email, telegram_id, custom_amount, custom_currency, account_number } = req.body;

    if (!product_code || !plan_code || (!email && !telegram_id)) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const product = await Product.findOne({ where: { code: product_code } });
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const plan = await Plan.findOne({ where: { code: plan_code } });
    if (!plan) return res.status(404).json({ error: 'Plan not found' });

    const priceValue = custom_amount ? parseFloat(custom_amount) : parseFloat(plan.price);
    const currencyValue = custom_currency || plan.currency;
    const amount = Math.round(priceValue * 100);
    const trackingId = `${product_code}_${plan_code}_${Date.now()}`;

    const bepaidResponse = await axios.post(
      'https://checkout.bepaid.by/ctp/api/checkouts',
      {
        checkout: {
          transaction_type: 'payment',
          attempts: 3,
          test: false,
          order: {
            currency: currencyValue,
            amount: amount,
            description: `${product.name} - ${plan.name}`,
            tracking_id: trackingId,
          },
          settings: {
            notification_url: 'https://api.sovabot.com/api/payment/webhook',
            return_url: 'https://sovabot.com/payment/success',
            agreement_toggle: {
              value: true,
              text: 'Я согласен с условиями предоставления услуг',
            },
          },
          payment_method: {
            types: ['credit_card'],
          },
          customer: {
            email: email || undefined,
          },
        },
      },
      {
        auth: {
          username: process.env.BEPAID_SHOP_ID,
          password: process.env.BEPAID_SECRET_KEY,
        },
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'X-API-Version': '2',
        },
      }
    );

    const paymentUrlRaw = bepaidResponse.data?.checkout?.redirect_url;
    const token = bepaidResponse.data?.checkout?.token;

    if (!paymentUrlRaw) {
      console.error('BePaid response missing redirect_url:', bepaidResponse.data);
      return res.status(500).json({ error: 'Payment gateway error', details: bepaidResponse.data });
    }

    let paymentUrl = paymentUrlRaw;
    if (paymentUrl.includes('/widget/hpp.html')) {
      paymentUrl = `https://checkout.bepaid.by/v2/checkout?token=${token}`;
      console.log('🔄 Widget URL converted to:', paymentUrl);
    }

    const payment = await Payment.create({
      amount: priceValue,
      currency: currencyValue,
      status: 'pending',
      provider: 'bepaid',
      provider_payment_id: token,
      raw_payload: {
        tracking_id: trackingId,
        product_code,
        plan_code,
        email,
        telegram_id,
        custom_amount: custom_amount || null,
        custom_currency: currencyValue,
        account_number: account_number || null,
      },
    });

    res.json({
      status: 'ok',
      payment_url: paymentUrl,
      payment_url_raw: paymentUrlRaw,
      payment_id: payment.id,
      tracking_id: trackingId,
    });

    sendTelegram(
      `💳 <b>Новая попытка оплаты</b>\n\n` +
      `📦 Продукт: ${product.name}\n` +
      `💰 Сумма: ${priceValue} ${currencyValue}\n` +
      `📧 Email: ${email || '—'}\n` +
      `🆔 Счёт: ${account_number || '—'}\n` +
      `📊 Payment ID: ${payment.id}`
    ).catch(() => {});

  } catch (error) {
    console.error('BePaid create payment error:', error.response?.data || error.message);
    res.status(500).json({ error: 'Internal server error', details: error.response?.data });
  }
});

// ============ EMAIL (Resend) ============

const { Resend } = require('resend');
const resend = new Resend(process.env.RESEND_API_KEY);

async function sendLicenseEmail(to, licenseKey, product, plan, expiresAt) {
  if (!to) {
    console.log('⚠️ No email for license, skipping send');
    return;
  }
  if (!process.env.RESEND_API_KEY) {
    console.error('⚠️ RESEND_API_KEY not set, skipping email');
    return;
  }

  const expiresStr = new Date(expiresAt).toLocaleDateString('ru-RU', {
    day: '2-digit', month: '2-digit', year: 'numeric'
  });

  const downloadUrl = product.download_url || 'https://sovabot.com';
  const html = `
    <div style="font-family: -apple-system, sans-serif; max-width: 560px; margin: 0 auto; background: #0f1825; color: #e8eef5; border-radius: 16px; padding: 40px 32px;">
      <div style="text-align: center; margin-bottom: 32px;">
        <div style="font-size: 48px;">🦉</div>
        <h1 style="color: #ff9500; font-family: sans-serif; font-size: 22px; margin: 12px 0 0;">SOVA TRADE BOT</h1>
      </div>

      <h2 style="color: #fff; font-size: 20px; text-align: center; margin-bottom: 24px;">Оплата прошла успешно</h2>

      <div style="background: #1a2534; border-radius: 12px; padding: 24px; margin-bottom: 24px;">
        <div style="color: #8b9bb3; font-size: 12px; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 8px;">Ваш лицензионный ключ</div>
        <div style="font-family: monospace; font-size: 20px; color: #00e676; font-weight: 700; letter-spacing: 2px; word-break: break-all;">${licenseKey}</div>
      </div>

      <div style="background: #1a2534; border-radius: 12px; padding: 20px; margin-bottom: 24px;">
        <div style="color: #8b9bb3; font-size: 13px; line-height: 1.8;">
          <div><b style="color: #fff;">Продукт:</b> ${product.name}</div>
          <div><b style="color: #fff;">Тариф:</b> ${plan.name}</div>
          <div><b style="color: #fff;">Действует до:</b> ${expiresStr}</div>
        </div>
      </div>

      <div style="text-align: center; margin-bottom: 24px;">
        <a href="${downloadUrl}" style="display: inline-block; background: #ff9500; color: #0f1825; padding: 14px 32px; border-radius: 10px; text-decoration: none; font-weight: 700; font-size: 14px;">Скачать программу</a>
      </div>

      <div style="color: #8b9bb3; font-size: 13px; line-height: 1.7;">
        <b style="color: #fff;">Что делать дальше:</b>
        <ol style="padding-left: 20px; margin: 12px 0;">
          <li>Скачайте и установите программу</li>
          <li>Запустите — откроется форма активации</li>
          <li>Введите ключ выше и ID торгового счёта</li>
        </ol>
      </div>

      <div style="margin-top: 32px; padding-top: 24px; border-top: 1px solid #2a3a52; text-align: center; color: #6b7a90; font-size: 12px;">
        Нужна помощь? <a href="mailto:Lecha1211@mail.ru" style="color: #ff9500;">Lecha1211@mail.ru</a><br>
        <a href="https://sovabot.com" style="color: #ff9500;">sovabot.com</a>
      </div>
    </div>
  `;

  try {
    const result = await resend.emails.send({
      from: 'SOVA <noreply@sovabot.com>',
      to: [to],
      subject: `Ваш лицензионный ключ SOVA — ${licenseKey}`,
      html,
    });
    console.log('📧 Email sent:', result.id || 'ok', '→', to);
  } catch (err) {
    console.error('❌ Email send error:', err.message);
  }
}

app.post('/api/payment/webhook', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Basic ')) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const base64Credentials = authHeader.split(' ')[1];
    const credentials = Buffer.from(base64Credentials, 'base64').toString('utf-8');
    const [shopId, secretKey] = credentials.split(':');

    if (shopId !== process.env.BEPAID_SHOP_ID || secretKey !== process.env.BEPAID_SECRET_KEY) {
      console.warn('❌ Webhook: Invalid credentials');
      return res.status(403).json({ error: 'Forbidden' });
    }

    const { transaction } = req.body;
    if (!transaction) {
      return res.status(200).json({ status: 'ok', warning: 'no transaction' });
    }

    console.log('📨 BePaid Webhook:', transaction.uid, '| status:', transaction.status);

    let payment = null;

    if (transaction.tracking_id) {
      payment = await Payment.findOne({
        where: {
          raw_payload: {
            [Op.contains]: { tracking_id: transaction.tracking_id },
          },
        },
      });
      if (payment) console.log('✅ Payment found by tracking_id');
    }

    if (!payment && transaction.token) {
      payment = await Payment.findOne({ where: { provider_payment_id: transaction.token } });
      if (payment) console.log('✅ Payment found by token');
    }

    if (!payment) {
      payment = await Payment.findOne({ where: { provider_payment_id: transaction.uid } });
      if (payment) console.log('✅ Payment found by uid');
    }

    if (!payment) {
      console.warn('⚠️ Payment not found for uid:', transaction.uid);
      return res.status(200).json({ status: 'ok', warning: 'payment not found' });
    }

    await payment.update({
      status: transaction.status === 'successful' ? 'paid' : transaction.status,
      raw_payload: { ...payment.raw_payload, webhook: transaction },
    });

    if (transaction.status !== 'successful') {
      console.log('ℹ️ Non-successful payment, license not issued');
      return res.status(200).json({ status: 'ok' });
    }

    const meta = payment.raw_payload || {};
    const { product_code, plan_code, email, telegram_id, account_number } = meta;

    if (!product_code || !plan_code) {
      console.error('❌ Missing product_code/plan_code in payment meta');
      return res.status(200).json({ status: 'ok', warning: 'missing meta' });
    }

    const product = await Product.findOne({ where: { code: product_code } });
    const plan = await Plan.findOne({ where: { code: plan_code } });

    if (!product || !plan) {
      console.error('❌ Product or Plan not found');
      return res.status(200).json({ status: 'ok', warning: 'product/plan not found' });
    }

    let user = null;
    if (email || telegram_id) {
      [user] = await User.findOrCreate({
        where: email ? { email } : { telegram_id },
        defaults: { email, telegram_id, name: email || telegram_id },
      });
    }

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + plan.duration_days);

    const key = generateKey();
    const license = await License.create({
      key,
      user_id: user ? user.id : null,
      product_id: product.id,
      plan_code: plan.code,
      expires_at: expiresAt,
      account_number: account_number || null,
      is_active: true,
    });

    await payment.update({
      user_id: user ? user.id : null,
      product_id: product.id,
      plan_id: plan.id,
    });

    console.log('✅ ЛИЦЕНЗИЯ ВЫДАНА:', key, '| email:', email, '| product:', product_code);

    await sendLicenseEmail(email, key, product, plan, expiresAt);

    sendTelegram(
      `✅ <b>ОПЛАТА ПОЛУЧЕНА</b>\n\n` +
      `📦 Продукт: ${product.name}\n` +
      `💰 ${payment.amount} ${payment.currency}\n` +
      `📧 Email: ${email || '—'}\n` +
      `🆔 Счёт: ${account_number || '—'}\n` +
      `🔑 Ключ: <code>${key}</code>\n` +
      `📅 До: ${expiresAt.toLocaleDateString('ru-RU')}`
    ).catch(() => {});

    res.status(200).json({ status: 'ok', license_key: key });
  } catch (error) {
    console.error('Webhook error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ РЕФЕРАЛЫ ============

app.post('/api/referral/track', async (req, res) => {
  try {
    const { partner, program, click_id, utm_source, utm_campaign } = req.body;
    if (!partner) return res.status(400).json({ error: 'Missing partner' });

    const ref = await Referral.create({
      partner, program, click_id, utm_source, utm_campaign,
    });
    res.json({ status: 'ok', referral_id: ref.id });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ АДМИН: ДАННЫЕ ============

app.get('/api/admin/stats', checkAdmin, async (req, res) => {
  try {
    const usersCount = await User.count();
    const licensesCount = await License.count();
    const activeLicenses = await License.count({ where: { is_active: true } });
    const paymentsCount = await Payment.count();
    const paidPayments = await Payment.findAll({ where: { status: 'paid' } });
    const revenue = paidPayments.reduce((sum, p) => sum + parseFloat(p.amount || 0), 0);
    const signalsCount = await Signal.count();

    res.json({
      users: usersCount,
      licenses: licensesCount,
      active_licenses: activeLicenses,
      payments: paymentsCount,
      paid_payments: paidPayments.length,
      revenue_byn: revenue.toFixed(2),
      signals: signalsCount,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/admin/users', checkAdmin, async (req, res) => {
  try {
    const users = await User.findAll({
      order: [['createdAt', 'DESC']],
      limit: 200,
      include: [{ model: License, attributes: ['key', 'plan_code', 'expires_at', 'is_active'] }],
    });
    res.json({ total: users.length, users });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/admin/payments', checkAdmin, async (req, res) => {
  try {
    const payments = await Payment.findAll({
      order: [['createdAt', 'DESC']],
      limit: 200,
    });
    res.json({ total: payments.length, payments });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============ АДМИНКА: HTML ============

const ADMIN_HTML = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<title>SOVA Core — Админка</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f4f5f7; color: #1a1a1a; }
  .header { background: #1a1a2e; color: #fff; padding: 16px 24px; display: flex; align-items: center; justify-content: space-between; }
  .header h1 { margin: 0; font-size: 20px; }
  .header .secret { display: flex; gap: 8px; align-items: center; }
  .header input { padding: 8px 12px; border-radius: 6px; border: 1px solid #444; background: #2a2a3e; color: #fff; width: 260px; font-size: 13px; }
  .header button { padding: 8px 16px; border-radius: 6px; border: none; background: #ff9500; color: #fff; font-weight: 600; cursor: pointer; }
  .header button:hover { background: #e08600; }
  .tabs { background: #fff; padding: 0 24px; border-bottom: 1px solid #e0e0e0; display: flex; gap: 4px; }
  .tab { padding: 14px 20px; cursor: pointer; border-bottom: 3px solid transparent; font-weight: 500; color: #666; font-size: 14px; }
  .tab.active { color: #1a1a2e; border-bottom-color: #ff9500; }
  .tab:hover { color: #1a1a2e; }
  .content { padding: 24px; }
  .panel { display: none; }
  .panel.active { display: block; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 16px; margin-bottom: 24px; }
  .card { background: #fff; padding: 20px; border-radius: 10px; box-shadow: 0 1px 3px rgba(0,0,0,0.06); }
  .card .label { color: #888; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 6px; }
  .card .value { font-size: 28px; font-weight: 700; color: #1a1a2e; }
  table { width: 100%; background: #fff; border-radius: 10px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.06); border-collapse: collapse; }
  table th { text-align: left; padding: 12px 14px; font-size: 12px; text-transform: uppercase; color: #888; letter-spacing: 0.5px; background: #fafafa; border-bottom: 1px solid #eee; }
  table td { padding: 12px 14px; border-bottom: 1px solid #f0f0f0; font-size: 13px; vertical-align: middle; }
  table tr:last-child td { border-bottom: none; }
  table tr:hover td { background: #fafafa; }
  .badge { display: inline-block; padding: 3px 8px; border-radius: 4px; font-size: 11px; font-weight: 600; }
  .badge.ok { background: #d4f5d4; color: #1a7a1a; }
  .badge.warn { background: #fff4d4; color: #8a6a00; }
  .badge.err { background: #ffd4d4; color: #8a1a1a; }
  .badge.gray { background: #eee; color: #666; }
  .empty { text-align: center; padding: 40px; color: #999; background: #fff; border-radius: 10px; }
  .key { font-family: monospace; font-size: 12px; background: #f5f5f5; padding: 2px 6px; border-radius: 4px; }
  .refresh { margin-bottom: 16px; display: flex; gap: 8px; flex-wrap: wrap; }
  .refresh button, .btn { padding: 8px 14px; border-radius: 6px; border: 1px solid #ddd; background: #fff; cursor: pointer; font-size: 13px; }
  .refresh button:hover, .btn:hover { background: #f5f5f5; }
  .btn-primary, .refresh .btn-primary { background: #ff9500; color: #fff; border-color: #ff9500; }
  .btn-primary:hover, .refresh .btn-primary:hover { background: #e08600; }
  .btn-sm { padding: 4px 10px; font-size: 12px; border-radius: 4px; }
  .btn-danger { color: #8a1a1a; }
  .btn-success { color: #1a7a1a; }
  .status-msg { font-size: 13px; color: #888; margin-left: 12px; }
  .modal-bg { display: none; position: fixed; top: 0; left: 0; right: 0; bottom: 0; background: rgba(0,0,0,0.5); z-index: 1000; align-items: center; justify-content: center; }
  .modal-bg.active { display: flex; }
  .modal { background: #fff; border-radius: 12px; padding: 24px; width: 100%; max-width: 500px; }
  .modal h2 { margin: 0 0 16px 0; font-size: 18px; }
  .modal .field { margin-bottom: 14px; }
  .modal .field label { display: block; font-size: 12px; color: #666; margin-bottom: 4px; text-transform: uppercase; letter-spacing: 0.5px; }
  .modal .field input, .modal .field textarea, .modal .field select { width: 100%; padding: 8px 12px; border: 1px solid #ddd; border-radius: 6px; font-size: 14px; font-family: inherit; }
  .modal .actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 20px; }
  .modal .actions button { padding: 8px 16px; border-radius: 6px; cursor: pointer; font-size: 14px; border: 1px solid #ddd; background: #fff; }
  .modal .actions button.primary { background: #ff9500; color: #fff; border-color: #ff9500; }
  .modal .actions button:hover { opacity: 0.9; }
  .toast { position: fixed; bottom: 24px; right: 24px; padding: 12px 20px; border-radius: 8px; color: #fff; font-size: 14px; z-index: 2000; opacity: 0; transition: opacity 0.3s; pointer-events: none; }
  .toast.show { opacity: 1; }
  .toast.ok { background: #1a7a1a; }
  .toast.err { background: #8a1a1a; }
  .bind-info { font-size: 11px; color: #888; font-family: monospace; }
  .section-title {
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: #888;
    margin: 18px 0 8px;
    padding-bottom: 4px;
    border-bottom: 1px solid #eee;
  }
  .section-title:first-of-type { margin-top: 0; }
  .hint { font-size: 11px; color: #999; margin-top: 4px; line-height: 1.4; }

  @media (max-width: 900px) {
    .cards { grid-template-columns: repeat(3, 1fr); }
  }

  @media (max-width: 768px) {
    .header { flex-direction: column; gap: 10px; align-items: stretch; padding: 12px 14px; }
    .header h1 { font-size: 17px; text-align: center; }
    .header .secret { width: 100%; }
    .header input { flex: 1; width: auto; min-width: 0; }
    .header button { padding: 8px 14px; }
    .status-msg { display: none; }
    .tabs { overflow-x: auto; -webkit-overflow-scrolling: touch; padding: 0 12px; scrollbar-width: none; }
    .tabs::-webkit-scrollbar { display: none; }
    .tab { padding: 12px 14px; font-size: 13px; white-space: nowrap; }
    .content { padding: 12px; }
    .cards { grid-template-columns: repeat(2, 1fr); gap: 10px; margin-bottom: 16px; }
    .card { padding: 14px; }
    .card .label { font-size: 10px; }
    .card .value { font-size: 22px; }
    .refresh { flex-wrap: wrap; gap: 6px; }
    .refresh button, .btn { padding: 7px 12px; font-size: 12px; }
    #licensesTable, #paymentsTable, #usersTable, #signalsTable, #productsTable {
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      border-radius: 10px;
    }
    #licensesTable table, #paymentsTable table, #usersTable table,
    #signalsTable table, #productsTable table {
      min-width: 720px;
    }
    table th { padding: 10px 8px; font-size: 10px; }
    table td { padding: 10px 8px; font-size: 12px; }
    .modal-bg { padding: 12px; align-items: flex-start; padding-top: 40px; overflow-y: auto; }
    .modal { max-width: 100%; padding: 18px; border-radius: 10px; }
    .modal h2 { font-size: 16px; }
    .modal .field input, .modal .field select { padding: 10px 12px; font-size: 14px; }
    .modal .actions { flex-direction: column-reverse; gap: 6px; }
    .modal .actions button { width: 100%; padding: 10px; }
    .toast { left: 12px; right: 12px; bottom: 12px; text-align: center; font-size: 13px; }
  }

  @media (max-width: 380px) {
    .cards { grid-template-columns: 1fr; }
    .header h1 { font-size: 15px; }
  }
</style>
</head>
<body>
<div class="header">
  <h1>🦉 SOVA Core — Админка</h1>
  <div class="secret">
    <input type="password" id="secretInput" placeholder="ADMIN_SECRET" />
    <button onclick="login()">Войти</button>
    <span class="status-msg" id="statusMsg"></span>
  </div>
</div>

<div class="tabs">
  <div class="tab active" data-tab="dashboard" onclick="switchTab('dashboard')">Дашборд</div>
  <div class="tab" data-tab="licenses" onclick="switchTab('licenses')">Лицензии</div>
  <div class="tab" data-tab="products" onclick="switchTab('products')">Продукты</div>
  <div class="tab" data-tab="payments" onclick="switchTab('payments')">Платежи</div>
  <div class="tab" data-tab="users" onclick="switchTab('users')">Клиенты</div>
  <div class="tab" data-tab="signals" onclick="switchTab('signals')">Сигналы</div>
</div>

<div class="content">
  <div class="panel active" id="panel-dashboard">
    <div class="refresh"><button onclick="loadDashboard()">🔄 Обновить</button></div>
    <div class="cards" id="dashboardCards"></div>
  </div>

  <div class="panel" id="panel-licenses">
    <div class="refresh">
      <button onclick="loadLicenses()">🔄 Обновить</button>
      <button class="btn-primary" onclick="openLicenseModal()">+ Создать лицензию</button>
    </div>
    <div id="licensesTable"></div>
  </div>

  <div class="panel" id="panel-products">
    <div class="refresh">
      <button onclick="loadProducts()">🔄 Обновить</button>
      <button class="btn-primary" onclick="openProductModal(null)">+ Добавить продукт</button>
    </div>
    <div id="productsTable"></div>
  </div>

  <div class="panel" id="panel-payments">
    <div class="refresh"><button onclick="loadPayments()">🔄 Обновить</button></div>
    <div id="paymentsTable"></div>
  </div>

  <div class="panel" id="panel-users">
    <div class="refresh"><button onclick="loadUsers()">🔄 Обновить</button></div>
    <div id="usersTable"></div>
  </div>

  <div class="panel" id="panel-signals">
    <div class="refresh"><button onclick="loadSignals()">🔄 Обновить</button></div>
    <div id="signalsTable"></div>
  </div>
</div>

<!-- Модалка: Лицензия -->
<div class="modal-bg" id="licenseModal">
  <div class="modal">
    <h2 id="licenseModalTitle">Создать лицензию</h2>
    <div class="field" id="fieldKey" style="display:none;">
      <label>Ключ</label>
      <input type="text" id="inpKey" readonly />
    </div>
    <div class="field" id="fieldProduct">
      <label>Продукт</label>
      <select id="inpProduct"></select>
    </div>
    <div class="field" id="fieldPlan">
      <label>Тариф</label>
      <select id="inpPlan">
        <option value="demo">Demo</option>
        <option value="pro">Pro</option>
        <option value="vip">VIP</option>
      </select>
    </div>
    <div class="field" id="fieldEmail">
      <label>Email клиента</label>
      <input type="email" id="inpEmail" placeholder="client@example.com" />
    </div>
    <div class="field">
      <label>Дата окончания</label>
      <input type="date" id="inpExpires" />
    </div>
    <div class="field">
      <label>Device ID (железо)</label>
      <input type="text" id="inpDeviceId" placeholder="оставь пустым, если привязка с клиента" />
    </div>
    <div class="field">
      <label>Account Number (номер счёта)</label>
      <input type="text" id="inpAccount" placeholder="оставь пустым, если привязка с клиента" />
    </div>
    <div class="actions">
      <button onclick="closeLicenseModal()">Отмена</button>
      <button class="primary" onclick="saveLicense()" id="saveLicenseBtn">Создать</button>
    </div>
  </div>
</div>

<!-- Модалка: Продукт -->
<div class="modal-bg" id="productModal">
  <div class="modal" style="max-width: 760px; max-height: 90vh; overflow-y: auto;">
    <h2 id="productModalTitle">Продукт</h2>

    <div class="section-title">📋 Основное</div>
    <div class="field">
      <label>Код (латиница, без пробелов)</label>
      <input type="text" id="prodCode" placeholder="my_product" />
    </div>
    <div class="field">
      <label>Название</label>
      <input type="text" id="prodName" placeholder="SOVA TRADE BOT" />
    </div>
    <div class="field">
      <label>Тип</label>
      <select id="prodProductType">
        <option value="product">Продукт</option>
        <option value="service">Услуга</option>
      </select>
    </div>
    <div class="field">
      <label>Категория (cat — для фильтров на сайте)</label>
      <select id="prodCat">
        <option value="">— выбери —</option>
        <option value="trade">trade — Трейдинг</option>
        <option value="crypto">crypto — Крипта</option>
        <option value="leadgen">leadgen — Лидогенерация</option>
        <option value="tools">tools — Инструменты</option>
        <option value="service">service — Услуги</option>
      </select>
    </div>
    <div class="field">
      <label>Тег (короткий, для карточки)</label>
      <input type="text" id="prodTag" placeholder="Крипта / Трейдинг / Лидогенерация" />
    </div>
    <div class="field">
      <label>Иконка Font Awesome</label>
      <input type="text" id="prodIcon" placeholder="fa-bitcoin-sign" />
      <div class="hint">Например: fa-bitcoin-sign, fa-lightbulb, fa-magnifying-glass</div>
    </div>
    <div class="field">
      <label>Платформа</label>
      <input type="text" id="prodPlatform" placeholder="Windows / Mac / Linux / Web" />
    </div>
    <div class="field">
      <label>Краткое описание (для карточки на сайте)</label>
      <input type="text" id="prodShort" maxlength="500" placeholder="Что делает продукт одной строкой" />
    </div>
    <div class="field">
      <label>Полное описание</label>
      <textarea id="prodDesc" rows="3" placeholder="Подробности"></textarea>
    </div>

    <div class="section-title">🎥 Видео и превью</div>
    <div class="field"><label>Видео (YouTube / MP4)</label><input type="text" id="prodVideoUrl" /></div>
    <div class="field"><label>Превью (картинка)</label><input type="text" id="prodPosterUrl" /></div>
    <div class="field"><label>Длительность</label><input type="text" id="prodDuration" placeholder="3:45" /></div>

    <div class="section-title">👤 Частным (B2C)</div>
    <div class="field"><label>Описание</label><textarea id="prodPrivateDesc" rows="3"></textarea></div>
    <div class="field"><label>Фичи (по одной на строку)</label><textarea id="prodPrivateFeatures" rows="4" placeholder="30+ готовых стратегий&#10;Бэктест&#10;Уведомления в Telegram"></textarea></div>
    <div class="field"><label>Цена USD</label><input type="number" id="prodPrivatePriceUsd" step="0.01" min="0" value="0" /></div>
    <div class="field"><label>Префикс</label><input type="text" id="prodPrivatePrefix" placeholder="от " /></div>
    <div class="field"><label>Суффикс</label><input type="text" id="prodPrivateSuffix" placeholder=" / мес" /></div>
    <div class="field"><label>Примечание</label><input type="text" id="prodPrivateNote" placeholder="14 дней бесплатно" /></div>

    <div class="section-title">🏢 Бизнесу (B2B)</div>
    <div class="field"><label>Описание</label><textarea id="prodBusinessDesc" rows="3"></textarea></div>
    <div class="field"><label>Фичи (по одной на строку)</label><textarea id="prodBusinessFeatures" rows="4"></textarea></div>
    <div class="field"><label>Цена USD</label><input type="number" id="prodBusinessPriceUsd" step="0.01" min="0" value="0" /></div>
    <div class="field"><label>Префикс</label><input type="text" id="prodBusinessPrefix" placeholder="от " /></div>
    <div class="field"><label>Суффикс</label><input type="text" id="prodBusinessSuffix" placeholder=" / мес" /></div>
    <div class="field"><label>Примечание</label><input type="text" id="prodBusinessNote" /></div>

    <div class="section-title">📦 Услуга (только для service)</div>
    <div class="field"><label>Описание услуги</label><textarea id="prodServiceDesc" rows="3"></textarea></div>
    <div class="field">
      <label>Пакеты (JSON)</label>
      <textarea id="prodPackages" rows="6" placeholder='[{"name":"Старт","volume":"500 контактов","priceUSD":99,"featured":false,"features":["..."]}]'></textarea>
      <div class="hint">Массив объектов: name, volume, priceUSD, featured, features[]</div>
    </div>

    <div class="section-title">🔗 Ссылки</div>
    <div class="field"><label>Реферальная ссылка</label><input type="text" id="prodRef" placeholder="https://..." /></div>
    <div class="field"><label>Соц. сеть / канал</label><input type="text" id="prodSocial" /></div>
    <div class="field"><label>Ссылка на скачивание</label><input type="text" id="prodDownload" /></div>
    <div class="field"><label>FAQ (Google Doc)</label><input type="text" id="prodFaq" /></div>

    <div class="section-title">💰 Альтернативные способы оплаты</div>
    <div class="field"><label>Крипта</label><textarea id="prodCrypto" rows="2"></textarea></div>
    <div class="field"><label>ЮMoney</label><input type="text" id="prodYoomoney" /></div>
    <div class="field"><label>Сбер</label><input type="text" id="prodSber" /></div>

    <div class="section-title">📝 Инструкции (видео + текст)</div>
    <div class="field"><label>Видео: как оплатить</label><input type="text" id="prodVideoPayment" /></div>
    <div class="field"><label>Видео: как установить</label><input type="text" id="prodVideoInstall" /></div>
    <div class="field"><label>Видео: как пользоваться</label><input type="text" id="prodVideoUsage" /></div>
    <div class="field"><label>Текст: как установить</label><textarea id="prodInstallText" rows="3"></textarea></div>
    <div class="field"><label>Текст: как пользоваться</label><textarea id="prodUsageText" rows="3"></textarea></div>
    <div class="field"><label>Текст: как оплатить</label><textarea id="prodPaymentText" rows="3"></textarea></div>

    <div class="field">
      <label><input type="checkbox" id="prodIsActive" style="width:auto;margin-right:6px;" /> Продукт активен</label>
    </div>

    <div class="actions">
      <button onclick="closeProductModal()">Отмена</button>
      <button class="primary" onclick="saveProduct()">Сохранить</button>
    </div>
  </div>
</div>

<div class="toast" id="toast"></div>

<script>
let secret = localStorage.getItem('sova_secret') || '';
document.getElementById('secretInput').value = secret;
let allProducts = [];

function toast(msg, type = 'ok') {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'toast show ' + type;
  setTimeout(() => t.className = 'toast ' + type, 2500);
}

function login() {
  secret = document.getElementById('secretInput').value.trim();
  localStorage.setItem('sova_secret', secret);
  document.getElementById('statusMsg').textContent = 'Проверка...';
  fetch('/api/admin/stats', { headers: { 'x-admin-secret': secret } })
    .then(r => r.ok ? r.json() : Promise.reject('Неверный secret'))
    .then(() => {
      document.getElementById('statusMsg').textContent = '✅ OK';
      setTimeout(() => document.getElementById('statusMsg').textContent = '', 2000);
      loadCurrentTab();
    })
    .catch(err => {
      document.getElementById('statusMsg').textContent = '❌ ' + err;
    });
}

function switchTab(name) {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === 'panel-' + name));
  loadCurrentTab();
}

let currentTab = 'dashboard';
function loadCurrentTab() {
  const active = document.querySelector('.tab.active');
  if (!active) return;
  currentTab = active.dataset.tab;
  if (currentTab === 'dashboard') loadDashboard();
  if (currentTab === 'licenses') loadLicenses();
  if (currentTab === 'products') loadProducts();
  if (currentTab === 'payments') loadPayments();
  if (currentTab === 'users') loadUsers();
  if (currentTab === 'signals') loadSignals();
}

async function api(path, opts = {}) {
  const r = await fetch(path, {
    ...opts,
    headers: { 'x-admin-secret': secret, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
}

function dateToInput(d) {
  if (!d) return '';
  const x = new Date(d);
  const y = x.getFullYear();
  const m = String(x.getMonth() + 1).padStart(2, '0');
  const day = String(x.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

function linesToArray(str) {
  return String(str || '').split('\\n').map(s => s.trim()).filter(Boolean);
}

function arrayToLines(arr) {
  if (!Array.isArray(arr)) return '';
  return arr.join('\\n');
}

// ===== Дашборд =====
async function loadDashboard() {
  try {
    const s = await api('/api/admin/stats');
    document.getElementById('dashboardCards').innerHTML = \`
      <div class="card"><div class="label">Клиентов</div><div class="value">\${s.users}</div></div>
      <div class="card"><div class="label">Лицензий</div><div class="value">\${s.licenses}</div></div>
      <div class="card"><div class="label">Активных</div><div class="value">\${s.active_licenses}</div></div>
      <div class="card"><div class="label">Платежей</div><div class="value">\${s.paid_payments} / \${s.payments}</div></div>
      <div class="card"><div class="label">Доход, BYN</div><div class="value">\${s.revenue_byn}</div></div>
      <div class="card"><div class="label">Сигналов</div><div class="value">\${s.signals}</div></div>
    \`;
  } catch (e) { console.error(e); }
}

// ===== Лицензии =====
async function loadLicenses() {
  try {
    const d = await api('/api/license/list?limit=200');
    const rows = (d.licenses || []).map(l => {
      const bindDevice = l.device_id ? \`<div class="bind-info">device: \${esc(l.device_id.slice(0, 16))}...</div>\` : '';
      const bindAccount = l.account_number ? \`<div class="bind-info">acc: \${esc(l.account_number)}</div>\` : '';
      const bind = (bindDevice || bindAccount) ? (bindDevice + bindAccount) : '<span style="color:#aaa">—</span>';
      return \`
        <tr>
          <td><span class="key">\${esc(l.key)}</span></td>
          <td>\${esc(l.Product ? l.Product.name : '—')}</td>
          <td>\${esc(l.plan_code)}</td>
          <td>\${l.is_active ? '<span class="badge ok">Активна</span>' : '<span class="badge gray">Отключена</span>'}</td>
          <td>\${fmtDate(l.expires_at)}</td>
          <td>\${bind}</td>
          <td>
            <button class="btn btn-sm" onclick='openLicenseModal(\${JSON.stringify(l).replace(/'/g, "&#39;")})'>✏️</button>
            \${l.is_active
              ? \`<button class="btn btn-sm btn-danger" onclick="deactivateLicense('\${l.key}')">🔒</button>\`
              : \`<button class="btn btn-sm btn-success" onclick="activateLicense('\${l.key}')">🔓</button>\`
            }
            <button class="btn btn-sm" onclick="copyKey('\${l.key}')">📋</button>
          </td>
        </tr>
      \`;
    }).join('');
    document.getElementById('licensesTable').innerHTML = rows
      ? \`<table><thead><tr><th>Ключ</th><th>Продукт</th><th>Тариф</th><th>Статус</th><th>До</th><th>Привязка</th><th>Действия</th></tr></thead><tbody>\${rows}</tbody></table>\`
      : '<div class="empty">Лицензий пока нет</div>';
  } catch (e) { console.error(e); }
}

let currentLicense = null;

async function openLicenseModal(license) {
  await ensureProducts();
  const modal = document.getElementById('licenseModal');
  const title = document.getElementById('licenseModalTitle');
  const saveBtn = document.getElementById('saveLicenseBtn');
  const selProduct = document.getElementById('inpProduct');
  const fieldKey = document.getElementById('fieldKey');
  const fieldProduct = document.getElementById('fieldProduct');
  const fieldEmail = document.getElementById('fieldEmail');

  selProduct.innerHTML = allProducts.map(p => \`<option value="\${p.code}">\${esc(p.name)} (\${esc(p.code)})</option>\`).join('');

  if (license) {
    currentLicense = license;
    title.textContent = 'Редактировать лицензию';
    saveBtn.textContent = 'Сохранить';
    fieldKey.style.display = 'block';
    fieldProduct.style.display = 'none';
    fieldEmail.style.display = 'none';
    document.getElementById('inpKey').value = license.key;
    document.getElementById('inpPlan').value = license.plan_code;
    document.getElementById('inpExpires').value = dateToInput(license.expires_at);
    document.getElementById('inpDeviceId').value = license.device_id || '';
    document.getElementById('inpAccount').value = license.account_number || '';
    document.getElementById('inpEmail').value = '';
  } else {
    currentLicense = null;
    title.textContent = 'Создать лицензию';
    saveBtn.textContent = 'Создать';
    fieldKey.style.display = 'none';
    fieldProduct.style.display = 'block';
    fieldEmail.style.display = 'block';
    document.getElementById('inpKey').value = '';
    document.getElementById('inpPlan').value = 'pro';
    const def = new Date(); def.setDate(def.getDate() + 30);
    document.getElementById('inpExpires').value = dateToInput(def);
    document.getElementById('inpDeviceId').value = '';
    document.getElementById('inpAccount').value = '';
    document.getElementById('inpEmail').value = '';
  }
  modal.classList.add('active');
}

function closeLicenseModal() {
  document.getElementById('licenseModal').classList.remove('active');
  currentLicense = null;
}

async function saveLicense() {
  try {
    const payload = {
      plan_code: document.getElementById('inpPlan').value,
      expires_at: document.getElementById('inpExpires').value || null,
      device_id: document.getElementById('inpDeviceId').value.trim(),
      account_number: document.getElementById('inpAccount').value.trim(),
    };
    if (currentLicense) {
      payload.key = currentLicense.key;
      await api('/api/license/update', { method: 'POST', body: JSON.stringify(payload) });
      toast('Лицензия обновлена');
    } else {
      payload.product_code = document.getElementById('inpProduct').value;
      payload.email = document.getElementById('inpEmail').value.trim();
      const r = await api('/api/license/create', { method: 'POST', body: JSON.stringify(payload) });
      toast('Лицензия создана: ' + r.license.key);
    }
    closeLicenseModal();
    loadLicenses();
  } catch (e) {
    toast('Ошибка: ' + e.message, 'err');
  }
}

async function activateLicense(key) {
  try {
    await api('/api/license/activate', { method: 'POST', body: JSON.stringify({ key }) });
    toast('Лицензия активирована');
    loadLicenses();
  } catch (e) { toast('Ошибка: ' + e.message, 'err'); }
}

async function deactivateLicense(key) {
  if (!confirm('Деактивировать лицензию ' + key + '?')) return;
  try {
    await api('/api/license/deactivate', { method: 'POST', body: JSON.stringify({ key }) });
    toast('Лицензия деактивирована');
    loadLicenses();
  } catch (e) { toast('Ошибка: ' + e.message, 'err'); }
}

function copyKey(key) {
  navigator.clipboard.writeText(key).then(() => toast('Скопировано: ' + key));
}

// ===== Продукты =====
async function ensureProducts() {
  if (allProducts.length) return;
  const d = await api('/api/admin/products');
  allProducts = d.products || [];
}

let currentProduct = null;

async function loadProducts() {
  try {
    await ensureProducts();
    const rows = allProducts.map(p => \`
      <tr>
        <td><span class="key">\${esc(p.code)}</span></td>
        <td>
          <div style="font-weight:600">\${esc(p.name)}</div>
          <div style="font-size:11px;color:#888;margin-top:2px">\${esc(p.short_description || '—')}</div>
        </td>
        <td>\${p.cat ? '<span class="badge gray">' + esc(p.cat) + '</span>' : '—'}</td>
        <td>\${p.private_price_usd ? '$' + parseFloat(p.private_price_usd).toFixed(2) : (p.price_usd ? '$' + parseFloat(p.price_usd).toFixed(2) : '—')}</td>
        <td>\${p.is_active ? '<span class="badge ok">Вкл</span>' : '<span class="badge gray">Выкл</span>'}</td>
        <td>
          <button class="btn btn-sm" onclick='openProductModal(\${JSON.stringify(p).replace(/'/g, "&#39;")})'>✏️</button>
          <button class="btn btn-sm btn-danger" onclick="deleteProduct('\${p.code}')">🗑</button>
        </td>
      </tr>
    \`).join('');
    document.getElementById('productsTable').innerHTML = rows
      ? \`<table><thead><tr><th>Код</th><th>Название</th><th>Категория</th><th>Цена B2C</th><th>Статус</th><th></th></tr></thead><tbody>\${rows}</tbody></table>\`
      : '<div class="empty">Продуктов нет</div>';
  } catch (e) { console.error(e); }
}

function openProductModal(p) {
  currentProduct = p;
  const isNew = !p;
  document.getElementById('productModalTitle').textContent = isNew ? 'Новый продукт' : ('Редактировать: ' + p.code);
  document.getElementById('prodCode').value = p ? p.code : '';
  document.getElementById('prodCode').readOnly = !isNew;

  document.getElementById('prodName').value = p?.name || '';
  document.getElementById('prodProductType').value = p?.product_type || 'product';
  document.getElementById('prodCat').value = p?.cat || '';
  document.getElementById('prodTag').value = p?.tag || '';
  document.getElementById('prodIcon').value = p?.icon || '';
  document.getElementById('prodPlatform').value = p?.platform || '';
  document.getElementById('prodShort').value = p?.short_description || '';
  document.getElementById('prodDesc').value = p?.description || '';

  document.getElementById('prodVideoUrl').value = p?.video_url || '';
  document.getElementById('prodPosterUrl').value = p?.poster_url || '';
  document.getElementById('prodDuration').value = p?.duration || '';

  document.getElementById('prodPrivateDesc').value = p?.private_desc || '';
  document.getElementById('prodPrivateFeatures').value = arrayToLines(p?.private_features);
  document.getElementById('prodPrivatePriceUsd').value = p?.private_price_usd || 0;
  document.getElementById('prodPrivatePrefix').value = p?.private_prefix || '';
  document.getElementById('prodPrivateSuffix').value = p?.private_suffix || '';
  document.getElementById('prodPrivateNote').value = p?.private_note || '';

  document.getElementById('prodBusinessDesc').value = p?.business_desc || '';
  document.getElementById('prodBusinessFeatures').value = arrayToLines(p?.business_features);
  document.getElementById('prodBusinessPriceUsd').value = p?.business_price_usd || 0;
  document.getElementById('prodBusinessPrefix').value = p?.business_prefix || '';
  document.getElementById('prodBusinessSuffix').value = p?.business_suffix || '';
  document.getElementById('prodBusinessNote').value = p?.business_note || '';

  document.getElementById('prodServiceDesc').value = p?.service_desc || '';
  document.getElementById('prodPackages').value = p?.packages ? JSON.stringify(p.packages, null, 2) : '';

  document.getElementById('prodRef').value = p?.referral_url || '';
  document.getElementById('prodSocial').value = p?.social_url || '';
  document.getElementById('prodDownload').value = p?.download_url || '';
  document.getElementById('prodFaq').value = p?.faq_url || '';

  document.getElementById('prodCrypto').value = p?.payment_crypto || '';
  document.getElementById('prodYoomoney').value = p?.payment_yoomoney || '';
  document.getElementById('prodSber').value = p?.payment_sber || '';

  document.getElementById('prodVideoPayment').value = p?.video_payment_url || '';
  document.getElementById('prodVideoInstall').value = p?.video_install_url || '';
  document.getElementById('prodVideoUsage').value = p?.video_usage_url || '';
  document.getElementById('prodInstallText').value = p?.install_text || '';
  document.getElementById('prodUsageText').value = p?.usage_text || '';
  document.getElementById('prodPaymentText').value = p?.payment_text || '';

  document.getElementById('prodIsActive').checked = p ? p.is_active : true;
  document.getElementById('productModal').classList.add('active');
}

function closeProductModal() {
  document.getElementById('productModal').classList.remove('active');
  currentProduct = null;
}

async function saveProduct() {
  let packages = null;
  const pkgRaw = document.getElementById('prodPackages').value.trim();
  if (pkgRaw) {
    try {
      packages = JSON.parse(pkgRaw);
    } catch (e) {
      return toast('Пакеты: невалидный JSON', 'err');
    }
  }

  const payload = {
    name: document.getElementById('prodName').value.trim(),
    product_type: document.getElementById('prodProductType').value,
    cat: document.getElementById('prodCat').value.trim(),
    tag: document.getElementById('prodTag').value.trim(),
    icon: document.getElementById('prodIcon').value.trim(),
    platform: document.getElementById('prodPlatform').value.trim(),
    short_description: document.getElementById('prodShort').value.trim(),
    description: document.getElementById('prodDesc').value.trim(),

    video_url: document.getElementById('prodVideoUrl').value.trim(),
    poster_url: document.getElementById('prodPosterUrl').value.trim(),
    duration: document.getElementById('prodDuration').value.trim(),

    private_desc: document.getElementById('prodPrivateDesc').value.trim(),
    private_features: linesToArray(document.getElementById('prodPrivateFeatures').value),
    private_price_usd: parseFloat(document.getElementById('prodPrivatePriceUsd').value) || 0,
    private_prefix: document.getElementById('prodPrivatePrefix').value.trim(),
    private_suffix: document.getElementById('prodPrivateSuffix').value.trim(),
    private_note: document.getElementById('prodPrivateNote').value.trim(),

    business_desc: document.getElementById('prodBusinessDesc').value.trim(),
    business_features: linesToArray(document.getElementById('prodBusinessFeatures').value),
    business_price_usd: parseFloat(document.getElementById('prodBusinessPriceUsd').value) || 0,
    business_prefix: document.getElementById('prodBusinessPrefix').value.trim(),
    business_suffix: document.getElementById('prodBusinessSuffix').value.trim(),
    business_note: document.getElementById('prodBusinessNote').value.trim(),

    service_desc: document.getElementById('prodServiceDesc').value.trim(),
    packages: packages,

    referral_url: document.getElementById('prodRef').value.trim(),
    social_url: document.getElementById('prodSocial').value.trim(),
    download_url: document.getElementById('prodDownload').value.trim(),
    faq_url: document.getElementById('prodFaq').value.trim(),

    payment_crypto: document.getElementById('prodCrypto').value.trim(),
    payment_yoomoney: document.getElementById('prodYoomoney').value.trim(),
    payment_sber: document.getElementById('prodSber').value.trim(),

    video_payment_url: document.getElementById('prodVideoPayment').value.trim(),
    video_install_url: document.getElementById('prodVideoInstall').value.trim(),
    video_usage_url: document.getElementById('prodVideoUsage').value.trim(),
    install_text: document.getElementById('prodInstallText').value.trim(),
    usage_text: document.getElementById('prodUsageText').value.trim(),
    payment_text: document.getElementById('prodPaymentText').value.trim(),

    is_active: document.getElementById('prodIsActive').checked,
  };

  try {
    if (currentProduct) {
      payload.code = currentProduct.code;
      await api('/api/admin/product/update', { method: 'POST', body: JSON.stringify(payload) });
      toast('Продукт обновлён');
    } else {
      payload.code = document.getElementById('prodCode').value.trim();
      if (!payload.code) return toast('Укажи код', 'err');
      if (!payload.name) return toast('Укажи название', 'err');
      await api('/api/admin/product/create', { method: 'POST', body: JSON.stringify(payload) });
      toast('Продукт создан');
    }
    closeProductModal();
    allProducts = [];
    await ensureProducts();
    loadProducts();
  } catch (e) {
    toast('Ошибка: ' + e.message, 'err');
  }
}

async function deleteProduct(code) {
  if (!confirm('Удалить/выключить продукт ' + code + '?')) return;
  try {
    const r = await api('/api/admin/product/delete', { method: 'POST', body: JSON.stringify({ code }) });
    toast(r.message || 'OK');
    allProducts = [];
    await ensureProducts();
    loadProducts();
  } catch (e) { toast('Ошибка: ' + e.message, 'err'); }
}

// ===== Платежи =====
async function loadPayments() {
  try {
    const d = await api('/api/admin/payments');
    const rows = (d.payments || []).map(p => {
      const meta = p.raw_payload || {};
      const cls = p.status === 'paid' ? 'ok' : (p.status === 'pending' ? 'warn' : 'err');
      return \`
        <tr>
          <td><span class="badge \${cls}">\${esc(p.status)}</span></td>
          <td>\${esc(p.amount)} \${esc(p.currency)}</td>
          <td>\${esc(meta.email || '—')}</td>
          <td>\${esc(meta.product_code || '—')}</td>
          <td>\${esc(meta.plan_code || '—')}</td>
          <td>\${fmtDate(p.createdAt)}</td>
        </tr>
      \`;
    }).join('');
    document.getElementById('paymentsTable').innerHTML = rows
      ? \`<table><thead><tr><th>Статус</th><th>Сумма</th><th>Email</th><th>Продукт</th><th>Тариф</th><th>Создан</th></tr></thead><tbody>\${rows}</tbody></table>\`
      : '<div class="empty">Платежей пока нет</div>';
  } catch (e) { console.error(e); }
}

// ===== Клиенты =====
async function loadUsers() {
  try {
    const d = await api('/api/admin/users');
    const rows = (d.users || []).map(u => \`
      <tr>
        <td>\${u.id}</td>
        <td>\${esc(u.email || '—')}</td>
        <td>\${esc(u.telegram_id || '—')}</td>
        <td>\${esc(u.country || '—')}</td>
        <td>\${(u.Licenses || []).length}</td>
        <td>\${fmtDate(u.createdAt)}</td>
      </tr>
    \`).join('');
    document.getElementById('usersTable').innerHTML = rows
      ? \`<table><thead><tr><th>ID</th><th>Email</th><th>Telegram</th><th>Страна</th><th>Лицензий</th><th>Создан</th></tr></thead><tbody>\${rows}</tbody></table>\`
      : '<div class="empty">Клиентов пока нет</div>';
  } catch (e) { console.error(e); }
}

// ===== Сигналы =====
async function loadSignals() {
  try {
    const d = await api('/api/get_signals');
    const rows = (d.signals || []).slice(0, 200).map(s => {
      const cls = s.signal === 'buy' ? 'ok' : 'err';
      return \`
        <tr>
          <td>\${s.id}</td>
          <td>\${esc(s.asset)}</td>
          <td><span class="badge \${cls}">\${esc(s.signal)}</span></td>
          <td>\${esc(s.price || '—')}</td>
          <td>\${esc(s.source || '—')}</td>
          <td>\${fmtDate(s.createdAt)}</td>
        </tr>
      \`;
    }).join('');
    document.getElementById('signalsTable').innerHTML = rows
      ? \`<table><thead><tr><th>ID</th><th>Актив</th><th>Сигнал</th><th>Цена</th><th>Источник</th><th>Дата</th></tr></thead><tbody>\${rows}</tbody></table>\`
      : '<div class="empty">Сигналов пока нет</div>';
  } catch (e) { console.error(e); }
}

// Автозагрузка
if (secret) {
  fetch('/api/admin/stats', { headers: { 'x-admin-secret': secret } })
    .then(r => r.ok ? loadCurrentTab() : null)
    .catch(() => {});
}
</script>
</body>
</html>`;

app.get('/admin', (req, res) => {
  res.send(ADMIN_HTML);
});

// ============ HEALTH ============

app.get('/', async (req, res) => {
  try {
    const total = await Signal.count();
    res.json({
      message: 'SOVA Signal Server is running! 🚀',
      db: 'connected',
      admin: 'https://api.sovabot.com/admin',
      endpoints: {
        receive_signal: 'POST /api/receive_signal',
        get_signals: 'GET /api/get_signals',
        stats: 'GET /api/stats',
        license_check: 'POST /api/license/check',
        license_create: 'POST /api/license/create',
        license_list: 'GET /api/license/list',
        license_activate: 'POST /api/license/activate',
        license_deactivate: 'POST /api/license/deactivate',
        license_update: 'POST /api/license/update',
        license_unbind: 'POST /api/license/unbind',
        license_demo: 'POST /api/license/demo',
        bot_config: 'GET /api/bot/config/:product_code',
        payment_create: 'POST /api/payment/create',
        payment_webhook: 'POST /api/payment/webhook',
        referral_track: 'POST /api/referral/track',
        products_public: 'GET /api/products',
        product_public: 'GET /api/products/:code',
        admin_panel: 'GET /admin',
        admin_products: 'GET /api/admin/products',
        admin_product_create: 'POST /api/admin/product/create',
        admin_product_update: 'POST /api/admin/product/update',
        admin_product_delete: 'POST /api/admin/product/delete',
        luckyjet_webhook: 'POST /api/telegram/luckyjet/webhook',
        luckyjet_check: 'POST /api/luckyjet/check_id',
      },
      stats: { total_signals: total },
    });
  } catch (error) {
    res.status(500).json({ error: 'DB error', message: error.message });
  }
});

// ============ START ============

// 1. СНАЧАЛА ЗАПУСКАЕМ СЕРВЕР, ЧТОБЫ CADDY НЕ ВЫДАВАЛ ОШИБКУ 502
app.listen(port, () => {
  console.log(`🚀 SOVA Server on port ${port}`);
  console.log(`🦉 Admin panel: /admin`);
});

// 2. ПОДКЛЮЧАЕМСЯ К БАЗЕ В ФОНОВОМ РЕЖИМЕ И СОЗДАЕМ ТАБЛИЦУ
(async () => {
  try {
    await sequelize.authenticate();
    console.log('✅ БД подключена (в фоне)');
    
    // Создаем таблицу для ID Lucky Jet
    await sequelize.query(`
      CREATE TABLE IF NOT EXISTS luckyjet_ids (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(255) UNIQUE NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
    console.log('✅ Таблица luckyjet_ids готова');

    // СИНХРОНИЗАЦИЮ ОТКЛЮЧИЛИ (таблицы уже созданы, она вешала сервер при спящей базе)
    // await sequelize.sync(); 
  } catch (err) {
    console.error('⚠️ БД пока не отвечает (проснется при первом запросе):', err.message);
  }
})();