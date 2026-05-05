/**
 * View/Utils: Response formatting helpers
 * Standardizes API response structure
 */

/**
 * Format success response
 * @param {any} data - Response data
 * @param {string} message - Success message
 * @returns {object} Formatted success response
 */
export function successResponse(data, message = 'Success') {
  return {
    success: true,
    message,
    data,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Format error response
 * @param {string} message - Error message
 * @param {any} errors - Additional error details (optional)
 * @returns {object} Formatted error response
 */
export function errorResponse(message, errors = null) {
  const response = {
    success: false,
    message,
    timestamp: new Date().toISOString(),
  };

  if (errors) {
    response.errors = errors;
  }

  return response;
}
