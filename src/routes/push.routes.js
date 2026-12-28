const express = require('express');
const router = express.Router();
const { verifyStaffToken } = require('../middlewares/auth.middleware');
const pushController = require('../controllers/push.controller');

router.use(verifyStaffToken);
router.post('/register', pushController.register);
router.post('/unregister', pushController.unregister);

module.exports = router;
