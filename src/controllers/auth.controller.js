const authService = require('../services/auth.service');
const { featureMap } = require('../config/features');

async function logIn(req, res) {
  const { email, password } = req.body ?? {};
  const data = await authService.logIn({ email, password });

  res.status(200).json({ data, message: 'Signed in' });
}

async function logOut(req, res) {
  await authService.logOut({ userId: req.auth.userId, tenantId: req.auth.tenantId });

  res.status(200).json({ data: null, message: 'Signed out' });
}

async function me(req, res) {
  const { userId, email, name, role, siteId, siteIds, managerId, permissions, mustChangePassword, tenantId, organizationName, disabledFeatures } =
    req.auth;

  res.status(200).json({
    data: {
      user: {
        id: userId,
        name,
        email,
        role,
        siteId,
        siteIds,
        managerId,
        permissions: [...permissions].sort(),
        mustChangePassword,
      },
      organization: { tenantId, organizationName, features: featureMap(disabledFeatures) },
    },
    message: 'Profile retrieved',
  });
}

module.exports = { logIn, logOut, me };
