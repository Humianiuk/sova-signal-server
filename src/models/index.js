const { Sequelize } = require('sequelize');

// Инициализируем Sequelize с правильными настройками пула для Neon
const sequelize = new Sequelize(process.env.DATABASE_URL, {
  dialect: 'postgres',
  dialectOptions: {
    ssl: {
      require: true,
      rejectUnauthorized: false
    }
  },
  pool: {
    max: 5,          // Максимум 5 соединений
    min: 0,          // Не держать соединения открытыми, когда они не нужны
    acquire: 60000,  // Ждать до 60 секунд (чтобы база успела проснуться)
    idle: 10000      // Закрывать неактивные соединения через 10 секунд
  },
  logging: false // Отключаем спам SQL-запросами в консоли (по желанию)
});

// Твои модели
const Signal = require('./Signal')(sequelize);
const License = require('./License')(sequelize);
const Product = require('./Product')(sequelize);
const Referral = require('./Referral')(sequelize);
const Plan = require('./Plan')(sequelize);
const Payment = require('./Payment')(sequelize);
const User = require('./User')(sequelize);

// Связи (если они у тебя есть в этом файле)
License.belongsTo(Product, { foreignKey: 'product_id' });
License.belongsTo(User, { foreignKey: 'user_id' });
Product.hasMany(License, { foreignKey: 'product_id' });

module.exports = {
  sequelize,
  Signal,
  License,
  Product,
  Referral,
  Plan,
  Payment,
  User,
};