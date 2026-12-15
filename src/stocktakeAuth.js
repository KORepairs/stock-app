export function stocktakeAuthFailure(req) {
  const configuredUser = typeof process.env.BASIC_USER === 'string' ? process.env.BASIC_USER : '';
  const configuredPass = typeof process.env.BASIC_PASS === 'string' ? process.env.BASIC_PASS : '';
  if (configuredUser.trim() === '' || configuredPass.trim() === '') {
    return {
      statusCode: 503,
      error: 'Stocktake reconciliation is unavailable because authentication is not configured.',
    };
  }
  const username = req && typeof req.authenticatedBasicUser === 'string'
    ? req.authenticatedBasicUser
    : '';
  if (username.trim() === '' || username !== configuredUser) {
    return { statusCode: 401, error: 'Authentication required.' };
  }
  return null;
}
