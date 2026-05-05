import { loginUser, registerUser } from '../models/userModel.js';
import { successResponse, errorResponse } from '../utils/responseHelper.js';
import {
  createAccessToken,
  createRefreshToken,
  getRefreshCookieOptions,
  verifyRefreshToken,
} from '../utils/jwt.js';

/**
 * Controller to handle user registration.
 * Performs basic presence check and delegates deeper validation to the model.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export async function registerUserController(req, res) {
  try {
    const { email, password } = req.body ?? {};

    if (!email || !password) {
      return res
        .status(400)
        .json(errorResponse('Email and password are required.'));
    }

    const result = await registerUser(email, password);

    if (!result?.success) {
      switch (result?.code) {
        case 'INVALID_EMAIL':
          return res
            .status(400)
            .json(errorResponse('Please provide a valid email address.'));
        case 'WEAK_PASSWORD':
          return res
            .status(400)
            .json(
              errorResponse(
                'Password is too weak. It must be at least 8 characters and contain both letters and numbers.'
              )
            );
        case 'EMAIL_EXISTS':
          return res
            .status(409)
            .json(errorResponse('Email is already registered.'));
        default:
          // Unknown failure from model – treat as server error without leaking details
          return res
            .status(500)
            .json(errorResponse('Unable to register user at this time.'));
      }
    }

    return res
      .status(201)
      .json(successResponse(null, 'User registered successfully.'));
  } catch (err) {
    // Avoid leaking internal error details to the client
    // Log the error server-side instead if you have a logger
    return res
      .status(500)
      .json(errorResponse('Registration failed due to an internal error.'));
  }
}

/**
 * Controller to handle user login.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export async function loginUserController(req, res) {
  try {
    const { email, password } = req.body ?? {};

    if (!email || !password) {
      return res
        .status(400)
        .json(errorResponse('Email and password are required.'));
    }

    const result = await loginUser(email, password);

    if (!result?.success) {
      // Generic message prevents email enumeration
      return res
        .status(401)
        .json(errorResponse('Invalid email or password.'));
    }

    const refreshToken = createRefreshToken({
      userId: result.user.user_id,
      email: result.user.email,
      refreshTokenId: 'stateless',
    });

    const accessToken = createAccessToken({
      userId: result.user.user_id,
      email: result.user.email,
    });

    res.cookie('refresh_token', refreshToken, getRefreshCookieOptions());

    return res.status(200).json(
      successResponse(
        {
          user: result.user,
          accessToken,
        },
        'Login successful.'
      )
    );
  } catch (err) {
    console.error('Login error:', err);
    return res
      .status(500)
      .json(errorResponse('Login failed due to an internal error.'));
  }
}

export async function refreshAccessTokenController(req, res) {
  try {
    const refreshTokenFromCookie = req.cookies?.refresh_token;
    const refreshTokenFromBody = req.body?.refreshToken;
    const refreshToken =
      typeof refreshTokenFromCookie === 'string'
        ? refreshTokenFromCookie
        : typeof refreshTokenFromBody === 'string'
          ? refreshTokenFromBody
          : '';

    if (!refreshToken) {
      return res.status(401).json(errorResponse('Refresh token is required.'));
    }

    let verified;
    try {
      verified = verifyRefreshToken(refreshToken);
    } catch {
      return res.status(401).json(errorResponse('Invalid refresh token.'));
    }

    const newAccessToken = createAccessToken({
      userId: verified.userId,
      email: verified.email,
    });

    return res.status(200).json(successResponse({ accessToken: newAccessToken }, 'Token refreshed.'));
  } catch (err) {
    console.error('Refresh error:', err);
    return res.status(500).json(errorResponse('Unable to refresh token at this time.'));
  }
}

export async function logoutUserController(req, res) {
  try {
    res.clearCookie('refresh_token', { ...getRefreshCookieOptions(), maxAge: 0 });
    return res.status(200).json(successResponse(null, 'Logged out.'));
  } catch (err) {
    console.error('Logout error:', err);
    return res.status(500).json(errorResponse('Unable to logout at this time.'));
  }
}