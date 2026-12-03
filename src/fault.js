export class Fault extends Error {
  constructor(status, code, message, details = undefined) {
    super(message)
    this.name = 'Fault'
    this.status = status
    this.code = code
    this.details = details
  }
}

export function requireThat(condition, status, code, message, details) {
  if (!condition) throw new Fault(status, code, message, details)
}

export const badInput = (condition, message) => requireThat(condition, 400, 'invalid_input', message)
export const found = (value, message = '未找到记录') => {
  requireThat(value, 404, 'not_found', message)
  return value
}
export const conflict = (condition, code, message, details) =>
  requireThat(condition, 409, code, message, details)
export const integrity = (condition, message) =>
  requireThat(condition, 503, 'integrity_failure', message)
