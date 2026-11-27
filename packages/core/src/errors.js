// Ошибки core/портов несут стабильный `code`. `status` — семантическая подсказка
// для Gate-слоя; core не импортирует HTTP-классы и не знает про transport.

const STATUS_BY_CODE = new Map([
  ['BAD_PACKAGE', 400],
  ['BAD_SCHEMA', 400],
  ['BAD_PAYLOAD_ID', 400],
  ['BAD_PROJECT_ID', 400],
  ['BAD_SUMMARY', 400],
  ['BAD_CHANGES', 400],
  ['BAD_CHANGE', 400],
  ['BAD_MODE', 400],
  ['BAD_BASE_HASH', 400],
  ['CONTENT_REQUIRED', 400],
  ['PATH_REQUIRED', 400],
  ['UNSAFE_PATH', 400],
  ['UNSUPPORTED_MODE', 422],
  ['CONFIRMATION_REQUIRED', 400],
  ['PATH_NOT_ALLOWED', 403],
  ['PATH_ESCAPES_ROOT', 403],
  ['SYMLINK_BLOCKED', 403],
  ['CHANGE_NOT_FOUND', 404],
  ['NOT_A_FILE', 422],
  ['BINARY_FILE', 422],
  ['JSON_INVALID', 422],
  ['JS_INVALID', 422],
  ['FILE_TOO_LARGE', 413],
  ['DELETE_MISSING', 422],
  ['CREATE_EXISTS', 422],
  ['REPLACE_MISSING', 422],
  ['PATCH_MISSING', 422],
  ['PATCH_EMPTY', 422],
  ['PATCH_INVALID', 422],
  ['PATCH_INVALID_RANGE', 422],
  ['PATCH_OLD_RANGE_COUNT_MISMATCH', 422],
  ['PATCH_NEW_RANGE_COUNT_MISMATCH', 422],
  ['PATCH_HUNK_ORDER', 409],
  ['PATCH_RANGE_OUT_OF_BOUNDS', 409],
  ['PATCH_CONTEXT_MISMATCH', 409],
  ['PATCH_DELETE_MISMATCH', 409],
  ['PAYLOAD_ID_REUSED', 409],
  ['BASE_HASH_MISMATCH', 409],
  ['APPLY_BASE_DRIFT', 409],
  ['CHANGE_LOCKED', 409],
  ['ALREADY_APPLIED_DRIFT', 409],
  ['CHANGE_NOT_PENDING', 409],
  ['CHANGE_NOT_APPLIED', 409],
  ['VALIDATION_FAILED', 422],
  ['BACKUP_MISSING', 409],
  ['GIT_REQUIRED_UNAVAILABLE', 409],
  ['GIT_IDENTITY_MISSING', 409],
  ['GIT_STAGED_TARGETS', 409],
  ['GIT_PREFLIGHT_FAILED', 409],
  ['REVIEW_TOKEN_INVALID', 401],
  ['REVIEW_TOKEN_EXPIRED', 401],
]);

export function statusForCode(code) {
  return STATUS_BY_CODE.get(String(code || '')) || undefined;
}

/**
 * @param {string} code   Стабильный машинный код (напр. SYMLINK_BLOCKED).
 * @param {string} [message]
 * @param {unknown} [details]
 * @param {number} [status]
 * @returns {Error & {code: string, isPortError: true}}
 */
export function portError(code, message, details = undefined, status = undefined) {
  const error = new Error(message || code);
  error.code = code;
  error.status = status || statusForCode(code);
  error.details = details;
  error.isPortError = true;
  return error;
}

export function coreError(status, code, message, details = undefined) {
  return portError(code, message, details, status);
}
