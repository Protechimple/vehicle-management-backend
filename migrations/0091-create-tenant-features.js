const { DataTypes } = require('sequelize');

// Which modules each organization may use, as the Super Admin sets them. A module with no row is on, so every existing
// organization keeps all its modules until the Super Admin switches one off.
async function up({ context: queryInterface }) {
  if (await queryInterface.tableExists('tenant_features')) {
    throw new Error('Table "tenant_features" already exists. Rename or drop it before running this migration.');
  }

  await queryInterface.createTable('tenant_features', {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenant_id: {
      type: DataTypes.STRING(64),
      allowNull: false,
      references: { model: 'tenants', key: 'tenant_id' },
      onUpdate: 'CASCADE',
      onDelete: 'CASCADE',
    },
    feature_key: { type: DataTypes.STRING(40), allowNull: false },
    enabled: { type: DataTypes.BOOLEAN, allowNull: false },
    updated_by_platform_admin_id: {
      type: DataTypes.INTEGER.UNSIGNED,
      allowNull: true,
      references: { model: 'platform_admins', key: 'id' },
      onUpdate: 'CASCADE',
      onDelete: 'SET NULL',
    },
    created_at: { type: DataTypes.DATE, allowNull: false },
    updated_at: { type: DataTypes.DATE, allowNull: false },
  });

  await queryInterface.addConstraint('tenant_features', {
    type: 'unique',
    fields: ['tenant_id', 'feature_key'],
    name: 'uq_tenant_features_tenant_feature',
  });
}

async function down({ context: queryInterface }) {
  await queryInterface.dropTable('tenant_features');
}

module.exports = { up, down };
