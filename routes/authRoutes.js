import express from 'express';
import { loginUserController, logoutUserController, refreshAccessTokenController, registerUserController }
 from '../controllers/userController.js';

const router = express.Router();

router.post('/login', loginUserController);
router.post('/refresh', refreshAccessTokenController);
router.post('/logout', logoutUserController);
router.post('/register', registerUserController);

export default router;

