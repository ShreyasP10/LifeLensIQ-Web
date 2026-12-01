const AUTH_MESSAGES = {
  'auth/too-many-requests':
    'Too many attempts in a short time. Wait a few minutes, then try again.',
  'auth/network-request-failed': 'Network problem — check your connection and try again.',
  'auth/invalid-credential': 'Email or password is incorrect. If you signed up with Google, use "Continue with Google".',
  'auth/invalid-login-credentials': 'Email or password is incorrect. If you signed up with Google, use "Continue with Google".',
  'auth/wrong-password': 'Email or password is incorrect.',
  'auth/user-not-found': 'No account found for this email. Try signing up instead.',
  'auth/email-already-in-use': 'An account with this email already exists. Sign in instead.',
  'auth/weak-password': 'Password must be at least 6 characters.',
  'auth/invalid-email': 'Enter a valid email address.',
  'auth/popup-closed-by-user': 'Google sign-in was closed before it finished. Try again.',
  'auth/cancelled-popup-request': 'Another sign-in window is already open.',
  'auth/popup-blocked': 'Your browser blocked the Google sign-in popup — allow popups for this site and retry.',
  'auth/operation-not-allowed': 'This sign-in method is not enabled in your Firebase project.',
  'auth/user-disabled': 'This account has been disabled.',
  'auth/requires-recent-login': 'Please sign out and sign in again to continue.',
};

const QUOTA_MESSAGE =
  'Daily free data limit reached. Your data is safe — live updates pause and resume automatically when the Firebase quota resets (midnight US Pacific). Upgrading the Firebase plan restores access immediately.';

const OFFLINE_MESSAGE =
  'Network unavailable. Showing the data already loaded — live updates resume automatically when the connection returns.';

function text(err) {
  return String(err?.message || '');
}

export function isOfflineError(err) {
  const code = err?.code || '';
  const msg = text(err).toLowerCase();
  return (
    code === 'unavailable' ||
    code === 'auth/network-request-failed' ||
    msg.includes('offline') ||
    msg.includes('network') ||
    msg.includes('failed to get documents from server')
  );
}

export function isQuotaError(err) {
  const code = err?.code || '';
  const msg = text(err).toLowerCase();
  return code === 'resource-exhausted' || msg.includes('quota exceeded') || msg.includes('quota');
}

export function friendlyError(err, fallback = 'Something went wrong. Please try again.') {
  const code = err?.code || '';

  if (AUTH_MESSAGES[code]) {
    const retryable = code === 'auth/too-many-requests' || code === 'auth/network-request-failed';
    return { kind: 'auth', retryable, message: AUTH_MESSAGES[code] };
  }

  if (isQuotaError(err)) {
    return { kind: 'quota', retryable: true, message: QUOTA_MESSAGE };
  }

  if (isOfflineError(err)) {
    return { kind: 'offline', retryable: true, message: OFFLINE_MESSAGE };
  }

  if (code === 'permission-denied') {
    return {
      kind: 'permission',
      retryable: false,
      message: 'This account is not allowed to access this data. Check the Firestore rules for the project.',
    };
  }

  if (code === 'unauthenticated') {
    return {
      kind: 'auth',
      retryable: false,
      message: 'Your session has expired. Refresh the page and sign in again.',
    };
  }

  if (code === 'deadline-exceeded') {
    return {
      kind: 'timeout',
      retryable: true,
      message: 'The request took too long. Retrying automatically — check your connection if this keeps happening.',
    };
  }

  return { kind: 'unknown', retryable: true, message: text(err) || fallback };
}

export function errorMessage(err, fallback) {
  return friendlyError(err, fallback).message;
}
