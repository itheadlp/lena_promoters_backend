const { registerPushToken, unregisterPushToken } = require('../services/webPush.service');

async function register(req, res, next) {
  try {
    const userId = req.staff?.id;
    const token = String(req.body?.token || '').trim();
    const platform = String(req.body?.platform || 'web').trim();
    if (!token) {
      return res.status(400).json({ success: false, message: 'FCM token is required.' });
    }
    await registerPushToken(userId, token, platform);
    return res.status(200).json({ success: true, ok: true });
  } catch (err) {
    next(err);
  }
}

async function unregister(req, res, next) {
  try {
    const token = String(req.body?.token || '').trim();
    if (!token) {
      return res.status(400).json({ success: false, message: 'FCM token is required.' });
    }
    await unregisterPushToken(token);
    return res.status(200).json({ success: true, ok: true });
  } catch (err) {
    next(err);
  }
}

module.exports = { register, unregister };
