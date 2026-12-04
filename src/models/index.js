// src/models/index.js
const sequelize = require('../db'); // Подключаем единое соединение из db.js

// Так как модели экспортируются как готовые объекты из Sequelize, мы просто подключаем их
const Signal = require('./Signal');
const License = require('./License');
const Product = require('./Product');
const Referral = require('./Referral');
const Plan = require('./Plan');
const Payment = require('./Payment');
const User = require('./User');

// Связи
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